// Ye-Almaz — Dashboard / Analytics Routes
const express = require('express');
const { outstandingOwed, paidOf } = require('../services/financeRules');
const { protect, restrict } = require('../middleware/auth');
const { appCache, invalidate } = require('../cache');
const { startOfDay, endOfDay } = require('../utils/dateRange');
const { DEPT_SHORT_LABELS, SCAN_PATTERN, localDayKey } = require('../utils/scanAttribution');
const { PICKUP_IMPRESSION_NOTE, buildAgentNameMaps, matchDeliveryAgent, matchDeliveryAgentDetailed, NON_AGENT_DELIVERY_MARKERS, isNonAgentDeliveredNote, isSelfPickupNote, isHistoricalRegistrationNote, isPaymentCollectionNote, DELIVERY_EVENT_STAGE_OR, classifyDeliveryEvent } = require('../utils/deliveryAttribution');

const { productCategory } = require('../utils/productCategory');
const router = express.Router();
const prisma = require('../db');
const { NOT_ATTENDANCE_ONLY } = require('../utils/attendanceOnly');

// Active lab-production stages only — excludes intake (PENDING_PICKUP,
// PICKUP_ASSIGNED), dispatch/terminal (READY_TO_DISPATCH, OUT_FOR_DELIVERY,
// DELIVERED), and exception states (ON_HOLD, REMAKE, CANCELLED,
// UNDER_REVIEW, REJECTED). Mirrors AdminDashboard.jsx's PRODUCTION_STATUSES
// so the "Total Cases In Progress" KPI always matches what its own
// drill-down (which queries /cases with this same status list) shows.
const PRODUCTION_STATUSES = [
  'CASE_ACCEPTED', 'PLASTER_DEPARTMENT', 'MARGIN_DEPARTMENT', 'SCANNING', 'DESIGNING',
  'MILLING_SINTERING', 'RESIN_3D_PRINTING', 'METAL_3D_PRINTING', 'METAL_FINISHING',
  'OPAQUE_APPLICATION', 'CERAMIC_LAYERING', 'ZIRCONIA_FITTING_FINISHING', 'GLAZING',
  'THERMO_PRESS', 'TRIMMING', 'QUALITY_CHECK', 'PAYMENT_INVOICING',
];

// ── GET /api/dashboard/summary ───────────────────────────
// Body factored into computeDashboardSummary() so both the route AND the
// Telegram bot's tool layer (see services/botTools.js) call the exact same
// function — guarantees the bot can never report a different number than
// this endpoint does.
async function computeDashboardSummary() {
  const cacheKey = 'dashboard:summary';
  const cached = await appCache.get(cacheKey);
  if (cached) return cached;

  const today = new Date();
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const startOfMonth = new Date(today.getFullYear(), today.getMonth(), 1);
  const startOfLastMonth = new Date(today.getFullYear(), today.getMonth() - 1, 1);
  const endOfLastMonth = new Date(today.getFullYear(), today.getMonth(), 0);

  const [
    totalCases, pendingCases, completedCases, activeCases, pendingPickups,
    pendingPayments, thisMonthRevenue, lastMonthRevenue, recentCases,
    todayCases, remakeCount, redoCases, deliveredToday, readyToDispatch
  ] = await Promise.all([
    prisma.case.count(),
    prisma.case.count({ where: { status: { notIn: ['PENDING_PICKUP', 'PICKUP_ASSIGNED', 'DELIVERED', 'READY_TO_DISPATCH', 'OUT_FOR_DELIVERY', 'ON_HOLD', 'CANCELLED', 'UNDER_REVIEW', 'REJECTED', 'REMAKE'] } } }),
    prisma.case.count({ where: { status: 'DELIVERED' } }),
    prisma.case.count({ where: { status: { in: ['READY_TO_DISPATCH', 'OUT_FOR_DELIVERY'] } } }),
    prisma.case.count({ where: { status: { in: ['PENDING_PICKUP', 'PICKUP_ASSIGNED'] } } }),
    prisma.payment.count({ where: { status: 'SCREENSHOT_UPLOADED' } }),
    prisma.payment.aggregate({ where: { status: 'VERIFIED', verifiedAt: { gte: startOfMonth } }, _sum: { amount: true } }),
    prisma.payment.aggregate({ where: { status: 'VERIFIED', verifiedAt: { gte: startOfLastMonth, lte: endOfLastMonth } }, _sum: { amount: true } }),
    prisma.case.findMany({ take: 10, orderBy: { createdAt: 'desc' }, include: { clinic: { select: { name: true } }, payment: true } }),
    prisma.case.count({ where: { createdAt: { gte: startOfToday } } }),
    prisma.case.count({ where: { remake: true, createdAt: { gte: startOfToday } } }),
    prisma.case.count({ where: { redo: true, createdAt: { gte: startOfToday } } }),
    prisma.case.count({ where: { deliveryDate: { gte: startOfToday } } }),
    prisma.case.count({ where: { status: 'READY_TO_DISPATCH' } }),
  ]);

  const thisMonthAmt = thisMonthRevenue._sum.amount || 0;
  const lastMonthAmt = lastMonthRevenue._sum.amount || 0;
  const revenueGrowth = lastMonthAmt > 0
    ? (((thisMonthAmt - lastMonthAmt) / lastMonthAmt) * 100).toFixed(1)
    : null;

  const result = {
    stats: {
      totalCases, pendingCases, completedCases, activeCases, pendingPickups, pendingPayments,
      thisMonthRevenue: thisMonthAmt, lastMonthRevenue: lastMonthAmt, revenueGrowth,
      todayCases, remakeCount, redoCases, deliveredToday, readyToDispatch,
    },
    recentCases
  };

  await appCache.set(cacheKey, result);
  return result;
}

router.get('/summary', protect, restrict('ADMIN', 'RECEPTIONIST', 'FINANCE', 'DISPATCH'), async (req, res) => {
  try {
    res.json(await computeDashboardSummary());
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load dashboard.' });
  }
});

// ── GET /api/dashboard/revenue ───────────────────────────
router.get('/revenue', protect, restrict('ADMIN'), async (req, res) => {
  const cacheKey = 'dashboard:revenue';
  const cached = await appCache.get(cacheKey);
  if (cached) return res.json(cached);

  try {
    const buckets = Array.from({ length: 6 }, (_, i) => {
      const d = new Date();
      d.setMonth(d.getMonth() - (5 - i));
      return {
        start: new Date(d.getFullYear(), d.getMonth(), 1),
        end: new Date(d.getFullYear(), d.getMonth() + 1, 0),
        label: new Date(d.getFullYear(), d.getMonth(), 1).toLocaleDateString('en-US', { month: 'short', year: '2-digit' }),
      };
    });

    const results = await Promise.all(
      buckets.map(b =>
        prisma.payment.aggregate({
          where: { status: 'VERIFIED', verifiedAt: { gte: b.start, lte: b.end } },
          _sum: { amount: true },
          _count: true
        })
      )
    );

    const months = buckets.map((b, i) => ({
      month: b.label,
      revenue: results[i]._sum.amount || 0,
      cases: results[i]._count,
    }));

    await appCache.set(cacheKey, months);
    res.json(months);
  } catch (err) {
    res.status(500).json({ error: 'Could not load revenue data.' });
  }
});

