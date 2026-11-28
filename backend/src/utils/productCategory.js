// Product categories for the Admin Dashboard breakdown (table, charts, export).
// Cases carry free-text work types, so one product shows up under several
// spellings ("Zirconia", "ZIRCONIA", "Zircona"…). Each variant below rolls up
// into one category under its recommended name; anything not listed keeps its
// own name. Keys are lower-case and trimmed.
const CATEGORY_OF = {};
const group = (name, variants) => { for (const v of [name, ...variants]) CATEGORY_OF[v.toLowerCase()] = name; };

group('Zirconia',           ['zircona']);
group('Ye-Almaz Aligner',   ['clear aligner', 'aligner']);
group('Flexible Denture',   ['fexible denture']);
group('Zirconia Veneer',    ['veneer', 'veneer by zirconia', 'veneer zirconia']);
group('Night Guard',        ['mouth guard']);
group('Temporary',          ['temporary crown']);
group('Metal Coping',       ['mettal coping', 'metal copping', 'copping metal', 'coping', 'metal']);
group('Invisible Retainer', ['retainer', 'orthodontic retainer']);
// "TBD" is the placeholder Dispatch puts on a pickup/phone order before anyone
// knows the work type; the receptionist replaces it when accepting the case.
// The ones left are orders that were cancelled or rejected before acceptance.
group('Not specified (order never accepted)', ['tbd']);

function productCategory(workType) {
  const key = String(workType || '').trim().toLowerCase();
  if (!key) return 'Other';
  return CATEGORY_OF[key] || String(workType).trim();
}

module.exports = { productCategory };
