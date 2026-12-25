import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { MongoClient, ObjectId, BSON } from 'mongodb';
import { parse, parseQuery } from './parse.js';
import { format } from './public/format.js';

const PORT = Number(process.env.PORT || 4321);
const MAX_TIME = 30_000;
const MAX_DOCS = 1000;
const here = name => new URL(name, import.meta.url);

const configFile = process.env.MONGOPEEK_CONFIG
  || [here('connections.json'), here('connections.example.json')].find(f => existsSync(f));
const connections = JSON.parse(readFileSync(configFile, 'utf8'));
const clients = {};

const files = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/format.js': ['format.js', 'text/javascript'],
  '/highlight.js': ['highlight.js', 'text/javascript'],
  '/theme.js': ['theme.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};

const isObject = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;

function parseObject(text, what) {
  if (!text?.trim()) return {};
  let v;
  try { v = parse(text); } catch (e) { throw new Error(`${what}: ${e.message}`); }
  if (!isObject(v)) throw new Error(`${what} must be an object, like { name: "x" }`);
  return v;
}

// Turns the parsed calls into one plain description of what to read.
function readQuery(text, cursor, readOnly) {
  const { coll, calls: [{ name, args }, ...chain] } = parseQuery(text ?? '', cursor);
  const object = (v, what) => {
    if (v === undefined || v === null) return {};
    if (!isObject(v)) throw new Error(`${what} must be an object, like { name: "x" }`);
    return v;
  };
  const filterOf = v => v instanceof ObjectId ? { _id: v } : object(v, 'The filter');
  const whole = (v, what) => {
    const n = Number(v);
    if (v === undefined || !Number.isSafeInteger(n) || n < 0) throw new Error(`${what}() needs a whole number`);
    return n;
  };
  const q = { coll, method: name, filter: {}, options: {}, skip: 0, limit: 0, explain: null };
  let allowed = 2;
  switch (name) {
    case 'findOne': q.limit = 1;   // falls through
    case 'find':
      q.method = 'find';
      q.filter = filterOf(args[0]);
      if (args[1]) q.options.projection = object(args[1], 'The projection');
      break;
    case 'aggregate': {
      const list = Array.isArray(args[0]);
      q.pipeline = list ? args[0] : args;
      if (!list) allowed = Infinity;
      if (!q.pipeline.every(isObject)) throw new Error('aggregate() needs an array of stages, like [{ $match: {} }]');
      for (const [k, v] of Object.entries(list ? object(args[1], 'The options') : {})) {
        if (!['allowDiskUse', 'hint', 'collation', 'let'].includes(k)) throw new Error(`The aggregate option "${k}" is not supported`);
        q.options[k] = v;
      }
      break;
    }
    case 'count': case 'countDocuments': q.method = 'count'; q.filter = filterOf(args[0]); allowed = 1; break;
    case 'estimatedDocumentCount': q.method = 'count'; allowed = 0; break;
    case 'distinct':
      if (typeof args[0] !== 'string') throw new Error('distinct() needs a field name in quotes');
      q.field = args[0];
      q.filter = filterOf(args[1]);
      break;
    case 'getIndexes': allowed = 0; break;
    default:
      if (/^(insert|update|replace|delete|remove|save|bulkWrite|findOneAnd|findAndModify)/.test(name)) throw new Error(readOnly ? `${name}() is not supported, and this connection is read-only.` : `${name}() is not supported here. Use the Insert button to add a document, or open a document to edit or delete it.`);
      throw new Error(`${name}() is not supported. You can use find, findOne, aggregate, countDocuments, distinct and getIndexes`);
  }
  if (args.length > allowed) throw new Error(`Too many arguments for ${name}()`);

  for (const { name: m, args: [a] } of chain) {
    if (m === 'toArray' || m === 'pretty') continue;
    const finds = name === 'find', reads = finds || name === 'aggregate';
    if (m === 'explain' && (reads || name === 'findOne')) {
      q.explain = a === undefined ? 'default' : String(a);
      if (!['default', 'queryPlanner', 'executionStats', 'allPlansExecution'].includes(q.explain)) throw new Error(`Unknown explain mode "${q.explain}"`);
    } else if (m === 'sort' && finds) q.options.sort = object(a, 'The sort');
    else if ((m === 'projection' || m === 'project') && finds) q.options.projection = object(a, 'The projection');
    else if (m === 'limit' && finds) q.limit = whole(a, m);
    else if (m === 'skip' && finds) q.skip = whole(a, m);
    else if (m === 'collation' && reads) q.options.collation = object(a, 'The collation');
    else if (m === 'hint' && reads) q.options.hint = typeof a === 'string' ? a : object(a, 'The hint');
    else if (m === 'allowDiskUse' && reads) q.options.allowDiskUse = a !== false;
    else if ((m === 'count' || m === 'size') && finds) {
      q.method = 'count';
      if (m === 'count') q.skip = q.limit = 0;   // as in the shell, only size() respects them
    } else throw new Error(`.${m}() is not supported after ${name}()`);
  }
  return q;
}

// Reads one document past the limit, so we know whether there is another page.
async function take(cursor, limit) {
  const docs = [];
  try {
    for await (const doc of cursor) {
      docs.push(doc);
      if (docs.length > limit) break;
    }
  } finally { await cursor.close(); }
  const more = docs.length > limit;
  if (more) docs.pop();
  return { docs, more };
}

async function handle(r) {
  if (r.op === 'connections') return connections.map(({ name, readOnly, color }) => ({ name, readOnly: readOnly !== false, color }));

  const conn = connections.find(c => c.name === r.conn);
  if (!conn) throw new Error(`Unknown connection "${r.conn}"`);
  // Anything not explicitly marked "readOnly": false is read-only.
  const readOnly = conn.readOnly !== false;
  const needWrite = () => { if (readOnly) throw new Error(`"${conn.name}" is read-only (see connections.json)`); };

  // A client that could not connect never recovers, so it is forgotten and the next request starts a new one.
  const client = await (clients[conn.name] ??= new MongoClient(conn.uri, {
    appName: 'mongopeek', serverSelectionTimeoutMS: 5000, socketTimeoutMS: MAX_TIME + 15_000, maxPoolSize: 5,
  }).connect().catch(e => { delete clients[conn.name]; throw e; }));

  if (r.op === 'dbs') {
    const { databases } = await client.db('admin').command({ listDatabases: 1, nameOnly: true });
    return databases.map(d => d.name).sort();
  }
  const db = client.db(r.db);
  if (r.op === 'colls') {
    const list = await db.listCollections({}, { nameOnly: true }).toArray();
    return list.map(c => ({ name: c.name, type: c.type })).sort((a, b) => a.name.localeCompare(b.name));
  }

  const limit = Math.min(Math.max(Math.trunc(r.limit) || 50, 1), MAX_DOCS);
  const skip = Math.max(Math.trunc(r.skip) || 0, 0);
  // Keep the exact BSON types: without this, a double 3.0 would come back as the int 3.
  const exact = { promoteValues: false, bsonRegExp: true };

  if (r.op === 'query' || r.op === 'count') {
    const q = readQuery(r.text, r.cursor, readOnly);
    const coll = db.collection(q.coll);
    const options = { ...q.options, maxTimeMS: MAX_TIME };
    const { hint, collation } = q.options;
    const count = async () => {
      if (Object.keys(q.filter).length || hint) return coll.countDocuments(q.filter, {
        maxTimeMS: MAX_TIME, ...(hint && { hint }), ...(collation && { collation }), ...(q.skip && { skip: q.skip }), ...(q.limit && { limit: q.limit }),
      });
      const n = Math.max(await coll.estimatedDocumentCount({ maxTimeMS: MAX_TIME }) - q.skip, 0);
      return q.limit ? Math.min(n, q.limit) : n;
    };
    if (r.op === 'count') return count();
    // Runs next to the query, so it adds no waiting. A user who may not list collections still gets results.
    const listed = db.listCollections({ name: q.coll }, { nameOnly: true }).toArray().catch(() => null);
    const typeOf = async () => { const list = await listed; return !list ? 'collection' : list[0]?.type ?? 'missing'; };

    // "pages" means it is safe and useful to run the same query again for another page.
    const result = { coll: q.coll, kind: 'docs', docs: [], more: false, editable: false, pages: false };
    const explain = q.explain ?? (r.explain ? 'default' : null);
    if (explain && q.method !== 'find' && q.method !== 'aggregate') throw new Error('Explain works with find and aggregate');
    switch (q.method) {
      case 'find': {
        // The query's own skip and limit bound the whole result; pages move inside it.
        const size = q.limit ? Math.min(limit, Math.max(q.limit - skip, 0)) : limit;
        if (explain) {
          const plan = await coll.find(q.filter, { ...options, skip: q.skip, limit: size }).explain(explain === 'default' ? 'executionStats' : explain);
          return { ...result, kind: 'explain', docs: [plan], onlyPage: !q.limit || size < q.limit };
        }
        if (!size) return { ...result, pages: true };
        const page = await take(coll.find(q.filter, { ...options, ...exact, skip: q.skip + skip, limit: size + 1 }), size);
        if (q.limit && skip + size >= q.limit) page.more = false;
        const type = await typeOf();
        return { ...result, ...page, type, editable: type !== 'view', pages: true, all: !Object.keys(q.filter).length && !q.skip && !skip };
      }
      case 'aggregate': {
        const writes = q.pipeline.some(s => '$out' in s || '$merge' in s);
        if (writes) needWrite();
        if (writes && r.auto) return { ...result, kind: 'held' };   // only the user's own Run may write
        const aggOptions = { allowDiskUse: true, ...options };
        if (explain) {
          const plan = await coll.aggregate(q.pipeline, aggOptions).explain(explain === 'default' ? 'queryPlanner' : explain);
          return { ...result, kind: 'explain', docs: [plan] };
        }
        const stages = writes ? q.pipeline : [...q.pipeline, { $skip: skip }, { $limit: limit + 1 }];
        return { ...result, ...await take(coll.aggregate(stages, { ...aggOptions, ...exact }), limit), pages: !writes };
      }
      case 'distinct': {
        const values = await coll.distinct(q.field, q.filter, { maxTimeMS: MAX_TIME, ...exact });
        return { ...result, kind: 'values', docs: values.slice(skip, skip + limit).map(value => ({ value })), more: values.length > skip + limit, total: values.length, pages: true };
      }
      case 'count': return { ...result, kind: 'count', docs: [{ count: await count() }], all: !Object.keys(q.filter).length };
      case 'getIndexes': return { ...result, kind: 'indexes', type: await typeOf(), docs: await coll.indexes().catch(e => { if (e.code === 26) return []; throw e; }) };   // 26: no such collection
    }
  }

  const coll = db.collection(r.coll);
  switch (r.op) {
    case 'insert': {
      needWrite();
      if (!r.doc?.trim()) throw new Error('Nothing to insert');
      const { insertedId } = await coll.insertOne(parseObject(r.doc, 'Document'));
      return { insertedId };
    }
    case 'update': {
      // Only the top-level fields that were edited are written, and only if they still hold the value the
      // user was looking at. So a concurrent change is never overwritten, and editing a projected
      // document cannot drop the fields that weren't shown.
      needWrite();
      const before = parseObject(r.before, 'Original'), after = parseObject(r.after, 'Document');
      if (!('_id' in before)) throw new Error('Cannot edit a document without its _id');
      const same = (a, b) => Buffer.compare(BSON.serialize({ v: a }), BSON.serialize({ v: b })) === 0;
      if (!('_id' in after) || !same(before._id, after._id)) throw new Error('_id cannot be changed');

      const filter = { _id: { $eq: before._id } }, $set = {}, $unset = {};
      for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        const was = Object.hasOwn(before, key), is = Object.hasOwn(after, key);
        if (was && is && same(before[key], after[key])) continue;
        if (!key || key.includes('.') || key.startsWith('$')) throw new Error(`Cannot edit the field "${key}": its name has special meaning in updates`);
        filter[key] = was ? { $eq: before[key] } : { $exists: false };
        if (is) $set[key] = after[key]; else $unset[key] = '';
      }
      const update = {};
      if (Object.keys($set).length) update.$set = $set;
      if (Object.keys($unset).length) update.$unset = $unset;
      if (!Object.keys(update).length) return { changed: 0 };
      const { matchedCount } = await coll.updateOne(filter, update);
      if (!matchedCount) throw new Error('Not saved: the document changed or was deleted since you loaded it. Run the query again.');
      return { changed: Object.keys($set).length + Object.keys($unset).length };
    }
    case 'delete': {
      needWrite();
      const before = parseObject(r.before, 'Original');
      if (!('_id' in before)) throw new Error('Cannot delete a document without its _id');
      const { deletedCount } = await coll.deleteOne({ _id: { $eq: before._id } });
      if (!deletedCount) throw new Error('That document no longer exists');
      return { deletedCount };
    }
  }
  throw new Error(`Unknown operation "${r.op}"`);
}