// ── GET /api/dashboard/finance-report ───────────────────
// Returns revenue + pending summaries for Finance dashboard (daily/MTD/YTD)
// Body factored into computeFinanceReport() — see computeDashboardSummary()'s
// comment above for why (shared by the route and the Telegram bot's tools).
async function computeFinanceReport({ from, to, search } = {}) {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const startOfYear  = new Date(now.getFullYear(), 0, 1);

    const dateFrom = from ? startOfDay(from) : startOfYear;
    const dateTo   = to   ? endOfDay(to) : now;

    const searchWhere = search ? {
      OR: [
        { case: { clinic: { name: { contains: search, mode: 'insensitive' } } } },
        { case: { patientName: { contains: search, mode: 'insensitive' } } },
        { case: { caseNumber: { contains: search, mode: 'insensitive' } } },
      ]
    } : {};

    const [
      revenueDaily, revenueMTD, revenueYTD, revenueRange,
      unitsDaily, unitsMTD, unitsYTD,
      paidToday, pendingCases,
      taxWithheldAgg,
      recentVerified, recentPending,
    ] = await Promise.all([
      prisma.payment.aggregate({ where: { status: 'VERIFIED', verifiedAt: { gte: startOfToday }, ...searchWhere }, _sum: { amount: true }, _count: true }),
      prisma.payment.aggregate({ where: { status: 'VERIFIED', verifiedAt: { gte: startOfMonth }, ...searchWhere }, _sum: { amount: true }, _count: true }),
      prisma.payment.aggregate({ where: { status: 'VERIFIED', verifiedAt: { gte: startOfYear }, ...searchWhere }, _sum: { amount: true }, _count: true }),
      prisma.payment.aggregate({ where: { status: 'VERIFIED', verifiedAt: { gte: dateFrom, lte: dateTo }, ...searchWhere }, _sum: { amount: true }, _count: true }),
      prisma.case.aggregate({ where: { deliveryDate: { gte: startOfToday } }, _sum: { units: true } }),
      prisma.case.aggregate({ where: { deliveryDate: { gte: startOfMonth } }, _sum: { units: true } }),
      prisma.case.aggregate({ where: { deliveryDate: { gte: startOfYear } }, _sum: { units: true } }),
      prisma.payment.count({ where: { status: 'VERIFIED', verifiedAt: { gte: startOfToday } } }),
      // Driven by Case, not Payment — a delivered case this lab is genuinely
      // owed for doesn't always have a Payment.amount set (it can be left
      // null, or stale from before a later price edit; Case.totalAmount is
      // the reliable one — same reasoning as computeAdminAnalytics's
      // outstandingAmount and computeTrustedPartnersSummary's outstanding,
      // which this now matches instead of disagreeing with). Querying
      // Payment directly and requiring amount > 0 (the previous approach)
      // silently dropped every such case from this KPI, undercounting it.
      // Deliberately NOT filtered by `payment: { status: {...} }` at the
      // Prisma level either — Payment is an optional 1:1 on Case, and a
      // nested relation filter like that excludes any case whose Payment
      // row doesn't exist at all, same failure mode as the amount filter it
      // replaces. Fetch every delivered, non-remake case instead and treat
      // a missing payment as PENDING in JS below, exactly like
      // computeAdminAnalytics does. Outstanding is ALWAYS exclusive of
      // in-progress cases — only money owed after delivery counts — and
      // excludes remakes, whose billed amount is decided after review and
      // would otherwise double-count the original case's value.
      prisma.case.findMany({
        where: { status: 'DELIVERED', ...(search ? { OR: [
          { clinic: { name: { contains: search, mode: 'insensitive' } } },
          { patientName: { contains: search, mode: 'insensitive' } },
          { caseNumber: { contains: search, mode: 'insensitive' } },
        ] } : {}) },
        select: { totalAmount: true, payment: { select: { status: true, amount: true, amountReceived: true } } },
      }),
      // Reconciliation figure for Finance — total withheld by clinics for direct
      // government tax filing, for the selected period. These payments are
      // VERIFIED (fully settled), not outstanding — this is purely informational.
      prisma.payment.aggregate({
        where: { status: 'VERIFIED', taxWithheld: { not: null }, verifiedAt: { gte: dateFrom, lte: dateTo } },
        _sum: { taxWithheld: true }, _count: true,
      }),
      prisma.payment.findMany({
        where: { status: 'VERIFIED', verifiedAt: { gte: dateFrom, lte: dateTo }, ...searchWhere },
        include: { case: { include: { clinic: { select: { name: true } } } } },
        orderBy: { verifiedAt: 'desc' },
        take: 50,
      }),
      prisma.payment.findMany({
        where: { status: { in: ['PAYMENT_REQUESTED', 'SCREENSHOT_UPLOADED'] }, ...searchWhere },
        include: { case: { include: { clinic: { select: { name: true } } } } },
        orderBy: { updatedAt: 'desc' },
        take: 50,
      }),
    ]);

    let pendingCount = 0, pendingAmount = 0;
    for (const c of pendingCases) {
      const owed = outstandingOwed(c);
      if (owed <= 0) continue;
      pendingAmount += owed;
      pendingCount += 1;
    }

    return {
      revenue: {
        daily:  { amount: revenueDaily._sum.amount || 0, count: revenueDaily._count },
        MTD:    { amount: revenueMTD._sum.amount   || 0, count: revenueMTD._count },
        YTD:    { amount: revenueYTD._sum.amount   || 0, count: revenueYTD._count },
        range:  { amount: revenueRange._sum.amount || 0, count: revenueRange._count },
      },
      units: {
        daily: unitsDaily._sum.units || 0,
        MTD:   unitsMTD._sum.units   || 0,
        YTD:   unitsYTD._sum.units   || 0,
      },
      paid: { today: paidToday },
      pending: { count: pendingCount, amount: pendingAmount },
      taxWithheld: { count: taxWithheldAgg._count, amount: taxWithheldAgg._sum.taxWithheld || 0 },
      recentVerified,
      recentPending,
    };
}

router.get('/finance-report', protect, restrict('ADMIN', 'FINANCE'), async (req, res) => {
  try {
    res.json(await computeFinanceReport(req.query));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load finance report.' });
  }
});

// ── GET /api/dashboard/cases-by-status ──────────────────
async function computeCasesByStatus() {
  const cacheKey = 'dashboard:cases-by-status';
  const cached = await appCache.get(cacheKey);
  if (cached) return cached;

  const statuses = [
    'PENDING_PICKUP', 'PICKUP_ASSIGNED',
    'CASE_ACCEPTED', 'PLASTER_DEPARTMENT', 'MARGIN_DEPARTMENT',
    'SCANNING', 'DESIGNING',
    'MILLING_SINTERING', 'RESIN_3D_PRINTING', 'METAL_3D_PRINTING',
    'METAL_FINISHING', 'OPAQUE_APPLICATION', 'CERAMIC_LAYERING',
    'ZIRCONIA_FITTING_FINISHING', 'GLAZING', 'THERMO_PRESS', 'TRIMMING',
    'QUALITY_CHECK', 'PAYMENT_INVOICING',
    'READY_TO_DISPATCH', 'OUT_FOR_DELIVERY', 'DELIVERED',
    'ON_HOLD', 'REMAKE', 'CANCELLED'
  ];

  const counts = await Promise.all(
    statuses.map(async (status) => ({
      status,
      count: await prisma.case.count({ where: { status } })
    }))
  );

  await appCache.set(cacheKey, counts);
  return counts;
}

router.get('/cases-by-status', protect, restrict('ADMIN', 'RECEPTIONIST'), async (req, res) => {
  try {
    res.json(await computeCasesByStatus());
  } catch (err) {
    res.status(500).json({ error: 'Could not load case stats.' });
  }
});

