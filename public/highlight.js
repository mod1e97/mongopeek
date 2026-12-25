// Colours mongosh-style text. Appends spans to `parent`; everything goes in as text, never as HTML.
const TOKEN = /\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)|\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^\/\\\n])+\/[a-z]*|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[A-Za-z_$][\w$]*)(\s*:)?|-?\b\d[\w.+-]*/g;

export function highlight(parent, text) {
  let last = 0;
  for (const m of text.matchAll(TOKEN)) {
    const [all, word, colon] = m;
    let type = 'number', token = all;
    if (word) {
      token = word;
      if (colon) type = 'key';
      else if (word[0] === '"' || word[0] === "'") type = 'string';
      else if (word === 'true' || word === 'false') type = 'boolean';
      else if (word === 'null') type = 'null';
      else if (text[m.index + word.length] === '(') type = 'fn';
      else continue;
    } else if (all[0] === '/') type = all[1] === '/' || all[1] === '*' ? 'null' : 'regex';
    if (m.index > last) parent.append(text.slice(last, m.index));
    const span = document.createElement('span');
    span.className = `t-${type}`;
    span.textContent = token;
    parent.append(span);
    last = m.index + token.length;
  }
  parent.append(text.slice(last));
}
