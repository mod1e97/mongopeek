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
  svg.ariaHidden = 'true';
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
let view = localStorage.view === 'json' ? 'json' : 'table';
let skip = 0, more = false, docs = [], count = null, busy = false;
let request = 0;          // increases with every query, so late answers to old ones are ignored
let panel = null;         // { before } when editing, { before: null } when inserting
let source = null;        // where the results came from; kind is 'docs', 'values', 'count', 'indexes', 'explain' or 'held'
const views = new Set();  // hashes of collections known to be views, which can't be written to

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
  $('toast').classList.remove('show');
  d.returnValue = '';
  d.showModal();
  return new Promise(done => d.addEventListener('close', () => done(d.returnValue === 'yes'), { once: true }));
}

// ---------- sidebar ----------

const dbNodes = [];       // { conn, name, node, button, pin, pinned, colls } for the filter; colls is null until loaded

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
  button.onclick = async ({ isTrusted }) => {
    box.hidden = !box.hidden;
    button.setAttribute('aria-expanded', String(!box.hidden));
    if (box.hidden || box.dataset.loaded) return;
    box.dataset.loaded = '1';
    box.replaceChildren(el('div', 'note', 'Loading…'));
    try {
      box.replaceChildren(...await load());
      applySearch();
      box.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' });
    }
    catch (e) {
      delete box.dataset.loaded;   // opening it again retries
      // When a link opened this node, the page itself shows the error.
      const note = el('div', 'note red', isTrusted || !at ? e.message : 'Could not load');
      if (isTrusted || !at) note.role = 'alert';
      box.replaceChildren(note);
    }
  };
  if (open) button.click();
}

const markCurrent = b => { b.ariaCurrent = b.dataset.hash === location.hash ? 'page' : null; };
const colorOf = c => c.color === 'red' || c.color === 'green' ? c.color : '';

// A pinned database has two nodes: one in the pinned section and one under its connection.
function dbNode(c, db, pinned) {
  const box = el('div');
  box.hidden = true;
  const button = treeButton('db', 'db', db, box);
  if (pinned) button.append(el('span', `tag ${colorOf(c)}`, c.name));
  const pin = el('button', 'pin', icon('pin'));
  pin.type = 'button';
  pin.onclick = () => {
    const pins = readPins(), rest = pins.filter(p => p[0] !== c.name || p[1] !== db);
    if (rest.length === pins.length) rest.push([c.name, db]);
    localStorage.pinned = JSON.stringify(rest);
    drawPins();
    // Unpinning removes the node that had the focus.
    if (!pin.isConnected) (dbNodes.find(n => n.conn === c.name && n.name === db)?.button ?? c.button).focus();
  };
  const entry = { conn: c.name, name: db, node: el('div', 'db-node', button, pin, box), button, pin, pinned, colls: null };
  dbNodes.push(entry);
  toggleNode(button, box, async () => {
    const colls = await api('colls', { conn: c.name, db });
    if (!colls.length) return [el('div', 'note', 'No collections')];
    return entry.colls = colls.map(({ name, type }) => {
      const b = treeButton('coll', 'coll', name);
      b.dataset.hash = hashOf({ conn: c.name, db, coll: name });
      if (type === 'view') { b.append(el('span', 'tag', 'View')); views.add(b.dataset.hash); }
      b.onclick = async e => {
        if (e.metaKey || e.ctrlKey) return window.open(b.dataset.hash);
        if (b.dataset.hash !== location.hash && !await closePanel()) return;
        location.hash = b.dataset.hash;
        if (narrow.matches) showSidebar(false);
      };
      markCurrent(b);
      return b;
    });
  }, at?.conn === c.name && at.db === db && (pinned || !isPinned(c.name, db)));
  return entry;
}

