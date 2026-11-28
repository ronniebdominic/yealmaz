// Ye-Almaz — Cases Routes
const express = require('express');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { protect, restrict } = require('../middleware/auth');
const { appCache, invalidate } = require('../cache');
const { checkCaseDate } = require('../services/financeRules');
const { holdCasePoints, releaseCasePoints } = require('./rewards');
const { clawBackCasePoints } = require('../utils/rewards');
const { buildWorkbookBuffer, sendXlsx } = require('../utils/excel');
const { startOfDay, endOfDay } = require('../utils/dateRange');
const { scanFeeFromNotes, withoutScanFee } = require('../utils/scanFee');

const router = express.Router();
const prisma = require('../db');
const { recordEvent } = require('../services/tvService');

// Case numbers continue the imported sequence: YDL26005688, YDL26005689, …
// Backed by the Postgres sequence `case_number_seq` (seeded to 26005687), so
// numbering is atomic/concurrency-safe and unaffected by out-of-band imported
// numbers (e.g. the in-progress YDL2680xxxxx series).
// `db` is either the module-level `prisma` client or a `$transaction`
// callback's tx client — same shape for the calls used here.
async function generateCaseNumber(db) {
  const rows = await db.$queryRaw`SELECT nextval('case_number_seq') AS n`;
  return `YDL${rows[0].n.toString()}`;
}

// ── Auto due-date rules ───────────────────────────────────
// DB-stored durationDays takes priority; pattern matching is the fallback.
function patternDays(workType) {
  const w = (workType || '').toLowerCase();
  if (w.includes('coping'))   return 3;
  if (w.includes('aligner'))  return 6;
  if (w.includes('zirconia')) return 4;
  if (w.includes('ceramic'))  return 6;
  if (w.includes('emax'))     return 6;
  if (w.includes('guard') || w.includes('splint') || w.includes('retainer') ||
      w.includes('bleaching') || w.includes('gingival')) return 4;
  return 5;
}

async function getDueDays(db, workType, isExpress = false) {
  try {
    const record = await db.workTypePrice.findUnique({
      where: { workType },
      select: { durationDays: true, expressDurationDays: true },
    });
    if (isExpress && record?.expressDurationDays) return record.expressDurationDays;
    if (record?.durationDays) return record.durationDays;
  } catch (_) {}
  return patternDays(workType);
}

// ── Shared single-case creation ───────────────────────────
// Used by both POST / (one item) and POST /bulk (N items, one per call,
// inside a single transaction) — the only place a Case row gets created,
// so the two entry points can never drift apart. Throws { status, message }
// on validation failure; the caller's route handler catches and responds.
// `db` is either `prisma` or a `$transaction` tx client.
// The clinic app describes the work; it never sets money or history. The lab prices a case when it accepts it. Before this,
// a clinic login could post its own totalAmount / discount, or a delivery date that made the case DELIVERED on the spot
// (priced Br 1, earning reward points) without anyone at the lab having seen it.
const CLINIC_FORBIDDEN_FIELDS = ['totalAmount', 'discountType', 'discountValue', 'deliveryDate', 'redo', 'isRedo'];
function withoutClinicOnlyFields(user, fields) {
  if (user?.role !== 'CLINIC' || !fields) return fields;
  const clean = { ...fields };
  for (const f of CLINIC_FORBIDDEN_FIELDS) delete clean[f];
  return clean;
}

async function createSingleCase(db, fields, actorUser) {
  const {
    patientName, patientAge, doctorName, doctorPhone, patientGender, workType,
    toothNumbers, units, shade, notes, remake, redo, remakeReason, originalCaseId, dueDate, totalAmount,
    deliveryType, deliveryDate, dropOffAtLab, clinicId, orderGroupId,
    discountType, discountValue,
  } = fields;

  if (!patientName || !workType) {
    throw { status: 400, message: 'Patient name and work type are required.' };
  }

  // Remake/redo — the price is decided later by the Operation Manager's
  // review (GET /cases/review/queue, PATCH /:id/review-decide), never by
  // whoever's creating/accepting the case. Enforced server-side (not just
  // client-side) so a stale/incorrect client-sent totalAmount can never
  // stick, and so every remake/redo case is traceable back to the case it
  // replaces — required for the 50%-of-original Redo calculation.
  const isRemake = remake === true || remake === 'true';
  let originalCase = null;
  if (isRemake) {
    if (!originalCaseId) {
      throw { status: 400, message: 'Select the original case this is a remake/redo of.' };
    }
    originalCase = await db.case.findUnique({ where: { id: originalCaseId }, select: { id: true } });
    if (!originalCase) {
      throw { status: 400, message: 'Referenced original case not found.' };
    }
  }

  // Discount — independent of remake/redo (a receptionist can still apply
  // one at intake even on a remake/redo case; it's unrelated to the
  // Operation Manager's later free/50% decision). For a normal case, this
  // is the audit trail explaining why totalAmount is lower than the
  // standard price. For a remake/redo case, totalAmount is 0 regardless
  // (nothing to discount yet) — the discount is simply held here and
  // applied on top of the 50% Redo charge, if that's what gets decided
  // (moot for a free Remake); see PATCH /:id/review-decide.
  if (discountType && !['AMOUNT', 'PERCENT'].includes(discountType)) {
    throw { status: 400, message: 'discountType must be AMOUNT or PERCENT.' };
  }
  if (discountType && (discountValue == null || isNaN(parseFloat(discountValue)) || parseFloat(discountValue) < 0)) {
    throw { status: 400, message: 'discountValue must be a non-negative number when a discount type is set.' };
  }
  if (discountType === 'PERCENT' && parseFloat(discountValue) > 100) {
    throw { status: 400, message: 'A percentage discount cannot exceed 100.' };
  }

  if (deliveryDate) {
    const dateError = checkCaseDate('Delivery date', deliveryDate);
    if (dateError) throw { status: 400, message: dateError };
  }

  // Shade, doctor name, and doctor contact are mandatory for new orders.
  // Historical/back-dated entries (a deliveryDate is supplied) are exempt.
  // Aligner cases have no shade to record — same detection used everywhere
  // else this work type gets special-cased (odontogram, due-date pattern).
  const isAlignerCase = String(workType || '').toLowerCase().includes('aligner');
  if (!deliveryDate) {
    const missing = [];
    if (!isAlignerCase && (!shade || !String(shade).trim())) missing.push('shade');
    if (!doctorName || !String(doctorName).trim())   missing.push("doctor's name");
    if (!doctorPhone || !String(doctorPhone).trim()) missing.push("doctor's contact");
    if (missing.length) {
      throw { status: 400, message: `Please provide: ${missing.join(', ')}.` };
    }
  }

  if (!clinicId) throw { status: 400, message: 'Clinic ID is required.' };

  const isExpress = deliveryType === 'EXPRESS';
  // Auto-calculate due date from work type; use manual value only if explicitly provided
  const autoDays = await getDueDays(db, workType, isExpress);
  const autoDate = new Date();
  autoDate.setDate(autoDate.getDate() + autoDays);
  const resolvedDueDate = dueDate ? new Date(dueDate) : autoDate;

  // Compute units from toothNumbers if not explicitly provided
  const resolvedUnits = units != null
    ? parseInt(units)
    : toothNumbers
      ? toothNumbers.split(',').map(t => t.trim()).filter(Boolean).length
      : null;

  // Determine final status first so we know whether to generate a case number.
  // PENDING_PICKUP cases (mobile submissions, phone orders) go through dispatch → pickup →
  // receptionist acceptance. The scan/case number and QR code are assigned at acceptance,
  // NOT at submission, so the clinic doesn't see a number that implies the case is in production.
  //
  // dropOffAtLab skips the pickup leg (no courier needed — the impression is already at
  // the lab, physically or as an emailed file), but it must NOT also skip receptionist
  // review: when the CLINIC app submits it, the case still needs a human to verify/complete
  // the details before it's real production. Reuse PICKUP_ASSIGNED-with-no-driver, the same
  // "arrived at lab, needs acceptance" bucket a courier-delivered case lands in once the
  // driver is cleared — see arrivedAtLabAll in Dashboard.jsx. Only a RECEPTIONIST/ADMIN
  // creating the case themselves (already reviewed, e.g. via NewCase.jsx) can auto-accept it.
  const isStaffActor = actorUser.role === 'RECEPTIONIST' || actorUser.role === 'ADMIN';
  const finalStatus = deliveryDate
    ? 'DELIVERED'
    : dropOffAtLab
      ? (isStaffActor ? 'CASE_ACCEPTED' : 'PICKUP_ASSIGNED')
      : 'PENDING_PICKUP';
  const needsScanNumber = finalStatus === 'DELIVERED' || finalStatus === 'CASE_ACCEPTED';
  const caseNumber = needsScanNumber ? await generateCaseNumber(db) : null;

  const newCase = await db.case.create({
    data: {
      caseNumber,
      patientName,
      patientAge: patientAge ? parseInt(patientAge) : null,
      doctorName: doctorName || null,
      doctorPhone: doctorPhone || null,
      patientGender: patientGender || null,
      workType,
      toothNumbers,
      units: resolvedUnits,
      shade,
      notes,
      remake:       isRemake,
      redo:         false, // decided later by review-decide — never set at creation
      remakeReason: isRemake ? (remakeReason || null) : null,
      originalCaseId: isRemake ? originalCase.id : null,
      remakeStatus: isRemake ? 'PENDING_REVIEW' : null,
      dueDate: resolvedDueDate,
      totalAmount: isRemake ? 0 : (totalAmount ? parseFloat(totalAmount) : null),
      deliveryType: isExpress ? 'EXPRESS' : 'NORMAL',
      deliveryDate: deliveryDate ? new Date(deliveryDate) : null,
      clinicId,
      receptionistId: actorUser.role === 'RECEPTIONIST' ? actorUser.id : null,
      status: finalStatus,
      orderGroupId: orderGroupId || null,
      discountType: discountType || null,
      discountValue: discountType ? parseFloat(discountValue) : null,
    }
  });

  // QR code is only meaningful once a case is in lab production.
  // Skip for PENDING_PICKUP cases — it will be generated when the receptionist accepts.
  let updatedCase = newCase;
  if (needsScanNumber) {
    const qrData = `${process.env.APP_URL}/api/scan/${newCase.id}`;
    const qrCodeUrl = await QRCode.toDataURL(qrData, {
      width: 300, margin: 2,
      color: { dark: '#1A56A0', light: '#FFFFFF' }
    });
    updatedCase = await db.case.update({
      where: { id: newCase.id },
      data: { qrCodeUrl, qrCodeData: qrData },
      include: { clinic: { select: { name: true } } }
    });
  } else {
    updatedCase = await db.case.findUnique({
      where: { id: newCase.id },
      include: { clinic: { select: { name: true } } }
    });
  }

  await db.caseStage.create({
    data: {
      caseId: newCase.id,
      stageName: newCase.status,
      scannedBy: actorUser.name,
      notes: deliveryDate
        ? 'Case registered as historical/delivered'
        : dropOffAtLab
          ? 'Case dropped off at lab directly'
          : 'Case registered — awaiting impression pickup'
    }
  });

  await db.payment.create({
    data: { caseId: newCase.id, status: 'PENDING', amount: isRemake ? 0 : (totalAmount ? parseFloat(totalAmount) : null) }
  });

  return updatedCase;
}

