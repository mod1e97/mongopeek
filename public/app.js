import { format, scalar } from './format.js';

const $ = id => document.getElementById(id);
function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

async function api(op, args) {
  let res;
  try {
    res = await fetch('/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op, ...args }) });
  } catch { throw new Error('mongopeek is not running'); }
  const body = await res.json();
  if (!res.ok) throw new Error(body.error);
  return body;
}

let connections = [];
let at = null;            // { conn, db, coll } being viewed
let mode = 'find';
let view = localStorage.view || 'table';
let skip = 0, more = false, docs = [], count = null, busy = false;
let request = 0;          // increases with every query, so late answers to old ones are ignored
let panel = null;         // { before } when editing, { before: null } when inserting
let source = null;        // the collection and mode the results came from

function showError(id, message) {
  $(id).hidden = !message;
  $(id).textContent = message || '';
}

// ---------- sidebar ----------

const treeButtons = [];

function toggleNode(button, box, load, open) {
  button.onclick = async () => {
    box.hidden = !box.hidden;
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
  const button = el('button', `conn ${c.color === 'red' ? 'red' : c.color === 'green' ? 'green' : ''}`, c.name + (c.readOnly ? ' 🔒' : ''));
  const box = el('div');
  box.hidden = true;
  toggleNode(button, box, async () => (await api('dbs', { conn: c.name })).map(db => {
    const dbButton = el('button', 'db', db), dbBox = el('div');
    dbBox.hidden = true;
    toggleNode(dbButton, dbBox, async () => {
      const colls = await api('colls', { conn: c.name, db });
      if (!colls.length) return [el('div', 'note', 'No collections')];
      return colls.map(({ name, type }) => {
        const b = el('button', 'coll', name + (type === 'view' ? ' (view)' : ''));
        b.title = name;
        b.dataset.hash = '#' + [c.name, db, name].map(encodeURIComponent).join('/');
        b.onclick = e => e.metaKey || e.ctrlKey ? window.open(b.dataset.hash) : (location.hash = b.dataset.hash);
        treeButtons.push(b);
        b.classList.toggle('on', b.dataset.hash === location.hash);
        return b;
      });
    }, at?.conn === c.name && at.db === db);
    const node = el('div');
    node.append(dbButton, dbBox);
    return node;
  }), at?.conn === c.name || connections.length === 1);
  const node = el('div');
  node.append(button, box);
  return node;
}

function applySearch() {
  const s = $('search').value.toLowerCase();
  for (const b of treeButtons) b.hidden = !b.title.toLowerCase().includes(s);
}
$('search').oninput = applySearch;

// ---------- query ----------

function setMode(m) {
  mode = m;
  for (const b of $('modes').children) b.classList.toggle('on', b.dataset.mode === m);
  for (const f of document.querySelectorAll('.fields')) f.hidden = f.dataset.for !== m;
  $('explain').hidden = m === 'indexes';
}

function queryArgs() {
  let filter = $('filter').value.trim();
  if (/^[0-9a-f]{24}$/i.test(filter)) filter = `{ _id: ObjectId("${filter}") }`;
  return { ...at, limit: Number($('limit').value), ...(mode === 'find'
    ? { filter, sort: $('sort').value, projection: $('projection').value }
    : { pipeline: $('pipeline').value }) };
}

async function run(newSkip = 0, explain = false) {
  if (!at || !closePanel()) return;
  const id = ++request, args = queryArgs(), ranMode = mode;
  busy = true;
  showError('error');
  updateStatus();
  try {
    if (explain || ranMode === 'indexes') {
      const result = await api(ranMode, { ...args, explain });
      if (id !== request) return;
      docs = ranMode === 'indexes' && !explain ? result : [result];
      more = false; skip = 0; count = null;
      source = { ...at, editable: false, plain: true };
    } else {
      const result = await api(ranMode, { ...args, skip: newSkip });
      if (id !== request) return;
      ({ docs, more } = result);
      skip = newSkip;
      source = { ...at, editable: ranMode === 'find', plain: false };
      if (ranMode === 'find') {
        if (newSkip === 0) {
          count = null;
          // Counting can be slow on a big collection, so it never holds up the results.
          api('count', args).then(n => { if (id === request) { count = Number(n.$numberInt ?? n.$numberLong ?? n.$numberDouble ?? n); updateStatus(); } }, () => {});
        }
      } else count = null;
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
  $('prev').disabled = busy || skip === 0;
  $('next').disabled = busy || !more || mode !== 'find';
  $('view').textContent = view === 'table' ? 'Show as JSON' : 'Show as table';
  if (busy) $('status').textContent = 'Running…';
  else if (!docs.length) $('status').textContent = '';
  else $('status').textContent = `${skip + 1}–${skip + docs.length}` + (count !== null ? ` of ${count.toLocaleString()}` : more ? ' (more)' : '');
}

// ---------- results ----------

function cell(v) {
  if (v === undefined) return el('td', 't-missing', '');
  const s = scalar(v);
  if (s) {
    const td = el('td', `t-${s[0]}`, s[0] === 'string' ? v.slice(0, 200) : s[1].replace(/^(?:ISODate|ObjectId|NumberLong|NumberDecimal)\("(.*)"\)$/, '$1'));
    td.title = s[1].slice(0, 1000);
    return td;
  }
  return el('td', 't-nested', Array.isArray(v) ? `[ ${v.length} ]` : `{ ${Object.keys(v).slice(0, 5).join(', ')} }`);
}

function render() {
  updateStatus();
  const out = $('results');
  out.scrollTop = 0;
  if (!docs.length) return out.replaceChildren(...($('error').hidden ? [el('p', '', 'No documents')] : []));

  if (view === 'json' || source.plain) {
    return out.replaceChildren(...docs.map(d => {
      const pre = el('pre', 'doc', format(d));
      pre.onclick = () => { if (!String(getSelection())) openDoc(d, pre); };
      return pre;
    }));
  }
  const columns = [...new Set(docs.flatMap(d => Object.keys(d)))];
  const table = el('table'), head = el('tr'), body = el('tbody'), thead = el('thead');
  head.append(...columns.map(c => el('th', '', c)));
  thead.append(head);
  for (const d of docs) {
    const tr = el('tr');
    tr.append(...columns.map(c => cell(Object.hasOwn(d, c) ? d[c] : undefined)));
    tr.onclick = () => openDoc(d, tr);
    body.append(tr);
  }
  table.append(thead, body);
  out.replaceChildren(table);
}

// ---------- document panel ----------

function clearPanel() {
  panel = null;
  $('panel').hidden = true;
  document.querySelector('#results .on')?.classList.remove('on');
}

// Returns false if the user chose to keep their unsaved edits.
function closePanel() {
  if (panel && !$('doc').readOnly && $('doc').value !== panel.text && !confirm('Discard your unsaved changes?')) return false;
  clearPanel();
  return true;
}

function openPanel(title, text, { before, target, editable }) {
  panel = { before, text, target };
  $('panel-title').textContent = title;
  $('doc').value = text;
  $('doc').readOnly = !editable;
  $('doc').scrollTop = 0;
  $('save').hidden = !editable;
  $('save').textContent = before === null ? 'Insert' : 'Save';
  $('delete').hidden = !editable || before === null;
  showError('panel-error');
  $('panel').hidden = false;
}

const writable = conn => connections.find(c => c.name === conn)?.readOnly === false;

function openDoc(d, row) {
  if (!closePanel()) return;
  row.classList.add('on');
  const editable = source.editable && writable(source.conn) && '_id' in d;
  const { conn, db, coll } = source, text = format(d);
  openPanel(editable ? 'Edit document' : 'Document (view only)', text, { before: text, target: { conn, db, coll }, editable });
}

async function write(op, args) {
  const mine = panel;
  $('save').disabled = $('delete').disabled = true;
  showError('panel-error');
  try {
    await api(op, { ...mine.target, ...args });
    if (panel === mine) { clearPanel(); run(skip); }
  } catch (e) {
    if (panel === mine) showError('panel-error', e.message);
  } finally { $('save').disabled = $('delete').disabled = false; }
}

$('save').onclick = () => panel.before === null
  ? write('insert', { doc: $('doc').value })
  : write('update', { before: panel.before, after: $('doc').value });
$('delete').onclick = () => {
  const { conn, db, coll } = panel.target;
  if (confirm(`Permanently delete this document from ${conn} › ${db}.${coll}?`)) write('delete', { before: panel.before });
};
$('copy').onclick = () => navigator.clipboard.writeText($('doc').value);
$('close').onclick = closePanel;
$('insert').onclick = () => { if (closePanel()) openPanel(`Insert into ${at.coll}`, '{\n  \n}', { before: null, target: at, editable: true }); };

// ---------- wiring ----------

$('modes').onclick = e => {
  if (!e.target.dataset.mode || !closePanel()) return;
  setMode(e.target.dataset.mode);
  if (mode !== 'aggregate') run();
};
$('query').onsubmit = e => { e.preventDefault(); run(); };
$('explain').onclick = () => run(0, true);
$('prev').onclick = () => run(Math.max(0, skip - Number($('limit').value)));
$('next').onclick = () => run(skip + docs.length);
$('view').onclick = () => { if (closePanel()) { localStorage.view = view = view === 'table' ? 'json' : 'table'; render(); } };
$('filter').onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); run(); } };
$('pipeline').onkeydown = e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); run(); } };
$('doc').onkeydown = e => { if (e.key === 's' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); if (!$('save').hidden && !$('save').disabled) $('save').click(); } };
addEventListener('keydown', e => { if (e.key === 'Escape' && panel) closePanel(); });
addEventListener('beforeunload', e => { if (panel && !$('doc').readOnly && $('doc').value !== panel.text) e.preventDefault(); });