// Pins are read from storage every time, so several browser tabs can change them.
const readPins = () => { try { return [...JSON.parse(localStorage.pinned)]; } catch { return []; } };
const isPinned = (conn, db) => readPins().some(p => p[0] === conn && p[1] === db);
const pinBox = el('div', 'pins');
function drawPins() {
  const pins = readPins(), nodes = [];
  for (const [conn, db] of pins) {
    const c = connections.find(c => c.name === conn);
    if (c) nodes.push(dbNodes.find(n => n.pinned && n.conn === conn && n.name === db) ?? dbNode(c, db, true));
  }
  for (let i = dbNodes.length; i--;) if (dbNodes[i].pinned && !nodes.includes(dbNodes[i])) dbNodes.splice(i, 1);
  for (const { conn, name, pin } of dbNodes) {
    const on = pins.some(p => p[0] === conn && p[1] === name);
    pin.classList.toggle('on', on);
    pin.title = pin.ariaLabel = `${on ? 'Unpin' : 'Pin'} ${name}`;
  }
  pinBox.replaceChildren(el('div', 'heading', 'Pinned databases'), ...nodes.map(n => n.node));
  applySearch();
}
addEventListener('storage', e => { if (e.key === 'pinned') drawPins(); });

function connNode(c) {
  const box = el('div');
  box.hidden = true;
  const button = treeButton(`conn ${colorOf(c)}`, 'server', c.name, box);
  if (c.readOnly) button.append(el('span', 'tag', icon('lock'), 'Read-only'));
  c.button = button;
  toggleNode(button, box, async () => {
    const nodes = (await api('dbs', { conn: c.name })).map(db => dbNode(c, db, false).node);
    drawPins();
    return nodes;
  }, at?.conn === c.name && !isPinned(at.conn, at.db) || connections.length === 1);
  return c.node = el('div', '', button, box);
}

const noMatch = el('div', 'note', 'Nothing matches. Collections are only found in databases you have opened.');
function applySearch() {
  const s = $('search').value.trim().toLowerCase();
  const connMatches = Object.fromEntries(connections.map(c => [c.name, c.name.toLowerCase().includes(s)]));
  const open = { ...connMatches };
  let pins = 0;
  for (const { conn, name, node, colls, pinned } of dbNodes) {
    const dbMatches = connMatches[conn] || name.toLowerCase().includes(s);
    let any = dbMatches;
    for (const b of colls ?? []) {
      b.hidden = !dbMatches && !b.title.toLowerCase().includes(s);
      any ||= !b.hidden;
    }
    node.hidden = !any;
    if (any && pinned) pins++;
    if (any && !pinned) open[conn] = true;
  }
  for (const c of connections) c.node.hidden = !open[c.name];
  pinBox.hidden = !pins;
  $('connections').hidden = !Object.values(open).includes(true);
  noMatch.hidden = !$('connections').hidden || pins > 0;
}
$('search').oninput = applySearch;

// ---------- query ----------

// The query under the cursor runs, so several can sit in the editor.
const typed = () => ({ ...at, text: $('text').value, cursor: $('text').selectionStart });

// Paging and refreshing pass the query that produced the results, not whatever has been typed since.
let refocus = false;      // the results had the focus when a query started
async function run(query, newSkip = 0, explain = false) {
  if (!at || !await closePanel()) return;
  refocus ||= $('results').contains(document.activeElement);
  const id = ++request, again = query === source?.query, stay = again && newSkip === skip, limit = Number($('limit').value);
  busy = true;
  showError('error');
  updateStatus();
  try {
    const { docs: found, more: hasMore, total, ...about } = await api('query', { ...query, explain, skip: newSkip, limit });
    if (id !== request) return;
    docs = found; more = hasMore; skip = newSkip;
    source = { conn: query.conn, db: query.db, ...about, query, limit };
    if (source.type === 'view') { views.add(hashOf(source)); updateWritable(); }
    if (newSkip === 0 || stay) {   // a page that is loaded again may follow an insert or delete
      count = total === undefined ? null : num(total);
      // Counting can be slow on a big collection, so it never holds up the results.
      if (source.kind === 'docs' && source.pages && source.type) api('count', query).then(n => { if (query === source?.query) { count = num(n); updateStatus(); } }, () => {});
    }
  } catch (e) {
    if (id !== request) return;
    showError('error', e.message);
    // Whatever was loaded is still good, so it stays.
    if (again) $('limit').value = source.limit;
    else if (source) source.stale = true;
  }
  busy = false;
  if (source && !$('error').hidden) updateStatus(); else render(stay);
  if (refocus && document.activeElement === document.body) $('results').focus({ preventScroll: true });
  refocus = false;
}