// ── GET /api/cases ───────────────────────────────────────
router.get('/', protect, async (req, res) => {
  try {
    const { status, paymentStatus, search, clinicId, page = 1, limit = 20, sortDir = 'desc', sortBy = 'date', dateFrom, dateTo, dateBy, remake, redo, orderGroupId } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);
    const dateOrder  = sortDir === 'asc' ? 'asc' : 'desc';
    const orderByCol  = sortBy === 'caseNumber' ? 'caseNumber' : 'createdAt';

    const where = {};
    if (req.user.role === 'CLINIC') where.clinicId = req.user.id;
    else if (clinicId) where.clinicId = clinicId;
    if (orderGroupId) where.orderGroupId = orderGroupId;
    if (status) {
      const statuses = status.split(',').map(s => s.trim()).filter(Boolean);
      where.status = statuses.length === 1 ? statuses[0] : { in: statuses };
    }
    if (paymentStatus) {
      const payStatuses = paymentStatus.split(',').map(s => s.trim()).filter(Boolean);
      where.paymentStatus = payStatuses.length === 1 ? payStatuses[0] : { in: payStatuses };
    }
    if (search) {
      where.OR = [
        { clinic: { name: { contains: search, mode: 'insensitive' } } },
        { patientName: { contains: search, mode: 'insensitive' } },
        { caseNumber: { contains: search, mode: 'insensitive' } },
        { workType: { contains: search, mode: 'insensitive' } }
      ];
    }
    // Date range filter — on createdAt (order date) by default, or on
    // deliveryDate when dateBy=delivery (used by the Admin Analytics
    // drill-downs for delivered-cohort KPIs, so the case list you see
    // matches the date range the tile itself was computed over).
    if (dateFrom || dateTo) {
      const dateField = dateBy === 'delivery' ? 'deliveryDate' : 'createdAt';
      where[dateField] = {};
      if (dateFrom) where[dateField].gte = startOfDay(dateFrom);
      if (dateTo) where[dateField].lte = endOfDay(dateTo);
    }
    if (remake === 'true')  where.remake = true;
    if (remake === 'false') where.remake = false;
    if (redo   === 'true')  where.redo   = true;
    if (redo   === 'false') where.redo   = false;

    const cacheKey = `cases:${req.user.role}:${req.user.id}:${JSON.stringify({ status, paymentStatus, search, clinicId, page, limit, sortDir, sortBy, dateFrom, dateTo, dateBy, remake, redo, orderGroupId })}`;
    const cached = await appCache.get(cacheKey);
    if (cached) return res.json(cached);

    // Stage `notes` are internal LMS-staff comments (e.g. from Milling/Margin
    // scans) — never expose them to the clinic portal. Clinics still see the
    // stage name/timestamp for tracking, just not the free-text note.
    const stagesRelation = req.user.role === 'CLINIC'
      ? { select: { id: true, stageName: true, scannedAt: true, location: true }, orderBy: { scannedAt: 'desc' }, take: 1 }
      : { orderBy: { scannedAt: 'desc' }, take: 1 };

    const [cases, total] = await Promise.all([
      prisma.case.findMany({
        where,
        include: {
          clinic:           { select: { id: true, name: true, phone: true, isExcluded: true, station: true, zone: { select: { id: true, name: true } } } },
          stages:           stagesRelation,
          payment:          true,
          assignedDelivery: { select: { id: true, name: true } },
          // Remake/redo lineage — so the production label (printLabel.js) can
          // show the previous scan number without a separate fetch.
          originalCase:     { select: { caseNumber: true } },
        },
        orderBy: { [orderByCol]: dateOrder },
        skip,
        take: parseInt(limit)
      }),
      prisma.case.count({ where })
    ]);

    const result = {
      cases,
      pagination: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / parseInt(limit))
      }
    };

    await appCache.set(cacheKey, result);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not fetch cases.' });
  }
});

// ── GET /api/cases/export ────────────────────────────────
// Excel export of all cases matching the same filters as GET /api/cases (no pagination).
// Defined before /:id so "export" isn't captured as an :id.
router.get('/export', protect, restrict('ADMIN', 'RECEPTIONIST', 'FINANCE', 'DISPATCH'), async (req, res) => {
  try {
    const { status, paymentStatus, search, clinicId, sortDir = 'desc', dateFrom, dateTo, dateBy, remake, redo } = req.query;

    const where = {};
    if (clinicId) where.clinicId = clinicId;
    if (status) {
      const statuses = status.split(',').map(s => s.trim()).filter(Boolean);
      where.status = statuses.length === 1 ? statuses[0] : { in: statuses };
    }
    if (paymentStatus) {
      const payStatuses = paymentStatus.split(',').map(s => s.trim()).filter(Boolean);
      where.paymentStatus = payStatuses.length === 1 ? payStatuses[0] : { in: payStatuses };
    }
    if (search) {
      where.OR = [
        { clinic: { name: { contains: search, mode: 'insensitive' } } },
        { patientName: { contains: search, mode: 'insensitive' } },
        { caseNumber: { contains: search, mode: 'insensitive' } },
        { workType: { contains: search, mode: 'insensitive' } },
      ];
    }
    if (dateFrom || dateTo) {
      const dateField = dateBy === 'delivery' ? 'deliveryDate' : 'createdAt';
      where[dateField] = {};
      if (dateFrom) where[dateField].gte = startOfDay(dateFrom);
      if (dateTo) where[dateField].lte = endOfDay(dateTo);
    }
    if (remake === 'true')  where.remake = true;
    if (remake === 'false') where.remake = false;
    if (redo   === 'true')  where.redo   = true;
    if (redo   === 'false') where.redo   = false;

    const cases = await prisma.case.findMany({
      where,
      include: { clinic: { select: { name: true } }, payment: { select: { amount: true } } },
      orderBy: { createdAt: sortDir === 'asc' ? 'asc' : 'desc' },
    });

    const iso = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '');
    const columns = [
      { header: 'Case #',        value: c => c.caseNumber },
      { header: 'Clinic',        value: c => c.clinic?.name || '' },
      { header: 'Patient',       value: c => c.patientName },
      { header: 'Work Type',     value: c => c.workType },
      { header: 'Units',         value: c => c.units ?? '' },
      { header: 'Shade',         value: c => c.shade || '' },
      { header: 'Doctor',        value: c => c.doctorName || '' },
      { header: 'Doctor Phone',  value: c => c.doctorPhone || '' },
      { header: 'Status',        value: c => c.status },
      { header: 'Payment',       value: c => c.paymentStatus },
      { header: 'Amount (Br)',   value: c => c.payment?.amount ?? c.totalAmount ?? '' },
      { header: 'Delivery Type', value: c => c.deliveryType },
      { header: 'Order Date',    value: c => iso(c.createdAt) },
      { header: 'Due Date',      value: c => iso(c.dueDate) },
      { header: 'Delivered On',  value: c => iso(c.deliveryDate) },
    ];

    const buffer = buildWorkbookBuffer(cases, columns, 'Cases');
    sendXlsx(res, buffer, `cases_${new Date().toISOString().slice(0, 10)}.xlsx`);
  } catch (err) {
    console.error('[cases export]', err);
    res.status(500).json({ error: 'Could not export cases.' });
  }
});

// ── GET /api/cases/finishing-log ─────────────────────────
// Reception notification feed: cases that have REACHED a finishing stage
// (Metal Finishing or Zirconia Fitting & Finishing) recently — not just
// cases currently parked there. Lab techs often scan a case through several
// stages within minutes, so a "current status" filter would miss it by the
// time reception checks. Defined before /:id so it isn't captured as an id.
// Glazing is included because a meaningful share of cases reach it without
// ever being scanned into Metal Finishing or Zirconia Fitting (measured on
// live data: it is in fact the most-scanned finishing stage), so tracking
// only the other two silently missed those cases entirely.
const FINISHING_STAGES = ['METAL_FINISHING', 'ZIRCONIA_FITTING_FINISHING', 'GLAZING'];
router.get('/finishing-log', protect, restrict('ADMIN', 'RECEPTIONIST'), async (req, res) => {
  const cacheKey = 'cases:finishing-log';
  const cached = await appCache.get(cacheKey);
  if (cached) return res.json(cached);

  try {
    const since = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000); // rolling 3-day window
    const stages = await prisma.caseStage.findMany({
      where: { stageName: { in: FINISHING_STAGES }, scannedAt: { gte: since } },
      orderBy: { scannedAt: 'desc' },
      select: { caseId: true, stageName: true, scannedAt: true, scannedBy: true },
    });

    // Keep only the most recent finishing scan per case (stages is already
    // ordered newest-first, so the first occurrence per caseId wins).
    const seen = new Set();
    const latestPerCase = [];
    for (const s of stages) {
      if (seen.has(s.caseId)) continue;
      seen.add(s.caseId);
      latestPerCase.push(s);
    }

    const cases = await prisma.case.findMany({
      // DELIVERED is deliberately NOT excluded. This is a rolling log of what
      // reached finishing, and with same-day turnaround most cases were
      // delivered before reception ever opened the list - excluding them hid
      // the majority of the feed (58 of 88 cases over one 3-day window).
      // Cancelled cases are still dropped: nothing is pending on them.
      where: { id: { in: latestPerCase.map(s => s.caseId) }, status: { not: 'CANCELLED' } },
      include: {
        clinic: { select: { name: true, zone: { select: { id: true, name: true } } } },
        payment: { select: { amount: true, status: true } },
        // Remake/redo lineage — so this list's "Print Label" button can also
        // show the previous scan number on the printed slip (printLabel.js).
        originalCase: { select: { caseNumber: true } },
      },
    });
    const caseMap = new Map(cases.map(c => [c.id, c]));

    const result = latestPerCase
      .filter(s => caseMap.has(s.caseId))
      .map(s => ({
        ...caseMap.get(s.caseId),
        finishingStage:     s.stageName,
        finishingScannedAt: s.scannedAt,
        finishingScannedBy: s.scannedBy,
      }))
      // Cases still in progress first, already-delivered ones below - the
      // list stays complete without delivered cases pushing the ones that
      // still need attention out of view.
      .sort((a, b) => {
        const aDone = a.status === 'DELIVERED', bDone = b.status === 'DELIVERED';
        if (aDone !== bDone) return aDone ? 1 : -1;
        return new Date(b.finishingScannedAt) - new Date(a.finishingScannedAt);
      });

    await appCache.set(cacheKey, result, 20);
    res.json(result);
  } catch (err) {
    console.error('[cases finishing-log]', err);
    res.status(500).json({ error: 'Could not fetch finishing log.' });
  }
});

