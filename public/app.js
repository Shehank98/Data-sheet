'use strict';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const state = {
  step: 1,
  maxReached: 1,
  headers: [],
  rowCount: 0,
  sheetName: '',
  uniqueValues: {},
  suggestedMapping: {},
  mapping: null,
  mgData: null,      // { groups:[{id,canonical,members:[]}], ungrouped:[] }
  chData: null,
  chParents: {},
  report: null,
  pivotSort: { col: 'total', dir: 'desc' },
  pivotFilter: ''
};

let groupId = 1;
const nextId = () => `g${groupId++}`;

// ---------------------------------------------------------------------------
// Tiny DOM helpers
// ---------------------------------------------------------------------------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const el = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
};
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const nf0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

function toast(msg, kind = '') {
  const t = $('#toast');
  t.className = 'toast ' + kind;
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), 3200);
}

function showLoading(text = 'Working…') {
  $('#loadingText').textContent = text;
  $('#loading').hidden = false;
}
function hideLoading() { $('#loading').hidden = true; }

// Promise-based confirmation modal
function confirmModal(title, body) {
  return new Promise((resolve) => {
    $('#modalTitle').textContent = title;
    $('#modalBody').innerHTML = body;
    const m = $('#modal');
    m.hidden = false;
    const done = (val) => {
      m.hidden = true;
      $('#modalConfirm').onclick = null;
      $('#modalCancel').onclick = null;
      resolve(val);
    };
    $('#modalConfirm').onclick = () => done(true);
    $('#modalCancel').onclick = () => done(false);
  });
}

// ---------------------------------------------------------------------------
// API wrapper
// ---------------------------------------------------------------------------
async function api(url, opts = {}, loadingText) {
  if (loadingText) showLoading(loadingText);
  try {
    const res = await fetch(url, opts);
    if (res.status === 440) {
      const j = await res.json().catch(() => ({}));
      toast(j.error || 'Session expired. Please re-upload.', 'error');
      goStep(1, true);
      throw new Error('session-expired');
    }
    if (!res.ok) {
      const j = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(j.error || 'Request failed');
    }
    return res;
  } finally {
    if (loadingText) hideLoading();
  }
}
const apiJson = async (url, opts, lt) => (await api(url, opts, lt)).json();
const postJson = (url, body, lt) =>
  apiJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, lt);

// ---------------------------------------------------------------------------
// Stepper / navigation
// ---------------------------------------------------------------------------
function goStep(n, force) {
  // Forward navigation (the normal flow) is always allowed. Jumping ahead via
  // the step bar is restricted separately in the stepper click handler.
  state.step = n;
  state.maxReached = Math.max(state.maxReached, n);
  $$('.panel').forEach((p) => (p.hidden = Number(p.dataset.panel) !== n));
  $$('.step').forEach((s) => {
    const sn = Number(s.dataset.step);
    s.classList.toggle('active', sn === n);
    s.classList.toggle('done', sn < state.maxReached && sn !== n);
  });
  window.scrollTo({ top: 0, behavior: 'smooth' });
  updateAttn();
}

function updateAttn() {
  const set = (step, count) => {
    const a = $(`.step[data-step="${step}"] .attn`);
    if (count > 0) { a.hidden = false; a.textContent = count; }
    else a.hidden = true;
  };
  set(3, state.mgData ? state.mgData.ungrouped.length : 0);
  set(4, state.chData ? state.chData.ungrouped.length : 0);
}

// ---------------------------------------------------------------------------
// STEP 1 — Upload
// ---------------------------------------------------------------------------
function initUpload() {
  const dz = $('#dropzone');
  const input = $('#fileInput');
  dz.addEventListener('click', () => input.click());
  dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') input.click(); });
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('drag'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('drag'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('drag');
    if (e.dataTransfer.files.length) handleUpload(e.dataTransfer.files[0]);
  });
  input.addEventListener('change', () => { if (input.files.length) handleUpload(input.files[0]); });
}

