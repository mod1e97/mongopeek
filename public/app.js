import { format, scalar } from './format.js';
import { highlight } from './highlight.js';

const $ = id => document.getElementById(id);
function el(tag, className, ...children) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  e.append(...children);
  return e;
}
function icon(name, className = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.setAttribute('class', className);
  svg.append(use);
  return svg;
}

async function api(op, args) {
  let res;
  try {
    res = await fetch('/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op, ...args }) });
  } catch { throw new Error('mongopeek is not running. Start it again with npm start.'); }
  const body = await res.json();
  if (!res.ok) throw new Error(body.error);
  return body;
}

let connections = [];
let at = null;            // { conn, db, coll } being viewed
let mode = 'find';
let view = localStorage.view === 'json' ? 'json' : 'table';
let skip = 0, more = false, docs = [], count = null, busy = false;
let request = 0;          // increases with every query, so late answers to old ones are ignored
let panel = null;         // { before } when editing, { before: null } when inserting
let source = null;        // where the results came from; kind is 'docs', 'indexes' or 'explain'

// Extended JSON wraps numbers, for example {"$numberInt": "5"}
const num = v => Number(v?.$numberInt ?? v?.$numberLong ?? v?.$numberDouble ?? v);
const hashOf = ({ conn, db, coll }) => '#' + [conn, db, coll].map(encodeURIComponent).join('/');

function showError(id, message) {
  $(id).hidden = !message;
  $(id).lastElementChild.textContent = message || '';
}

let toastTimer;
function toast(message) {
  $('toast').textContent = message;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 2000);
}

// Resolves to true only if the user confirms.
function ask(title, text, action) {
  const d = $('ask');
  if (d.open) return Promise.resolve(false);
  $('ask-title').textContent = title;
  $('ask-text').textContent = text;
  $('ask-yes').textContent = action;
  $('ask-yes').className = 'destroy';
  d.returnValue = '';
  d.showModal();
  return new Promise(done => d.addEventListener('close', () => done(d.returnValue === 'yes'), { once: true }));
}

// ---------- sidebar ----------

const dbNodes = [];       // { conn, name, node, button, colls } for the filter; colls is null until loaded

function treeButton(className, iconName, name, box) {
  const b = el('button', className);
  b.type = 'button';
  b.title = name;
  if (box) b.append(icon('chevron', 'chevron'));
  b.append(icon(iconName), el('span', '', name));
  return b;
}

function toggleNode(button, box, load, open) {
  button.setAttribute('aria-expanded', 'false');
  button.onclick = async () => {
    box.hidden = !box.hidden;
    button.setAttribute('aria-expanded', String(!box.hidden));
    if (box.hidden || box.dataset.loaded) return;
    box.dataset.loaded = '1';
    box.replaceChildren(el('div', 'note', 'Loading…'));
    try { box.replaceChildren(...await load()); applySearch(); }
    catch (e) {
      delete box.dataset.loaded;   // opening it again retries
      box.replaceChildren(el('div', 'note red', e.message));
    }
  };
  if (open) button.click();
}

function connNode(c) {
  const box = el('div');
  box.hidden = true;
  const button = treeButton(`conn ${c.color === 'red' || c.color === 'green' ? c.color : ''}`, 'server', c.name, box);
  if (c.readOnly) {
    const tag = el('span', 'tag', icon('lock'), 'Read-only');
    button.append(tag);
  }
  c.button = button;
  toggleNode(button, box, async () => (await api('dbs', { conn: c.name })).map(db => {
    const dbBox = el('div');
    dbBox.hidden = true;
    const dbButton = treeButton('db', 'db', db, dbBox);
    const entry = { conn: c.name, name: db, node: el('div', '', dbButton, dbBox), button: dbButton, colls: null };
    dbNodes.push(entry);
    toggleNode(dbButton, dbBox, async () => {
      const colls = await api('colls', { conn: c.name, db });
      if (!colls.length) return [el('div', 'note', 'No collections')];
      return entry.colls = colls.map(({ name, type }) => {
        const b = treeButton('coll', 'coll', name);
        if (type === 'view') b.append(el('span', 'tag', 'View'));
        b.dataset.hash = hashOf({ conn: c.name, db, coll: name });
        b.onclick = e => {
          if (e.metaKey || e.ctrlKey) return window.open(b.dataset.hash);
          location.hash = b.dataset.hash;
          if (innerWidth <= 640) document.body.classList.add('no-sidebar');
        };
        b.classList.toggle('on', b.dataset.hash === location.hash);
        return b;
      });
    }, at?.conn === c.name && at.db === db);
    return entry.node;
  }), at?.conn === c.name || connections.length === 1);
  return el('div', '', button, box);
}