function colorText() {
  color('text', 'text-colors');
  cursorMoved();
}
function cursorMoved() {
  const { value, selectionStart } = $('text');
  const current = value.slice(0, selectionStart).split('\n').length - 1;
  $('lines').replaceChildren(...value.split('\n').flatMap((_, i) => [i === current ? el('b', '', String(i + 1)) : String(i + 1), '\n']));
  $('lines').scrollTop = $('text').scrollTop;
  // Kept for this browser tab, so going back or reloading doesn't lose what was typed.
  if (at) try { sessionStorage[hashOf(at)] = JSON.stringify([value, selectionStart]); } catch {}
}

let slowTimer;
function updateStatus() {
  document.body.classList.toggle('busy', busy);
  $('results').inert = busy;
  $('toolbar').hidden = !at;
  clearTimeout(slowTimer);
  if (busy) {
    // Most queries answer at once. Leave everything in place for those, so nothing flickers.
    slowTimer = setTimeout(() => {
      $('status').textContent = 'Running…';
      if (!source) $('view').hidden = document.querySelector('.pager').hidden = true;
    }, 150);
    return;
  }
  const kind = source?.kind, isDocs = kind === 'docs' || kind === 'values';
  // Not "disabled", which would drop the keyboard focus on reaching the last page.
  $('prev').ariaDisabled = String(skip === 0);
  $('next').ariaDisabled = String(!more);
  $('view').hidden = !isDocs || !docs.length;
  document.querySelector('.pager').hidden = !isDocs || !source.pages || !docs.length && !skip;
  for (const b of $('view').children) b.ariaPressed = String(b.dataset.view === view);
  $('indexes').ariaPressed = String(kind === 'indexes');
  $('explain').ariaPressed = String(kind === 'explain');
  const noun = kind === 'values' ? 'value' : 'document';
  let text = at ? 'No results' : '';
  if (source?.type === 'missing' && !docs.length) text = 'No such collection';
  else if (kind === 'indexes') text = `${docs.length} ${docs.length === 1 ? 'index' : 'indexes'}`;
  else if (kind === 'explain') text = source.onlyPage ? `Query plan for one page of ${source.limit}` : 'Query plan';
  else if (kind === 'count') text = 'Count';
  else if (kind === 'held') text = 'Not run';
  else if (isDocs && !docs.length) text = skip ? `No ${noun}s on this page` : `0 ${noun}s`;
  else if (docs.length === 1 && !skip && !more) text = `1 ${noun}`;
  else if (isDocs) text = `${(skip + 1).toLocaleString()}${docs.length > 1 ? `–${(skip + docs.length).toLocaleString()}` : ''}` + (count === null && more ? ' (more available)' : ` of ${(count ?? skip + docs.length).toLocaleString()}`) + (kind === 'values' ? ' values' : '');
  // The query can name another collection than the one that is open.
  if (source && source.coll !== at.coll) text = `${source.coll}: ${text}`;
  $('status').textContent = source?.stale ? `Previous query: ${text}` : text;
}

// ---------- results ----------

function cell(v) {
  if (v === undefined) return el('td');
  const s = scalar(v);
  if (s) {
    const td = el('td', `t-${s[0]}`, s[0] === 'string' ? v.slice(0, 200) : s[1].replace(/^(?:ISODate|ObjectId|UUID|NumberLong|NumberDecimal)\("(.*)"\)$/, '$1'));
    td.title = s[1].slice(0, 1000);
    return td;
  }
  if (Array.isArray(v)) return el('td', 't-nested', v.length === 1 ? '[ 1 item ]' : `[ ${v.length} items ]`);
  const keys = Object.keys(v);
  return el('td', 't-nested', keys.length ? `{ ${keys.slice(0, 5).join(', ')}${keys.length > 5 ? ', …' : ''} }` : '{ }');
}