async function handleUpload(file) {
  const fd = new FormData();
  fd.append('file', file);
  let data;
  try {
    data = await apiJson('/api/upload', { method: 'POST', body: fd }, 'Parsing your file…');
  } catch (e) {
    if (e.message !== 'session-expired') {
      $('#uploadSummary').hidden = false;
      $('#uploadSummary').className = 'error-box';
      $('#uploadSummary').textContent = e.message;
    }
    return;
  }
  Object.assign(state, {
    headers: data.headers,
    rowCount: data.rowCount,
    sheetName: data.sheetName,
    uniqueValues: data.uniqueValues,
    suggestedMapping: data.suggestedMapping,
    mapping: null, mgData: null, chData: null, report: null
  });

  const s = $('#uploadSummary');
  s.className = 'summary';
  s.hidden = false;
  s.innerHTML = `
    <div class="kv"><b>${esc(data.sheetName)}</b><span>Sheet</span></div>
    <div class="kv"><b>${nf0.format(data.rowCount)}</b><span>Rows</span></div>
    <div class="kv"><b>${data.headers.length}</b><span>Columns</span></div>
    <div class="kv"><b>${esc(file.name)}</b><span>File</span></div>`;

  buildMapStep();
  toast('File parsed successfully', 'success');
  goStep(2);
}

// ---------------------------------------------------------------------------
// STEP 2 — Map columns
// ---------------------------------------------------------------------------
function buildMapStep() {
  const fields = ['year', 'mediaGroup', 'channel', 'scheduleValue'];
  fields.forEach((f) => {
    const sel = $(`#map-${f}`);
    sel.innerHTML = '<option value="">— select —</option>' +
      state.headers.map((h) => {
        const meta = state.uniqueValues[h];
        const label = `${esc(h)}${meta ? ` (${meta.count} unique)` : ''}`;
        return `<option value="${esc(h)}">${label}</option>`;
      }).join('');
    const guess = state.suggestedMapping[f];
    if (guess) sel.value = guess;
  });
}

async function submitMapping() {
  const mapping = {
    year: $('#map-year').value,
    mediaGroup: $('#map-mediaGroup').value,
    channel: $('#map-channel').value,
    scheduleValue: $('#map-scheduleValue').value
  };
  const vals = Object.values(mapping);
  if (vals.some((v) => !v)) { toast('Please map all four columns.', 'error'); return; }
  if (new Set(vals).size !== vals.length) { toast('Each column must be mapped to a different field.', 'error'); return; }

  let res;
  try {
    res = await postJson('/api/map', mapping, 'Validating columns…');
  } catch (e) { if (e.message !== 'session-expired') toast(e.message, 'error'); return; }

  state.mapping = res.mapping;
  const w = $('#mapWarning');
  if (res.validation && res.validation.warn) {
    w.hidden = false;
    w.textContent = `⚠ ${res.validation.nonNumericPct}% of "${mapping.scheduleValue}" values are non-numeric ` +
      `(${nf0.format(res.validation.nonNumeric)} of ${nf0.format(res.validation.numeric + res.validation.nonNumeric)}). ` +
      `Non-numeric values are treated as 0 in the pivot.`;
  } else {
    w.hidden = true;
  }

  await loadMediaGroups();
}

// ---------------------------------------------------------------------------
// STEP 3 / 4 — Grouping component
// ---------------------------------------------------------------------------
function suggestionToData(result) {
  const groups = result.groups.map((g) => ({ id: nextId(), canonical: g.canonical, members: g.members.slice() }));
  // Every name that had no match becomes its own single-member group, so each
  // media group / channel is represented as a group (some with 1 name, some
  // with several). Nothing is left sitting in "Ungrouped" by default.
  for (const name of result.ungrouped) {
    groups.push({ id: nextId(), canonical: name, members: [name] });
  }
  return { groups, ungrouped: [] };
}