const noMatch = el('div', 'note', 'Nothing matches. Only databases you have opened are searched for collections.');
function applySearch() {
  const s = $('search').value.trim().toLowerCase();
  let shown = 0;
  for (const { name, node, colls } of dbNodes) {
    const dbMatches = name.toLowerCase().includes(s);
    let any = dbMatches;
    for (const b of colls ?? []) {
      b.hidden = !dbMatches && !b.title.toLowerCase().includes(s);
      any ||= !b.hidden;
    }
    node.hidden = !any;
    if (any) shown++;
  }
  noMatch.hidden = !dbNodes.length || shown > 0;
}
$('search').oninput = applySearch;

// ---------- query ----------

function setMode(m) {
  mode = m;
  for (const b of $('modes').children) b.classList.toggle('on', b.dataset.mode === m);
  for (const f of document.querySelectorAll('[data-for]')) f.hidden = f.dataset.for !== m;
  $('box').hidden = m === 'indexes';
}

function queryArgs() {
  let filter = $('filter').value.trim();
  if (/^[0-9a-f]{24}$/i.test(filter)) filter = `{ _id: ObjectId("${filter}") }`;
  return { ...at, limit: Number($('limit').value), ...(mode === 'find'
    ? { filter, sort: $('sort').value, projection: $('projection').value }
    : { pipeline: $('pipeline').value }) };
}

async function run(newSkip = 0, explain = false) {
  if (!at || !await closePanel()) return;
  const id = ++request, args = queryArgs(), ranMode = mode;
  busy = true;
  showError('error');
  updateStatus();
  try {
    const result = await api(ranMode, { ...args, explain, skip: newSkip });
    if (id !== request) return;
    if (explain || ranMode === 'indexes') {
      docs = explain ? [result] : result;
      more = false; skip = 0; count = null;
      source = { ...at, kind: explain ? 'explain' : 'indexes' };
    } else {
      ({ docs, more } = result);
      skip = newSkip;
      source = { ...at, kind: 'docs', editable: ranMode === 'find' };
      if (ranMode !== 'find') count = null;
      else if (newSkip === 0) {
        count = null;
        // Counting can be slow on a big collection, so it never holds up the results.
        api('count', args).then(n => { if (id === request) { count = num(n); updateStatus(); } }, () => {});
      }
    }
  } catch (e) {
    if (id !== request) return;
    docs = []; more = false; count = null; source = null;
    showError('error', e.message);
  }
  busy = false;
  render();
}

function updateStatus() {
  document.body.classList.toggle('busy', busy);
  const isDocs = source?.kind === 'docs';
  $('prev').disabled = busy || skip === 0;
  $('next').disabled = busy || !more || mode !== 'find';
  $('view').hidden = !isDocs;
  document.querySelector('.pager').hidden = !isDocs || !source.editable;
  for (const b of $('view').children) b.classList.toggle('on', b.dataset.view === view);
  $('toolbar').hidden = !at || (!busy && !docs.length);
  let text = '';
  if (busy) text = 'Running…';
  else if (source?.kind === 'indexes') text = `${docs.length} ${docs.length === 1 ? 'index' : 'indexes'}`;
  else if (source?.kind === 'explain') text = 'Query plan';
  else if (docs.length) text = `${(skip + 1).toLocaleString()}–${(skip + docs.length).toLocaleString()}` + (count !== null ? ` of ${count.toLocaleString()}` : more ? ' (more available)' : '');
  $('status').textContent = text;
}

// ---------- results ----------

