// Parses mongosh-style literals ({ _id: ObjectId("..."), n: { $gt: 5 } }) straight into BSON values,
// and queries (db.getCollection("users").find({}).limit(5)) into a collection name and a list of calls.
// It is a parser, not eval: nothing the user types is ever executed.
import { ObjectId, Int32, Double, Long, Decimal128, Binary, UUID, Timestamp, MinKey, MaxKey, BSONRegExp } from 'mongodb';

const WORD = /[A-Za-z_$][\w$]*/y;
const NUMBER = /[+-]?(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/y;
const REGEX = /\/((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+)\/([a-z]*)/y;
const SPACE = /(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/y;
const ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };

function reader(text) {
  let i = 0;

  function fail(message) {
    const before = text.slice(0, i).split('\n');
    throw new Error(`${message} at line ${before.length}, column ${before.at(-1).length + 1}`);
  }
  function match(re) {
    re.lastIndex = i;
    const m = re.exec(text);
    if (m) i = re.lastIndex;
    return m;
  }
  const skip = () => match(SPACE);
  function eat(ch) {
    skip();
    if (text[i] !== ch) return false;
    i++;
    return true;
  }
  function expect(ch) {
    if (!eat(ch)) fail(i < text.length ? `Expected "${ch}" but found "${text[i]}"` : `Expected "${ch}" but the text ended`);
  }

  function string() {
    const quote = text[i++];
    let out = '';
    while (text[i] !== quote) {
      if (i >= text.length || text[i] === '\n') fail('Unterminated string');
      if (text[i] !== '\\') { out += text[i++]; continue; }
      const c = text[++i];
      i++;
      if (c === 'u' || c === 'x') {
        const len = c === 'u' ? 4 : 2;
        const hex = text.slice(i, i + len);
        if (hex.length !== len || /[^0-9a-fA-F]/.test(hex)) fail('Bad escape');
        out += String.fromCharCode(parseInt(hex, 16));
        i += len;
      } else out += ESCAPES[c] ?? c;
    }
    i++;
    return out;
  }

  function number() {
    const m = match(NUMBER);
    if (!m) fail(`Unexpected "${text[i]}"`);
    if (/[\w$]/.test(text[i] ?? '')) fail('Bad number');
    const s = m[0], hex = /0x/i.test(s);
    // Like the display side: "3" is an int, "3.0" is a double.
    if (!hex && /[.eE]/.test(s)) return new Double(Number(s));
    const n = hex && s[0] === '-' ? -Number(s.slice(1)) : Number(s.replace('+', ''));
    if (Object.is(n, -0)) return new Int32(0);
    if (n === (n | 0)) return new Int32(n);
    return Number.isSafeInteger(n) ? Long.fromNumber(n) : new Double(n);
  }

  function date(arg) {
    const d = arg === undefined ? new Date() : new Date(typeof arg === 'string' ? arg : Number(arg));
    if (isNaN(d)) fail('Invalid date');
    return d;
  }

  function argList() {
    const args = [];
    expect('(');
    while (!eat(')')) {
      args.push(value());
      if (!eat(',')) { expect(')'); break; }
    }
    return args;
  }

  function call(name) {
    const args = argList(), [a, b] = args;
    switch (name) {
      case 'ObjectId': case 'ObjectID':
        if (a !== undefined && !(typeof a === 'string' && /^[0-9a-f]{24}$/i.test(a))) fail('ObjectId needs 24 hex characters');
        return new ObjectId(a);
      case 'ISODate': case 'Date': return date(a);
      case 'NumberInt': case 'Int32': {
        const n = Number(a);
        if (a === undefined || n !== (n | 0)) fail(`${name} needs a 32-bit integer`);
        return new Int32(n);
      }
      case 'NumberLong': case 'Long': {
        const s = String(a);
        if (!/^-?\d+$/.test(s) || BigInt.asIntN(64, BigInt(s)) !== BigInt(s)) fail(`${name} needs a 64-bit integer`);
        return Long.fromString(s);
      }
      case 'Double': {
        const n = Number(a);
        if (a === undefined || (isNaN(n) && String(a) !== 'NaN')) fail('Double needs a number');
        return new Double(n);
      }
      case 'NumberDecimal': case 'Decimal128': try { return Decimal128.fromString(String(a)); } catch { fail(`${name} needs a number`); }
      case 'UUID': try { return new UUID(a); } catch { fail('UUID needs 32 hex digits'); }
      case 'BinData':
        if (args.length !== 2 || typeof b !== 'string') fail('BinData needs (subtype, "base64")');
        return new Binary(Buffer.from(b, 'base64'), Number(a));
      case 'Timestamp':
        if (args.length !== 2) fail('Timestamp needs (seconds, increment)');
        return new Timestamp({ t: Number(a), i: Number(b) });
      case 'RegExp': return new BSONRegExp(a, b ?? '');
      case 'MinKey': return new MinKey();
      case 'MaxKey': return new MaxKey();
    }
    fail(`Unknown function ${name}()`);
  }

  function value() {
    skip();
    const c = text[i];
    if (c === undefined) fail('Unexpected end of text');
    if (c === '"' || c === "'") return string();
    if (c === '{') {
      i++;
      const obj = {};
      while (!eat('}')) {
        skip();
        let key;
        if (text[i] === '"' || text[i] === "'") key = string();
        else key = (match(WORD) ?? match(/\d+/y) ?? fail('Expected a field name'))[0];
        if (Object.hasOwn(obj, key)) fail(`Duplicate field "${key}"`);
        expect(':');
        // defineProperty so that a field called "__proto__" is just a field
        Object.defineProperty(obj, key, { value: value(), enumerable: true, writable: true, configurable: true });
        if (!eat(',')) { expect('}'); break; }
      }
      return obj;
    }
    if (c === '[') {
      i++;
      const arr = [];
      while (!eat(']')) {
        arr.push(value());
        if (!eat(',')) { expect(']'); break; }
      }
      return arr;
    }
    if (c === '/') {
      const m = match(REGEX) ?? fail('Bad regular expression');
      return new BSONRegExp(m[1], m[2]);
    }
    if (text.startsWith('-Infinity', i)) { i += 9; return new Double(-Infinity); }
    const word = match(WORD)?.[0];
    if (!word) return number();
    switch (word) {
      case 'true': return true;
      case 'false': return false;
      case 'null': return null;
      case 'NaN': return new Double(NaN);
      case 'Infinity': return new Double(Infinity);
      case 'new': skip(); return call((match(WORD) ?? fail('Expected a type after "new"'))[0]);
    }
    skip();
    if (text[i] !== '(') fail(`Unknown value "${word}" (strings need quotes)`);
    return call(word);
  }

  // db.getCollection("a.b").find({}).limit(5), db.a.b.find({}) and db["a.b"].find({}) all work.
  function statement() {
    const start = i, names = [], calls = [];
    if (match(WORD)?.[0] !== 'db') { i = start; fail('Expected a query like db.getCollection("users").find({})'); }
    let end;
    for (;;) {
      end = i;
      if (!names.length && eat('[')) {
        skip();
        if (text[i] !== '"' && text[i] !== "'") fail('Expected a collection name in quotes');
        names.push(string());
        expect(']');
      } else if (eat('.')) {
        skip();
        const name = (match(WORD) ?? (calls.length ? null : match(/\w+/y)) ?? fail('Expected a name after "."'))[0];
        // Its argument is a function, which would only give a confusing error about an unknown value.
        if (calls.length && (name === 'forEach' || name === 'map')) fail(`.${name}() is not supported`);
        skip();
        if (text[i] !== '(') {
          if (calls.length) fail(`Expected "(" after ${name}`);
          names.push(name);
        } else if (name === 'getCollection' && !names.length) {
          const [coll] = argList();
          if (typeof coll !== 'string' || !coll) fail('getCollection needs a name in quotes');
          names.push(coll);
        } else if (!names.length) fail(`db.${name}() is not supported. Start with db.getCollection("name")`);
        else calls.push({ name, args: argList() });
      } else break;
    }
    if (!calls.length) fail('Expected a call like .find({})');
    if (!eat(';') && i < text.length && !text.slice(end, i).includes('\n')) fail(`Unexpected "${text[i]}"`);
    return { coll: names.join('.'), calls };
  }

  return {
    literal() {
      const result = value();
      skip();
      if (i < text.length) fail(`Unexpected "${text[i]}"`);
      return result;
    },
    // Several queries can sit in the editor. The one to run is the last that starts at or before the cursor.
    query(cursor) {
      let found = null;
      for (;;) {
        skip();
        if (i >= text.length) break;
        const line = text.lastIndexOf('\n', i) + 1;
        const start = text.slice(line, i).trim() ? i : line;
        if (found && start > cursor) break;
        found = statement();
      }
      if (!found) throw new Error('Write a query like db.getCollection("users").find({})');
      return found;
    },
  };
}

export const parse = text => reader(text).literal();
export const parseQuery = (text, cursor = 0) => reader(text).query(cursor);