// The open collection lives in the URL, so browser tabs, back and bookmarks all work.
function openFromHash() {
  const [conn, db, coll] = location.hash.slice(1).split('/').map(decodeURIComponent);
  const c = connections.find(c => c.name === conn);
  if (!c || !db || !coll) return;
  if (!closePanel()) {
    history.replaceState(null, '', '#' + [at.conn, at.db, at.coll].map(encodeURIComponent).join('/'));
    return;
  }
  at = { conn, db, coll };
  document.title = `${coll} · ${conn}`;
  $('where').textContent = `${conn} › ${db} › ${coll}`;
  $('where').parentElement.className = c.color === 'red' ? 'red' : '';
  $('badge').hidden = !c.readOnly;
  $('badge').textContent = '🔒 read-only';
  $('insert').hidden = c.readOnly;
  $('query').hidden = false;
  for (const id of ['filter', 'sort', 'projection']) $(id).value = '';
  for (const b of treeButtons) b.classList.toggle('on', b.dataset.hash === location.hash);
  docs = []; more = false; skip = 0; count = null;
  $('results').replaceChildren();
  setMode('find');
  run();
}
addEventListener('hashchange', openFromHash);

try {
  connections = await api('connections');
  openFromHash();   // first, so the tree opens at the current collection
  $('tree').append(...connections.map(connNode));
} catch (e) { showError('error', e.message); }