// ── GET /api/dashboard/admin-analytics ──────────────────
// IMPORTANT for callers (incl. the Telegram bot): `deliveredCases` counts
// cases whose deliveryDate falls in the requested range, regardless of
// when they were created; `deliveredOfCreated` counts, of the cases
// CREATED in the range, how many have since been delivered (whenever that
// happened). These are different cohorts and are not interchangeable —
// see the caseFilter/deliveredFilter comments below.
async function computeAdminAnalytics({ from, to, clinicId, search } = {}) {
    const cacheKey = `dashboard:analytics:${from || ''}:${to || ''}:${clinicId || ''}:${search || ''}`;
    const cached = await appCache.get(cacheKey);
    if (cached) return cached;

    // Free-text filter across clinic name / patient name / case number —
    // applied everywhere caseFilter is used, plus mirrored into the Payment
    // queries below via their nested `case: {...}` clause.
    const searchOR = search ? [
      { clinic: { name: { contains: search, mode: 'insensitive' } } },
      { patientName: { contains: search, mode: 'insensitive' } },
      { caseNumber: { contains: search, mode: 'insensitive' } },
    ] : null;

    const dateTo = to ? endOfDay(to) : (() => { const d = new Date(); d.setHours(23, 59, 59, 999); return d; })();
    const dateFrom = from ? startOfDay(from) : new Date(new Date().getFullYear(), 0, 1);

    // Trend spans the selected filter range (capped to 24 buckets so the chart stays readable)
    const monthsInRange = (dateTo.getFullYear() - dateFrom.getFullYear()) * 12
      + (dateTo.getMonth() - dateFrom.getMonth()) + 1;
    const bucketCount = Math.min(Math.max(monthsInRange, 1), 24);

    const trendBuckets = [];
    for (let i = bucketCount - 1; i >= 0; i--) {
      const d = new Date(dateTo);
      d.setDate(1);
      d.setMonth(d.getMonth() - i);
      const start = new Date(d.getFullYear(), d.getMonth(), 1);
      const end   = new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59, 999);
      trendBuckets.push({
        start, end,
        label: start.toLocaleDateString('en-US', { month: 'short', year: '2-digit' }),
        revenue: 0, cases: 0,
      });
    }
    const trendStart = trendBuckets[0].start;

    // "Financial Projection" KPIs are filtered by case CREATION date — cases
    // ordered in this range, whatever stage they're at now.
    const caseFilter = {
      createdAt: { gte: dateFrom, lte: dateTo },
      ...(clinicId ? { clinicId } : {}),
      ...(searchOR ? { OR: searchOR } : {}),
    };
    // "Revenue vs Volume" (and Turn Around Time / On Time %) KPIs are filtered
    // by DELIVERY date instead — cases that shipped in this range, regardless
    // of when they were originally created. A case created last week and
    // delivered today belongs to today's "Delivered" numbers, not last week's;
    // using caseFilter (createdAt) here made a single-day filter show 0
    // delivered even on a day with 30+ real deliveries, because almost none of
    // those cases were ALSO created that same day.
    const deliveredFilter = {
      status: 'DELIVERED',
      deliveryDate: { gte: dateFrom, lte: dateTo },
      ...(clinicId ? { clinicId } : {}),
      ...(searchOR ? { OR: searchOR } : {}),
    };

    const [
      [totalCases, activeCases, deliveredCases, otherCases, deliveredOfCreated],
      pendingPayments,
      trendPayments,
      cohortVerifiedPayments,
      allClinics,
      casesPerClinic,
      casesByWorkType,
      readyToDispatch,
      totalRemakes,
      remakeReasonGroups,
      deliveredCasesData,
      deliveredCohortCases,
      unitsDeliveredAgg,
    ] = await Promise.all([
      Promise.all([
        prisma.case.count({ where: caseFilter }),
        // "In Progress" = active lab-production stages only (PRODUCTION_STATUSES).
        // Previously this counted everything except DELIVERED/ON_HOLD/CANCELLED,
        // which silently included READY_TO_DISPATCH (already its own tile below —
        // those cases are DONE with production, just waiting on payment/dispatch)
        // plus OUT_FOR_DELIVERY/REMAKE/UNDER_REVIEW/REJECTED/intake states. That
        // made Total Cases In Progress + Ready for Delivery + Delivered overshoot
        // Total Cases, and made this tile disagree with its own drill-down (which
        // already only shows PRODUCTION_STATUSES).
        prisma.case.count({ where: { ...caseFilter, status: { in: PRODUCTION_STATUSES } } }),
        prisma.case.count({ where: deliveredFilter }),
        // Everything else created in this range — awaiting pickup, out for
        // delivery, on hold, in remake status, cancelled, under review, or
        // rejected. Not shown as its own tile anywhere else, so without this,
        // In Progress + Ready for Dispatch + Delivered silently undershoots
        // Total Cases and looks like a bug (it's ~40+ real cases sitting in
        // these states, not a miscount).
        prisma.case.count({ where: { ...caseFilter, status: { notIn: [...PRODUCTION_STATUSES, 'READY_TO_DISPATCH', 'DELIVERED'] } } }),
        // Of the cases ORDERED in this range, how many have since been
        // delivered (whenever that happened) — the piece needed to make
        // activeCases + readyToDispatch + deliveredOfCreated + otherCases
        // sum EXACTLY to totalCases. Deliberately distinct from `deliveredCases`
        // above, which is scoped by deliveryDate instead (Revenue vs Volume's
        // "what shipped in this period" cohort) — the two numbers will only
        // coincidentally be close, never guaranteed equal, so don't conflate them.
        prisma.case.count({ where: { ...caseFilter, status: 'DELIVERED' } }),
      ]),
      prisma.payment.count({ where: { status: 'SCREENSHOT_UPLOADED' } }),
      // Feeds the monthly trend chart only — deliberately spans back to trendStart
      // (many months) and buckets by verifiedAt, since the chart is "cash collected
      // per month" over time, not scoped to the selected case-creation cohort.
      prisma.payment.findMany({
        where: {
          status: 'VERIFIED',
          verifiedAt: { gte: trendStart, lte: dateTo },
          ...((clinicId || searchOR) ? { case: { ...(clinicId ? { clinicId } : {}), ...(searchOR ? { OR: searchOR } : {}) } } : {}),
        },
        select: { amount: true, verifiedAt: true, case: { select: { clinicId: true } } },
      }),
      // "Verified Payments" KPI + Revenue by Clinic — part of the Revenue vs
      // Volume section, so scoped like the rest of it: cases DELIVERED within
      // the selected range (deliveredFilter), not cases created in it.
      // Deliberately NOT the same query as trendPayments above — that one is
      // scoped by payment.verifiedAt for the trend chart, which can include
      // payments for cases delivered long before the selected range.
      prisma.payment.findMany({
        where: {
          status: 'VERIFIED',
          case: deliveredFilter,
        },
        select: { amount: true, case: { select: { clinicId: true } } },
      }),
      prisma.clinic.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
      prisma.case.groupBy({ by: ['clinicId'], where: caseFilter, _count: { id: true } }),
      prisma.case.findMany({
        where: caseFilter,
        select: { workType: true, units: true, clinicId: true, totalAmount: true, remake: true, payment: { select: { status: true, amount: true } } },
      }),
      // Scoped to the same date/clinic/search filters as the rest of this
      // endpoint's KPIs, so it moves with the filters like everything else
      // (was previously a global, unfiltered snapshot).
      prisma.case.count({ where: { ...caseFilter, status: 'READY_TO_DISPATCH' } }),
      prisma.case.count({ where: { remake: true, ...caseFilter } }),
      prisma.case.groupBy({
        by: ['remakeReason'],
        where: { remake: true, remakeReason: { not: null }, ...caseFilter },
        _count: { id: true },
        orderBy: { _count: { id: 'desc' } },
      }),
      // Turn Around Time / % On Time Delivery — cases DELIVERED in this range
      // (deliveredFilter), same reasoning as everything else in this section.
      prisma.case.findMany({
        where: deliveredFilter,
        select: {
          createdAt: true, deliveryDate: true, dueDate: true,
          // Turnaround runs from when the lab accepted the case, not from when
          // the order was placed — an app/phone order may sit uncollected for days.
          stages: { where: { stageName: 'CASE_ACCEPTED' }, orderBy: { scannedAt: 'asc' }, take: 1, select: { scannedAt: true } },
        },
      }),
      // Delivered cases in this cohort, with their billed amount and payment
      // status — feeds both Total Case Value and Outstanding below. A case's
      // billed amount is payment.amount if a request/invoice exists, falling
      // back to case.totalAmount otherwise (matching the fallback used
      // everywhere else in the UI) — a delivered case that hasn't had payment
      // requested yet ("No Request Yet") still has a known billed value and
      // must count as both billed (Total Case Value) and unpaid (Outstanding),
      // or those two KPIs silently exclude cases nobody has invoiced yet.
      prisma.case.findMany({
        where: deliveredFilter,
        select: { totalAmount: true, remake: true, payment: { select: { status: true, amount: true, amountReceived: true } } },
      }),
      // Units delivered — distinct from totalUnits (all cases in range regardless
      // of status); this is specifically the "Revenue vs Volume" delivered figure.
      prisma.case.aggregate({ where: deliveredFilter, _sum: { units: true } }),
    ]);

    const totalRevenue = cohortVerifiedPayments.reduce((s, p) => s + (p.amount || 0), 0);

    // Delivered Case Value = billed amount for every DELIVERED case in the
    // cohort, paid or not. Outstanding = the subset still unpaid (net of any
    // partial amountReceived). Both derived from the same deliveredCohortCases
    // list so they can never drift apart from each other.
    let deliveredCaseValue = 0;
    let outstandingNetAmount = 0;
    let outstandingCount = 0;
    for (const c of deliveredCohortCases) {
      // Same reasoning as totalCaseValue above: a remake/redo's value would
      // double-count work whose original case was already billed. Skipped
      // entirely here (not just left out of the sum) so deliveredCaseValue
      // and outstanding stay the same cohort and can't drift apart.
      const owed = outstandingOwed(c);
      if (owed > 0) {
        outstandingNetAmount += owed;
        outstandingCount += 1;
      }
      if (c.remake) continue; // a remake's value would double-count the original in the case-value total
      deliveredCaseValue += c.payment?.amount ?? c.totalAmount ?? 0;
    }

    for (const p of trendPayments) {
      const d = new Date(p.verifiedAt);
      const bucket = trendBuckets.find(b => d >= b.start && d <= b.end);
      if (bucket) { bucket.revenue += p.amount || 0; bucket.cases += 1; }
    }
    const monthlyTrend = trendBuckets.map(({ label, revenue, cases }) => ({ month: label, revenue, cases }));

    const caseCountMap = Object.fromEntries(casesPerClinic.map(r => [r.clinicId, r._count.id]));
    const clinicRevMap = {};
    for (const p of cohortVerifiedPayments) {
      const cid = p.case?.clinicId;
      if (!cid) continue;
      if (!clinicRevMap[cid]) clinicRevMap[cid] = { revenue: 0, paidCases: 0 };
      clinicRevMap[cid].revenue   += p.amount || 0;
      clinicRevMap[cid].paidCases += 1;
    }
    const clinicUnitsMap = {};
    for (const c of casesByWorkType) {
      if (!c.clinicId || !c.units) continue;
      clinicUnitsMap[c.clinicId] = (clinicUnitsMap[c.clinicId] || 0) + c.units;
    }
    const revenueByClinic = allClinics.map(c => ({
      id: c.id, name: c.name,
      revenue:    clinicRevMap[c.id]?.revenue    || 0,
      paidCases:  clinicRevMap[c.id]?.paidCases  || 0,
      totalCases: caseCountMap[c.id]             || 0,
      totalUnits: clinicUnitsMap[c.id]           || 0,
    })).sort((a, b) => b.revenue - a.revenue);

    const workTypeMap = {};
    let totalUnits = 0;
    // Total Case Value (Financial Projection) — expected/billed value across
    // EVERY case in the selected range regardless of status, unlike
    // deliveredCaseValue above which is delivered-only. Same billed-amount
    // fallback (payment.amount, else case.totalAmount) as everywhere else.
    let totalCaseValue = 0;
    for (const c of casesByWorkType) {
      const wt = productCategory(c.workType);
      if (!workTypeMap[wt]) workTypeMap[wt] = { count: 0, revenue: 0, units: 0 };
      workTypeMap[wt].count += 1;
      workTypeMap[wt].units += c.units || 0;
      totalUnits += c.units || 0;
      if (c.payment?.status === 'VERIFIED' && c.payment?.amount) {
        workTypeMap[wt].revenue += c.payment.amount;
      }
      // Remake/redo cases are excluded from the Financial Projection total.
      // A remake bills at Br 0 (free) or 50% of the ORIGINAL case's amount
      // (see the RemakeReviewStatus workflow) — the original case's full
      // value was already counted here when IT was created, so also adding
      // the redo's value would double-count a single piece of work as two
      // pieces of "projected business." Remake volume/units still show up
      // in Total Cases/Total Units above and in the remake-rate insight
      // elsewhere — only the money is left out of this specific total.
      if (!c.remake) totalCaseValue += c.payment?.amount ?? c.totalAmount ?? 0;
    }
    const revenueByWorkType = Object.entries(workTypeMap)
      .map(([workType, d]) => ({ workType, count: d.count, revenue: d.revenue, units: d.units }))
      .sort((a, b) => b.revenue - a.revenue);

    // Average turnaround days + on-time delivery %
    let avgTurnaroundDays = null;
    let onTimeDeliveryPct = null;
    if (deliveredCasesData.length > 0) {
      const turnarounds = deliveredCasesData.map(c => {
        const msPerDay = 1000 * 60 * 60 * 24;
        const start = c.stages?.[0]?.scannedAt || c.createdAt;
        return Math.max(0, new Date(c.deliveryDate) - new Date(start)) / msPerDay;
      });
      avgTurnaroundDays = Math.round(turnarounds.reduce((s, d) => s + d, 0) / turnarounds.length);

      const withDueDate = deliveredCasesData.filter(c => c.dueDate);
      if (withDueDate.length > 0) {
        const onTime = withDueDate.filter(c => new Date(c.deliveryDate) <= new Date(c.dueDate)).length;
        onTimeDeliveryPct = Math.round((onTime / withDueDate.length) * 100);
      }
    }

    const mostCommonRemakeReason = remakeReasonGroups.length > 0
      ? remakeReasonGroups[0].remakeReason
      : null;

    const result = {
      kpi: {
        totalRevenue, totalCases, totalUnits, activeCases, deliveredCases, otherCases, deliveredOfCreated, pendingPayments,
        readyToDispatch, totalRemakes, mostCommonRemakeReason,
        avgTurnaroundDays, onTimeDeliveryPct,
        totalCaseValue, deliveredCaseValue,
        outstandingCount: outstandingCount,
        outstandingAmount: outstandingNetAmount,
        unitsDelivered: unitsDeliveredAgg._sum.units || 0,
      },
      monthlyTrend,
      revenueByClinic,
      revenueByWorkType,
      clinicList: allClinics,
    };

    await appCache.set(cacheKey, result);
    return result;
}