function table(columns, rows, numeric = new Set()) {
  return el('table', '', el('thead', '', el('tr', '', ...columns.map(c => el('th', numeric.has(c) ? 'num' : '', c)))), el('tbody', '', ...rows));
}

// Colouring makes a span per token, so past this many characters the rest stays plain.
// Text that is being edited is coloured again on every key, so its limit is lower.
const COLOR_LIMIT = 400_000, EDIT_LIMIT = 30_000;

const stat = (label, value, bad) => el('div', bad ? 'red' : '', el('b', '', value), label);

function render(keepScroll) {
  updateStatus();
  document.body.classList.remove('opening');
  const out = $('results');
  if (!keepScroll) out.scrollTop = 0;
  if (!source) return out.replaceChildren();
  if (!docs.length) {
    const [title, text] = source.type === 'missing' ? ['No such collection', `${source.db} has no collection named ${source.coll}.`]
      : source.kind === 'indexes' ? ['No indexes', `${source.coll} has no indexes.`]
      : source.kind === 'held' ? ['Not run yet', 'This query writes to a collection. Press Run to run it.']
      : skip ? ['Nothing on this page', 'There are fewer results than before. Go back a page.']
      : source.kind === 'values' ? ['No values', 'The query ran, but found no values.']
      : ['No documents', source.all ? `${source.coll} is empty.` : 'The query returned no documents.'];
    return out.replaceChildren(el('div', 'empty', el('b', '', title), text));
  }
  if (source.kind === 'indexes') return out.replaceChildren(indexTable());
  if (source.kind === 'count') return out.replaceChildren(el('div', 'stats', stat(source.all ? 'Documents' : 'Matching documents', num(docs[0].count).toLocaleString())));
  if (source.kind === 'explain') return out.replaceChildren(...explainView(docs[0]));

  // The whole node takes clicks. The keyboard and screen readers get a button that isn't drawn, so the text stays selectable.
  const openable = (node, d, i) => {
    const open = el('button', 'open');
    open.type = 'button';
    open.ariaLabel = `Open ${source.kind === 'values' ? 'value' : 'document'} ${skip + i + 1}`;
    (node.cells?.[0] ?? node).prepend(open);
    node.classList.add('openable');
    node.onclick = e => { if (e.target === open || !String(getSelection())) openDoc(d, node); };
    return node;
  };
  if (view === 'json') {
    let budget = COLOR_LIMIT;
    return out.replaceChildren(...docs.map((d, i) => {
      const pre = el('pre', 'doc'), text = format(d);
      if ((budget -= text.length) > 0) highlight(pre, text); else pre.textContent = text;
      return openable(pre, d, i);
    }));
  }
  const columns = [...new Set(docs.flatMap(d => Object.keys(d)))];
  const isNumber = v => scalar(v)?.[0] === 'number';
  const numeric = new Set(columns.filter(c => docs.some(d => Object.hasOwn(d, c) && isNumber(d[c])) && docs.every(d => !Object.hasOwn(d, c) || d[c] === null || isNumber(d[c]))));
  out.replaceChildren(table(columns, docs.map((d, i) => openable(el('tr', '', ...columns.map(c => {
    const td = cell(Object.hasOwn(d, c) ? d[c] : undefined);
    if (numeric.has(c)) td.classList.add('num');
    return td;
  })), d, i)), numeric));
}

function duration(seconds) {
  const [unit, size] = [['year', 31536000], ['day', 86400], ['hour', 3600], ['minute', 60]].find(u => seconds >= u[1]) ?? ['second', 1];
  const n = (seconds / size).toLocaleString(undefined, { maximumFractionDigits: 1 });
  return `${n} ${unit}${n === '1' ? '' : 's'}`;
}