function cell(v) {
  if (v === undefined) return el('td');
  const s = scalar(v);
  if (s) {
    const td = el('td', `t-${s[0]}`, s[0] === 'string' ? v.slice(0, 200) : s[1].replace(/^(?:ISODate|ObjectId|NumberLong|NumberDecimal)\("(.*)"\)$/, '$1'));
    td.title = s[1].slice(0, 1000);
    return td;
  }
  if (Array.isArray(v)) return el('td', 't-nested', v.length === 1 ? '[ 1 item ]' : `[ ${v.length} items ]`);
  const keys = Object.keys(v);
  return el('td', 't-nested', keys.length ? `{ ${keys.slice(0, 5).join(', ')}${keys.length > 5 ? ', …' : ''} }` : '{ }');
}

function table(columns, rows) {
  return el('table', '', el('thead', '', el('tr', '', ...columns.map(c => el('th', '', c)))), el('tbody', '', ...rows));
}

// Colouring makes a span per token, so past this many characters the rest stays plain.
const COLOR_LIMIT = 400_000;

function render() {
  updateStatus();
  const out = $('results');
  out.scrollTop = 0;
  if (!$('error').hidden) return out.replaceChildren();
  if (!docs.length) {
    const filtered = mode === 'find' && $('filter').value.trim();
    return out.replaceChildren(el('div', 'empty', el('b', '', 'No documents'), filtered ? 'Nothing matches this filter.' : 'There is nothing to show here.'));
  }
  if (source.kind === 'indexes') return out.replaceChildren(indexTable());
  if (source.kind === 'explain') return out.replaceChildren(...explainView(docs[0]));

  const openable = (node, d) => {
    node.tabIndex = 0;
    node.onclick = () => { if (!String(getSelection())) openDoc(d, node); };
    node.onkeydown = e => { if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) openDoc(d, node); };
    return node;
  };
  if (view === 'json') {
    let budget = COLOR_LIMIT;
    return out.replaceChildren(...docs.map(d => {
      const pre = el('pre', 'doc'), text = format(d);
      if ((budget -= text.length) > 0) highlight(pre, text); else pre.textContent = text;
      return openable(pre, d);
    }));
  }
  const columns = [...new Set(docs.flatMap(d => Object.keys(d)))];
  out.replaceChildren(table(columns, docs.map(d =>
    openable(el('tr', '', ...columns.map(c => cell(Object.hasOwn(d, c) ? d[c] : undefined))), d))));
}

function indexTable() {
  return table(['Name', 'Keys', 'Properties'], docs.map(ix => {
    const keys = Object.entries(ix.key).map(([k, v]) => `${k} ${num(v) === 1 ? '↑' : num(v) === -1 ? '↓' : `(${typeof v === 'string' ? v : format(v)})`}`).join(', ');
    const props = [
      ix.unique && 'Unique', ix.sparse && 'Sparse', ix.hidden && 'Hidden',
      ix.partialFilterExpression && 'Partial',
      ix.expireAfterSeconds !== undefined && `Expires after ${num(ix.expireAfterSeconds).toLocaleString()} s`,
    ].filter(Boolean);
    const row = el('tr', '', el('td', '', ix.name), el('td', 't-number', keys), el('td', '', ...props.map(p => el('span', 'tag', p))));
    row.title = format(ix);
    return row;
  }));
}

function explainView(plan) {
  const pre = el('pre', 'doc');
  highlight(pre, format(plan));
  const s = plan.executionStats;
  if (!s) return [pre];
  const scan = JSON.stringify(plan.queryPlanner?.winningPlan ?? '').includes('"COLLSCAN"');
  const stat = (label, value, bad) => el('div', bad ? 'red' : '', el('b', '', value), label);
  return [el('div', 'stats',
    stat('Time', `${num(s.executionTimeMillis).toLocaleString()} ms`),
    stat('Returned', num(s.nReturned).toLocaleString()),
    stat('Documents read', num(s.totalDocsExamined).toLocaleString()),
    stat('Index keys read', num(s.totalKeysExamined).toLocaleString()),
    stat('Full collection scan', scan ? 'Yes' : 'No', scan)), pre];
}

// ---------- document panel ----------

const dirty = () => panel && !$('doc').readOnly && $('doc').value !== panel.text;

function clearPanel() {
  panel = null;
  $('panel').hidden = true;
  document.querySelector('#results .on')?.classList.remove('on');
}

