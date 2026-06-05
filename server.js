'use strict';

const path = require('path');
const express = require('express');
const session = require('express-session');
const multer = require('multer');

const { suggestGroups } = require('./lib/similarity');
const {
  parseWorkbook,
  uniqueValuesByColumn,
  autoDetectMapping,
  validateNumericColumn,
  colIndex
} = require('./lib/excel');
const {
  buildPivot,
  buildPreview,
  exportPivotWorkbook,
  exportCleanedWorkbook
} = require('./lib/report');
const store = require('./lib/store');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '2mb' }));

app.use(
  session({
    name: 'mpc.sid',
    secret: process.env.SESSION_SECRET || 'media-plan-cleaner-dev-secret',
    resave: false,
    saveUninitialized: true,
    rolling: true, // reset the 30-min idle window on every request
    cookie: { maxAge: store.TTL_MS, httpOnly: true, sameSite: 'lax' }
  })
);

// Upload handling — file kept entirely in memory, never written to disk.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 } // 50 MB
});

// ---- helpers ---------------------------------------------------------------

function getData(req) {
  return store.get(req.sessionID);
}

/** Guard: require a parsed dataset in the session, else 440 (session expired). */
function requireData(req, res) {
  const d = getData(req);
  if (!d || !d.parsed) {
    res.status(440).json({ error: 'Your session has expired or no file is loaded. Please re-upload your file.' });
    return null;
  }
  return d;
}

function asyncRoute(fn) {
  return (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
    console.error(err);
    if (!res.headersSent) res.status(500).json({ error: err.message || 'Internal server error.' });
  });
}

// ---- routes ----------------------------------------------------------------

app.get('/api/session', (req, res) => {
  const d = getData(req);
  res.json({ hasData: !!(d && d.parsed) });
});

// STEP 1 — Upload & parse
app.post(
  '/api/upload',
  upload.single('file'),
  asyncRoute((req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: 'No file received. Please choose a .xlsx, .xls or .csv file.' });
    }
    let parsed;
    try {
      parsed = parseWorkbook(req.file.buffer);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }

    const uniques = uniqueValuesByColumn(parsed.headers, parsed.rows);
    const suggestedMapping = autoDetectMapping(parsed.headers);

    store.set(req.sessionID, { parsed, mapping: null, mgGroups: null, chGroups: null });

    res.json({
      sheetName: parsed.sheetName,
      headers: parsed.headers,
      rowCount: parsed.rowCount,
      uniqueValues: uniques,
      suggestedMapping
    });
  })
);

// STEP 2 — Column mapping
app.post(
  '/api/map',
  asyncRoute((req, res) => {
    const d = requireData(req, res);
    if (!d) return;
    const { year, mediaGroup, channel, scheduleValue } = req.body || {};
    const mapping = { year, mediaGroup, channel, scheduleValue };

    const missing = Object.entries(mapping)
      .filter(([, v]) => !v || colIndex(d.parsed.headers, v) < 0)
      .map(([k]) => k);
    if (missing.length) {
      return res.status(400).json({ error: `Please map a valid column for: ${missing.join(', ')}.` });
    }

    const validation = validateNumericColumn(d.parsed.headers, d.parsed.rows, scheduleValue);
    store.update(req.sessionID, { mapping });
    res.json({ mapping, validation });
  })
);

// STEP 3 / 4 — initial suggestions
app.get(
  '/api/suggest/mediagroups',
  asyncRoute((req, res) => {
    const d = requireData(req, res);
    if (!d) return;
    if (!d.mapping) return res.status(400).json({ error: 'Map your columns first.' });
    const mgi = colIndex(d.parsed.headers, d.mapping.mediaGroup);
    const names = uniqueColumnValues(d.parsed.rows, mgi);
    const result = suggestGroups(names);
    res.json({ ...result, totalUnique: names.length });
  })
);