router.get('/admin-analytics', protect, restrict('ADMIN'), async (req, res) => {
  try {
    res.json(await computeAdminAnalytics(req.query));
  } catch (err) {
    console.error('[admin-analytics]', err);
    res.status(500).json({ error: 'Could not load analytics.' });
  }
});

// ── GET /api/dashboard/lab-performance ────────────────────
// Individual scan-activity metrics per lab technician, across the whole
// roster — see backend/src/utils/scanAttribution.js for how a scan is
// matched back to an account. Scans that don't match anyone (e.g. a
// renamed/removed employee) are counted separately rather than silently
// dropped. A tech's own self-service equivalent (their own data only, plus
// an actual scan-by-scan list) is GET /api/lab/my-performance.
async function computeLabPerformance({ from, to } = {}) {
    const cacheKey = `dashboard:lab-performance:${from || ''}:${to || ''}`;
    const cached = await appCache.get(cacheKey);
    if (cached) return cached;

    const dateTo = to ? endOfDay(to) : (() => { const d = new Date(); d.setHours(23, 59, 59, 999); return d; })();
    const dateFrom = from ? startOfDay(from) : new Date(new Date().getFullYear(), 0, 1);

    const [techs, stages] = await Promise.all([
      prisma.user.findMany({
        where: { role: 'LAB_TECH' },
        select: { id: true, name: true, isActive: true, departments: true },
        orderBy: { name: 'asc' },
      }),
      prisma.caseStage.findMany({
        where: { scannedAt: { gte: dateFrom, lte: dateTo }, scannedBy: { not: null } },
        select: { scannedBy: true, scannedAt: true, caseId: true },
      }),
    ]);

    // Exact-name lookup — case-insensitive-trim, since a tech's display
    // name is what's embedded in the string and typed once at account setup.
    // Some accounts are shared/department-style logins (e.g. "Scanning")
    // that can get deactivated and recreated when staff changes — if two
    // accounts ever share a name, an inactive one must never win this slot
    // over an active one, or every historical scan for that name silently
    // collapses onto the wrong (often defunct) account.
    const byName = new Map();
    for (const t of techs) {
      const key = t.name.trim().toLowerCase();
      const existing = byName.get(key);
      if (!existing || (!existing.isActive && t.isActive)) byName.set(key, t);
    }

    // First-name fallback — a scan embeds whatever the account's name WAS at
    // the moment it was scanned (no persistent link), so filling in an
    // account's full legal name later (e.g. "Ashish" → "Ashish Arun Sale",
    // done for HR/payroll) orphans every scan recorded before that edit: the
    // old short name no longer exact-matches the new full one. Recover those
    // by first name, but only when it's unambiguous — if two techs share a
    // first name, guessing wrong is worse than leaving the scan unattributed.
    const byFirstNameCounts = new Map();
    for (const t of techs) {
      const first = t.name.trim().toLowerCase().split(/\s+/)[0];
      byFirstNameCounts.set(first, (byFirstNameCounts.get(first) || 0) + 1);
    }
    const byFirstName = new Map();
    for (const t of techs) {
      const first = t.name.trim().toLowerCase().split(/\s+/)[0];
      if (byFirstNameCounts.get(first) !== 1) continue; // ambiguous, skip
      const existing = byFirstName.get(first);
      if (!existing || (!existing.isActive && t.isActive)) byFirstName.set(first, t);
    }

    const perTech = new Map(techs.map(t => [t.id, {
      id: t.id, name: t.name, isActive: t.isActive, departments: t.departments,
      totalScans: 0, cases: new Set(), deptCounts: {}, dailyCounts: {}, lastActiveAt: null,
    }]));
    let unattributedScans = 0;

    for (const s of stages) {
      const m = SCAN_PATTERN.exec(s.scannedBy || '');
      if (!m) continue; // not a department scan (status change, dispatch action, "System", etc.)
      const [, rawName, short] = m;
      const cleanRawName = rawName.trim().toLowerCase();
      const tech = byName.get(cleanRawName) || byFirstName.get(cleanRawName.split(/\s+/)[0]);
      if (!tech) { unattributedScans++; continue; }

      const agg = perTech.get(tech.id);
      agg.totalScans++;
      agg.cases.add(s.caseId);
      agg.deptCounts[short] = (agg.deptCounts[short] || 0) + 1;
      const day = localDayKey(s.scannedAt);
      agg.dailyCounts[day] = (agg.dailyCounts[day] || 0) + 1;
      if (!agg.lastActiveAt || s.scannedAt > agg.lastActiveAt) agg.lastActiveAt = s.scannedAt;
    }

    // Every matched scan across the whole roster in this filter — the
    // denominator for each tech's "share of the lab's total" below. Deliberately
    // excludes unattributedScans (unlike delivery-performance's equivalent
    // total) since those can't be tied to any tech, current or not — same
    // reasoning as lab-performance's per-tech totals only ever counting
    // matched scans.
    const totalLabScans = [...perTech.values()].reduce((sum, t) => sum + t.totalScans, 0);

    const result = {
      range: { from: dateFrom.toISOString(), to: dateTo.toISOString() },
      unattributedScans,
      totalLabScans,
      techs: [...perTech.values()].map(t => {
        const departmentBreakdown = Object.entries(t.deptCounts)
          .map(([code, count]) => ({ code, label: DEPT_SHORT_LABELS[code] || code, count }))
          .sort((a, b) => b.count - a.count);
        const activeDays = Object.keys(t.dailyCounts).length;
        return {
          id: t.id,
          name: t.name,
          isActive: t.isActive,
          departments: t.departments,
          totalScans: t.totalScans,
          uniqueCases: t.cases.size,
          departmentBreakdown,
          busiestDept: departmentBreakdown[0]?.label || null,
          activeDays,
          avgPerActiveDay: activeDays > 0 ? Math.round((t.totalScans / activeDays) * 10) / 10 : 0,
          shareOfTotalPercent: totalLabScans > 0 ? Math.round((t.totalScans / totalLabScans) * 1000) / 10 : null,
          dailyCounts: t.dailyCounts,
          lastActiveAt: t.lastActiveAt,
        };
      }).sort((a, b) => b.totalScans - a.totalScans),
    };

    await appCache.set(cacheKey, result);
    return result;
}

router.get('/lab-performance', protect, restrict('ADMIN'), async (req, res) => {
  try {
    res.json(await computeLabPerformance(req.query));
  } catch (err) {
    console.error('[lab-performance]', err);
    res.status(500).json({ error: 'Could not load lab performance.' });
  }
});