function indexTable() {
  return table(['Name', 'Keys', 'Properties'], docs.map(ix => {
    const keys = Object.entries(ix.key).map(([k, v]) => `${k} ${num(v) === 1 ? '↑' : num(v) === -1 ? '↓' : `(${typeof v === 'string' ? v : format(v)})`}`).join(', ');
    const props = [
      ix.unique && 'Unique', ix.sparse && 'Sparse', ix.hidden && 'Hidden',
      ix.partialFilterExpression && 'Partial',
      ix.expireAfterSeconds !== undefined && `Expires after ${duration(num(ix.expireAfterSeconds))}`,
    ].filter(Boolean);
    const row = el('tr', '', el('td', '', ix.name), el('td', '', keys), el('td', '', ...props.map(p => el('span', 'tag', p))));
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
  // Reading everything is only a problem when the query was meant to pick something out.
  const filtered = Object.keys(plan.queryPlanner?.parsedQuery ?? {}).length > 0;
  return [el('div', 'stats',
    stat('Time', `${num(s.executionTimeMillis).toLocaleString()} ms`),
    stat('Returned', num(s.nReturned).toLocaleString()),
    stat('Documents read', num(s.totalDocsExamined).toLocaleString()),
    stat('Index keys read', num(s.totalKeysExamined).toLocaleString()),
    stat('Full collection scan', scan ? 'Yes' : 'No', scan && filtered)), pre];
}

// ---------- document panel ----------

const dirty = () => panel && !$('doc').readOnly && $('doc').value !== panel.text;

function clearPanel() {
  const { opener } = panel ?? {}, focused = $('panel').contains(document.activeElement);
  panel = null;
  $('panel').hidden = true;
  cover();
  document.querySelector('#results .on')?.classList.remove('on');
  if (focused) opener?.focus({ preventScroll: true });
}

// Resolves to false if the user chose to keep their unsaved edits.
async function closePanel() {
  if (dirty() && !await ask('Discard changes?', 'Your edits to this document have not been saved.', 'Discard')) return false;
  clearPanel();
  return true;
}

// Draws the coloured copy that sits under a textarea.
function color(input, colors) {
  const text = $(input).value, plain = text.length > ($(input).readOnly ? COLOR_LIMIT : EDIT_LIMIT);
  $(input).classList.toggle('plain', plain);
  $(colors).replaceChildren();
  if (!plain) highlight($(colors), text + '\n');
  syncScroll(input, colors);
}
function syncScroll(input, colors) {
  $(colors).scrollTop = $(input).scrollTop;
  $(colors).scrollLeft = $(input).scrollLeft;
}

function openPanel(title, text, { before, target, editable, opener }) {
  panel = { before, text, target, opener };
  $('panel-title').textContent = title;
  $('panel-sub').textContent = `${target.conn} / ${target.db} / ${target.coll}`;
  $('doc').value = text;
  $('doc').readOnly = !editable;
  $('panel-actions').hidden = !editable;
  $('save').firstElementChild.textContent = before === null ? 'Insert' : 'Save changes';
  $('delete').hidden = before === null;
  showError('panel-error');
  $('panel').hidden = false;
  cover();
  $('doc').scrollTop = $('doc').scrollLeft = 0;
  $('doc').setSelectionRange(0, 0);
  $('doc').focus();
  color('doc', 'doc-colors');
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
  openPanel(from.kind === 'values' ? 'Value' : editable ? 'Edit document' : 'View document', text, { before: text, target: { conn, db, coll }, editable, opener: row.querySelector('.open') });
}

async function write(op, args, done) {
  const mine = panel;
  $('save').disabled = $('delete').disabled = true;
  showError('panel-error');
  try {
    await api(op, { ...mine.target, ...args });
    toast(done);
    if (panel !== mine) return;
    const row = [...$('results').querySelectorAll('.open')].indexOf(mine.opener);
    clearPanel();
    if (source?.pages) await run(source.query, skip);
    if (source?.pages && !docs.length && skip) await run(source.query, Math.max(0, skip - source.limit));   // the last document of the last page is gone
    // The rows were drawn again, so give the focus to the one now in the same place.
    if ([document.body, $('results')].includes(document.activeElement) && !panel) ($('results').querySelectorAll('.open')[row] ?? (mine.before === null ? mine.opener : $('results'))).focus({ preventScroll: true });
  } catch (e) {
    if (panel === mine) { showError('panel-error', e.message); $('doc').focus(); }
  } finally { $('delete').disabled = false; updateSave(); }
}

$('doc').oninput = () => { color('doc', 'doc-colors'); updateSave(); };
$('doc').onscroll = () => syncScroll('doc', 'doc-colors');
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
  openPanel('New document', '{\n  \n}', { before: null, target: at, editable: true, opener: $('insert') });
  $('doc').setSelectionRange(4, 4);
};

// ---------- wiring ----------

$('query').onsubmit = e => { e.preventDefault(); run(typed()); };
$('explain').onclick = () => run(typed(), 0, true);
$('indexes').onclick = () => run({ ...at, text: `db.getCollection(${JSON.stringify(source?.coll ?? at.coll)}).getIndexes()` });
$('limit').onchange = () => { if (source?.pages) run(source.query); };
$('prev').onclick = () => { if (!busy && skip > 0) run(source.query, Math.max(0, skip - Number($('limit').value))); };
$('next').onclick = () => { if (!busy && more) run(source.query, skip + docs.length); };
$('view').onclick = async e => {
  const v = e.target.closest('button')?.dataset.view;
  if (!v || v === view || busy || !await closePanel()) return;
  localStorage.view = view = v;
  render();
};
$('text').oninput = colorText;
$('text').onscroll = () => { syncScroll('text', 'text-colors'); $('lines').scrollTop = $('text').scrollTop; };
document.addEventListener('selectionchange', () => { if (document.activeElement === $('text')) cursorMoved(); });
$('editor').onclick = () => $('text').focus();   // the gap beside the line numbers

const systemDark = matchMedia('(prefers-color-scheme: dark)');
let otherTheme;
function nameTheme() {
  otherTheme = (document.documentElement.dataset.theme ?? (systemDark.matches ? 'dark' : 'light')) === 'dark' ? 'light' : 'dark';
  $('theme').firstElementChild.style.rotate = otherTheme === 'light' ? '180deg' : '';
  $('theme').title = $('theme').ariaLabel = `Switch to ${otherTheme} theme`;
}
systemDark.onchange = nameTheme;
$('theme').onclick = () => { localStorage.theme = document.documentElement.dataset.theme = otherTheme; nameTheme(); };
nameTheme();

// In a narrow window the sidebar and the document cover the page, which can't be used until they close.
const narrow = matchMedia('(max-width: 640px)'), overlay = matchMedia('(max-width: 1000px)');
function cover() {
  const side = narrow.matches && !document.body.classList.contains('no-sidebar'), doc = overlay.matches && panel !== null;
  document.querySelector('main').inert = side || doc;
  $('sidebar').inert = doc;
  $('scrim').hidden = !side && !doc;
  $('panel').role = doc ? 'dialog' : null;
  $('panel').ariaModal = doc ? 'true' : null;
}
overlay.onchange = () => {
  cover();
  if (overlay.matches && panel && !$('panel').contains(document.activeElement)) $('close').focus();
};
function showSidebar(on) {
  const focused = $('sidebar').contains(document.activeElement);
  document.body.classList.toggle('no-sidebar', !on);
  cover();
  $('toggle-sidebar').ariaExpanded = String(on);
  if (!on && focused) $('toggle-sidebar').focus();
}
$('toggle-sidebar').onclick = () => {
  showSidebar(document.body.classList.contains('no-sidebar'));
  if (narrow.matches) $('hide-sidebar').focus();
};
$('hide-sidebar').onclick = () => showSidebar(false);
$('scrim').onmousedown = e => e.preventDefault();   // keeps the focus where closing can hand it back
$('scrim').onclick = () => panel ? closePanel() : showSidebar(false);
narrow.onchange = () => showSidebar(!narrow.matches || !at);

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
  if (e.key === 'Escape' && panel) { e.preventDefault(); closePanel(); }   // the same key press would also close the dialog it can open
  else if (e.key === 'Escape' && narrow.matches && !(e.target === $('search') && e.target.value)) showSidebar(false);
  else if (cmd && e.key === 's' && panel) { e.preventDefault(); if (!$('save').disabled) $('save').click(); }
  else if (cmd && e.key === 'Enter' && at && !$('panel').contains(e.target)) { e.preventDefault(); run(typed()); }
  else if (e.key === '/' && !cmd && !$('sidebar').inert && !e.target.closest('input, textarea, select')) {
    e.preventDefault();
    showSidebar(true);
    $('search').focus();
  }
});
addEventListener('beforeunload', e => { if (dirty()) e.preventDefault(); });