const allowedHosts = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];

const server = http.createServer(async (req, res) => {
  const send = (status, type, body) => {
    res.writeHead(status, {
      'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'self'; img-src 'self'; frame-ancestors 'none'",
    });
    res.end(body);
  };
  // This server can reach production, so other websites open in the same browser must not be able to use it:
  // the Host check stops DNS rebinding, the Origin and content-type checks stop cross-site requests.
  const { host, origin } = req.headers;
  if (!allowedHosts.includes(host) || (origin && origin !== `http://${host}`)) return send(403, 'text/plain', 'Forbidden');

  if (req.method === 'GET') {
    const file = files[req.url.split('?')[0]];
    return file ? send(200, file[1], readFileSync(here(`public/${file[0]}`))) : send(404, 'text/plain', 'Not found');
  }
  if (req.method !== 'POST' || req.url !== '/api' || req.headers['content-type'] !== 'application/json') return send(400, 'text/plain', 'Bad request');

  let r = {};
  try {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      if ((size += c.length) > 50e6) throw new Error('Request too large');
      chunks.push(c);
    }
    r = JSON.parse(Buffer.concat(chunks));
    send(200, 'application/json', BSON.EJSON.stringify(await handle(r), { relaxed: false }));
  } catch (e) {
    let error = e.message;
    if (e.name === 'MongoServerSelectionError') {
      const hint = connections.find(c => c.name === r.conn)?.hint;
      error = `Cannot reach "${r.conn}" (${e.message}).${hint ? ` ${hint}` : ''}`;
    }
    if (e.code === 11000 && e.keyValue) error = `Not saved: another document already has ${format(JSON.parse(BSON.EJSON.stringify(e.keyValue, { relaxed: false }))).replace(/\n */g, ' ')}, and the index on ${Object.keys(e.keyPattern).join(', ')} is unique.`;
    else if (e.code === 50) error = `Stopped after ${MAX_TIME / 1000} seconds. Narrow the filter, or add an index for it.`;
    else if (e.code === 166) error = 'This is a view, and views have no indexes.';
    else if (e.name === 'MongoServerError') error = `MongoDB says: ${e.message}`;
    send(400, 'application/json', JSON.stringify({ error }));
  }
});

server.listen(PORT, '127.0.0.1', () => console.log(`mongopeek: http://localhost:${PORT}`));