// ── GET /api/cases/:id ───────────────────────────────────
// Declared before GET /:id, which would otherwise match "trash" as a
// case id and return 404 instead of the archive list.
// ── GET /api/cases/trash ────────────────────────────────────
router.get('/trash', protect, restrict('ADMIN'), async (req, res) => {
  try {
    const { search } = req.query;
    const where = search
      ? {
          OR: [
            { caseNumber: { contains: search, mode: 'insensitive' } },
            { patientName: { contains: search, mode: 'insensitive' } },
            { clinicName: { contains: search, mode: 'insensitive' } },
          ],
        }
      : {};
    const rows = await prisma.deletedCase.findMany({
      where, orderBy: { deletedAt: 'desc' }, take: 200,
      select: {
        id: true, caseNumber: true, patientName: true, clinicName: true, workType: true,
        status: true, totalAmount: true, deletedAt: true, deletedByName: true, pointsClawedBack: true,
      },
    });
    res.json(rows);
  } catch (err) {
    console.error('[cases trash]', err);
    res.status(500).json({ error: 'Could not load the trash.' });
  }
});

router.get('/:id', protect, async (req, res) => {
  try {
    // Stage `notes` are internal LMS-staff comments, and `scannedBy` names
    // the specific employee who scanned each stage — neither should reach
    // the clinic portal (clinics only need to see status progression, not
    // internal staff attribution). The cache entry is shared across all
    // roles (it's the same underlying case), so strip these on the way out
    // rather than fragmenting the cache per-role.
    const forClinic = (data) => {
      if (req.user.role !== 'CLINIC' || !data) return data;
      return { ...data, stages: data.stages?.map(({ notes, scannedBy, ...s }) => s) };
    };

    const cacheKey = `case:${req.params.id}`;
    const cached = await appCache.get(cacheKey);
    if (cached) {
      if (req.user.role === 'CLINIC' && cached.clinicId !== req.user.id) {
        return res.status(403).json({ error: 'Access denied.' });
      }
      return res.json(forClinic(cached));
    }

    const caseData = await prisma.case.findUnique({
      where: { id: req.params.id },
      include: {
        clinic: { include: { zone: true } },
        stages: { orderBy: { scannedAt: 'asc' } },
        payment: true,
        deliveryLogs: { include: { deliveredBy: { select: { name: true } } } },
        // Remake/redo lineage — the case this one branched from, and any
        // later cases that branched from this one.
        originalCase: { select: { id: true, caseNumber: true, patientName: true, workType: true } },
        remakes: { select: { id: true, caseNumber: true, patientName: true, status: true, createdAt: true } },
      }
    });

    if (!caseData) return res.status(404).json({ error: 'Case not found.' });
    if (req.user.role === 'CLINIC' && caseData.clinicId !== req.user.id) {
      return res.status(403).json({ error: 'Access denied.' });
    }

    await appCache.set(cacheKey, caseData);
    res.json(forClinic(caseData));
  } catch (err) {
    res.status(500).json({ error: 'Could not fetch case.' });
  }
});

// ── POST /api/cases ──────────────────────────────────────
router.post('/', protect, async (req, res) => {
  try {
    const clinicId = req.user.role === 'CLINIC' ? req.user.id : req.body.clinicId;
    const updatedCase = await createSingleCase(prisma, { ...withoutClinicOnlyFields(req.user, req.body), clinicId }, req.user);

    // Award reward points if submitted by a clinic
    if (req.user.role === 'CLINIC') {
      holdCasePoints(req.user.id, updatedCase.id, updatedCase.caseNumber).catch(() => {});
    }

    await invalidate('cases:*', 'payments:*', 'dashboard:summary', 'dashboard:cases-by-status', 'dashboard:analytics:*', 'dispatch:queue', 'dispatch:milling', 'dispatch:stations');

    const io = req.app.get('io');
    io.to('lab_staff').emit('new_case', {
      caseId: updatedCase.id,
      caseNumber: updatedCase.caseNumber,
      patientName: updatedCase.patientName,
      clinicName: updatedCase.clinic.name,
      workType: updatedCase.workType
    });

    res.status(201).json(updatedCase);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[POST /cases]', err);
    res.status(500).json({ error: err.message || 'Could not create case.' });
  }
});

// ── POST /api/cases/bulk ──────────────────────────────────
// Multiple work-type items for the same patient visit in one submission
// (e.g. 2 Zirconia crowns for 2 teeth + a separate PFM crown) — each item
// becomes its own independently-tracked Case (own case number/QR/CaseStage/
// Payment, moves through the department pipeline on its own), lightly
// linked via a shared orderGroupId. Single-item submissions keep using
// POST / above — this route requires at least 2 items.
router.post('/bulk', protect, async (req, res) => {
  try {
    const { items, ...shared } = req.body;
    if (!Array.isArray(items) || items.length < 2) {
      return res.status(400).json({ error: 'items must be an array of at least 2 work-type entries.' });
    }

    const clinicId = req.user.role === 'CLINIC' ? req.user.id : shared.clinicId;
    const orderGroupId = crypto.randomUUID();

    const cases = await prisma.$transaction(async (tx) => {
      const created = [];
      for (const [i, item] of items.entries()) {
        // The 3D scan fee note rides on the first item only, so accepting a
        // sibling case never charges the fee a second time.
        const notes = i === 0 ? shared.notes : withoutScanFee(shared.notes);
        created.push(await createSingleCase(tx, withoutClinicOnlyFields(req.user, { ...shared, notes, ...item, clinicId, orderGroupId }), req.user));
      }
      return created;
    });

    // Reward points + socket emits happen after the transaction commits —
    // same as the single-case path, so a slow non-DB call never holds a DB lock.
    if (req.user.role === 'CLINIC') {
      for (const c of cases) holdCasePoints(req.user.id, c.id, c.caseNumber).catch(() => {});
    }

    await invalidate('cases:*', 'payments:*', 'dashboard:summary', 'dashboard:cases-by-status', 'dashboard:analytics:*', 'dispatch:queue', 'dispatch:milling', 'dispatch:stations');

    const io = req.app.get('io');
    for (const c of cases) {
      io.to('lab_staff').emit('new_case', {
        caseId: c.id,
        caseNumber: c.caseNumber,
        patientName: c.patientName,
        clinicName: c.clinic.name,
        workType: c.workType
      });
    }

    res.status(201).json({ cases });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[POST /cases/bulk]', err);
    res.status(500).json({ error: err.message || 'Could not create cases.' });
  }
});

