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

  await t.test('find, sort, page, count, aggregate, explain', async () => {
    assert.deepEqual(ids(await call('find', { filter: '{ n: { $gt: 1 } }', sort: '{ n: -1 }' })), [3, 2]);
    assert.deepEqual(ids(await call('find', { filter: '{ s: { $regex: "^ab", $nin: ["abc"] } }' })), [2]);
    assert.deepEqual(ids(await call('find', { filter: '{ s: /^AB/i }' })), [1, 2]);
    const page = await call('find', { sort: '{ _id: 1 }', limit: 2 });
    assert.deepEqual([ids(page), page.body.more], [[1, 2], true]);
    assert.deepEqual(ids(await call('find', { sort: '{ _id: 1 }', limit: 2, skip: 2 })), [3]);
    assert.equal((await call('count', { filter: '{ n: 1 }' })).body.$numberInt, '1');
    assert.equal((await call('aggregate', { pipeline: '[{ $group: { _id: null, t: { $sum: "$n" } } }]' })).body.docs[0].t.$numberInt, '6');
    assert.ok((await call('find', { filter: '{ n: 1 }', explain: true })).body.executionStats);
    assert.equal((await call('aggregate', { pipeline: '[{ $match: { n: 1 } }]', explain: true })).status, 200);
  });

  await t.test('read-only connections refuse every write', async () => {
    for (const conn of ['ro', 'default']) {
      for (const [op, args] of [
        ['insert', { doc: '{ _id: 9 }' }], ['update', { before: '{ _id: 1, n: 1 }', after: '{ _id: 1, n: 9 }' }], ['delete', { before: '{ _id: 1 }' }],
        ['aggregate', { pipeline: '[{ $out: "x" }]' }], ['aggregate', { pipeline: '[{ $merge: { into: "x" } }]' }], ['aggregate', { pipeline: '[{ "\\u0024out": "x" }]' }],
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
    const [d] = (await call('find', { filter: '{ _id: 1 }', projection: '{ n: 1 }' })).body.docs;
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

  await t.test('insert and delete', async () => {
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
  });
});