async function loadMediaGroups() {
  let result;
  try {
    result = await apiJson('/api/suggest/mediagroups', {}, 'Finding similar Media Group names…');
  } catch (e) { if (e.message !== 'session-expired') toast(e.message, 'error'); return; }
  state.mgData = suggestionToData(result);
  state.chParentsForMg = null;
  renderGrouper('grouper-3', state.mgData, {}, 'mediaGroup');
  goStep(3);
}

async function loadChannels() {
  // Persist media-group decisions first so channel parents reflect cleaning.
  await persistGroups('mediagroups', state.mgData);
  let result;
  try {
    result = await apiJson('/api/suggest/channels', {}, 'Finding similar Channel names…');
  } catch (e) { if (e.message !== 'session-expired') toast(e.message, 'error'); return; }
  state.chData = suggestionToData(result);
  state.chParents = result.parents || {};
  renderGrouper('grouper-4', state.chData, state.chParents, 'channel');
  goStep(4);
}

// Renders (and wires) a grouper into the given container id.
function renderGrouper(containerId, data, parents, kind) {
  const host = document.getElementById(containerId);
  host.innerHTML = '';

  // toolbar
  const toolbar = el('div', 'grouper-toolbar');
  toolbar.innerHTML = `
    <div class="badges">
      <span class="badge">Groups <b class="g-count"></b></span>
      <span class="badge ungrouped">Ungrouped <b class="u-count"></b></span>
    </div>
    <div class="spacer"></div>
    <button class="ghost-btn act-new">+ New Group</button>
    <button class="ghost-btn act-suggest">↻ Auto-suggest remaining</button>
    <button class="ghost-btn act-singles">Each ungrouped → own group</button>
    <button class="primary-btn act-confirm">Confirm &amp; continue →</button>`;
  host.appendChild(toolbar);

  const grid = el('div', 'grouper');
  grid.innerHTML = `
    <div class="ungrouped-panel" data-drop="ungrouped">
      <div class="col-head"><h3>Ungrouped</h3><button class="link-btn act-selall">Select all shown</button></div>
      <input type="search" class="search-ung" placeholder="Search ungrouped…" />
      <div class="sel-bar" hidden>
        <span class="sel-count"></span>
        <button class="primary-btn small act-group-sel">Group selected</button>
        <button class="ghost-btn small act-clear-sel">Clear</button>
      </div>
      <div class="chip-list ung-list"></div>
    </div>
    <div class="groups-panel" data-drop="panel">
      <div class="col-head"><h3>Suggested groups</h3></div>
      <input type="search" class="search-grp" placeholder="Search groups (name or member)…" />
      <div class="groups-grid"></div>
    </div>`;
  host.appendChild(grid);

  const ctx = { host, data, parents, kind, search: '', groupSearch: '', selected: new Set() };

  // events
  toolbar.querySelector('.act-new').onclick = () => {
    data.groups.unshift({ id: nextId(), canonical: 'New Group', members: [] });
    rerender(ctx);
  };
  toolbar.querySelector('.act-suggest').onclick = () => autoSuggestRemaining(ctx);
  toolbar.querySelector('.act-singles').onclick = () => {
    // Turn every remaining ungrouped name into its own single-member group card.
    if (ctx.data.ungrouped.length === 0) { toast('Nothing ungrouped.', ''); return; }
    const n = ctx.data.ungrouped.length;
    for (const name of ctx.data.ungrouped) {
      ctx.data.groups.push({ id: nextId(), canonical: name, members: [name] });
    }
    ctx.data.ungrouped = [];
    rerender(ctx);
    toast(`Created ${n} single-name group${n === 1 ? '' : 's'}.`, 'success');
  };
  toolbar.querySelector('.act-confirm').onclick = () => confirmGrouping(ctx);
  grid.querySelector('.search-ung').addEventListener('input', (e) => {
    ctx.search = e.target.value.toLowerCase();
    renderUngrouped(ctx);
  });
  grid.querySelector('.act-selall').onclick = () => {
    shownUngrouped(ctx).forEach((n) => ctx.selected.add(n));
    renderUngrouped(ctx);
  };
  grid.querySelector('.act-clear-sel').onclick = () => { ctx.selected.clear(); renderUngrouped(ctx); };
  grid.querySelector('.act-group-sel').onclick = () => groupSelected(ctx);
  grid.querySelector('.search-grp').addEventListener('input', (e) => {
    ctx.groupSearch = e.target.value.toLowerCase();
    renderGroups(ctx);
  });

  wireDnd(ctx);
  rerender(ctx);
  host._ctx = ctx;
}

