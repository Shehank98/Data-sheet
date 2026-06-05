'use strict';

const XLSX = require('xlsx');
const { normalize } = require('./similarity');

/**
 * Parse an uploaded spreadsheet buffer. Uses only the FIRST sheet (per the
 * agreed product decision). Returns headers + rows as an array-of-arrays.
 *
 * Throws an Error with a user-friendly message on failure.
 */
function parseWorkbook(buffer) {
  let wb;
  try {
    wb = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  } catch (e) {
    throw new Error('Could not read the file. Please upload a valid .xlsx, .xls or .csv file.');
  }
  if (!wb.SheetNames || wb.SheetNames.length === 0) {
    throw new Error('The workbook contains no sheets.');
  }
  const sheetName = wb.SheetNames[0];
  const ws = wb.Sheets[sheetName];
  if (!ws) throw new Error('The first sheet could not be read.');

  // header:1 => array of arrays. defval keeps column alignment for blank cells.
  const matrix = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null });
  // Drop fully-empty leading rows, then take the first non-empty row as header.
  let headerIdx = matrix.findIndex(
    (r) => Array.isArray(r) && r.some((c) => c !== null && String(c).trim() !== '')
  );
  if (headerIdx === -1) throw new Error('The sheet appears to be empty.');

  const headerRow = matrix[headerIdx].map((h, i) =>
    h === null || String(h).trim() === '' ? `Column ${i + 1}` : String(h).trim()
  );
  const headers = headerRow;
  const width = headers.length;

  const rows = [];
  for (let i = headerIdx + 1; i < matrix.length; i++) {
    const r = matrix[i];
    if (!Array.isArray(r)) continue;
    if (!r.some((c) => c !== null && String(c).trim() !== '')) continue; // skip blank rows
    // Normalize row width to header width.
    const row = new Array(width);
    for (let c = 0; c < width; c++) row[c] = r[c] === undefined ? null : r[c];
    rows.push(row);
  }

  if (rows.length === 0) throw new Error('No data rows were found beneath the header.');

  return { sheetName, headers, rows, rowCount: rows.length };
}

/**
 * Compute unique values per column. Caps the per-column list to `cap`
 * (default 2000) to keep the JSON payload bounded, but always returns the
 * true unique count.
 */
function uniqueValuesByColumn(headers, rows, cap = 2000) {
  const out = {};
  for (let c = 0; c < headers.length; c++) {
    const set = new Set();
    for (let r = 0; r < rows.length; r++) {
      const v = rows[r][c];
      if (v === null || v === undefined || String(v).trim() === '') continue;
      set.add(typeof v === 'number' ? v : String(v).trim());
    }
    const values = Array.from(set);
    out[headers[c]] = {
      count: values.length,
      sample: values.slice(0, cap)
    };
  }
  return out;
}

/** Fuzzy-match a target label against the headers, return best column index. */
function detectColumn(headers, candidates) {
  const normCands = candidates.map((c) => normalize(c));
  let best = -1;
  let bestScore = 0;
  headers.forEach((h, i) => {
    const nh = normalize(h);
    for (const nc of normCands) {
      let score = 0;
      if (nh === nc) score = 1;
      else if (nh.includes(nc) || nc.includes(nh)) score = 0.8;
      else {
        const ht = new Set(nh.split(' '));
        const ct = new Set(nc.split(' '));
        let inter = 0;
        for (const t of ct) if (ht.has(t)) inter++;
        score = inter / Math.max(1, new Set([...ht, ...ct]).size);
      }
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
    }
  });
  return bestScore >= 0.5 ? best : -1;
}

/** Auto-detect the four required columns. Returns header names (or null). */
function autoDetectMapping(headers) {
  const pick = (i) => (i >= 0 ? headers[i] : null);
  return {
    year: pick(detectColumn(headers, ['Year'])),
    mediaGroup: pick(detectColumn(headers, ['Media Group', 'MediaGroup', 'Station', 'Media Owner'])),
    channel: pick(detectColumn(headers, ['Channel', 'Channel Name', 'Programme', 'Program'])),
    scheduleValue: pick(
      detectColumn(headers, ['Schedule Value', 'Spend', 'Value', 'Amount', 'Cost'])
    )
  };
}

function colIndex(headers, name) {
  return headers.indexOf(name);
}

function toNumber(v) {
  if (typeof v === 'number') return isFinite(v) ? v : null;
  if (v === null || v === undefined) return null;
  const s = String(v).replace(/[, ]/g, '').replace(/[^0-9.\-eE]/g, '');
  if (s === '' || s === '-' || s === '.') return null;
  const n = parseFloat(s);
  return isFinite(n) ? n : null;
}

/**
 * Validate that the chosen Schedule Value column is mostly numeric.
 * Returns { total, numeric, nonNumeric, nonNumericPct, warn }.
 */
function validateNumericColumn(headers, rows, valueHeader) {
  const idx = colIndex(headers, valueHeader);
  let numeric = 0;
  let nonNumeric = 0;
  for (let r = 0; r < rows.length; r++) {
    const v = rows[r][idx];
    if (v === null || v === undefined || String(v).trim() === '') continue; // blanks ignored
    if (toNumber(v) === null) nonNumeric++;
    else numeric++;
  }
  const counted = numeric + nonNumeric;
  const pct = counted === 0 ? 0 : (nonNumeric / counted) * 100;
  return {
    total: rows.length,
    numeric,
    nonNumeric,
    nonNumericPct: Math.round(pct * 10) / 10,
    warn: pct > 20
  };
}

module.exports = {
  XLSX,
  parseWorkbook,
  uniqueValuesByColumn,
  autoDetectMapping,
  detectColumn,
  colIndex,
  toNumber,
  validateNumericColumn
};