// ── POST /api/cases/:id/accept ───────────────────────────
// Receptionist formally accepts a case: fills in details + generates scan number + QR
router.post('/:id/accept', protect, restrict('ADMIN', 'RECEPTIONIST'), async (req, res) => {
  try {
    const {
      shade, patientName, doctorName, doctorPhone, workType, units, toothNumbers, notes,
      patientAge, patientGender, deliveryType, totalAmount, dueDate,
      remake, redo, isRedo, remakeReason, originalCaseId,
      discountType, discountValue,
      // Extra work-type items for a multi-item order the receptionist is
      // splitting out while accepting — each becomes its own new,
      // fully-accepted Case (own scan number, QR, stage, payment row) via
      // the same createSingleCase() helper /cases/bulk uses, sharing an
      // orderGroupId with the case being accepted here. Shape matches
      // NewCase.jsx's buildItemPayload: { workType, shade, toothNumbers,
      // units, totalAmount, dueDate, remake, remakeReason, originalCaseId,
      // discountType, discountValue }.
      additionalItems,
    } = req.body;

    if (discountType && !['AMOUNT', 'PERCENT'].includes(discountType)) {
      return res.status(400).json({ error: 'discountType must be AMOUNT or PERCENT.' });
    }
    if (discountType && (discountValue == null || isNaN(parseFloat(discountValue)) || parseFloat(discountValue) < 0)) {
      return res.status(400).json({ error: 'discountValue must be a non-negative number when a discount type is set.' });
    }
    if (discountType === 'PERCENT' && parseFloat(discountValue) > 100) {
      return res.status(400).json({ error: 'A percentage discount cannot exceed 100.' });
    }

    const existing = await prisma.case.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Case not found.' });
    // Accepting resets a case to the start of production, so it is only valid before the lab has it.
    if (!['PENDING_PICKUP', 'PICKUP_ASSIGNED', 'UNDER_REVIEW', 'REJECTED'].includes(existing.status)) {
      return res.status(409).json({ error: `This case is already ${existing.status.replace(/_/g, ' ').toLowerCase()} and cannot be accepted again.` });
    }

    const extraItems = Array.isArray(additionalItems) ? additionalItems.filter(it => it && it.workType) : [];
    for (const it of extraItems) {
      if (it.discountType && !['AMOUNT', 'PERCENT'].includes(it.discountType)) {
        return res.status(400).json({ error: 'discountType must be AMOUNT or PERCENT.' });
      }
    }
    // Splitting into multiple work-type items links them all under one
    // orderGroupId — reuse the case's existing group if it's already part
    // of one (e.g. re-accepting), otherwise mint a new one only when
    // there's actually more than one item to group.
    const orderGroupId = extraItems.length > 0 ? (existing.orderGroupId || crypto.randomUUID()) : existing.orderGroupId;

    // Remake/redo lineage — this case keeps getting its own new scan number
    // (assigned below, same as any other case); originalCaseId just links it
    // back to the case it's a remake/redo of, like a branch pointing at its
    // parent. Validate the reference so a typo/stale ID doesn't silently 404
    // later when someone tries to follow the link.
    //
    // The price itself is decided later by the Operation Manager's review
    // (GET /cases/review/queue, PATCH /:id/review-decide) — accepting a
    // remake/redo case always forces totalAmount to 0 and an original case
    // link is required, since the eventual 50%-of-original Redo calculation
    // depends on it.
    const isRemake = remake === true || remake === 'true';
    let originalCase = null;
    if (originalCaseId) {
      if (originalCaseId === req.params.id) {
        return res.status(400).json({ error: 'A case cannot reference itself as the original case.' });
      }
      originalCase = await prisma.case.findUnique({ where: { id: originalCaseId }, select: { id: true, caseNumber: true } });
      if (!originalCase) return res.status(400).json({ error: 'Referenced original case not found.' });
    }
    if (isRemake && !originalCase) {
      return res.status(400).json({ error: 'Select the original case this is a remake/redo of.' });
    }

    // Generate scan/case number only if not already assigned
    let caseNumber = existing.caseNumber;
    if (!caseNumber) {
      caseNumber = await generateCaseNumber(prisma);
    }

    const resolvedUnits = units != null
      ? parseInt(units)
      : toothNumbers
        ? toothNumbers.split(',').map(t => t.trim()).filter(Boolean).length
        : existing.units;

    const updatedData = {
      status: 'CASE_ACCEPTED',
      caseNumber,
      ...(shade        ? { shade }                        : {}),
      ...(patientName  ? { patientName: patientName.trim() } : {}),
      ...(doctorName   ? { doctorName }                   : {}),
      ...(doctorPhone  ? { doctorPhone }                  : {}),
      ...(workType     ? { workType }                     : {}),
      ...(resolvedUnits ? { units: resolvedUnits }        : {}),
      ...(toothNumbers  ? { toothNumbers }                : {}),
      ...(notes        ? { notes }                        : {}),
      ...(patientAge    ? { patientAge: parseInt(patientAge) }     : {}),
      ...(patientGender ? { patientGender }                        : {}),
      ...(deliveryType  != null                  ? { deliveryType }                              : {}),
      ...(dueDate       != null && dueDate !== ''     ? { dueDate: new Date(dueDate) }           : {}),
      ...(remake != null ? { remake: Boolean(remake) } : {}),
      ...(isRedo != null ? { isRedo: Boolean(isRedo) } : {}),
      ...(remake ? { remakeReason: remakeReason?.trim() || null } : {}),
      ...(originalCase ? { originalCaseId: originalCase.id } : {}),
      ...(isRemake
        // Server-enforced, not just client-side — regardless of whatever
        // totalAmount/redo the client sent, a remake/redo case is always
        // Br 0 and unreviewed until the Operation Manager decides. A
        // discount, though, is independent of that decision — it's held
        // here and applied on top of the eventual 50% Redo charge (moot
        // for a free Remake); see PATCH /:id/review-decide.
        ? { redo: false, totalAmount: 0, remakeStatus: 'PENDING_REVIEW' }
        : { ...(totalAmount != null && totalAmount !== '' ? { totalAmount: parseFloat(totalAmount) } : {}), ...(redo != null ? { redo: Boolean(redo) } : {}) }),
      // Locked at acceptance time — for a normal case, totalAmount above is
      // already the final, post-discount figure (computed client-side); for
      // a remake/redo case it's the discount that'll apply on top of the
      // Operation Manager's eventual Redo charge instead. Either way these
      // two fields are the audit trail, not a second source of truth.
      discountType: discountType || null,
      discountValue: discountType ? parseFloat(discountValue) : null,
      orderGroupId: orderGroupId || null,
    };

    // The delivery clock starts when the lab accepts the case, not when the order was placed — an app or phone
    // order can sit uncollected for days, and counting from then made cases look late before the lab had them.
    // A due date the receptionist picked on the form still wins.
    if (updatedData.dueDate === undefined) {
      const isExp = (updatedData.deliveryType ?? existing.deliveryType) === 'EXPRESS';
      const days = await getDueDays(prisma, updatedData.workType ?? existing.workType, isExp);
      const due = new Date();
      due.setDate(due.getDate() + days);
      updatedData.dueDate = due;
    }

    // A clinic submission has no price (clinics can't set one), so if the form sent no total, price it from the
    // lab's price list here rather than leaving the case unpriced. An amount the receptionist typed always wins.
    if (!isRemake && updatedData.totalAmount === undefined && existing.totalAmount == null) {
      const priceRow = await prisma.workTypePrice.findUnique({ where: { workType: updatedData.workType ?? existing.workType } });
      if (priceRow) {
        const useExpress = (updatedData.deliveryType ?? existing.deliveryType) === 'EXPRESS' && priceRow.expressPrice != null;
        const unitPrice = useExpress ? priceRow.expressPrice : priceRow.price;
        const count = priceRow.isFlatRate ? 1 : Math.max(1, updatedData.units ?? existing.units ?? 1);
        // Plus the 3D file intake fee the clinic's order recorded in its notes.
        let amount = unitPrice * count + scanFeeFromNotes(updatedData.notes ?? existing.notes);
        if (updatedData.discountType) {
          const dv = parseFloat(updatedData.discountValue) || 0;
          amount = Math.max(0, updatedData.discountType === 'PERCENT' ? amount * (1 - dv / 100) : amount - dv);
        }
        updatedData.totalAmount = amount;
      }
    }

    // Split-off items should carry the patient/doctor details as they're
    // actually being saved on THIS accept (updatedData), not the stale
    // pre-accept row — e.g. a doctor name corrected while accepting must
    // flow through to every sibling case too, not just the primary one.
    const effectiveShared = {
      patientName: updatedData.patientName ?? existing.patientName,
      doctorName: updatedData.doctorName ?? existing.doctorName,
      doctorPhone: updatedData.doctorPhone ?? existing.doctorPhone,
      patientGender: updatedData.patientGender ?? existing.patientGender,
      deliveryType: updatedData.deliveryType ?? existing.deliveryType,
      notes: updatedData.notes ?? existing.notes,
    };

    // Generate QR if not already present
    if (!existing.qrCodeUrl) {
      const qrData   = `${process.env.APP_URL}/api/scan/${existing.id}`;
      const qrCodeUrl = await QRCode.toDataURL(qrData, { width: 300, margin: 2, color: { dark: '#1A56A0', light: '#FFFFFF' } });
      updatedData.qrCodeUrl  = qrCodeUrl;
      updatedData.qrCodeData = qrData;
    }

    const lineageFlags = [
      isRemake ? `Remake/Redo${remakeReason?.trim() ? ' — ' + remakeReason.trim() : ''} (pending Operation Manager review)` : null,
      isRedo ? 'Redo/Replacement (50%)' : null,
    ].filter(Boolean);
    const lineageNote = originalCase
      ? ` — ${lineageFlags.length ? lineageFlags.join(', ') : 'linked'} of case ${originalCase.caseNumber || originalCase.id}`
      : '';

    // Accepting the primary case + splitting off any extra work-type items
    // as sibling cases (sharing orderGroupId) is one atomic action — either
    // all of it lands or none of it does. Wrapped in a transaction only
    // when there's actually a split to do, so the common single-item path
    // is unchanged from before.
    const doAccept = async (db) => {
      const acceptedCase = await db.case.update({
        where: { id: req.params.id },
        data: updatedData,
        include: { clinic: { select: { name: true } } },
      });

      await db.caseStage.create({
        data: {
          caseId: req.params.id,
          stageName: 'CASE_ACCEPTED',
          scannedBy: req.user.name,
          notes: (notes || 'Case accepted by receptionist') + lineageNote,
        },
      });

      const additionalCases = [];
      for (const item of extraItems) {
        additionalCases.push(await createSingleCase(db, {
          patientAge: existing.patientAge,
          ...effectiveShared,
          ...item,
          clinicId: existing.clinicId,
          dropOffAtLab: true,
          orderGroupId,
        }, req.user));
      }

      return { acceptedCase, additionalCases };
    };

    const { acceptedCase: accepted, additionalCases } = extraItems.length > 0
      ? await prisma.$transaction((tx) => doAccept(tx))
      : await doAccept(prisma);

    await invalidate(
      `case:${req.params.id}`, 'cases:*', 'payments:*', 'dashboard:summary', 'dispatch:queue', 'dispatch:milling',
      ...(additionalCases.length ? ['dashboard:cases-by-status', 'dashboard:analytics:*', 'dispatch:stations'] : [])
    );

    await releaseCasePoints(req.params.id).catch(() => {}); // a clinic's submission earns its points now that the lab accepted it

    const io = req.app.get('io');
    await recordEvent({ type: 'CASE_ACCEPTED', caseId: accepted.id, caseNumber: accepted.caseNumber, stage: 'CASE_ACCEPTED', actorUserId: req.user.id, actorName: req.user.name });
    io.to('lab_staff').emit('case_updated', { caseId: accepted.id, caseNumber: accepted.caseNumber, status: 'CASE_ACCEPTED' });
    io.to(`clinic_${accepted.clinicId}`).emit('case_updated', { caseId: accepted.id, caseNumber: accepted.caseNumber, status: 'CASE_ACCEPTED' });
    for (const c of additionalCases) {
      io.to('lab_staff').emit('new_case', {
        caseId: c.id,
        caseNumber: c.caseNumber,
        patientName: c.patientName,
        clinicName: c.clinic.name,
        workType: c.workType,
      });
    }

    res.json(additionalCases.length ? { ...accepted, additionalCases } : accepted);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[POST /cases/:id/accept]', err);
    res.status(500).json({ error: 'Could not accept case.' });
  }
});

// ── DELETE /api/cases/:id ────────────────────────────────
// ADMIN can delete any case. DISPATCH can only delete orders that haven't
// been accepted yet (no caseNumber, still PENDING_PICKUP/PICKUP_ASSIGNED/
// CANCELLED) — e.g. an order the clinic cancelled before it was ever picked
// up, so it doesn't pile up as a dead row after cancel-pickup already
// removed it from the active pipeline.
// ── Trash (deleted-case archive) ────────────────────────────
// Deleting a case archives a full snapshot in `deleted_cases` and removes
// the live rows. See the DeletedCase model for why an archive is used
// rather than a deletedAt flag. These routes are declared before /:id so
// "trash" is never captured as a case id.