function chipHtml(name, opts = {}) {
  const parent = opts.parent ? `<span class="chip-parent">· ${esc(opts.parent)}</span>` : '';
  const x = opts.removable ? `<span class="chip-x" title="Remove">✕</span>` : '';
  const cls = 'chip' + (opts.canonical ? ' canonical' : '') + (opts.selected ? ' selected' : '');
  return `<div class="${cls}" data-name="${esc(name)}"${opts.group ? ` data-group="${opts.group}"` : ''}>` +
    `<span class="chip-label" title="${esc(name)}">${esc(name)}</span>${parent}${x}</div>`;
}

// Ungrouped names currently visible under the active search filter.
function shownUngrouped(ctx) {
  const term = ctx.search;
  return ctx.data.ungrouped
    .filter((n) => !term || n.toLowerCase().includes(term))
    .sort((a, b) => a.localeCompare(b));
}

function renderUngrouped(ctx) {
  const list = $('.ung-list', ctx.host);
  const items = shownUngrouped(ctx);
  // Drop names that are no longer ungrouped from the selection set.
  for (const n of [...ctx.selected]) if (!ctx.data.ungrouped.includes(n)) ctx.selected.delete(n);

  list.innerHTML = items.map((n) => chipHtml(n, { parent: ctx.parents[n], selected: ctx.selected.has(n) })).join('') ||
    '<span class="muted" style="font-size:12px">Nothing here — every name is in a group.</span>';
  $('.u-count', ctx.host).textContent = ctx.data.ungrouped.length;

  // Selection bar
  const bar = $('.sel-bar', ctx.host);
  const count = ctx.selected.size;
  bar.hidden = count === 0;
  if (count > 0) $('.sel-count', ctx.host).textContent = `${count} selected`;
}

// Group all currently-selected ungrouped names into one new group.
function groupSelected(ctx) {
  const names = [...ctx.selected].filter((n) => ctx.data.ungrouped.includes(n));
  if (names.length === 0) { toast('Select some chips first.', ''); return; }
  names.sort((a, b) => b.length - a.length || a.localeCompare(b));
  ctx.data.groups.unshift({ id: nextId(), canonical: names[0], members: names });
  ctx.data.ungrouped = ctx.data.ungrouped.filter((n) => !ctx.selected.has(n));
  ctx.selected.clear();
  rerender(ctx);
  toast(`Grouped ${names.length} names.`, 'success');
}