// ── GET /api/dashboard/delivery-performance ─────────────
// Per-delivery-agent stats, same shape/spirit as lab-performance above,
// attributed via CaseStage instead of the barely-populated DeliveryLog —
// see utils/deliveryAttribution.js for the full rationale. Covers BOTH
// legs of a driver's work — pickups (impression from clinic, or finished
// case from the lab) and deliveries (drop-off at clinic) — tracked
// separately, with "Lab Share" based on their combined order volume so a
// driver who does lots of pickups but few deliveries (or vice versa)
// still gets fair credit for their actual workload.
async function computeDeliveryPerformance({ from, to } = {}) {
    const cacheKey = `dashboard:delivery-performance:${from || ''}:${to || ''}`;
    const cached = await appCache.get(cacheKey);
    if (cached) return cached;

    const dateTo = to ? endOfDay(to) : (() => { const d = new Date(); d.setHours(23, 59, 59, 999); return d; })();
    const dateFrom = from ? startOfDay(from) : new Date(new Date().getFullYear(), 0, 1);

    const [agents, stages] = await Promise.all([
      prisma.user.findMany({ where: { role: 'DELIVERY', ...NOT_ATTENDANCE_ONLY }, select: { id: true, name: true, isActive: true, station: true } }),
      prisma.caseStage.findMany({
        where: { OR: DELIVERY_EVENT_STAGE_OR, scannedAt: { gte: dateFrom, lte: dateTo }, scannedBy: { not: null } },
        select: { stageName: true, scannedBy: true, scannedAt: true, notes: true, caseId: true, case: { select: { clinic: { select: { name: true } } } } },
      }),
    ]);

    const nameMaps = buildAgentNameMaps(agents);

    const perAgent = new Map(agents.map(a => [a.id, {
      id: a.id, name: a.name, isActive: a.isActive, station: a.station,
      totalPickups: 0, totalDeliveries: 0, firstNameMatches: 0, cases: new Set(), clinics: new Set(), dailyCounts: {},
      lastActiveAt: null,
    }]));
    let unattributedOrders = 0;
    // "Picked Up" is impressions collected from clinics (new cases arriving). Finished cases sent out by dispatch are
    // Out for Delivery and are credited when delivered, not here.
    const impressionCases = new Set();
    let impressionEvents = 0;

    for (const s of stages) {
      const { agent, how } = matchDeliveryAgentDetailed(s.scannedBy, s.notes, nameMaps);
      const classified = classifyDeliveryEvent(s.stageName);
      if (!classified) continue;
      if (!agent) {
        // Only count it as "unattributed" if it actually looks like a real
        // agent event that just couldn't be matched (e.g. a decommissioned
        // account) — self-pickups/admin edits are excluded outright inside
        // matchDeliveryAgent and shouldn't inflate this count.
        const rawName = (s.scannedBy || '').trim();
        if (rawName && !NON_AGENT_DELIVERY_MARKERS.has(rawName) && !isNonAgentDeliveredNote(s.notes)) {
          unattributedOrders++;
        }
        continue;
      }

      const agg = perAgent.get(agent.id);
      if (how === 'first-name') agg.firstNameMatches++;
      if (classified.type === 'PICKUP') { agg.totalPickups++; impressionEvents++; impressionCases.add(s.caseId); }
      else agg.totalDeliveries++;
      agg.cases.add(s.caseId);
      if (s.case?.clinic?.name) agg.clinics.add(s.case.clinic.name);
      const day = localDayKey(s.scannedAt);
      agg.dailyCounts[day] = (agg.dailyCounts[day] || 0) + 1;
      if (!agg.lastActiveAt || s.scannedAt > agg.lastActiveAt) agg.lastActiveAt = s.scannedAt;
    }

    // "Every order (pickup + delivery) the lab handled in that filter" —
    // attributed + unattributed — is the denominator for each agent's
    // share below.
    const totalLabOrders = [...perAgent.values()].reduce((sum, a) => sum + a.totalPickups + a.totalDeliveries, 0) + unattributedOrders;

    // Where every DELIVERED entry in the range went, so the drivers' deliveries can be checked against the lab-wide
    // "Delivered" figure: some deliveries are legitimately nobody's trip (the clinic collected it, a historical entry,
    // a payment note) and some are made by an admin on the driver's behalf.
    const deliveredRows = await prisma.caseStage.findMany({
      where: { stageName: 'DELIVERED', scannedAt: { gte: dateFrom, lte: dateTo } },
      select: { scannedBy: true, notes: true, caseId: true },
    });
    const recon = { deliveredEntries: deliveredRows.length, distinctCasesDelivered: new Set(deliveredRows.map(r => r.caseId)).size,
      byDrivers: 0, selfPickup: 0, historicalEntry: 0, paymentNote: 0, adminOrSystem: 0, unmatched: 0 };
    for (const r of deliveredRows) {
      if (isSelfPickupNote(r.notes)) recon.selfPickup++;
      else if (isHistoricalRegistrationNote(r.notes)) recon.historicalEntry++;
      else if (isPaymentCollectionNote(r.notes)) recon.paymentNote++;
      else if (NON_AGENT_DELIVERY_MARKERS.has((r.scannedBy || '').trim())) recon.adminOrSystem++;
      else if (matchDeliveryAgentDetailed(r.scannedBy, r.notes, nameMaps).agent) recon.byDrivers++;
      else recon.unmatched++;
    }

    // Where the NEW cases of the range stand: Analytics' "Total Cases" counts every case created in the range, but only a
    // case whose driver confirmed "Impression arrived at lab" is a credited pickup. Dispatch assigning a driver is not a pickup;
    // a clinic that drops off itself, or a case registered at the lab, never has one.
    const createdRows = await prisma.case.findMany({ where: { createdAt: { gte: dateFrom, lte: dateTo } }, select: { id: true } });
    const createdIds = new Set(createdRows.map(c => c.id));
    const assignStages = createdIds.size === 0 ? [] : await prisma.caseStage.findMany({
      where: { stageName: 'PICKUP_ASSIGNED', case: { createdAt: { gte: dateFrom, lte: dateTo } } },
      select: { caseId: true, notes: true },
    });
    const seen = new Map();
    for (const st of assignStages) {
      const k = seen.get(st.caseId) || { confirmed: false, selfDropOff: false, assigned: false };
      if (st.notes === PICKUP_IMPRESSION_NOTE) k.confirmed = true;
      else if (/^self drop-off/i.test(st.notes || '')) k.selfDropOff = true;
      else if (/^pickup assigned to/i.test(st.notes || '')) k.assigned = true;
      seen.set(st.caseId, k);
    }
    let newConfirmed = 0, newSelfDropOff = 0, newAssignedOnly = 0;
    for (const id of createdIds) {
      const k = seen.get(id);
      if (!k) continue;
      if (k.confirmed) newConfirmed++; else if (k.selfDropOff) newSelfDropOff++; else if (k.assigned) newAssignedOnly++;
    }
    const pickupReconciliation = {
      newCases: createdIds.size,
      newCasesPickedUpConfirmed: newConfirmed,
      newCasesSelfDropOff: newSelfDropOff,
      newCasesAssignedNotConfirmed: newAssignedOnly,
      newCasesOther: createdIds.size - newConfirmed - newSelfDropOff - newAssignedOnly,
      impressionPickups: impressionEvents,
      impressionCases: impressionCases.size,
      impressionFromEarlierCases: [...impressionCases].filter(id => !createdIds.has(id)).length,
    };

    const result = {
      range: { from: dateFrom.toISOString(), to: dateTo.toISOString() },
      unattributedOrders,
      deliveryReconciliation: recon,
      pickupReconciliation,
      totalLabOrders,
      agents: [...perAgent.values()].map(a => {
        const activeDays = Object.keys(a.dailyCounts).length;
        const totalOrders = a.totalPickups + a.totalDeliveries;
        return {
          id: a.id, name: a.name, isActive: a.isActive, station: a.station,
          totalPickups: a.totalPickups,
          totalDeliveries: a.totalDeliveries,
          totalOrders,
          uniqueCases: a.cases.size,
          firstNameMatches: a.firstNameMatches,
          uniqueClinics: a.clinics.size,
          activeDays,
          avgPerActiveDay: activeDays > 0 ? Math.round((totalOrders / activeDays) * 10) / 10 : 0,
          shareOfTotalPercent: totalLabOrders > 0 ? Math.round((totalOrders / totalLabOrders) * 1000) / 10 : null,
          dailyCounts: a.dailyCounts,
          lastActiveAt: a.lastActiveAt,
        };
      }).sort((a, b) => b.totalOrders - a.totalOrders),
    };

    await appCache.set(cacheKey, result);
    return result;
}

router.get('/delivery-performance', protect, restrict('ADMIN'), async (req, res) => {
  try {
    res.json(await computeDeliveryPerformance(req.query));
  } catch (err) {
    console.error('[delivery-performance]', err);
    res.status(500).json({ error: 'Could not load delivery performance.' });
  }
});