// The open collection lives in the URL, so browser tabs, back and bookmarks all work.
async function openFromHash() {
  const hash = location.hash;
  let conn, db, coll, extra;
  try { [conn, db, coll, extra] = hash.slice(1).split('/').map(decodeURIComponent); } catch {}
  const c = connections.find(c => c.name === conn);
  if (!await closePanel()) return history.pushState(null, '', hashOf(at));
  history.replaceState(null, '', hash || location.pathname);   // it may have moved while the dialog was open
  docs = []; more = false; skip = 0; count = null; source = null;
  if (!c || !db || !coll || extra !== undefined) {
    at = null; busy = false; request++;
    render();
    $('where').replaceChildren();
    $('where').title = '';
    $('insert').hidden = $('query').hidden = true;
    $('home').hidden = false;
    document.querySelectorAll('#tree .coll').forEach(markCurrent);
    return showError('error', hash.length < 2 ? '' : conn && !c ? `This link points to a connection named “${conn}”, which is not in connections.json.` : 'This link is not valid. Pick a collection in the sidebar.');
  }
  at = { conn, db, coll };
  if (narrow.matches) showSidebar(false);
  $('where').replaceChildren(el('span', `tag ${colorOf(c)}`, ...(c.readOnly ? [icon('lock')] : []), conn + (c.readOnly ? ' · read-only' : '')), el('span', '', db), el('i', '', '/'), el('h1', '', coll));
  $('where').children[2].ariaHidden = 'true';
  $('where').title = `${conn} / ${db} / ${coll}`;
  updateWritable();
  $('home').hidden = true;
  $('query').hidden = false;
  const fresh = `db.getCollection(${JSON.stringify(coll)}).find({})`;
  let text = fresh, cursor = fresh.length - 2;
  try { [text, cursor] = JSON.parse(sessionStorage[hashOf(at)]); } catch {}
  $('text').value = text;
  $('text').setSelectionRange(cursor, cursor);
  colorText();
  document.querySelectorAll('#tree .coll').forEach(markCurrent);
  document.querySelector('#tree [aria-current]')?.scrollIntoView({ block: 'nearest' });
  // Back, forward and links can land in a closed part of the tree. A connection opened for the first time opens its database itself.
  const nodes = dbNodes.filter(n => n.conn === conn && n.name === db), pinned = nodes.find(n => n.pinned);
  if (!nodes.some(n => n.button.ariaExpanded === 'true' && (n.pinned || c.button.ariaExpanded === 'true')))
    for (const b of pinned ? [pinned.button] : [c.button, nodes[0]?.button]) if (b?.ariaExpanded === 'false') b.click();
  document.body.classList.add('opening');   // hides the old collection's rows, unless the new ones come at once
  run({ ...typed(), auto: true });
}
function updateWritable() {
  const isView = views.has(hashOf(at));
  $('insert').hidden = isView || connections.find(c => c.name === at.conn).readOnly;
  $('indexes').hidden = isView;   // views have none
}
addEventListener('hashchange', openFromHash);

if (!/Mac|iPhone|iPad/.test(navigator.platform)) for (const k of document.querySelectorAll('kbd')) k.textContent = k.textContent.replace(/⌘(?=.)/, 'Ctrl ').replace('⌘', 'Ctrl');
showSidebar(!narrow.matches || !location.hash);
try {
  connections = await api('connections');
  await openFromHash();   // first, so the tree opens at the current collection
  const connectionBox = el('div', 'connections', el('div', 'heading', 'Connections'), ...connections.map(connNode));
  connectionBox.id = 'connections';
  $('tree').append(pinBox, connectionBox, noMatch);
  drawPins();
} catch (e) { showError('error', e.message); }
