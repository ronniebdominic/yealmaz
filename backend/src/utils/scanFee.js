// 3D file intake fee (Br 500 per scanned arch — the 3D printed model).
// Both New Case forms write it into the case notes, e.g.
//   "3D file intake — Arches scanned: Upper & Lower (Br 1,000 scan fee)"
// A clinic app order can't carry a price, so the notes are the only record of
// the fee until the lab accepts and prices the case.
const SCAN_FEE_RE = /\(Br\s*([\d,]+(?:\.\d+)?)\s*scan fee\)/i;

function scanFeeFromNotes(notes) {
  const m = SCAN_FEE_RE.exec(notes || '');
  if (!m) return 0;
  const n = parseFloat(m[1].replace(/,/g, ''));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// For the 2nd+ case of a multi-item order: one scan covers the whole visit, so
// the fee is billed on the first item only. Keep the arch info, drop the amount.
function withoutScanFee(notes) {
  return notes ? notes.replace(SCAN_FEE_RE, '(scan fee billed on the first item)') : notes;
}

module.exports = { scanFeeFromNotes, withoutScanFee };
