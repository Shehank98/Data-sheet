'use strict';

const { XLSX, colIndex, toNumber } = require('./excel');

/**
 * Build a raw -> canonical lookup map from saved group decisions.
 * `groups` is an array of { canonical, members:[raw,...] }.
 * Any raw name not present in a group simply maps to itself at lookup time.
 */
function buildCleanMap(groups) {
  const map = new Map();
  for (const g of groups || []) {
    const canonical = (g.canonical && String(g.canonical).trim()) || (g.members && g.members[0]) || '';
    for (const m of g.members || []) {
      map.set(String(m), canonical);
    }
  }
  return map;
}

function clean(map, raw) {
  if (raw === null || raw === undefined) return '(blank)';
  const key = String(raw);
  return map.has(key) ? map.get(key) : (String(raw).trim() || '(blank)');
}

/**
 * Build the pivot model:
 *   rows  : cleaned Media Group -> cleaned Channel
 *   cols  : each Year in the data
 *   values: SUM of the Schedule Value column
 * Includes per-Media-Group subtotals and a grand total.
 */
function buildPivot(headers, rows, mapping, mgGroups, chGroups) {
  const mgMap = buildCleanMap(mgGroups);
  const chMap = buildCleanMap(chGroups);

  const yi = colIndex(headers, mapping.year);
  const mgi = colIndex(headers, mapping.mediaGroup);
  const chi = colIndex(headers, mapping.channel);
  const svi = colIndex(headers, mapping.scheduleValue);

  const yearSet = new Set();
  // nested: mediaGroup -> channel -> { [year]: sum }
  const tree = new Map();

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const yearRaw = row[yi];
    const year = yearRaw === null || yearRaw === undefined || String(yearRaw).trim() === ''
      ? '(blank)'
      : String(yearRaw).trim();
    yearSet.add(year);

    const mg = clean(mgMap, row[mgi]);
    const ch = clean(chMap, row[chi]);
    const val = toNumber(row[svi]) || 0;

    if (!tree.has(mg)) tree.set(mg, new Map());
    const chMapNode = tree.get(mg);
    if (!chMapNode.has(ch)) chMapNode.set(ch, {});
    const cell = chMapNode.get(ch);
    cell[year] = (cell[year] || 0) + val;
  }

  // Sort years: numeric ascending where possible, blanks last.
  const years = Array.from(yearSet).sort((a, b) => {
    if (a === '(blank)') return 1;
    if (b === '(blank)') return -1;
    const na = Number(a);
    const nb = Number(b);
    if (!isNaN(na) && !isNaN(nb)) return na - nb;
    return String(a).localeCompare(String(b));
  });

  const mediaGroups = [];
  const grand = {};
  years.forEach((y) => (grand[y] = 0));

  for (const [mgName, chMapNode] of tree.entries()) {
    const channels = [];
    const subtotal = {};
    years.forEach((y) => (subtotal[y] = 0));

    for (const [chName, cell] of chMapNode.entries()) {
      const values = years.map((y) => cell[y] || 0);
      const total = values.reduce((a, b) => a + b, 0);
      years.forEach((y) => (subtotal[y] += cell[y] || 0));
      channels.push({ name: chName, values, total });
    }

    channels.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
    const subValues = years.map((y) => subtotal[y]);
    const subTotal = subValues.reduce((a, b) => a + b, 0);
    years.forEach((y) => (grand[y] += subtotal[y]));

    mediaGroups.push({
      name: mgName,
      channels,
      subtotal: subValues,
      subtotalTotal: subTotal
    });
  }

  mediaGroups.sort((a, b) => b.subtotalTotal - a.subtotalTotal || a.name.localeCompare(b.name));

  const grandValues = years.map((y) => grand[y]);
  const grandTotal = grandValues.reduce((a, b) => a + b, 0);

  return {
    years,
    mediaGroups,
    grand: { values: grandValues, total: grandTotal }
  };
}

/**
 * Build a cleaned preview: original columns, but the Media Group and Channel
 * columns replaced with their canonical names. Returns the first `limit` rows.
 */
function buildPreview(headers, rows, mapping, mgGroups, chGroups, limit = 200) {
  const mgMap = buildCleanMap(mgGroups);
  const chMap = buildCleanMap(chGroups);
  const mgi = colIndex(headers, mapping.mediaGroup);
  const chi = colIndex(headers, mapping.channel);

  const out = [];
  const n = Math.min(limit, rows.length);
  for (let r = 0; r < n; r++) {
    const row = rows[r].slice();
    if (mgi >= 0) row[mgi] = clean(mgMap, row[mgi]);
    if (chi >= 0) row[chi] = clean(chMap, row[chi]);
    out.push(row.map((c) => (c instanceof Date ? c.toISOString().slice(0, 10) : c)));
  }
  return { headers, rows: out, totalRows: rows.length };
}

/** Build the full cleaned dataset as a worksheet (array-of-arrays). */
function buildCleanedMatrix(headers, rows, mapping, mgGroups, chGroups) {
  const mgMap = buildCleanMap(mgGroups);
  const chMap = buildCleanMap(chGroups);
  const mgi = colIndex(headers, mapping.mediaGroup);
  const chi = colIndex(headers, mapping.channel);

  const matrix = [headers.slice()];
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r].slice();
    if (mgi >= 0) row[mgi] = clean(mgMap, row[mgi]);
    if (chi >= 0) row[chi] = clean(chMap, row[chi]);
    matrix.push(row);
  }
  return matrix;
}

/** Export the cleaned dataset workbook as a Buffer (no disk writes). */
function exportCleanedWorkbook(headers, rows, mapping, mgGroups, chGroups) {
  const matrix = buildCleanedMatrix(headers, rows, mapping, mgGroups, chGroups);
  const ws = XLSX.utils.aoa_to_sheet(matrix);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Cleaned Data');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

/** Export the pivot (with subtotals + grand total) as a Buffer. */
function exportPivotWorkbook(pivot) {
  const { years, mediaGroups, grand } = pivot;
  const header = ['Media Group', 'Channel', ...years.map((y) => String(y)), 'Total'];
  const aoa = [header];

  for (const mg of mediaGroups) {
    for (const ch of mg.channels) {
      aoa.push([mg.name, ch.name, ...ch.values, ch.total]);
    }
    aoa.push([`${mg.name} — Subtotal`, '', ...mg.subtotal, mg.subtotalTotal]);
  }
  aoa.push(['GRAND TOTAL', '', ...grand.values, grand.total]);

  const ws = XLSX.utils.aoa_to_sheet(aoa);

  // Column widths for readability.
  ws['!cols'] = [{ wch: 34 }, { wch: 28 }, ...years.map(() => ({ wch: 16 })), { wch: 18 }];

  // Apply a numeric format to the value/total columns.
  const range = XLSX.utils.decode_range(ws['!ref']);
  const firstValCol = 2;
  const lastValCol = 2 + years.length; // inclusive of Total
  for (let R = 1; R <= range.e.r; R++) {
    for (let C = firstValCol; C <= lastValCol; C++) {
      const addr = XLSX.utils.encode_cell({ r: R, c: C });
      const cell = ws[addr];
      if (cell && typeof cell.v === 'number') cell.z = '#,##0.00';
    }
  }

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Pivot Report');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

module.exports = {
  buildCleanMap,
  buildPivot,
  buildPreview,
  exportCleanedWorkbook,
  exportPivotWorkbook
};