// Everything that gets rebuilt on restore. Keep this list in step with the
// cascade in DELETE /:id - anything deleted there but not snapshotted here
// is silently unrecoverable.
async function snapshotCase(caseId) {
  const [kase, stages, comments, deliveryLogs, payment, sheetRows, rewardTxns] = await Promise.all([
    prisma.case.findUnique({ where: { id: caseId }, include: { clinic: { select: { name: true } } } }),
    prisma.caseStage.findMany({ where: { caseId } }),
    prisma.caseComment.findMany({ where: { caseId } }),
    prisma.deliveryLog.findMany({ where: { caseId } }),
    prisma.payment.findFirst({ where: { caseId }, include: { receipts: true } }),
    prisma.sheetSyncRow.findMany({ where: { caseId } }),
    prisma.rewardTransaction.findMany({ where: { caseId, type: 'EARN' } }),
  ]);
  if (!kase) return null;
  const { clinic, ...caseRow } = kase;
  return {
    kase: caseRow,
    clinicName: clinic?.name || null,
    stages, comments, deliveryLogs,
    payment: payment || null,
    sheetRows,
    pointsClawedBack: rewardTxns.reduce((s, t) => s + (t.points || 0), 0),
  };
}

// ── POST /api/cases/trash/:id/restore ───────────────────────
router.post('/trash/:id/restore', protect, restrict('ADMIN'), async (req, res) => {
  try {
    const archived = await prisma.deletedCase.findUnique({ where: { id: req.params.id } });
    if (!archived) return res.status(404).json({ error: 'Not found in trash.' });

    const snap = archived.snapshot || {};
    const kase = snap.kase;
    if (!kase) return res.status(422).json({ error: 'This archived case has no usable snapshot and cannot be restored.' });

    // The original id is reused, so a case restored twice would collide.
    const live = await prisma.case.findUnique({ where: { id: archived.id }, select: { id: true } });
    if (live) {
      await prisma.deletedCase.delete({ where: { id: archived.id } });
      return res.status(409).json({ error: 'That case already exists again — removing the stale trash entry.' });
    }

    // The case number is never released back to the sequence while a case
    // sits in trash (see DELETE /:id), so this should be free. Check anyway:
    // a manual edit elsewhere could have taken it, and restoring onto a
    // duplicate number would be worse than refusing.
    if (kase.caseNumber) {
      const clash = await prisma.case.findFirst({ where: { caseNumber: kase.caseNumber }, select: { id: true } });
      if (clash) {
        return res.status(409).json({ error: `Case number ${kase.caseNumber} is now used by another case. Restore aborted.` });
      }
    }

    await prisma.$transaction(async (tx) => {
      await tx.case.create({ data: kase });
      if (snap.stages?.length) await tx.caseStage.createMany({ data: snap.stages });
      if (snap.comments?.length) await tx.caseComment.createMany({ data: snap.comments });
      if (snap.deliveryLogs?.length) await tx.deliveryLog.createMany({ data: snap.deliveryLogs });
      if (snap.payment) {
        // receipts are part of the payment's history; restore them with it
        // (they cascade-delete with the payment, so they must be re-created)
        const { receipts, ...paymentRow } = snap.payment;
        await tx.payment.create({ data: paymentRow });
        if (receipts?.length) await tx.paymentReceipt.createMany({ data: receipts });
      }
      if (snap.sheetRows?.length) await tx.sheetSyncRow.createMany({ data: snap.sheetRows });
      await tx.deletedCase.delete({ where: { id: archived.id } });
    // Rebuilds a case from up to seven tables one statement at a time over a
    // remote database. Prisma's default interactive-transaction timeout is 5s,
    // which a slow round-trip can exceed part-way - the restore then aborts
    // with "Transaction not found". 30s, same as the bulk collect.
    }, { timeout: 30_000 });

    await invalidate(`case:${archived.id}`, 'cases:*', 'payments:*', 'dashboard:summary', 'dashboard:cases-by-status', 'dashboard:analytics:*');

    res.json({
      success: true,
      caseNumber: kase.caseNumber,
      // Reward points are NOT re-awarded automatically: they were reversed
      // when the case was deleted, and silently re-crediting them on
      // restore could double-count if the clinic's balance was adjusted in
      // the meantime. Surfaced so an admin can decide.
      pointsNotRestored: archived.pointsClawedBack || 0,
      message: `Case ${kase.caseNumber || archived.id} restored.`,
    });
  } catch (err) {
    console.error('[cases trash restore]', err);
    // A clinic or user referenced by the snapshot may have been deleted
    // while the case sat in trash, which surfaces as a foreign-key error.
    if (err.code === 'P2003') {
      return res.status(409).json({ error: 'Restore failed: something this case referenced (clinic or user) no longer exists.' });
    }
    res.status(500).json({ error: 'Could not restore the case.' });
  }
});

// ── DELETE /api/cases/trash/:id ─────────────────────────────
// Permanent. Nothing recovers a case after this.
router.delete('/trash/:id', protect, restrict('ADMIN'), async (req, res) => {
  try {
    const archived = await prisma.deletedCase.findUnique({ where: { id: req.params.id }, select: { caseNumber: true } });
    if (!archived) return res.status(404).json({ error: 'Not found in trash.' });
    await prisma.deletedCase.delete({ where: { id: req.params.id } });
    res.json({ success: true, message: `Case ${archived.caseNumber || req.params.id} permanently deleted.` });
  } catch (err) {
    console.error('[cases trash purge]', err);
    res.status(500).json({ error: 'Could not permanently delete.' });
  }
});

router.delete('/:id', protect, restrict('ADMIN', 'DISPATCH'), async (req, res) => {
  try {
    const existing = await prisma.case.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Case not found.' });

    if (req.user.role === 'DISPATCH' &&
        (existing.caseNumber || !['PENDING_PICKUP', 'PICKUP_ASSIGNED', 'CANCELLED'].includes(existing.status))) {
      return res.status(403).json({ error: 'Dispatch can only delete orders that have not been accepted yet.' });
    }

    // A case that never got picked up shouldn't leave the clinic holding
    // reward points for an order that never actually happened.
    await clawBackCasePoints(prisma, existing.id, existing.clinicId);

    // Snapshot everything BEFORE the cascade below destroys it - this is
    // what makes the delete reversible from Admin > Trash.
    const snap = await snapshotCase(req.params.id);

    // The archive write and the cascade delete MUST be one transaction.
    // Archiving after the delete (an earlier version of this) meant any
    // failure writing the archive - a foreign key, a disconnect - left the
    // case already destroyed with nothing to restore from. Atomic here, so
    // either the case is recoverable or it is untouched.
    const deletedById = req.user?.id
      ? (await prisma.user.findUnique({ where: { id: req.user.id }, select: { id: true } }))?.id || null
      : null;

    await prisma.$transaction([
      ...(snap ? [prisma.deletedCase.create({
        data: {
          id: existing.id,
          caseNumber: existing.caseNumber,
          patientName: existing.patientName,
          clinicName: snap.clinicName,
          workType: existing.workType,
          status: existing.status,
          totalAmount: existing.totalAmount,
          snapshot: snap,
          deletedById,
          deletedByName: req.user?.name || null,
          pointsClawedBack: snap.pointsClawedBack || 0,
        },
      })] : []),
      // Cascade delete in dependency order
      prisma.caseStage.deleteMany({ where: { caseId: req.params.id } }),
      prisma.caseComment.deleteMany({ where: { caseId: req.params.id } }),
      prisma.deliveryLog.deleteMany({ where: { caseId: req.params.id } }),
      prisma.notification.deleteMany({ where: { caseId: req.params.id } }),
      prisma.payment.deleteMany({ where: { caseId: req.params.id } }),
      prisma.sheetSyncRow.deleteMany({ where: { caseId: req.params.id } }),
      prisma.case.delete({ where: { id: req.params.id } }),
    ]);

    // Reclaim the scan number if it was the most recently issued one, so a deleted
    // case doesn't leave a permanent gap — the next new case reuses it instead of
    // the sequence skipping ahead. Only safe when it's exactly the last number
    // issued (nothing has been generated after it).
    //
    // NOT done when the case was archived: the number stays reserved for as
    // long as the case is recoverable, because handing it to a new case
    // would make the restore collide on caseNumber. Purging from trash is
    // what finally releases it.
    const numMatch = !snap && existing.caseNumber && existing.caseNumber.match(/^YDL(\d+)$/);
    if (numMatch) {
      const deletedNum = BigInt(numMatch[1]);
      const [seqRow] = await prisma.$queryRawUnsafe(`SELECT last_value, is_called FROM case_number_seq`);
      if (seqRow.is_called && seqRow.last_value === deletedNum) {
        await prisma.$executeRawUnsafe(`SELECT setval('case_number_seq', ${(deletedNum - 1n).toString()}, true)`);
      }
    }

    await invalidate(`case:${req.params.id}`, 'cases:*', 'payments:*', 'dashboard:summary', 'dashboard:cases-by-status', 'dashboard:analytics:*');

    const io = req.app.get('io');
    io.to('lab_staff').emit('case_deleted', { caseId: req.params.id, caseNumber: existing.caseNumber });

    res.json({ success: true, message: `Case ${existing.caseNumber} moved to trash.`, recoverable: !!snap });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not delete case.' });
  }
});

// ── GET /api/cases/:id/comments ─────────────────────────
// Staff comment thread on a case (e.g. additional info needed from the dentist)
router.get('/:id/comments', protect, async (req, res) => {
  try {
    if (req.user.role === 'CLINIC') {
      const c = await prisma.case.findUnique({ where: { id: req.params.id }, select: { clinicId: true } });
      if (!c || c.clinicId !== req.user.id) return res.status(403).json({ error: 'Access denied.' });
    }
    const comments = await prisma.caseComment.findMany({
      where: { caseId: req.params.id },
      orderBy: { createdAt: 'asc' },
    });
    res.json(comments);
  } catch (err) {
    console.error('[GET comments]', err);
    res.status(500).json({ error: 'Could not load comments.' });
  }
});

// ── POST /api/cases/:id/comments ────────────────────────
router.post('/:id/comments', protect, restrict('ADMIN', 'RECEPTIONIST', 'FINANCE', 'DISPATCH'), async (req, res) => {
  try {
    const { body } = req.body;
    if (!body || !String(body).trim()) {
      return res.status(400).json({ error: 'Comment cannot be empty.' });
    }
    const comment = await prisma.caseComment.create({
      data: {
        caseId:     req.params.id,
        body:       String(body).trim(),
        authorName: req.user.name,
        authorRole: req.user.role,
      },
    });
    res.status(201).json(comment);
  } catch (err) {
    console.error('[POST comments]', err);
    res.status(500).json({ error: 'Could not add comment.' });
  }
});