app.get(
  '/api/suggest/channels',
  asyncRoute((req, res) => {
    const d = requireData(req, res);
    if (!d) return;
    if (!d.mapping) return res.status(400).json({ error: 'Map your columns first.' });

    const chi = colIndex(d.parsed.headers, d.mapping.channel);
    const mgi = colIndex(d.parsed.headers, d.mapping.mediaGroup);

    // Apply the (already-confirmed) media-group cleaning so the parent label
    // shown next to each channel is the canonical media group.
    const mgMap = mapFromGroups(d.mgGroups);

    const names = uniqueColumnValues(d.parsed.rows, chi);
    const result = suggestGroups(names);

    // Build channel -> set of parent (cleaned) media groups for context.
    const parents = {};
    for (let r = 0; r < d.parsed.rows.length; r++) {
      const chRaw = d.parsed.rows[r][chi];
      if (chRaw === null || chRaw === undefined || String(chRaw).trim() === '') continue;
      const ch = String(chRaw).trim();
      const mgRaw = d.parsed.rows[r][mgi];
      const mg = mgMap.get(String(mgRaw)) || (mgRaw == null ? '' : String(mgRaw).trim());
      if (!parents[ch]) parents[ch] = new Set();
      parents[ch].add(mg);
    }
    const parentLabels = {};
    Object.keys(parents).forEach((ch) => {
      const arr = Array.from(parents[ch]).filter(Boolean);
      parentLabels[ch] = arr.length <= 2 ? arr.join(', ') : `${arr.slice(0, 2).join(', ')} +${arr.length - 2}`;
    });

    res.json({ ...result, totalUnique: names.length, parents: parentLabels });
  })
);

// "Auto-suggest remaining" — re-run similarity over a caller-supplied list.
app.post(
  '/api/suggest-remaining',
  asyncRoute((req, res) => {
    const names = (req.body && req.body.names) || [];
    if (!Array.isArray(names)) return res.status(400).json({ error: 'names must be an array.' });
    res.json(suggestGroups(names));
  })
);

// Persist group decisions
app.post(
  '/api/groups/mediagroups',
  asyncRoute((req, res) => {
    const d = requireData(req, res);
    if (!d) return;
    store.update(req.sessionID, { mgGroups: normalizeGroups(req.body && req.body.groups) });
    res.json({ ok: true });
  })
);

app.post(
  '/api/groups/channels',
  asyncRoute((req, res) => {
    const d = requireData(req, res);
    if (!d) return;
    store.update(req.sessionID, { chGroups: normalizeGroups(req.body && req.body.groups) });
    res.json({ ok: true });
  })
);

// STEP 5 — report (pivot + preview)
app.get(
  '/api/report',
  asyncRoute((req, res) => {
    const d = requireData(req, res);
    if (!d) return;
    if (!d.mapping) return res.status(400).json({ error: 'Map your columns first.' });
    const pivot = buildPivot(d.parsed.headers, d.parsed.rows, d.mapping, d.mgGroups, d.chGroups);
    const preview = buildPreview(d.parsed.headers, d.parsed.rows, d.mapping, d.mgGroups, d.chGroups, 200);
    res.json({ pivot, preview });
  })
);

// Exports — streamed straight to the client, no disk writes.
app.get(
  '/api/export/pivot',
  asyncRoute((req, res) => {
    const d = requireData(req, res);
    if (!d) return;
    const pivot = buildPivot(d.parsed.headers, d.parsed.rows, d.mapping, d.mgGroups, d.chGroups);
    const buf = exportPivotWorkbook(pivot);
    sendXlsx(res, buf, 'pivot-report.xlsx');
  })
);

app.get(
  '/api/export/cleaned',
  asyncRoute((req, res) => {
    const d = requireData(req, res);
    if (!d) return;
    const buf = exportCleanedWorkbook(d.parsed.headers, d.parsed.rows, d.mapping, d.mgGroups, d.chGroups);
    sendXlsx(res, buf, 'cleaned-data.xlsx');
  })
);

// ---- small utilities -------------------------------------------------------

function uniqueColumnValues(rows, idx) {
  const set = new Set();
  for (let r = 0; r < rows.length; r++) {
    const v = rows[r][idx];
    if (v === null || v === undefined || String(v).trim() === '') continue;
    set.add(String(v).trim());
  }
  return Array.from(set);
}

function normalizeGroups(groups) {
  if (!Array.isArray(groups)) return [];
  return groups
    .map((g) => ({
      canonical: (g && g.canonical != null ? String(g.canonical).trim() : '') || (g.members && g.members[0]) || '',
      members: Array.isArray(g && g.members) ? g.members.map(String) : []
    }))
    .filter((g) => g.members.length > 0);
}

function mapFromGroups(groups) {
  const map = new Map();
  for (const g of groups || []) {
    const canonical = (g.canonical && String(g.canonical).trim()) || (g.members && g.members[0]) || '';
    for (const m of g.members || []) map.set(String(m), canonical);
  }
  return map;
}

function sendXlsx(res, buf, filename) {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Length', buf.length);
  res.end(buf);
}

// Static frontend
app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, () => {
  console.log(`Media Plan Cleaner listening on port ${PORT}`);
});
