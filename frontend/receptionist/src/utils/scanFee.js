// 3D file intake fee (Br 500 per scanned arch — the 3D printed model), as the
// New Case forms record it in the notes: "… (Br 1,000 scan fee)". A clinic app
// order carries no price, so the notes are where the fee lives until the
// receptionist accepts and prices the case. Mirrors backend/src/utils/scanFee.js.
const SCAN_FEE_RE = /\(Br\s*([\d,]+(?:\.\d+)?)\s*scan fee\)/i;

// The "3D file intake — Arches scanned: …" line. Older cases start it with 📧
// (removed when the forms switched emoji for icons), so match both.
const INTAKE_LINE_RE = /^(?:📧\s*)?3D file intake\b/i;

export function threeDIntakeLine(notes) {
  const line = (notes || '').split('\n').find(l => INTAKE_LINE_RE.test(l.trim()));
  return line ? line.trim().replace(/^📧\s*/, '') : null;
}

// Just the arches: "Upper & Lower" from "3D file intake — Arches scanned: Upper & Lower (Br 1,000 scan fee)".
export function threeDArches(notes) {
  const line = threeDIntakeLine(notes);
  if (!line) return null;
  const m = /Arches scanned:\s*([^(]+)/i.exec(line);
  return m ? m[1].trim() : '';
}

export function scanFeeFromNotes(notes) {
  const m = SCAN_FEE_RE.exec(notes || '');
  if (!m) return 0;
  const n = parseFloat(m[1].replace(/,/g, ''));
  return Number.isFinite(n) && n > 0 ? n : 0;
}