// ── PATCH /api/cases/:id/delivery-date ──────────────────
router.patch('/:id/delivery-date', protect, restrict('ADMIN', 'RECEPTIONIST'), async (req, res) => {
  try {
    const { deliveryDate } = req.body;
    if (deliveryDate) {
      const existingCase = await prisma.case.findUnique({ where: { id: req.params.id }, select: { createdAt: true } });
      if (!existingCase) return res.status(404).json({ error: 'Case not found.' });
      const dateError = checkCaseDate('Delivery date', deliveryDate, { createdAt: existingCase.createdAt });
      if (dateError) return res.status(400).json({ error: dateError });
    }
    const updated = await prisma.case.update({
      where: { id: req.params.id },
      data: { deliveryDate: deliveryDate ? new Date(deliveryDate) : null },
    });
    await invalidate(`case:${req.params.id}`, 'cases:*', 'dashboard:analytics:*');
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: 'Could not update delivery date.' });
  }
});

// ── PATCH /api/cases/:id/units ────────────────────────────
// Reception (not just admin) can correct the unit count — the number of
// units actually going out sometimes changes right before/at delivery
// (e.g. a unit was dropped from the case, or the lab count differed from
// what was ordered), and that shouldn't require an admin to fix.
//
// Units and pricing are linked: for per-unit work types (isFlatRate=false
// on WorkTypePrice) the billed amount shifts by (newUnits - oldUnits) *
// unitPrice, where unitPrice honors the case's delivery type (express vs
// normal) and remake/redo status (free / 50%). This is a DELTA adjustment,
// not a from-scratch recompute, so anything else baked into totalAmount at
// creation (e.g. a digital-intake arch fee) is preserved untouched. Flat-rate
// work types (dentures, night guards, retainers, etc.) are priced per case
// regardless of unit count, so units change with no price impact.
//
// If payment has already been verified (money collected/confirmed), the
// amount is deliberately left alone — silently rewriting a verified payment
// would corrupt the financial record. The response flags this so the UI can
// tell the receptionist to loop in Finance/Admin for a manual adjustment.
// LAB_TECH included so Quality Control can correct what was actually
// produced — units, tooth numbers, shade — right before confirming the scan
// that sends a case on to dispatch. The frontend only surfaces this editing
// at the QC department's scan-confirmation step (see LabDashboard.jsx), but
// the permission itself isn't department-scoped (the schema has no per-field
// "which department may touch this" concept), so any lab tech account can
// call it — same trust level RECEPTIONIST already has here.
router.patch('/:id/units', protect, restrict('ADMIN', 'RECEPTIONIST', 'LAB_TECH'), async (req, res) => {
  try {
    const existing = await prisma.case.findUnique({ where: { id: req.params.id }, include: { payment: true } });
    if (!existing) return res.status(404).json({ error: 'Case not found.' });

    const units = parseInt(req.body.units, 10);
    if (!Number.isInteger(units) || units < 1) {
      return res.status(400).json({ error: 'Units must be a whole number of at least 1.' });
    }
    // Optional — only QC's confirm screen sends these today. Trimmed,
    // and `undefined` (not sent) is left alone rather than blanked to ''.
    const toothNumbers = typeof req.body.toothNumbers === 'string' ? req.body.toothNumbers.trim() : undefined;
    const shade = typeof req.body.shade === 'string' ? req.body.shade.trim() : undefined;

    const oldUnits = existing.units ?? 0;
    const unitsChanged = units !== oldUnits;
    const toothChanged = toothNumbers !== undefined && toothNumbers !== (existing.toothNumbers || '');
    const shadeChanged = shade !== undefined && shade !== (existing.shade || '');

    let priceAdjustment = { changed: false, reason: 'unchanged', oldAmount: existing.totalAmount ?? null, newAmount: existing.totalAmount ?? null };
    const caseData = { units };
    if (toothChanged) caseData.toothNumbers = toothNumbers || null;
    if (shadeChanged) caseData.shade = shade || null;

    if (unitsChanged) {
      if (existing.payment?.status === 'VERIFIED' || (existing.payment?.amountReceived || 0) > 0) {
        priceAdjustment = { changed: false, reason: 'payment_verified', oldAmount: existing.totalAmount ?? null, newAmount: existing.totalAmount ?? null };
      } else {
        const priceRow = await prisma.workTypePrice.findUnique({ where: { workType: existing.workType } });
        if (!priceRow || priceRow.isFlatRate) {
          priceAdjustment = { changed: false, reason: priceRow ? 'flat_rate' : 'no_price_row', oldAmount: existing.totalAmount ?? null, newAmount: existing.totalAmount ?? null };
        } else {
          const useExpress = existing.deliveryType === 'EXPRESS' && priceRow.expressPrice != null;
          const unitPrice = useExpress ? priceRow.expressPrice : priceRow.price;
          const multiplier = existing.remake ? 0 : (existing.redo || existing.isRedo) ? 0.5 : 1;
          const delta = unitPrice * multiplier * (units - oldUnits);

          if (delta !== 0) {
            const oldAmount = existing.totalAmount ?? 0;
            const newAmount = Math.max(0, oldAmount + delta);
            caseData.totalAmount = newAmount;
            priceAdjustment = { changed: true, reason: 'adjusted', oldAmount, newAmount };
          }
        }
      }
    }

    const updated = await prisma.$transaction(async (tx) => {
      const c = await tx.case.update({ where: { id: req.params.id }, data: caseData, include: { payment: true } });
      if (priceAdjustment.changed && existing.payment) {
        await tx.payment.update({ where: { caseId: req.params.id }, data: { amount: priceAdjustment.newAmount } });
        c.payment.amount = priceAdjustment.newAmount;
      }
      return c;
    });

    if (unitsChanged || toothChanged || shadeChanged) {
      const priceNote = !unitsChanged ? '' : priceAdjustment.changed
        ? ` — billed amount adjusted from Br ${priceAdjustment.oldAmount?.toLocaleString('en-US')} to Br ${priceAdjustment.newAmount.toLocaleString('en-US')}`
        : priceAdjustment.reason === 'payment_verified'
          ? ' — amount left unchanged (money already received on this case)'
          : '';
      const changes = [
        unitsChanged && `units ${existing.units ?? '—'} → ${units}`,
        toothChanged && `tooth numbers "${existing.toothNumbers || '—'}" → "${toothNumbers || '—'}"`,
        shadeChanged && `shade "${existing.shade || '—'}" → "${shade || '—'}"`,
      ].filter(Boolean).join(', ');
      await prisma.caseStage.create({
        data: {
          caseId: req.params.id,
          stageName: existing.status,
          scannedBy: req.user.name,
          notes: `Corrected by ${req.user.name}: ${changes}${priceNote}`,
        }
      });
    }

    // case:lab:* too — QC reads this same case through GET /lab/case/:id
    // (the scan-confirm screen), which caches separately under that key.
    await invalidate(`case:${req.params.id}`, `case:lab:${req.params.id}`, 'cases:*', 'payments:*', 'dashboard:summary', 'dashboard:analytics:*');

    const io = req.app.get('io');
    io.to(`clinic_${updated.clinicId}`).emit('case_updated', { caseId: updated.id, caseNumber: updated.caseNumber, status: updated.status });

    res.json({ ...updated, priceAdjustment });
  } catch (err) {
    console.error('[PATCH /cases/:id/units]', err);
    res.status(500).json({ error: 'Could not update units.' });
  }
});

// ── PATCH /api/cases/:id/remake ──────────────────────────
// Mark an EXISTING case as remake/redo (or clear it) — reception, not just
// admin. caseNumber is never reassigned, so the case keeps the exact scan
// number it already has. Flipping remake on fresh (the case wasn't already
// mid-review or decided) re-enters it into the same PENDING_REVIEW workflow
// as accept/create — totalAmount forced to 0 until the Operation Manager
// decides at PATCH /:id/review-decide — so this manual correction path can't
// be used to bypass that review.
router.patch('/:id/remake', protect, restrict('ADMIN', 'RECEPTIONIST'), async (req, res) => {
  try {
    const existing = await prisma.case.findUnique({ where: { id: req.params.id }, include: { payment: true } });
    if (!existing) return res.status(404).json({ error: 'Case not found.' });

    const { remake, remakeReason, redo, isRedo, originalCaseId } = req.body;
    const isRemake = Boolean(remake);

    let originalCase = null;
    const resolvedOriginalCaseId = originalCaseId || existing.originalCaseId;
    if (isRemake) {
      if (!resolvedOriginalCaseId) {
        return res.status(400).json({ error: 'Select the original case this is a remake/redo of.' });
      }
      if (resolvedOriginalCaseId === req.params.id) {
        return res.status(400).json({ error: 'A case cannot reference itself as the original case.' });
      }
      originalCase = await prisma.case.findUnique({ where: { id: resolvedOriginalCaseId }, select: { id: true } });
      if (!originalCase) return res.status(400).json({ error: 'Referenced original case not found.' });
    }

    const enteringWorkflow = isRemake && existing.remakeStatus == null;

    const data = {
      remake:       isRemake,
      remakeReason: isRemake ? (remakeReason?.trim() || null) : null,
      redo:         isRemake ? Boolean(redo) : false,
      isRedo:       Boolean(isRedo),
      remakeStatus: isRemake ? (enteringWorkflow ? 'PENDING_REVIEW' : existing.remakeStatus) : null,
      ...(originalCase ? { originalCaseId: originalCase.id } : {}),
      ...(enteringWorkflow ? { totalAmount: 0, discountType: null, discountValue: null } : {}),
    };

    const updated = await prisma.$transaction(async (tx) => {
      const c = await tx.case.update({ where: { id: req.params.id }, data });
      if (enteringWorkflow && existing.payment) {
        await tx.payment.update({ where: { caseId: req.params.id }, data: { amount: 0 } });
      }
      return c;
    });

    const flags = [
      data.remake ? `Remake/Redo${data.remakeReason ? ' — ' + data.remakeReason : ''}${enteringWorkflow ? ' (pending Operation Manager review)' : ''}` : null,
      data.isRedo ? 'Redo/Replacement (50%)' : null,
    ].filter(Boolean);
    await prisma.caseStage.create({
      data: {
        caseId: req.params.id,
        stageName: existing.status,
        scannedBy: req.user.name,
        notes: flags.length ? `Marked as ${flags.join(', ')} by ${req.user.name}` : `Remake/Redo flags cleared by ${req.user.name}`,
      }
    });

    await invalidate(`case:${req.params.id}`, 'cases:*', 'payments:*', 'dashboard:summary', 'dashboard:analytics:*');
    res.json(updated);
  } catch (err) {
    console.error('[PATCH /cases/:id/remake]', err);
    res.status(500).json({ error: 'Could not update remake/redo status.' });
  }
});

