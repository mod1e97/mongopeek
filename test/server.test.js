// Needs a disposable MongoDB: MONGOPEEK_TEST_URI=mongodb://127.0.0.1:27017 npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MongoClient } from 'mongodb';
import { format } from '../public/format.js';

const uri = process.env.MONGOPEEK_TEST_URI;
const PORT = 4399, db = `mongopeek_test_${process.pid}`;

const post = (body, headers = {}) => new Promise((resolve, reject) => {
  const req = http.request({ port: PORT, host: '127.0.0.1', path: '/api', method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, async res => {
    let s = '';
    for await (const c of res) s += c;
    resolve({ status: res.statusCode, body: res.headers['content-type'].includes('json') ? JSON.parse(s) : s });
  });
  req.on('error', reject);
  req.end(JSON.stringify(body));
});

test('server', { skip: !uri && 'set MONGOPEEK_TEST_URI' }, async t => {
  const config = join(mkdtempSync(join(tmpdir(), 'mongopeek-')), 'c.json');
  writeFileSync(config, JSON.stringify([
    { name: 'rw', uri, readOnly: false }, { name: 'ro', uri, readOnly: true }, { name: 'default', uri },
    { name: 'down', uri: 'mongodb://127.0.0.1:1/', hint: 'Open the tunnel' },
  ]));
  const child = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT, MONGOPEEK_CONFIG: config }, stdio: ['ignore', 'pipe', 'inherit'] });
  const client = new MongoClient(uri);
  t.after(async () => { child.kill(); await client.db(db).dropDatabase(); await client.close(); });
  await new Promise(r => child.stdout.once('data', r));

  const coll = client.db(db).collection('c');
  await coll.insertMany([{ _id: 1, n: 1, s: 'abc', arr: [1, 2] }, { _id: 2, n: 2, s: 'abd', arr: [] }, { _id: 3, n: 3, s: 'xyz' }]);
  const call = (op, args, conn = 'rw') => post({ op, conn, db, coll: 'c', ...args });
  const ids = r => r.body.docs.map(d => Number(d._id.$numberInt));

  const query = (text, args, conn) => call('query', { text, ...args }, conn);

  await t.test('shell queries', async () => {
    assert.deepEqual(ids(await query('db.getCollection("c").find({ n: { $gt: 1 } }).sort({ n: -1 })')), [3, 2]);
    assert.deepEqual(ids(await query('db.c.find({ s: { $regex: "^ab", $nin: ["abc"] } })')), [2]);
    assert.deepEqual(ids(await query('db["c"]\n  .find({ s: /^AB/i })\n  .toArray();')), [1, 2]);
    assert.deepEqual((await query('db.c.find({ _id: 1 }, { s: 1 })')).body.docs, [{ _id: { $numberInt: '1' }, s: 'abc' }]);
    assert.equal((await query('db.c.findOne()')).body.docs.length, 1);
    for (const [text, n] of [['countDocuments({ n: 1 })', 1], ['find({}).count()', 3], ['find({}).limit(2).size()', 2], ['find({}).skip(2).size()', 1], ['estimatedDocumentCount()', 3]])
      assert.equal((await query(`db.c.${text}`)).body.docs[0].count.$numberInt, String(n), text);
    assert.deepEqual((await query('db.c.distinct("s", { n: { $lt: 3 } })')).body.docs, [{ value: 'abc' }, { value: 'abd' }]);
    assert.equal((await query('db.c.getIndexes()')).body.docs[0].name, '_id_');
    for (const text of ['aggregate([{ $group: { _id: null, t: { $sum: "$n" } } }])', 'aggregate({ $group: { _id: null, t: { $sum: "$n" } } })'])
      assert.equal((await query(`db.c.${text}`)).body.docs[0].t.$numberInt, '6');
    assert.ok((await query('db.c.find({ n: 1 })', { explain: true })).body.docs[0].executionStats);
    assert.equal((await query('db.c.find({ n: 1 }).explain()')).body.kind, 'explain');
    assert.equal((await query('db.c.aggregate([{ $match: { n: 1 } }]).explain()')).body.kind, 'explain');
  });

  await t.test('paging stays inside the skip and limit of the query', async () => {
    const page = async (text, limit, skip) => { const r = await query(text, { limit, skip }); return [ids(r), r.body.more]; };
    const all = 'db.c.find({}).sort({ _id: 1 })', agg = 'db.c.aggregate([{ $sort: { _id: 1 } }])';
    for (const text of [all, agg]) {
      assert.deepEqual(await page(text, 2, 0), [[1, 2], true]);
      assert.deepEqual(await page(text, 2, 2), [[3], false]);
    }
    assert.deepEqual(await page(`${all}.limit(2)`, 50, 0), [[1, 2], false]);
    assert.deepEqual(await page(`${all}.limit(2)`, 1, 0), [[1], true]);
    assert.deepEqual(await page(`${all}.limit(2)`, 1, 1), [[2], false]);
    assert.deepEqual(await page(`${all}.limit(2)`, 1, 2), [[], false]);
    assert.deepEqual(await page(`${all}.skip(1)`, 1, 1), [[3], false]);
    const n = async text => (await call('count', { text })).body.$numberInt;
    assert.deepEqual([await n(all), await n(`${all}.limit(2)`), await n(`${all}.skip(2)`), await n('db.c.find({ n: { $gt: 1 } }).limit(1)')], ['3', '2', '1', '1']);
  });

  await t.test('unsupported queries are refused, never ignored', async () => {
    for (const text of ['db.c.drop()', 'db.c.deleteMany({})', 'db.c.updateOne({}, { $set: { n: 0 } })', 'db.dropDatabase()', 'db.c.find({}).forEach(1)', 'db.c.find([])',
      'db.c.find({}, {}, {})', 'db.c.find({}).limit("x")', 'db.c.aggregate([1])', 'db.c.aggregate([], { out: 1 })', 'db.c.findOne().limit(5)', ''])
      assert.equal((await query(text)).status, 400, text);
    assert.equal(await coll.countDocuments(), 3);
    assert.match((await query('db.c.insertOne({ _id: 9 })')).body.error, /Insert button/);
    assert.match((await query('db.c.find({}).forEach(printjson)')).body.error, /forEach\(\) is not supported/);
    assert.match((await query('db.c.find({ $nope: 1 })')).body.error, /^MongoDB says: /);
  });

  await t.test('read-only connections refuse every write', async () => {
    for (const conn of ['ro', 'default']) {
      for (const [op, args] of [
        ['insert', { doc: '{ _id: 9 }' }], ['update', { before: '{ _id: 1, n: 1 }', after: '{ _id: 1, n: 9 }' }], ['delete', { before: '{ _id: 1 }' }],
        ['query', { text: 'db.c.aggregate([{ $out: "x" }])' }], ['query', { text: 'db.c.aggregate({ $merge: { into: "x" } })' }], ['query', { text: 'db.c.aggregate([{ "\\u0024out": "x" }])' }],
      ]) {
        const r = await call(op, args, conn);
        assert.equal(r.status, 400);
        assert.match(r.body.error, /read-only/);
      }
    }
    assert.equal(await coll.countDocuments({ n: { $in: [1, 2, 3] } }), 3);
    assert.equal((await client.db(db).listCollections().toArray()).length, 1);
  });

  await t.test('update writes only edited fields and detects conflicts', async () => {
    const [d] = (await query('db.c.find({ _id: 1 }, { n: 1 })')).body.docs;
    const before = format(d);
    assert.equal((await call('update', { before, after: '{ _id: 1, n: 10.0, extra: "new" }' })).status, 200);
    assert.deepEqual(await coll.findOne({ _id: 1 }), { _id: 1, n: 10, s: 'abc', arr: [1, 2], extra: 'new' });
    assert.match((await call('update', { before, after: '{ _id: 1, n: 11 }' })).body.error, /changed or was deleted/);
    assert.match((await call('update', { before, after: '{ _id: 2, n: 11 }' })).body.error, /_id cannot/);
    assert.match((await call('update', { before, after: '{ _id: 1, n: 1, "a.b": 1 }' })).body.error, /special meaning/);
    // adding a field that the projection hid must not overwrite it
    assert.match((await call('update', { before: '{ _id: 1 }', after: '{ _id: 1, s: "zap" }' })).body.error, /changed or was deleted/);
    await call('update', { before: '{ _id: 1, extra: "new" }', after: '{ _id: 1 }' });
    assert.equal('extra' in await coll.findOne({ _id: 1 }), false);
  });

  await t.test('views and missing collections are told apart', async () => {
    await client.db(db).createCollection('v', { viewOn: 'c', pipeline: [] });
    const about = async text => { const { type, editable } = (await query(text)).body; return [type, editable]; };
    assert.deepEqual(await about('db.c.find({})'), ['collection', true]);
    assert.deepEqual(await about('db.v.find({})'), ['view', false]);
    assert.deepEqual(await about('db.nope.find({})'), ['missing', true]);
    await client.db(db).dropCollection('v');
  });

  await t.test('opening a collection never writes', async () => {
    assert.equal((await query('db.c.aggregate([{ $out: "x" }])', { auto: true })).body.kind, 'held');
    assert.equal((await client.db(db).listCollections({ name: 'x' }).toArray()).length, 0);
  });

  await t.test('insert and delete', async () => {
    assert.match((await call('insert', { doc: '{ _id: 1 }' })).body.error, /another document already has { _id: 1 }/);
    assert.equal((await call('insert', { doc: '{ _id: 4 }' })).status, 200);
    assert.equal((await call('delete', { before: '{ _id: 4 }' })).status, 200);
    assert.equal(await coll.countDocuments(), 3);
  });

  await t.test('other websites cannot use it', async () => {
    const list = { op: 'connections' };
    assert.equal((await post(list)).status, 200);
    assert.equal((await post(list, { host: `evil.test:${PORT}` })).status, 403);
    assert.equal((await post(list, { origin: 'https://evil.test' })).status, 403);
    assert.equal((await post(list, { 'content-type': 'text/plain' })).status, 400);
    assert.ok(!JSON.stringify((await post(list)).body).includes('mongodb://'));
  });

  await t.test('unreachable server shows the hint', async () => {
    assert.match((await call('dbs', {}, 'down')).body.error, /Open the tunnel/);
    assert.match((await call('dbs', {}, 'down')).body.error, /Open the tunnel/);   // trying again really tries again
  });
});
