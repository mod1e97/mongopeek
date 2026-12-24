import test from 'node:test';
import assert from 'node:assert/strict';
import { BSON, ObjectId, Int32, Double, Long, Decimal128, Binary, UUID, Timestamp, MinKey, MaxKey, BSONRegExp } from 'mongodb';
import { parse, parseQuery } from '../parse.js';
import { format } from '../public/format.js';

test('format then parse keeps every BSON type and value', () => {
  const doc = {
    _id: new ObjectId(), int: new Int32(-3), dbl: new Double(3), frac: new Double(0.1), big: new Double(1e21), tiny: new Double(1e-7), negzero: new Double(-0),
    nan: new Double(NaN), inf: new Double(Infinity), ninf: new Double(-Infinity),
    long: Long.fromNumber(5), max: Long.MAX_VALUE, min: Long.MIN_VALUE, dec: Decimal128.fromString('1.50'),
    date: new Date('2024-02-03T04:05:06.789Z'), old: new Date(-62135596800001), far: new Date(8.64e15), bc: new Date(-8e13),
    str: 'a"b\\c\n\u2028é😀', empty: '', yes: true, no: false, nil: null,
    re: new BSONRegExp('^a.b$', 'im'), re2: new BSONRegExp('a/[/]\\d\n', ''), re3: new BSONRegExp('', ''), re4: new BSONRegExp('*a', ''),
    uuid: new UUID(), bin: new Binary(Buffer.from([0, 255, 7]), 0), bin5: new Binary(Buffer.alloc(16), 5),
    ts: new Timestamp({ t: 4294967295, i: 2 }), lo: new MinKey(), hi: new MaxKey(),
    nested: { 'odd key-1': [new Int32(1), { a: [] }, {}], $dollar: 'x', 'a.b': new Double(2) },
  };
  const wire = JSON.parse(BSON.EJSON.stringify(doc, { relaxed: false }));
  const back = parse(format(wire));
  for (const k in doc) assert.deepEqual(BSON.serialize({ v: back[k] }), BSON.serialize({ v: doc[k] }), `${k}: ${format(wire[k])}`);
});

test('accepts what people type in mongosh', () => {
  const v = parse(`{ // comment
    'a': 1, b: { $gt: .5, $in: [1, 'x',], }, "c": /a\\/b/i, d: new Date("2024-01-01"), e: ISODate("2024-01-01"), f: 12345678901,
  }`);
  assert.deepEqual(Object.keys(v), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.ok(v.a instanceof Int32);
  assert.ok(v.f instanceof Long);
  assert.deepEqual(v.d, v.e);
  // $regex must not swallow the conditions beside it
  assert.deepEqual(Object.keys(parse('{ $regex: "a", $options: "i", $nin: ["ab"] }')), ['$regex', '$options', '$nin']);
});

test('rejects bad input', () => {
  for (const bad of ['{', '{a}', '{a:1', '[1 2]', '{a: foo}', '{a: process.exit()}', 'ObjectId("x")', '{a:1} x', '"abc', '1abc', '{a:1,a:2}', 'NumberLong("99999999999999999999")', 'NumberInt()', 'Date("nope")'])
    assert.throws(() => parse(bad), Error, bad);
});

test('reads queries, and picks the one at the cursor', () => {
  const names = ['db.getCollection("a.b").find({})', "db.a.b.find({})", 'db["a.b"].find({})', 'db // x\n  .getCollection("a.b")\n  // y\n  .find({});'];
  for (const text of names) assert.deepEqual(parseQuery(text), { coll: 'a.b', calls: [{ name: 'find', args: [{}] }] }, text);

  const text = 'db.a.find({})\n\n  db.b.find({ x: 1 })\n    .limit(1); db.c.find({})\n';
  const at = cursor => parseQuery(text, cursor).coll;
  assert.deepEqual([at(0), at(14), at(text.indexOf('  db.b')), at(text.indexOf('.limit')), at(text.indexOf('db.c')), at(text.length)], ['a', 'a', 'b', 'b', 'c', 'c']);

  for (const bad of ['', '{}', 'db', 'db.a', 'db.find({})', 'db.a.find({', 'db.a.find({}) x', 'db.a.find({}).limit', 'db.a.find({}) db.b.find({})', 'db.getCollection().find()', 'db.a.find({ x: y => 1 })', 'show dbs'])
    assert.throws(() => parseQuery(bad, bad.length), Error, bad);
});
