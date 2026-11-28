// 3D file intake fee (Br 500 per scanned arch — the 3D printed model), as the
// New Case forms record it in the notes: "… (Br 1,000 scan fee)". A clinic app
// order carries no price, so the notes are where the fee lives until the
// receptionist accepts and prices the case. Mirrors backend/src/utils/scanFee.js.
const SCAN_FEE_RE = /\(Br\s*([\d,]+(?:\.\d+)?)\s*scan fee\)/i;

export function scanFeeFromNotes(notes) {
  const m = SCAN_FEE_RE.exec(notes || '');
  if (!m) return 0;
  const n = parseFloat(m[1].replace(/,/g, ''));
  return Number.isFinite(n) && n > 0 ? n : 0;
}