// Resolves to false if the user chose to keep their unsaved edits.
async function closePanel() {
  if (dirty() && !await ask('Discard changes?', 'Your edits to this document have not been saved.', 'Discard')) return false;
  clearPanel();
  return true;
}

function colorDoc() {
  const text = $('doc').value, plain = text.length > COLOR_LIMIT;
  $('doc').classList.toggle('plain', plain);
  $('doc-colors').replaceChildren();
  if (!plain) highlight($('doc-colors'), text + '\n');
  syncScroll();
}
function syncScroll() {
  $('doc-colors').scrollTop = $('doc').scrollTop;
  $('doc-colors').scrollLeft = $('doc').scrollLeft;
}

function openPanel(title, text, { before, target, editable }) {
  panel = { before, text, target };
  $('panel-title').textContent = title;
  $('panel-sub').textContent = `${target.conn} / ${target.db} / ${target.coll}`;
  $('doc').value = text;
  $('doc').readOnly = !editable;
  $('panel-actions').hidden = !editable;
  $('save').textContent = before === null ? 'Insert' : 'Save changes';
  $('delete').hidden = before === null;
  showError('panel-error');
  $('panel').hidden = false;
  $('doc').scrollTop = $('doc').scrollLeft = 0;
  colorDoc();
  updateSave();
}

// Nothing to save until something was edited.
const updateSave = () => { $('save').disabled = !dirty(); };

async function openDoc(d, row) {
  const from = source;
  if (!await closePanel() || source !== from) return;
  row.classList.add('on');
  const editable = from.editable && connections.find(c => c.name === from.conn)?.readOnly === false && '_id' in d;
  const { conn, db, coll } = from, text = format(d);
  openPanel(editable ? 'Edit document' : 'View document', text, { before: text, target: { conn, db, coll }, editable });
}

async function write(op, args, done) {
  const mine = panel;
  $('save').disabled = $('delete').disabled = true;
  showError('panel-error');
  try {
    await api(op, { ...mine.target, ...args });
    toast(done);
    if (panel === mine) { clearPanel(); run(skip); }
  } catch (e) {
    if (panel === mine) showError('panel-error', e.message);
  } finally { $('delete').disabled = false; updateSave(); }
}

$('doc').oninput = () => { colorDoc(); updateSave(); };
$('doc').onscroll = syncScroll;
$('save').onclick = () => panel.before === null
  ? write('insert', { doc: $('doc').value }, 'Document inserted')
  : write('update', { before: panel.before, after: $('doc').value }, 'Changes saved');
$('delete').onclick = async () => {
  const mine = panel, { conn, db, coll } = mine.target;
  if (await ask('Delete this document?', `It will be permanently removed from ${db}.${coll} on ${conn}. This can't be undone.`, 'Delete') && panel === mine)
    write('delete', { before: mine.before }, 'Document deleted');
};
$('copy').onclick = () => navigator.clipboard.writeText($('doc').value).then(() => toast('Copied'), () => toast('Could not copy'));
$('close').onclick = closePanel;
$('insert').onclick = async () => {
  if (!await closePanel()) return;
  openPanel('New document', '{\n  \n}', { before: null, target: at, editable: true });
  $('doc').focus();
  $('doc').setSelectionRange(4, 4);
};

// ---------- wiring ----------

$('modes').onclick = async e => {
  const m = e.target.dataset.mode;
  if (!m || !await closePanel()) return;
  setMode(m);
  if (m !== 'aggregate') return run();
  // The pipeline waits for Run, so clear what the other tab was showing.
  request++;
  busy = false; docs = []; source = null; more = false; skip = 0; count = null;
  showError('error');
  updateStatus();
  $('results').replaceChildren(el('div', 'empty', el('b', '', 'Ready to run'), 'Results of the pipeline will appear here.'));
  $('pipeline').focus();
};
$('query').onsubmit = e => { e.preventDefault(); run(); };
$('explain').onclick = () => run(0, true);
$('limit').onchange = () => { if (mode === 'find') run(); };
$('prev').onclick = () => run(Math.max(0, skip - Number($('limit').value)));
$('next').onclick = () => run(skip + docs.length);
$('view').onclick = async e => {
  const v = e.target.closest('button')?.dataset.view;
  if (!v || v === view || !await closePanel()) return;
  localStorage.view = view = v;
  render();
};
$('filter').onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) { e.preventDefault(); run(); } };