function renderGroups(ctx) {
  const grid = $('.groups-grid', ctx.host);
  const term = ctx.groupSearch;
  const shown = term
    ? ctx.data.groups.filter((g) =>
        g.canonical.toLowerCase().includes(term) ||
        g.members.some((m) => m.toLowerCase().includes(term)))
    : ctx.data.groups;
  grid.innerHTML = shown.map((g) => {
    const chips = g.members.map((m) => chipHtml(m, {
      group: g.id, removable: true, canonical: m === g.canonical, parent: ctx.parents[m]
    })).join('');
    return `<div class="group-card" data-drop="group" data-group="${g.id}">
      <div class="gc-head">
        <input class="canonical-input" value="${esc(g.canonical)}" data-group="${g.id}" />
        <button class="gc-remove" data-group="${g.id}" title="Delete group">🗑</button>
      </div>
      <div class="gc-count">${g.members.length} member${g.members.length === 1 ? '' : 's'}</div>
      <div class="chip-list">${chips}</div>
    </div>`;
  }).join('') || `<span class="muted" style="font-size:12px">${term ? 'No groups match your search.' : 'No groups yet. Drag chips together or click “+ New Group”.'}</span>`;
  $('.g-count', ctx.host).textContent = term ? `${shown.length}/${ctx.data.groups.length}` : ctx.data.groups.length;

  // wire canonical inputs + remove buttons
  $$('.canonical-input', ctx.host).forEach((inp) => {
    inp.onchange = () => {
      const g = ctx.data.groups.find((x) => x.id === inp.dataset.group);
      if (g) g.canonical = inp.value.trim() || g.members[0] || 'Group';
    };
  });
  $$('.gc-remove', ctx.host).forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.group;
      const g = ctx.data.groups.find((x) => x.id === id);
      if (g) {
        ctx.data.ungrouped.push(...g.members);
        ctx.data.groups = ctx.data.groups.filter((x) => x.id !== id);
      }
      rerender(ctx);
    };
  });
}

function rerender(ctx) {
  renderGroups(ctx);
  renderUngrouped(ctx);
  updateAttn();
}

// ---- Drag & drop (pointer events: mouse + touch) --------------------------
function wireDnd(ctx) {
  const host = ctx.host;
  let drag = null;

  const ghost = $('#dragGhost');
  const showGhost = (name) => { ghost.textContent = name; ghost.hidden = false; };
  const moveGhost = (x, y) => { ghost.style.left = x + 'px'; ghost.style.top = y + 'px'; };
  const hideGhost = () => { ghost.hidden = true; };

  const clearHot = () => $$('.drop-hot', host).forEach((e) => e.classList.remove('drop-hot'));
  const dropTargetAt = (x, y) => {
    const stack = document.elementsFromPoint(x, y);
    for (const e of stack) {
      const t = e.closest('[data-drop]');
      if (t && host.contains(t)) return t;
    }
    return null;
  };

  host.addEventListener('pointerdown', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    if (e.target.closest('.chip-x')) return; // handled by click
    drag = { name: chip.dataset.name, from: chip.dataset.group || null, chip, sx: e.clientX, sy: e.clientY, active: false, pid: e.pointerId };
    try { chip.setPointerCapture(e.pointerId); } catch (_) {}
  });

  host.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.active) {
      if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 6) return;
      drag.active = true;
      drag.chip.classList.add('dragging');
      showGhost(drag.name);
    }
    moveGhost(e.clientX, e.clientY);
    clearHot();
    const t = dropTargetAt(e.clientX, e.clientY);
    if (t) t.classList.add('drop-hot');
  });

  const endDrag = (e) => {
    if (!drag) return;
    if (drag.active) {
      const t = dropTargetAt(e.clientX, e.clientY);
      applyDrop(ctx, drag, t);
    } else if (drag.from) {
      // click on a group member → make it the canonical name
      const g = ctx.data.groups.find((x) => x.id === drag.from);
      if (g) { g.canonical = drag.name; rerender(ctx); }
    } else {
      // click on an ungrouped chip → toggle its selection
      if (ctx.selected.has(drag.name)) ctx.selected.delete(drag.name);
      else ctx.selected.add(drag.name);
      renderUngrouped(ctx);
    }
    hideGhost();
    clearHot();
    if (drag.chip) drag.chip.classList.remove('dragging');
    drag = null;
  };
  host.addEventListener('pointerup', endDrag);
  host.addEventListener('pointercancel', () => { if (drag) { hideGhost(); clearHot(); if (drag.chip) drag.chip.classList.remove('dragging'); drag = null; } });

  // remove member chip via ✕
  host.addEventListener('click', (e) => {
    const x = e.target.closest('.chip-x');
    if (!x) return;
    const chip = x.closest('.chip');
    const name = chip.dataset.name;
    const gid = chip.dataset.group;
    const g = ctx.data.groups.find((y) => y.id === gid);
    if (g) {
      g.members = g.members.filter((m) => m !== name);
      if (g.canonical === name) g.canonical = g.members[0] || g.canonical;
      ctx.data.ungrouped.push(name);
      if (g.members.length === 0) ctx.data.groups = ctx.data.groups.filter((y) => y.id !== gid);
      host._ctx.data.groups = ctx.data.groups;
      rerender(ctx);
    }
  });
}

