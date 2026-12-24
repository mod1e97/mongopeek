import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { MongoClient, BSON } from 'mongodb';
import { parse } from './parse.js';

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
};

const isObject = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;

function parseObject(text, what) {
  if (!text?.trim()) return {};
  let v;
  try { v = parse(text); } catch (e) { throw new Error(`${what}: ${e.message}`); }
  if (!isObject(v)) throw new Error(`${what} must be an object, like { name: "x" }`);
  return v;
}

function parsePipeline(text) {
  let v;
  try { v = parse(text?.trim() || '[]'); } catch (e) { throw new Error(`Pipeline: ${e.message}`); }
  if (!Array.isArray(v) || !v.every(isObject)) throw new Error('Pipeline must be an array of stages, like [{ $match: {} }]');
  return v;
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

  const client = clients[conn.name] ??= new MongoClient(conn.uri, {
    appName: 'mongopeek', serverSelectionTimeoutMS: 5000, socketTimeoutMS: MAX_TIME + 15_000, maxPoolSize: 5,
  });

  if (r.op === 'dbs') {
    const { databases } = await client.db('admin').command({ listDatabases: 1, nameOnly: true });
    return databases.map(d => d.name).sort();
  }
  const db = client.db(r.db);
  if (r.op === 'colls') {
    const list = await db.listCollections({}, { nameOnly: true }).toArray();
    return list.map(c => ({ name: c.name, type: c.type })).sort((a, b) => a.name.localeCompare(b.name));
  }

  const coll = db.collection(r.coll);
  const limit = Math.min(Math.max(Math.trunc(r.limit) || 50, 1), MAX_DOCS);
  // Keep the exact BSON types: without this, a double 3.0 would come back as the int 3.
  const exact = { promoteValues: false, bsonRegExp: true };

  switch (r.op) {
    case 'find': {
      const filter = parseObject(r.filter, 'Filter');
      const options = { sort: parseObject(r.sort, 'Sort'), projection: parseObject(r.projection, 'Projection'), maxTimeMS: MAX_TIME };
      if (r.explain) return coll.find(filter, { ...options, limit }).explain('executionStats');
      const skip = Math.max(Math.trunc(r.skip) || 0, 0);
      return take(coll.find(filter, { ...options, ...exact, skip, limit: limit + 1 }), limit);
    }
    case 'count': {
      const filter = parseObject(r.filter, 'Filter');
      return Object.keys(filter).length
        ? coll.countDocuments(filter, { maxTimeMS: MAX_TIME })
        : coll.estimatedDocumentCount({ maxTimeMS: MAX_TIME });
    }
    case 'aggregate': {
      const pipeline = parsePipeline(r.pipeline);
      if (pipeline.some(s => '$out' in s || '$merge' in s)) needWrite();
      const options = { maxTimeMS: MAX_TIME, allowDiskUse: true };
      if (r.explain) return coll.aggregate(pipeline, options).explain('queryPlanner');
      return take(coll.aggregate(pipeline, { ...options, ...exact }), limit);
    }
    case 'indexes': return coll.indexes();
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
      'content-security-policy': "default-src 'self'; img-src data:; frame-ancestors 'none'",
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
      error = `Cannot reach "${r.conn}".${hint ? ` ${hint}` : ''} (${e.message})`;
    }
    send(400, 'application/json', JSON.stringify({ error }));
  }
});

server.listen(PORT, '127.0.0.1', () => console.log(`mongopeek: http://localhost:${PORT}`));