// ── GET /api/dashboard/clinic-balances ──────────────────
// Per-clinic outstanding payment totals for Finance dashboard
async function computeClinicBalances() {
  const cacheKey = 'payments:clinic-balances';
  const cached = await appCache.get(cacheKey);
  if (cached) return cached;

  // Case-driven and using the same outstandingOwed() rule as the Finance, Admin
  // and Trusted Partners figures, so this tab always adds up to them.
  const delivered = await prisma.case.findMany({
    where: { status: 'DELIVERED' },
    select: {
      id: true, caseNumber: true, patientName: true, workType: true, units: true, dueDate: true,
      deliveryDate: true, createdAt: true, status: true, totalAmount: true,
      payment: { select: { status: true, amount: true, amountReceived: true, updatedAt: true } },
      clinic: { select: { id: true, name: true, isExcluded: true } },
    },
    orderBy: { deliveryDate: 'desc' },
  });

  const clinicMap = {};
  for (const c of delivered) {
    const remaining = outstandingOwed(c);
    if (remaining <= 0 || !c.clinic) continue;
    const clinic = c.clinic;
    if (!clinicMap[clinic.id]) {
      clinicMap[clinic.id] = {
        id: clinic.id, name: clinic.name, isExcluded: clinic.isExcluded,
        pendingCount: 0, pendingAmount: 0, cases: [],
      };
    }
    clinicMap[clinic.id].pendingCount++;
    clinicMap[clinic.id].pendingAmount += remaining;
    clinicMap[clinic.id].cases.push({
      caseId: c.id, caseNumber: c.caseNumber,
      patientName: c.patientName, workType: c.workType,
      units: c.units, dueDate: c.dueDate,
      deliveryDate: c.deliveryDate, createdAt: c.createdAt,
      paymentStatus: c.payment?.status || 'PENDING', amount: remaining,
      amountReceived: c.payment?.amountReceived || 0, updatedAt: c.payment?.updatedAt || c.deliveryDate,
    });
  }

  const balances = Object.values(clinicMap)
    .sort((a, b) => b.pendingAmount - a.pendingAmount);

  await appCache.set(cacheKey, balances);
  return balances;
}

router.get('/clinic-balances', protect, restrict('ADMIN', 'FINANCE'), async (req, res) => {
  try {
    res.json(await computeClinicBalances());
  } catch (err) {
    console.error('[clinic-balances]', err);
    res.status(500).json({ error: 'Could not load clinic balances.' });
  }
});

// ── GET /api/dashboard/trusted-partners-summary ──────────
// Per-clinic aggregated stats for trusted partner (isExcluded) clinics
async function computeTrustedPartnersSummary() {
  const cacheKey = 'payments:trusted-summary';
  const cached = await appCache.get(cacheKey);
  if (cached) return cached;

  const clinics = await prisma.clinic.findMany({
      where: { isExcluded: true, isActive: true },
      select: {
        id: true, name: true, phone: true, address: true,
        billingCycle: true, billingAnchor: true, lastBilledAt: true,
        cases: {
          select: {
            id: true, status: true, units: true, createdAt: true, totalAmount: true,
            payment: { select: { status: true, amount: true, amountReceived: true } }
          }
        }
      },
      orderBy: { name: 'asc' },
    });

    // Compute the next bill date from cycle + anchor + lastBilledAt (or createdAt baseline)
    const computeNextBill = (cycle, anchor, lastBilledAt) => {
      if (!cycle || cycle === 'NONE' || cycle === 'CUSTOM') return null;
      const base = lastBilledAt ? new Date(lastBilledAt) : new Date();
      const next = new Date(base);
      if (cycle === 'WEEKLY')      next.setDate(base.getDate() + 7);
      else if (cycle === 'FORTNIGHTLY') next.setDate(base.getDate() + 14);
      else if (cycle === 'MONTHLY') {
        next.setMonth(base.getMonth() + 1);
        if (anchor != null) next.setDate(Math.min(anchor, 28));
      }
      return next;
    };

    // "In Progress" = actively being worked in the lab (excludes pre-lab pickup
    // statuses and terminal states so the count is meaningful for clinic reports)
    const IN_PROGRESS_STATUSES = new Set([
      'CASE_ACCEPTED','PLASTER_DEPARTMENT','MARGIN_DEPARTMENT','SCANNING','DESIGNING',
      'MILLING_SINTERING','RESIN_3D_PRINTING','METAL_3D_PRINTING','METAL_FINISHING',
      'OPAQUE_APPLICATION','CERAMIC_LAYERING','ZIRCONIA_FITTING_FINISHING','GLAZING',
      'THERMO_PRESS','TRIMMING','QUALITY_CHECK','PAYMENT_INVOICING',
      'READY_TO_DISPATCH','OUT_FOR_DELIVERY',
    ]);

    const summary = clinics.map(clinic => {
      const cases = clinic.cases;
      const totalOrders     = cases.length;
      const totalUnits      = cases.reduce((s, c) => s + (c.units || 0), 0);
      const deliveredOrders = cases.filter(c => c.status === 'DELIVERED').length;
      const inProgress      = cases.filter(c => IN_PROGRESS_STATUSES.has(c.status)).length;
      // Case.totalAmount, not Payment.amount, is the source of truth for
      // what a case is billed for — Payment.amount is meant to mirror it
      // but isn't reliably kept in sync on every write path (confirmed:
      // some delivered cases have Payment.amount left null, or stale from
      // before a later price edit, while Case.totalAmount is correct).
      // Using Payment.amount here silently dropped/undercounted real
      // outstanding balances that the "Generate Bill" statement (which
      // already sources from Case.totalAmount) correctly showed.
      const totalRevenue    = cases.reduce((s, c) => s + (c.totalAmount || 0), 0);
      // Paid so far = full amount for VERIFIED cases + any partial amountReceived
      // collected on cases still awaiting the rest of their balance.
      const paymentsReceived = cases.reduce((s, c) => s + paidOf(c), 0);
      // Only count outstanding where an amount has actually been billed —
      // cases with no totalAmount yet would inflate the count with Br 0
      // entries. Outstanding = what's still owed (billed amount minus any
      // partial collected), exclusive of in-progress cases — only unpaid
      // balances on DELIVERED cases count.
      const outstandingCases = cases.filter(c => outstandingOwed(c) > 0);
      const outstanding      = outstandingCases.reduce((s, c) => s + outstandingOwed(c), 0);
      const outstandingCount = outstandingCases.length;

      // Aging — days since the oldest unpaid case was created
      const oldestOutstanding = outstandingCases.reduce(
        (oldest, c) => (!oldest || new Date(c.createdAt) < new Date(oldest) ? c.createdAt : oldest), null);
      const oldestAgeDays = oldestOutstanding
        ? Math.floor((Date.now() - new Date(oldestOutstanding).getTime()) / 86_400_000)
        : 0;

      const nextBillDate = computeNextBill(clinic.billingCycle, clinic.billingAnchor, clinic.lastBilledAt);
      const billOverdue  = nextBillDate ? nextBillDate < new Date() : false;

      return {
        id: clinic.id, name: clinic.name, phone: clinic.phone, address: clinic.address,
        totalOrders, totalUnits, deliveredOrders, inProgress,
        totalRevenue, paymentsReceived, outstanding, outstandingCount, oldestAgeDays,
        billingCycle: clinic.billingCycle || 'NONE', billingAnchor: clinic.billingAnchor,
        lastBilledAt: clinic.lastBilledAt, nextBillDate, billOverdue,
      };
    }).filter(c => c.totalOrders > 0)
      .sort((a, b) => b.outstanding - a.outstanding);

    await appCache.set(cacheKey, summary);
    return summary;
}

router.get('/trusted-partners-summary', protect, restrict('ADMIN', 'FINANCE', 'FINANCE_AP'), async (req, res) => {
  try {
    res.json(await computeTrustedPartnersSummary());
  } catch (err) {
    console.error('[trusted-partners-summary]', err);
    res.status(500).json({ error: 'Could not load trusted partners summary.' });
  }
});