function removeFromSource(ctx, name, fromGroupId) {
  if (fromGroupId) {
    const g = ctx.data.groups.find((x) => x.id === fromGroupId);
    if (g) {
      g.members = g.members.filter((m) => m !== name);
      if (g.canonical === name) g.canonical = g.members[0] || g.canonical;
      if (g.members.length === 0) ctx.data.groups = ctx.data.groups.filter((x) => x.id !== fromGroupId);
    }
  } else {
    ctx.data.ungrouped = ctx.data.ungrouped.filter((n) => n !== name);
  }
}

function applyDrop(ctx, drag, target) {
  const { name, from } = drag;
  let dest;
  if (!target) { return; }
  const dtype = target.dataset.drop;
  if (dtype === 'group') dest = { type: 'group', id: target.dataset.group };
  else if (dtype === 'ungrouped') dest = { type: 'ungrouped' };
  else if (dtype === 'panel') return; // dropped on empty panel area → no-op
  else return;

  if (dest.type === 'group' && dest.id === from) return; // same group
  if (dest.type === 'ungrouped' && !from) return; // already ungrouped

  // If the dragged chip is part of a multi-selection (ungrouped only), move the
  // whole selection at once; otherwise just the single chip.
  let names = [name];
  if (!from && ctx.selected.size > 1 && ctx.selected.has(name)) {
    names = [...ctx.selected].filter((n) => ctx.data.ungrouped.includes(n));
  }

  const destGroup = dest.type === 'group' ? ctx.data.groups.find((x) => x.id === dest.id) : null;
  for (const nm of names) {
    removeFromSource(ctx, nm, from);
    if (destGroup) {
      if (!destGroup.members.includes(nm)) destGroup.members.push(nm);
    } else if (!ctx.data.ungrouped.includes(nm)) {
      ctx.data.ungrouped.push(nm);
    }
  }
  ctx.selected.clear();
  rerender(ctx);
}

async function autoSuggestRemaining(ctx) {
  if (ctx.data.ungrouped.length < 2) { toast('Not enough ungrouped items to suggest.', ''); return; }
  let result;
  try {
    result = await postJson('/api/suggest-remaining', { names: ctx.data.ungrouped }, 'Re-running similarity…');
  } catch (e) { if (e.message !== 'session-expired') toast(e.message, 'error'); return; }
  const newGroups = result.groups.map((g) => ({ id: nextId(), canonical: g.canonical, members: g.members.slice() }));
  if (newGroups.length === 0) { toast('No further matches found.', ''); return; }
  ctx.data.groups = ctx.data.groups.concat(newGroups);
  ctx.data.ungrouped = result.ungrouped.slice();
  ctx.host._ctx.data = ctx.data;
  rerender(ctx);
  toast(`Added ${newGroups.length} more group${newGroups.length === 1 ? '' : 's'}.`, 'success');
}

async function persistGroups(which, data) {
  const groups = data.groups
    .filter((g) => g.members.length > 0)
    .map((g) => ({ canonical: (g.canonical || '').trim() || g.members[0], members: g.members }));
  await postJson(`/api/groups/${which}`, { groups }, 'Saving groups…');
}