$('theme').onclick = () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  localStorage.theme = root.dataset.theme = dark ? 'light' : 'dark';
};
$('toggle-sidebar').onclick = () => document.body.classList.toggle('no-sidebar');

for (const grip of document.querySelectorAll('.grip')) {
  const name = grip.dataset.size, root = document.documentElement.style;
  if (localStorage[name]) root.setProperty(name, localStorage[name]);
  grip.onpointerdown = e => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    grip.classList.add('on');
  };
  grip.onpointermove = e => {
    if (!grip.hasPointerCapture(e.pointerId)) return;
    const size = name === '--sidebar' ? Math.min(Math.max(e.clientX, 190), 480) : Math.min(Math.max(innerWidth - e.clientX, 320), innerWidth * .65);
    root.setProperty(name, localStorage[name] = `${Math.round(size)}px`);
  };
  grip.onlostpointercapture = () => grip.classList.remove('on');
}

addEventListener('keydown', e => {
  if ($('ask').open) return;
  const cmd = e.metaKey || e.ctrlKey;
  if (e.key === 'Escape' && panel) closePanel();
  else if (cmd && e.key === 's') { e.preventDefault(); if (panel && !$('save').disabled) $('save').click(); }
  else if (cmd && e.key === 'Enter' && at && !$('panel').contains(e.target)) { e.preventDefault(); run(); }
  else if (e.key === '/' && !cmd && !e.target.closest('input, textarea, select')) {
    e.preventDefault();
    document.body.classList.remove('no-sidebar');
    $('search').focus();
  }
});
addEventListener('beforeunload', e => { if (dirty()) e.preventDefault(); });

// The open collection lives in the URL, so browser tabs, back and bookmarks all work.
async function openFromHash() {
  const hash = location.hash;
  const [conn, db, coll] = hash.slice(1).split('/').map(decodeURIComponent);
  const c = connections.find(c => c.name === conn);
  if (!c || !db || !coll) return;
  if (!await closePanel()) return history.replaceState(null, '', hashOf(at));
  history.replaceState(null, '', hash);   // it may have moved while the dialog was open
  at = { conn, db, coll };
  document.title = `${coll} · ${conn}`;
  const color = c.color === 'red' || c.color === 'green' ? c.color : '';
  $('where').replaceChildren(el('span', `tag ${color}`, ...(c.readOnly ? [icon('lock')] : []), conn + (c.readOnly ? ' · read-only' : '')), el('span', '', db), el('i', '', '/'), el('b', '', coll));
  $('insert').hidden = c.readOnly;
  $('home').hidden = true;
  $('query').hidden = false;
  for (const id of ['filter', 'sort', 'projection']) $(id).value = '';
  for (const { colls } of dbNodes) for (const b of colls ?? []) b.classList.toggle('on', b.dataset.hash === hash);
  // Back, forward and links can land in a closed part of the tree. A connection opened for the first time opens its database itself.
  const inTree = dbNodes.find(n => n.conn === conn && n.name === db);
  for (const b of [c.button, inTree?.button]) if (b?.ariaExpanded === 'false') b.click();
  docs = []; more = false; skip = 0; count = null; source = null;
  $('results').replaceChildren();
  setMode('find');
  run();
}
addEventListener('hashchange', openFromHash);

if (innerWidth <= 640 && location.hash) document.body.classList.add('no-sidebar');
// The sidebar covers the page in a narrow window, so hide it there and bring it back when there is room.
matchMedia('(max-width: 640px)').onchange = e => document.body.classList.toggle('no-sidebar', e.matches && !!at);
document.querySelector('main').onpointerdown = () => { if (innerWidth <= 640 && at) document.body.classList.add('no-sidebar'); };
try {
  connections = await api('connections');
  await openFromHash();   // first, so the tree opens at the current collection
  noMatch.hidden = true;
  $('tree').append(...connections.map(connNode), noMatch);
} catch (e) { showError('error', e.message); }