// ── POST /api/dashboard/run-workflow-test ─────────────────
// End-to-end workflow test: creates a real test case, walks it through every
// stage, verifies status at each step, then cleans up. ADMIN only.
router.post('/run-workflow-test', protect, restrict('ADMIN'), async (req, res) => {
  const steps = [];
  let caseId = null;

  const pass = (step, detail = '') => steps.push({ step, status: 'PASS', detail });
  const fail = (step, detail)       => steps.push({ step, status: 'FAIL', detail });

  const check = async (step, fn) => {
    try {
      const result = await fn();
      pass(step, result || '');
      return true;
    } catch (err) {
      fail(step, err.message || String(err));
      return false;
    }
  };

  // Fixed IDs from real DB
  const CLINIC_ID   = '8928d9b4-01c2-44f3-87f8-7309294217b6';
  const DELIVERY_ID = '96399573-4007-4440-b24b-d480668914ff';
  const FINANCE_ID  = 'cf8068a4-58cf-4ead-b23b-0272087870ab';
  const WORK_TYPE   = 'Full Contoured Zirconia';

  try {

    // ── STEP 1: Create phone order (dispatch) ────────────────
    await check('1. Create phone order (PENDING_PICKUP)', async () => {
      const c = await prisma.case.create({
        data: {
          caseNumber:   null,
          patientName:  'TEST PATIENT - WORKFLOW',
          workType:     WORK_TYPE,
          clinicId:     CLINIC_ID,
          status:       'PENDING_PICKUP',
          deliveryType: 'NORMAL',
          dueDate:      new Date(Date.now() + 5 * 86400000),
        }
      });
      caseId = c.id;
      await prisma.payment.create({ data: { caseId, status: 'PENDING' } });
      await prisma.caseStage.create({ data: { caseId, stageName: 'PENDING_PICKUP', scannedBy: 'TEST', notes: 'Workflow test order' } });
      if (c.status !== 'PENDING_PICKUP') throw new Error(`Expected PENDING_PICKUP, got ${c.status}`);
      if (c.caseNumber !== null) throw new Error('caseNumber should be null before acceptance');
      return `Case created id=${caseId}`;
    });

    // ── STEP 2: Dispatch assigns pickup driver ───────────────
    await check('2. Assign pickup driver → PICKUP_ASSIGNED', async () => {
      await prisma.case.update({ where: { id: caseId }, data: { assignedDeliveryId: DELIVERY_ID, status: 'PICKUP_ASSIGNED' } });
      const c = await prisma.case.findUnique({ where: { id: caseId } });
      if (c.status !== 'PICKUP_ASSIGNED') throw new Error(`Expected PICKUP_ASSIGNED, got ${c.status}`);
      if (!c.assignedDeliveryId) throw new Error('assignedDeliveryId should be set');
      return 'Driver assigned';
    });

    // ── STEP 3: Driver marks impression collected (clears driver) ──
    await check('3. Driver collects impression → PICKUP_ASSIGNED + no driver (arrived at lab)', async () => {
      await prisma.case.update({ where: { id: caseId }, data: { assignedDeliveryId: null } });
      await prisma.caseStage.create({ data: { caseId, stageName: 'PICKUP_ASSIGNED', scannedBy: 'TEST_DRIVER', notes: 'Impression arrived at lab — awaiting receptionist acceptance' } });
      const c = await prisma.case.findUnique({ where: { id: caseId } });
      if (c.status !== 'PICKUP_ASSIGNED') throw new Error(`Status should stay PICKUP_ASSIGNED, got ${c.status}`);
      if (c.assignedDeliveryId !== null) throw new Error('assignedDeliveryId should be cleared (null)');
      return 'arrivedAtLab condition: PICKUP_ASSIGNED + assignedDeliveryId=null ✓';
    });

    // ── STEP 4: Receptionist accepts → CASE_ACCEPTED + scan number ──
    await check('4. Receptionist accepts → CASE_ACCEPTED + scan number generated', async () => {
      // Generate case number
      const yy = String(new Date().getFullYear()).slice(-2);
      const prefix = `YDL${yy}`;
      const last = await prisma.case.findFirst({ where: { caseNumber: { startsWith: prefix } }, orderBy: { caseNumber: 'desc' }, select: { caseNumber: true } });
      const lastNum = last ? parseInt(last.caseNumber.slice(prefix.length), 10) || 0 : 0;
      const caseNumber = `${prefix}${String(lastNum + 1).padStart(6, '0')}`;

      await prisma.case.update({
        where: { id: caseId },
        data: { status: 'CASE_ACCEPTED', caseNumber, shade: 'A2', doctorName: 'Dr. Test', doctorPhone: '+251 900 000 000', workType: WORK_TYPE, totalAmount: 2500, dueDate: new Date(Date.now() + 5 * 86400000) }
      });
      await prisma.caseStage.create({ data: { caseId, stageName: 'CASE_ACCEPTED', scannedBy: 'TEST_RECEPTION', notes: 'Accepted by receptionist' } });

      const c = await prisma.case.findUnique({ where: { id: caseId } });
      if (c.status !== 'CASE_ACCEPTED')    throw new Error(`Expected CASE_ACCEPTED, got ${c.status}`);
      if (!c.caseNumber)                   throw new Error('caseNumber should be assigned on acceptance');
      if (c.shade !== 'A2')                throw new Error('shade not saved');
      if (c.totalAmount !== 2500)          throw new Error('totalAmount not saved');
      return `caseNumber=${c.caseNumber}, shade=${c.shade}, amount=Br ${c.totalAmount}`;
    });

    // ── STEP 5: Lab stages (abbreviated — plaster → milling → QC) ──
    const labStages = ['PLASTER_DEPARTMENT', 'SCANNING', 'DESIGNING', 'MILLING_SINTERING', 'QUALITY_CHECK'];
    for (const stage of labStages) {
      await check(`5. Lab stage: ${stage}`, async () => {
        await prisma.case.update({ where: { id: caseId }, data: { status: stage } });
        await prisma.caseStage.create({ data: { caseId, stageName: stage, scannedBy: 'TEST_LAB', notes: `Test stage: ${stage}` } });
        const c = await prisma.case.findUnique({ where: { id: caseId } });
        if (c.status !== stage) throw new Error(`Expected ${stage}, got ${c.status}`);
        return `Status = ${stage}`;
      });
    }

    // ── STEP 6: QC → auto-advance to READY_TO_DISPATCH ─────
    await check('6. QC auto-advance → READY_TO_DISPATCH', async () => {
      // Simulate what scan.js does
      await prisma.case.update({ where: { id: caseId }, data: { status: 'READY_TO_DISPATCH' } });
      await prisma.caseStage.create({ data: { caseId, stageName: 'QUALITY_CHECK', scannedBy: 'TEST_QC', notes: 'QC passed' } });
      await prisma.caseStage.create({ data: { caseId, stageName: 'READY_TO_DISPATCH', scannedBy: 'System', notes: 'QC passed — moved to dispatch queue' } });
      const c = await prisma.case.findUnique({ where: { id: caseId }, include: { payment: true } });
      if (c.status !== 'READY_TO_DISPATCH') throw new Error(`Expected READY_TO_DISPATCH, got ${c.status}`);
      if (c.payment?.status === 'VERIFIED') throw new Error('Payment should NOT be verified yet — should be in Ready for Delivery tab');
      return `Status=READY_TO_DISPATCH, paymentStatus=${c.payment?.status} → appears in 'Ready for Delivery' (awaiting payment) ✓`;
    });

    // ── STEP 7: Finance requests payment ────────────────────
    await check('7. Finance requests payment → PAYMENT_REQUESTED', async () => {
      await prisma.payment.update({ where: { caseId }, data: { status: 'PAYMENT_REQUESTED', amount: 2500 } });
      await prisma.case.update({ where: { id: caseId }, data: { paymentStatus: 'PAYMENT_REQUESTED' } });
      const c = await prisma.case.findUnique({ where: { id: caseId } });
      if (c.paymentStatus !== 'PAYMENT_REQUESTED') throw new Error(`Expected PAYMENT_REQUESTED, got ${c.paymentStatus}`);
      return 'Payment requested, amount=Br 2500';
    });

    // ── STEP 8: Finance verifies payment → VERIFIED ─────────
    await check('8. Finance verifies payment → VERIFIED (moves to Ready for Dispatch)', async () => {
      await prisma.payment.update({ where: { caseId }, data: { status: 'VERIFIED', verifiedAt: new Date(), verifiedById: FINANCE_ID, invoiceNumber: `INV-${caseId.slice(0,8)}` } });
      await prisma.case.update({ where: { id: caseId }, data: { paymentStatus: 'VERIFIED' } });
      const c = await prisma.case.findUnique({ where: { id: caseId }, include: { payment: true } });
      if (c.paymentStatus !== 'VERIFIED')           throw new Error(`Case paymentStatus should be VERIFIED, got ${c.paymentStatus}`);
      if (c.payment?.status !== 'VERIFIED')         throw new Error(`Payment.status should be VERIFIED, got ${c.payment?.status}`);
      if (c.status !== 'READY_TO_DISPATCH')         throw new Error(`Status should stay READY_TO_DISPATCH, got ${c.status}`);
      return `paymentStatus=VERIFIED, invoiceNumber=${c.payment?.invoiceNumber} → now in 'Ready for Dispatch' ✓`;
    });

    // ── STEP 9: Dispatch assigns delivery driver → OUT_FOR_DELIVERY ──
    await check('9. Dispatch sends out → OUT_FOR_DELIVERY + driver assigned', async () => {
      await prisma.case.update({ where: { id: caseId }, data: { status: 'OUT_FOR_DELIVERY', assignedDeliveryId: DELIVERY_ID } });
      await prisma.caseStage.create({ data: { caseId, stageName: 'OUT_FOR_DELIVERY', scannedBy: 'TEST_DISPATCH', notes: 'Dispatched to delivery driver' } });
      const c = await prisma.case.findUnique({ where: { id: caseId } });
      if (c.status !== 'OUT_FOR_DELIVERY') throw new Error(`Expected OUT_FOR_DELIVERY, got ${c.status}`);
      if (!c.assignedDeliveryId) throw new Error('Driver should be assigned');
      return 'Case OUT_FOR_DELIVERY, driver assigned';
    });

    // ── STEP 10: Delivery driver marks delivered ─────────────
    await check('10. Delivery staff marks delivered → DELIVERED', async () => {
      const now = new Date();
      await prisma.case.update({ where: { id: caseId }, data: { status: 'DELIVERED', deliveryDate: now } });
      await prisma.caseStage.create({ data: { caseId, stageName: 'DELIVERED', scannedBy: 'TEST_DRIVER', notes: 'Delivered to clinic' } });
      try {
        await prisma.deliveryLog.create({ data: { caseId, deliveryById: DELIVERY_ID, deliveredAt: now } });
      } catch (_) {} // DeliveryLog may have pickedUpAt NOT NULL — ignore if schema requires it
      const c = await prisma.case.findUnique({ where: { id: caseId } });
      if (c.status !== 'DELIVERED') throw new Error(`Expected DELIVERED, got ${c.status}`);
      if (!c.deliveryDate) throw new Error('deliveryDate should be set');
      return `Status=DELIVERED, deliveryDate=${format(c.deliveryDate, 'dd MMM yyyy HH:mm')}`;
    });

    // ── STEP 11: Final state verification ───────────────────
    await check('11. Final state audit', async () => {
      const c = await prisma.case.findUnique({
        where: { id: caseId },
        include: { payment: true, stages: { orderBy: { scannedAt: 'asc' } } }
      });
      const checks = [
        ['status=DELIVERED',             c.status === 'DELIVERED'],
        ['caseNumber assigned',          !!c.caseNumber],
        ['shade set',                    !!c.shade],
        ['totalAmount set',              c.totalAmount === 2500],
        ['paymentStatus=VERIFIED',       c.paymentStatus === 'VERIFIED'],
        ['payment.status=VERIFIED',      c.payment?.status === 'VERIFIED'],
        ['deliveryDate set',             !!c.deliveryDate],
        ['stage count >= 10',            c.stages.length >= 10],
      ];
      const failed = checks.filter(([, ok]) => !ok).map(([label]) => label);
      if (failed.length) throw new Error(`Failed checks: ${failed.join(', ')}`);
      return `All ${checks.length} final checks passed. Stage history has ${c.stages.length} entries.`;
    });

  } finally {
    // ── CLEANUP: delete test case and related records ────────
    if (caseId) {
      try {
        await prisma.$transaction([
          prisma.caseStage.deleteMany({ where: { caseId } }),
          prisma.deliveryLog.deleteMany({ where: { caseId } }),
          prisma.payment.deleteMany({ where: { caseId } }),
          prisma.case.delete({ where: { id: caseId } }),
        ]);
        pass('12. Cleanup', 'Test case and all related records deleted');
      } catch (err) {
        fail('12. Cleanup', err.message);
      }
    }
  }

  const passed = steps.filter(s => s.status === 'PASS').length;
  const failed = steps.filter(s => s.status === 'FAIL').length;
  const allPassed = failed === 0;

  res.json({
    result: allPassed ? '✅ ALL TESTS PASSED' : `❌ ${failed} TEST(S) FAILED`,
    summary: `${passed} passed, ${failed} failed out of ${steps.length} steps`,
    steps,
  });
});