async function confirmGrouping(ctx) {
  const G = ctx.data.groups.length;
  const U = ctx.data.ungrouped.length;
  const kindLabel = ctx.kind === 'channel' ? 'Channel' : 'Media Group';
  const ok = await confirmModal(
    `Confirm ${kindLabel} groups`,
    `You have <b>${G}</b> group${G === 1 ? '' : 's'} and <b>${U}</b> ungrouped item${U === 1 ? '' : 's'} ` +
    `(each ungrouped item will be treated as its own group). Proceed?`
  );
  if (!ok) return;

  if (ctx.kind === 'mediaGroup') {
    await persistGroups('mediagroups', ctx.data);
    await loadChannels();
  } else {
    await persistGroups('channels', ctx.data);
    await loadReport();
  }
}

// ---------------------------------------------------------------------------
// STEP 5 — Report
// ---------------------------------------------------------------------------
async function loadReport() {
  let r;
  try {
    r = await apiJson('/api/report', {}, 'Building pivot report…');
  } catch (e) { if (e.message !== 'session-expired') toast(e.message, 'error'); return; }
  state.report = r;

  // populate filter
  const filter = $('#pivotFilter');
  filter.innerHTML = '<option value="">All Media Groups</option>' +
    r.pivot.mediaGroups.map((m) => `<option value="${esc(m.name)}">${esc(m.name)}</option>`).join('');
  state.pivotFilter = '';
  filter.value = '';

  renderPivot();
  renderPreview();
  goStep(5);
}

function renderPivot() {
  const { pivot } = state.report;
  const table = $('#pivotTable');
  const years = pivot.years;
  const cols = [{ key: 'mediaGroup', label: 'Media Group' }, { key: 'channel', label: 'Channel' }]
    .concat(years.map((y, i) => ({ key: `y${i}`, label: String(y), num: true })))
    .concat([{ key: 'total', label: 'Total', num: true }]);

  const sort = state.pivotSort;
  const arrow = (key) => sort.col === key ? `<span class="arrow">${sort.dir === 'asc' ? '▲' : '▼'}</span>` : '';
  let html = '<thead><tr>' + cols.map((c) =>
    `<th class="${c.num ? 'num' : ''}" data-col="${c.key}">${esc(c.label)}${arrow(c.key)}</th>`).join('') + '</tr></thead><tbody>';

  // sorting helpers
  const colVal = (entryVals, total, key) => {
    if (key === 'total') return total;
    if (key.startsWith('y')) return entryVals[Number(key.slice(1))] || 0;
    return null;
  };
  const dir = sort.dir === 'asc' ? 1 : -1;

  let groups = pivot.mediaGroups.slice();
  if (state.pivotFilter) groups = groups.filter((g) => g.name === state.pivotFilter);

  // sort media groups
  if (sort.col === 'mediaGroup' || sort.col === 'channel') {
    groups.sort((a, b) => dir * a.name.localeCompare(b.name));
  } else {
    groups.sort((a, b) => dir * (colVal(a.subtotal, a.subtotalTotal, sort.col) - colVal(b.subtotal, b.subtotalTotal, sort.col)));
  }

  for (const g of groups) {
    let channels = g.channels.slice();
    if (sort.col === 'channel' || sort.col === 'mediaGroup') {
      channels.sort((a, b) => dir * a.name.localeCompare(b.name));
    } else {
      channels.sort((a, b) => dir * (colVal(a.values, a.total, sort.col) - colVal(b.values, b.total, sort.col)));
    }
    for (const ch of channels) {
      html += '<tr>' +
        `<td class="mg-cell">${esc(g.name)}</td>` +
        `<td class="indent">${esc(ch.name)}</td>` +
        ch.values.map((v) => `<td class="num">${nf0.format(v)}</td>`).join('') +
        `<td class="num">${nf0.format(ch.total)}</td></tr>`;
    }
    html += '<tr class="subtotal">' +
      `<td colspan="2">${esc(g.name)} — Subtotal</td>` +
      g.subtotal.map((v) => `<td class="num">${nf0.format(v)}</td>`).join('') +
      `<td class="num">${nf0.format(g.subtotalTotal)}</td></tr>`;
  }

  html += '<tr class="grand">' +
    '<td colspan="2">GRAND TOTAL</td>' +
    pivot.grand.values.map((v) => `<td class="num">${nf0.format(v)}</td>`).join('') +
    `<td class="num">${nf0.format(pivot.grand.total)}</td></tr>`;

  html += '</tbody>';
  table.innerHTML = html;

  $$('th', table).forEach((th) => {
    th.onclick = () => {
      const key = th.dataset.col;
      if (state.pivotSort.col === key) state.pivotSort.dir = state.pivotSort.dir === 'asc' ? 'desc' : 'asc';
      else state.pivotSort = { col: key, dir: key === 'mediaGroup' || key === 'channel' ? 'asc' : 'desc' };
      renderPivot();
    };
  });

  $('#pivotMeta').textContent = `${groups.length} media group${groups.length === 1 ? '' : 's'} · ${years.length} year column${years.length === 1 ? '' : 's'}`;
}