// Reviewing cases isn't tied to holding the LEADER role, though — the
// account that plays "Operation Manager" today stays logged in as LAB_TECH
// (same situation attendance.js's leave approval already handles) — so
// this is open to any authenticated user who's either LEADER/ADMIN or
// designated as at least one EmployeeProfile's manager.
const CASE_REVIEW_BROAD_ROLES = ['LEADER', 'ADMIN'];
async function canReviewCases(user) {
  if (CASE_REVIEW_BROAD_ROLES.includes(user.role)) return true;
  const managesSomeone = await prisma.employeeProfile.findFirst({ where: { managerId: user.id }, select: { id: true } });
  return !!managesSomeone;
}

// ── GET /api/cases/review/queue ──────────────────────────
// Every case still awaiting the Operation Manager's remake/redo decision —
// lab-wide, not scoped per-manager (unlike leave requests) since there's no
// "which Operation Manager owns which case" concept, just one queue any
// manager account can act on.
router.get('/review/queue', protect, async (req, res) => {
  try {
    if (!(await canReviewCases(req.user))) {
      return res.status(403).json({ error: 'Not authorized to review cases.' });
    }
    const cases = await prisma.case.findMany({
      where: { remakeStatus: 'PENDING_REVIEW' },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true, caseNumber: true, patientName: true, workType: true,
        remakeReason: true, createdAt: true, discountType: true, discountValue: true,
        clinic: { select: { name: true } },
        originalCase: { select: { id: true, caseNumber: true, patientName: true, workType: true, totalAmount: true } },
      },
    });
    res.json(cases);
  } catch (err) {
    console.error('[GET /cases/review/queue]', err);
    res.status(500).json({ error: 'Could not load the review queue.' });
  }
});

// Applies a stored discount (AMOUNT off or PERCENT off) on top of a base
// figure, clamped at 0 — same order of operations used everywhere else a
// discount is applied (client-side accept/New Case math, mirrored here for
// the one server-side case: a Redo's 50% charge).
function applyDiscount(base, discountType, discountValue) {
  if (!discountType || discountValue == null) return base;
  const discounted = discountType === 'PERCENT' ? base * (1 - discountValue / 100) : base - discountValue;
  return Math.max(0, discounted);
}

// ── PATCH /api/cases/:id/review-decide ───────────────────
// Operation Manager's decision on a pending remake/redo case: REMAKE (free
// of charge — totalAmount stays 0, any discount is moot) or REDO (50% of
// the ORIGINAL case's totalAmount, with the receptionist's own discount —
// set independently at intake, unrelated to this decision — applied on top
// of that 50%). Payment.amount is explicitly re-synced here since nothing
// keeps it auto-synced with Case.totalAmount on most write paths.
router.patch('/:id/review-decide', protect, async (req, res) => {
  try {
    if (!(await canReviewCases(req.user))) {
      return res.status(403).json({ error: 'Not authorized to review cases.' });
    }
    const { decision } = req.body;
    if (!['REMAKE', 'REDO'].includes(decision)) {
      return res.status(400).json({ error: 'decision must be REMAKE or REDO.' });
    }

    const existing = await prisma.case.findUnique({
      where: { id: req.params.id },
      include: { payment: true, originalCase: { select: { id: true, caseNumber: true, totalAmount: true } } },
    });
    if (!existing) return res.status(404).json({ error: 'Case not found.' });
    if (existing.remakeStatus !== 'PENDING_REVIEW') {
      return res.status(400).json({ error: 'This case is not awaiting review.' });
    }
    if (!existing.originalCase) {
      return res.status(400).json({ error: 'This case has no linked original case — cannot calculate a Redo charge.' });
    }

    const isRedo = decision === 'REDO';
    const redoBase = (existing.originalCase.totalAmount || 0) * 0.5;
    const redoDiscounted = applyDiscount(redoBase, existing.discountType, existing.discountValue);
    const newAmount = isRedo ? Math.round(redoDiscounted * 100) / 100 : 0;
    const hasDiscount = isRedo && existing.discountType != null;

    const updated = await prisma.$transaction(async (tx) => {
      const c = await tx.case.update({
        where: { id: req.params.id },
        data: {
          remakeStatus: isRedo ? 'REDO_CHARGED' : 'REMAKE_FREE',
          redo: isRedo,
          totalAmount: newAmount,
        },
        include: { clinic: { select: { name: true } } },
      });
      if (existing.payment) {
        await tx.payment.update({ where: { caseId: req.params.id }, data: { amount: newAmount } });
      }
      const discountNote = hasDiscount
        ? `, less ${existing.discountType === 'PERCENT' ? `${existing.discountValue}%` : `Br ${existing.discountValue.toLocaleString('en-US')}`} discount`
        : '';
      await tx.caseStage.create({
        data: {
          caseId: req.params.id,
          stageName: existing.status,
          scannedBy: req.user.name,
          notes: isRedo
            ? `Case review: Redo — charged Br ${newAmount.toLocaleString('en-US')} (50% of original ${existing.originalCase.caseNumber || ''}${discountNote}) — decided by ${req.user.name}`
            : `Case review: Remake — free of charge — decided by ${req.user.name}`,
        },
      });
      return c;
    });

    await invalidate(`case:${req.params.id}`, 'cases:*', 'payments:*', 'dashboard:summary', 'dashboard:analytics:*', 'dispatch:queue', 'dispatch:milling');
    res.json(updated);
  } catch (err) {
    console.error('[PATCH /cases/:id/review-decide]', err);
    res.status(500).json({ error: 'Could not record the review decision.' });
  }
});

// ── PATCH /api/cases/:id/status ──────────────────────────
// RECEPTIONIST/ADMIN can set any status (incl. REJECTED, UNDER_REVIEW).
// DELIVERY role is limited to delivery-workflow transitions only.
router.patch('/:id/status', protect, restrict('ADMIN', 'RECEPTIONIST', 'DELIVERY'), async (req, res) => {
  try {
    const { status, notes } = req.body;

    const DELIVERY_ALLOWED = new Set(['CASE_ACCEPTED','PENDING_PICKUP','OUT_FOR_DELIVERY','DELIVERED','READY_TO_DISPATCH']);
    if (req.user.role === 'DELIVERY' && !DELIVERY_ALLOWED.has(status)) {
      return res.status(403).json({ error: `Delivery role cannot set status to ${status}.` });
    }

    const existing = await prisma.case.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Case not found.' });
    // A driver changes only the cases dispatch assigned to them.
    if (req.user.role === 'DELIVERY' && existing.assignedDeliveryId !== req.user.id) {
      return res.status(403).json({ error: 'This case is not assigned to you.' });
    }

    const VALID_STATUSES = ['PENDING_PICKUP','PICKUP_ASSIGNED','CASE_ACCEPTED','PLASTER_DEPARTMENT','MARGIN_DEPARTMENT','SCANNING','DESIGNING','MILLING_SINTERING','RESIN_3D_PRINTING','METAL_3D_PRINTING','METAL_FINISHING','OPAQUE_APPLICATION','CERAMIC_LAYERING','ZIRCONIA_FITTING_FINISHING','GLAZING','THERMO_PRESS','TRIMMING','QUALITY_CHECK','PAYMENT_INVOICING','READY_TO_DISPATCH','OUT_FOR_DELIVERY','DELIVERED','ON_HOLD','REMAKE','CANCELLED','UNDER_REVIEW','REJECTED'];
    if (!VALID_STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status.' });
    if (status === existing.status) return res.json(existing); // nothing to change — never re-stamp deliveryDate
    // A delivered or cancelled case is final. Moving it back would hide its debt from every dashboard,
    // so only an admin may do it.
    if (['DELIVERED', 'CANCELLED'].includes(existing.status) && req.user.role !== 'ADMIN') {
      return res.status(403).json({ error: `A ${existing.status.toLowerCase()} case can only be changed by an admin.` });
    }

    // Any status past PENDING_PICKUP needs a scan/case number. The dedicated /accept
    // endpoint assigns one, but this generic status override (used for manual
    // corrections) previously didn't — a case could be pushed to CASE_ACCEPTED (or
    // further) here and be stuck with no scan number. Assign one here too, same rule
    // as case creation/acceptance.
    let caseNumber = existing.caseNumber;
    let assignedNumber = false;
    if (!caseNumber && status !== 'PENDING_PICKUP') {
      caseNumber = await generateCaseNumber(prisma);
      assignedNumber = true;
    }

    const updated = await prisma.case.update({
      where: { id: req.params.id },
      data: {
        status,
        ...(assignedNumber ? { caseNumber } : {}),
        ...(status === 'DELIVERED' ? { deliveryDate: new Date() } : {}),
      }
    });

    // QR code is tied to having a scan number — generate it now if this transition
    // just assigned the case's first one (mirrors /accept's behavior).
    if (assignedNumber && !existing.qrCodeUrl) {
      const qrData = `${process.env.APP_URL}/api/scan/${req.params.id}`;
      const qrCodeUrl = await QRCode.toDataURL(qrData, { width: 300, margin: 2, color: { dark: '#1A56A0', light: '#FFFFFF' } });
      await prisma.case.update({ where: { id: req.params.id }, data: { qrCodeUrl, qrCodeData: qrData } });
    }

    await prisma.caseStage.create({
      data: {
        caseId: req.params.id,
        stageName: status,
        scannedBy: req.user.name,
        notes: notes || null
      }
    });

    if (status === 'DELIVERED') {
      await require('../services/walletDeduction').applyWalletSafely(prisma, req.params.id);
    }
    if (!['PENDING_PICKUP', 'PICKUP_ASSIGNED', 'UNDER_REVIEW', 'REJECTED', 'CANCELLED', 'ON_HOLD'].includes(status)) {
      await releaseCasePoints(req.params.id).catch(() => {});
    }

    invalidate(`case:${req.params.id}`, 'cases:*', 'payments:*', 'dashboard:summary', 'dashboard:cases-by-status', 'dashboard:analytics:*', 'lab:active');

    const io = req.app.get('io');
    await recordEvent({ type: 'STATUS_CHANGED', caseId: updated.id, caseNumber: updated.caseNumber, stage: updated.status, fromStage: existing.status, actorUserId: req.user.id, actorName: req.user.name });
    io.to(`clinic_${updated.clinicId}`).emit('case_updated', {
      caseId: updated.id, caseNumber: updated.caseNumber, status: updated.status
    });
    io.to('lab_staff').emit('case_updated', {
      caseId: updated.id, caseNumber: updated.caseNumber, status: updated.status
    });

    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: 'Could not update case status.' });
  }
});