// helper used inside test
function format(date, fmt) {
  const d = new Date(date);
  const pad = n => String(n).padStart(2, '0');
  return fmt
    .replace('dd',   pad(d.getDate()))
    .replace('MMM',  ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getMonth()])
    .replace('yyyy', d.getFullYear())
    .replace('HH',   pad(d.getHours()))
    .replace('mm',   pad(d.getMinutes()));
}

// Attached onto the router object (harmless — Router() is just a function/
// object) so the Telegram bot's tool layer (services/botTools.js) can
// import the exact same query logic every route above uses, in-process —
// no HTTP hop, no duplicated Prisma queries, and the bot can never report a
// number that disagrees with what these endpoints themselves return.
Object.assign(router, {
  computeDashboardSummary,
  computeFinanceReport,
  computeCasesByStatus,
  computeAdminAnalytics,
  computeLabPerformance,
  computeDeliveryPerformance,
  computeClinicBalances,
  computeTrustedPartnersSummary,
});

// ── Data health: do the dashboards agree, and is the data they read sane? ──
// GET /api/dashboard/reconcile   (ADMIN)
// Computes "outstanding" straight from the cases with the shared rule, then
// compares every screen that reports it. Also lists data problems that make
// figures drift (impossible delivery dates, payment amounts that no longer
// match their case, case/payment status out of step).
const UNPAID_PAY = ['PENDING', 'PAYMENT_REQUESTED', 'SCREENSHOT_UPLOADED', 'REJECTED'];
// The checks only look at cases that have finished production — ready to
// dispatch, out for delivery, or delivered. A case still in the lab is often
// mid-pricing (accepted, amount still being settled), which flagged it as a
// "problem" that was really just work in progress.
const HEALTH_SCOPE = ['READY_TO_DISPATCH', 'OUT_FOR_DELIVERY', 'DELIVERED'];

async function findAmountMismatches() {
  const rows = await prisma.case.findMany({
    where: { status: { in: HEALTH_SCOPE }, totalAmount: { gt: 0 }, payment: { is: { status: { in: UNPAID_PAY } } } },
    select: { id: true, caseNumber: true, totalAmount: true, status: true, clinic: { select: { name: true } }, payment: { select: { amount: true } } },
  });
  return rows.filter(r => r.payment && r.payment.amount !== r.totalAmount);
}

router.get('/reconcile', protect, restrict('ADMIN'), async (req, res) => {
  try {
    // Drop cached figures first so a stale cache is never reported as a mismatch.
    await invalidate('payments:*', 'dashboard:analytics:*');
    const today = new Date().toISOString().slice(0, 10);
    const [delivered, finance, trusted, balances, admin] = await Promise.all([
      prisma.case.findMany({
        where: { status: 'DELIVERED' },
        select: { status: true, totalAmount: true, payment: { select: { status: true, amount: true, amountReceived: true } } },
      }),
      computeFinanceReport({}),
      computeTrustedPartnersSummary(),
      computeClinicBalances(),
      computeAdminAnalytics({ from: '2020-01-01', to: today }),
    ]);

    let expectedCount = 0, expectedAmount = 0;
    for (const c of delivered) {
      const owed = outstandingOwed(c);
      if (owed > 0) { expectedCount += 1; expectedAmount += owed; }
    }
    const sum = (arr, f) => arr.reduce((s, x) => s + f(x), 0);
    const figures = [
      { name: 'Finance Dashboard — Pending', count: finance.pending.count, amount: finance.pending.amount },
      { name: 'Admin Dashboard — Outstanding (All Time)', count: admin.kpi.outstandingCount, amount: admin.kpi.outstandingAmount },
      { name: 'Trusted Partners — Outstanding', count: sum(trusted, c => c.outstandingCount), amount: sum(trusted, c => c.outstanding) },
      { name: 'Finance — Clinic Balances', count: sum(balances, b => b.pendingCount), amount: sum(balances, b => b.pendingAmount) },
    ].map(f => ({ ...f, ok: f.count === expectedCount && Math.abs(f.amount - expectedAmount) < 0.01 }));

    const now = new Date();
    const [badDates, mismatches, statusRows] = await Promise.all([
      prisma.case.findMany({
        where: { status: 'DELIVERED', OR: [{ deliveryDate: null }, { deliveryDate: { lt: new Date('2020-01-01') } }, { deliveryDate: { gt: new Date(now.getTime() + 2 * 86_400_000) } }] },
        select: { id: true, caseNumber: true, deliveryDate: true, clinic: { select: { name: true } } },
        take: 200,
      }),
      findAmountMismatches(),
      prisma.case.findMany({
        where: { payment: { isNot: null }, status: { in: HEALTH_SCOPE } },
        select: { id: true, caseNumber: true, paymentStatus: true, payment: { select: { status: true } }, clinic: { select: { name: true } } },
      }),
    ]);
    const statusMismatch = statusRows.filter(r => r.payment && r.payment.status !== r.paymentStatus);

    const sample = (arr, f) => arr.slice(0, 15).map(f);
    res.json({
      checkedAt: new Date(),
      scope: 'Ready to dispatch, out for delivery and delivered cases',
      expected: { count: expectedCount, amount: expectedAmount },
      figures,
      allAgree: figures.every(f => f.ok),
      anomalies: [
        {
          key: 'badDeliveryDates', title: 'Delivered cases with an impossible delivery date',
          hint: 'Missing, before 2020, or in the future — these drop out of date-filtered dashboards. Fix the date on the case.',
          count: badDates.length,
          samples: sample(badDates, r => ({ caseNumber: r.caseNumber, clinic: r.clinic?.name, detail: r.deliveryDate ? new Date(r.deliveryDate).toISOString().slice(0, 10) : 'no date' })),
        },
        {
          key: 'amountMismatch', title: 'Unpaid cases whose payment amount differs from the case total',
          hint: 'The case total is treated as correct. "Sync amounts" sets the payment amount to match.',
          count: mismatches.length, fixable: true,
          samples: sample(mismatches, r => ({ caseNumber: r.caseNumber, clinic: r.clinic?.name, detail: `case Br ${r.totalAmount} vs payment Br ${r.payment.amount}` })),
        },
        {
          key: 'statusMismatch', title: 'Case payment status out of step with its payment record',
          hint: 'The case and its payment disagree about whether it is paid. Review each one.',
          count: statusMismatch.length,
          samples: sample(statusMismatch, r => ({ caseNumber: r.caseNumber, clinic: r.clinic?.name, detail: `case ${r.paymentStatus} vs payment ${r.payment.status}` })),
        },
      ],
    });
  } catch (err) {
    console.error('[reconcile]', err);
    res.status(500).json({ error: 'Could not run the data check.' });
  }
});

// POST /api/dashboard/reconcile/sync-amounts  (ADMIN)
// Sets an unpaid case's payment amount to its case total where they differ.
router.post('/reconcile/sync-amounts', protect, restrict('ADMIN'), async (req, res) => {
  try {
    const rows = await findAmountMismatches();
    await prisma.$transaction(rows.map(r => prisma.payment.update({ where: { caseId: r.id }, data: { amount: r.totalAmount } })));
    await invalidate('cases:*', 'payments:*', 'dashboard:summary', 'dashboard:analytics:*');
    res.json({ success: true, fixed: rows.length });
  } catch (err) {
    console.error('[reconcile sync-amounts]', err);
    res.status(500).json({ error: 'Could not sync amounts.' });
  }
});

module.exports = router;