function renderPreview() {
  const { preview } = state.report;
  const table = $('#previewTable');
  let html = '<thead><tr>' + preview.headers.map((h) => `<th>${esc(h)}</th>`).join('') + '</tr></thead><tbody>';
  for (const row of preview.rows) {
    html += '<tr>' + preview.headers.map((_, i) => {
      const v = row[i];
      const isNum = typeof v === 'number';
      return `<td class="${isNum ? 'num' : ''}">${esc(isNum ? nf0.format(v) : (v == null ? '' : v))}</td>`;
    }).join('') + '</tr>';
  }
  html += '</tbody>';
  table.innerHTML = html;
  $('#previewMeta').textContent = `Showing first ${preview.rows.length} of ${nf0.format(preview.totalRows)} cleaned rows.`;
}

function download(url) {
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// ---------------------------------------------------------------------------
// Wire up static controls
// ---------------------------------------------------------------------------
function init() {
  initUpload();

  $('#mapBackBtn').onclick = () => goStep(1);
  $('#mapNextBtn').onclick = submitMapping;

  // stepper navigation (only backward to reached steps)
  $$('.step').forEach((s) => s.addEventListener('click', () => {
    const n = Number(s.dataset.step);
    if (n <= state.maxReached) goStep(n);
  }));

  $('#resetBtn').onclick = async () => {
    const ok = await confirmModal('Reset', 'Discard everything and start over?');
    if (ok) location.reload();
  };

  // tabs
  $$('.tab').forEach((t) => t.onclick = () => {
    $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
    $$('.tab-body').forEach((b) => (b.hidden = b.dataset.tabbody !== t.dataset.tab));
  });

  $('#pivotFilter').onchange = (e) => { state.pivotFilter = e.target.value; renderPivot(); };
  $('#dlPivot').onclick = () => download('/api/export/pivot');
  $('#dlCleaned').onclick = () => download('/api/export/cleaned');
  $('#reportBackBtn').onclick = () => goStep(4);

  // Keepalive: ping the server periodically so the session never expires while
  // the tab is open (grouping happens in-browser with no server calls).
  setInterval(() => { fetch('/api/session').catch(() => {}); }, 4 * 60 * 1000);

  goStep(1);
}

// Surface any uncaught error/rejection as a toast (so failures are never silent)
// and make sure the loading overlay can never get stuck covering the page.
window.addEventListener('error', (e) => {
  if ($('#loading')) $('#loading').hidden = true;
  toast('Error: ' + (e.message || 'unexpected'), 'error');
});
window.addEventListener('unhandledrejection', (e) => {
  if ($('#loading')) $('#loading').hidden = true;
  const m = (e.reason && e.reason.message) || String(e.reason || 'unexpected');
  if (m !== 'session-expired') toast('Error: ' + m, 'error');
});

// Run init whether or not DOMContentLoaded has already fired.
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