// ── PATCH /api/cases/:id ─────────────────────────────────
// Admin-only: edit core case details (patient/doctor info, work type, tooth
// numbers, units, shade, pricing, dates, remake/redo flags). Status and
// payment status are changed via their own dedicated endpoints, not here.
const EDITABLE_FIELDS = [
  'patientName', 'patientAge', 'doctorName', 'doctorPhone', 'patientGender',
  'workType', 'toothNumbers', 'units', 'shade', 'notes',
  'remake', 'redo', 'remakeReason', 'isRedo',
  'dueDate', 'deliveryDate', 'totalAmount', 'deliveryType', 'clinicId',
];
const INT_FIELDS   = new Set(['patientAge', 'units']);
const FLOAT_FIELDS = new Set(['totalAmount']);
const DATE_FIELDS  = new Set(['dueDate', 'deliveryDate']);
const BOOL_FIELDS  = new Set(['remake', 'redo', 'isRedo']);

router.patch('/:id', protect, restrict('ADMIN', 'RECEPTIONIST'), async (req, res) => {
  try {
    const existing = await prisma.case.findUnique({ where: { id: req.params.id }, include: { payment: true } });
    if (!existing) return res.status(404).json({ error: 'Case not found.' });

    const data = {};
    for (const field of EDITABLE_FIELDS) {
      if (!(field in req.body)) continue;
      const raw = req.body[field];
      if (INT_FIELDS.has(field))        data[field] = raw === '' || raw == null ? null : parseInt(raw, 10);
      else if (FLOAT_FIELDS.has(field)) data[field] = raw === '' || raw == null ? null : parseFloat(raw);
      else if (DATE_FIELDS.has(field))  data[field] = raw ? new Date(raw) : null;
      else if (BOOL_FIELDS.has(field))  data[field] = Boolean(raw);
      else                              data[field] = raw === '' ? null : raw;
    }

    if (data.deliveryDate) {
      const dateError = checkCaseDate('Delivery date', data.deliveryDate, { createdAt: existing.createdAt });
      if (dateError) return res.status(400).json({ error: dateError });
    }
    if (data.dueDate) {
      const dateError = checkCaseDate('Due date', data.dueDate);
      if (dateError) return res.status(400).json({ error: dateError });
    }

    if ('patientName' in data && !data.patientName) {
      return res.status(400).json({ error: 'Patient name cannot be empty.' });
    }
    if ('workType' in data && !data.workType) {
      return res.status(400).json({ error: 'Work type cannot be empty.' });
    }

    let clinicChangeNote = '';
    if ('clinicId' in data) {
      if (!data.clinicId) return res.status(400).json({ error: 'Clinic cannot be empty.' });
      if (data.clinicId !== existing.clinicId) {
        const [oldClinic, newClinic] = await Promise.all([
          prisma.clinic.findUnique({ where: { id: existing.clinicId }, select: { name: true } }),
          prisma.clinic.findUnique({ where: { id: data.clinicId }, select: { name: true } }),
        ]);
        if (!newClinic) return res.status(400).json({ error: 'Selected clinic does not exist.' });
        clinicChangeNote = ` — clinic changed from ${oldClinic?.name || 'Unknown'} to ${newClinic.name}`;
      }
    }

    // A Payment row's own `amount` is a separate column from case.totalAmount
    // (it's what every "Ready for Delivery"/"Awaiting Payment" screen and the
    // clinic app actually display — see payments.js: `payment.amount ??
    // case.totalAmount`). Editing totalAmount here used to leave an existing
    // Payment's amount untouched, so a corrected price kept showing the old
    // figure everywhere except the raw case list, which reads totalAmount
    // directly. Synced here the same way PATCH /:id/units already does:
    // skipped once a payment is VERIFIED (a settled invoice is never quietly
    // rewritten), and only when totalAmount was actually part of this edit.
    // A price change on a case that already has money on it would leave the invoice, the amount received and the receipts
    // disagreeing (a paid case showing one figure here and another in revenue, or a part-paid case priced below what was
    // already received so it can never be collected). Payment Override changes the invoice and the amount received together.
    if ('totalAmount' in data && data.totalAmount !== existing.totalAmount && existing.payment) {
      const received = existing.payment.amountReceived || 0;
      if (existing.payment.status === 'VERIFIED') {
        return res.status(409).json({ error: 'This case is already paid, so its price is locked. To correct it, use Override on the case (it changes the invoice and the amount received together).' });
      }
      if (received > 0) {
        return res.status(409).json({ error: `Br ${received.toLocaleString('en-US')} has already been received on this case, so its price can't be edited here. Use Override on the case to change the invoice and the amount received together.` });
      }
    }

    let amountNote = '';
    const syncPaymentAmount = 'totalAmount' in data && data.totalAmount != null
      && existing.payment && existing.payment.status !== 'VERIFIED'
      && data.totalAmount !== existing.payment.amount;

    const updated = await prisma.$transaction(async (tx) => {
      const c = await tx.case.update({ where: { id: req.params.id }, data });
      if (syncPaymentAmount) {
        await tx.payment.update({ where: { caseId: req.params.id }, data: { amount: data.totalAmount } });
        amountNote = ` — payment amount updated from Br ${existing.payment.amount?.toLocaleString('en-US')} to Br ${data.totalAmount.toLocaleString('en-US')} to match`;
      }
      return c;
    });

    await prisma.caseStage.create({
      data: {
        caseId: req.params.id,
        stageName: existing.status,
        scannedBy: req.user.name,
        notes: `Case details edited by ${req.user.name} (${req.user.role === 'ADMIN' ? 'admin' : 'receptionist'})${clinicChangeNote}${amountNote}`,
      }
    });

    await invalidate(`case:${req.params.id}`, `case:lab:${req.params.id}`, 'cases:*', 'payments:*', 'dashboard:summary', 'dashboard:analytics:*', 'lab:active:*', 'dispatch:queue', 'dispatch:milling');

    const io = req.app.get('io');
    io.to(`clinic_${updated.clinicId}`).emit('case_updated', { caseId: updated.id, caseNumber: updated.caseNumber, status: updated.status });
    if (clinicChangeNote) {
      io.to(`clinic_${existing.clinicId}`).emit('case_updated', { caseId: updated.id, caseNumber: updated.caseNumber, status: updated.status });
    }

    res.json(updated);
  } catch (err) {
    console.error('[PATCH /cases/:id]', err);
    res.status(500).json({ error: 'Could not update case.' });
  }
});

// ── Bot-facing case lookups ───────────────────────────────
// Purpose-built for the Telegram bot's tool layer (services/botTools.js) —
// deliberately NOT the same as GET / (paginated, role-scoped/redacted for
// the clinic-facing UI) or GET /:id (single case, clinic-redacted). These
// are admin-scoped, capped, and lightly projected, for narrow lookups only
// ("what's the status of case YDL26007199") — never for counting or
// aggregation, which should go through dashboard.js's compute* functions
// instead so the bot's numbers always agree with the dashboard's.
async function searchCasesForBot({ search, status, paymentStatus, clinicId, dateFrom, dateTo, remake, redo, limit = 15 } = {}) {
  const take = Math.min(parseInt(limit, 10) || 15, 20);
  const where = {};
  if (search) {
    where.OR = [
      { caseNumber:  { contains: search, mode: 'insensitive' } },
      { patientName: { contains: search, mode: 'insensitive' } },
      { clinic: { name: { contains: search, mode: 'insensitive' } } },
    ];
  }
  if (status) where.status = status;
  if (paymentStatus) where.paymentStatus = paymentStatus;
  if (clinicId) where.clinicId = clinicId;
  if (remake != null) where.remake = remake === true || remake === 'true';
  if (redo != null) where.redo = redo === true || redo === 'true';
  if (dateFrom || dateTo) {
    where.createdAt = {};
    if (dateFrom) where.createdAt.gte = new Date(dateFrom);
    if (dateTo) where.createdAt.lte = new Date(dateTo);
  }

  const cases = await prisma.case.findMany({
    where,
    take,
    orderBy: { createdAt: 'desc' },
    select: {
      caseNumber: true, patientName: true, workType: true, status: true,
      paymentStatus: true, totalAmount: true, dueDate: true, deliveryDate: true, createdAt: true,
      clinic: { select: { name: true } },
    },
  });

  return cases.map(c => ({
    caseNumber: c.caseNumber, patientName: c.patientName, workType: c.workType,
    status: c.status, paymentStatus: c.paymentStatus, totalAmount: c.totalAmount,
    clinicName: c.clinic?.name || null, dueDate: c.dueDate, deliveryDate: c.deliveryDate, createdAt: c.createdAt,
  }));
}

// By case number first (e.g. "YDL26007199") — that's how the lab owner
// will actually refer to a case in chat — falling back to a raw id lookup.
const CASE_DETAIL_INCLUDE = {
  clinic: { select: { name: true, phone: true } },
  payment: { select: { status: true, amount: true, amountReceived: true, verifiedAt: true } },
  stages: { orderBy: { scannedAt: 'asc' }, select: { stageName: true, scannedBy: true, scannedAt: true, notes: true } },
  originalCase: { select: { caseNumber: true, patientName: true, totalAmount: true } },
};
async function getCaseDetailForBot(identifier) {
  const trimmed = String(identifier || '').trim();
  if (!trimmed) return null;

  const byCaseNumber = await prisma.case.findUnique({ where: { caseNumber: trimmed }, include: CASE_DETAIL_INCLUDE });
  if (byCaseNumber) return byCaseNumber;

  // Not a known case number — try it as a raw id. Prisma throws on a
  // malformed UUID rather than just returning null, so a bad/free-text
  // identifier here is "not found," not a 500.
  return prisma.case.findUnique({ where: { id: trimmed }, include: CASE_DETAIL_INCLUDE }).catch(() => null);
}

Object.assign(router, { searchCasesForBot, getCaseDetailForBot });

module.exports = router;
