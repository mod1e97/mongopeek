// Turns canonical Extended JSON (what the server sends) into mongosh-style text that parse.js reads back
// without changing any type.
const q = JSON.stringify;

// Returns [type, text] for a wrapped scalar such as {"$oid": "..."}, or null for ordinary objects.
export function scalar(v) {
  if (v === null) return ['null', 'null'];
  if (typeof v === 'string') return ['string', q(v)];
  if (typeof v !== 'object') return [typeof v, String(v)];
  if (Array.isArray(v)) return null;
  const keys = Object.keys(v);
  if (keys.length !== 1) return null;
  const x = v[keys[0]];
  switch (keys[0]) {
    case '$oid': return ['oid', `ObjectId("${x}")`];
    case '$numberInt': return ['number', x];
    case '$numberDouble': return ['number', x];
    case '$numberLong': return ['number', `NumberLong("${x}")`];
    case '$numberDecimal': return ['number', `NumberDecimal("${x}")`];
    case '$date': {
      const d = new Date(Number(x.$numberLong));
      return ['date', d.getUTCFullYear() >= 0 && d.getUTCFullYear() <= 9999 ? `ISODate("${d.toISOString()}")` : `Date(${q(x.$numberLong)})`.replace(/"/g, '')];
    }
    case '$binary': {
      if (x.subType === '04') {
        const hex = [...atob(x.base64)].map(c => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
        if (hex.length === 32) return ['oid', `UUID("${hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')}")`];
      }
      return ['binary', `BinData(${parseInt(x.subType, 16)}, "${x.base64}")`];
    }
    case '$regularExpression':
      return ['regex', /^[^/\n\\[\]*][^/\n\\[\]]*$/.test(x.pattern) ? `/${x.pattern}/${x.options}` : `RegExp(${q(x.pattern)}, ${q(x.options)})`];
    case '$timestamp': return ['date', `Timestamp(${x.t}, ${x.i})`];
    case '$minKey': return ['null', 'MinKey()'];
    case '$maxKey': return ['null', 'MaxKey()'];
  }
  return null;
}

export function format(v, indent = '') {
  const s = scalar(v);
  if (s) return s[1];
  const inner = indent + '  ';
  if (Array.isArray(v)) {
    if (!v.length) return '[]';
    return `[\n${v.map(x => inner + format(x, inner)).join(',\n')}\n${indent}]`;
  }
  const keys = Object.keys(v);
  if (!keys.length) return '{}';
  return `{\n${keys.map(k => `${inner}${/^[A-Za-z_$][\w$]*$/.test(k) ? k : q(k)}: ${format(v[k], inner)}`).join(',\n')}\n${indent}}`;
}
