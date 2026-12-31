// Finds commands that would end the transaction opened by shard:sql. COMMIT may also be
// a part of a string, a comment or a function body, so a search for the word is not enough.

const TOKENS = [
  ['space', /\s+/y],
  ['comment', /--[^\n]*/y],
  ['string', /[eE]'(?:\\[^]|''|[^'\\])*'/y], // E'...' has backslash escapes
  ['string', /'(?:''|[^'])*'/y],
  ['string', /"(?:""|[^"])*"/y],
  ['string', /\$([A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$[^]*?\$\1\$/y], // $tag$...$tag$
  ['word', /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y],
  ['number', /[\d$][\w.]*/y],
  ['other', /[^]/y],
];

function* tokens(sql) {
  let at = 0;
  while (at < sql.length) {
    if (sql.startsWith('/*', at)) {
      at = endOfComment(sql, at);
      continue;
    }
    for (const [type, pattern] of TOKENS) {
      pattern.lastIndex = at;
      const match = pattern.exec(sql);
      if (!match) continue;
      if (type !== 'space' && type !== 'comment') yield { type, text: match[0], at };
      at = pattern.lastIndex;
      break;
    }
  }
}

/** Comments of PostgreSQL may be nested. */
function endOfComment(sql, start) {
  let depth = 0;
  const marks = /\/\*|\*\//g;
  marks.lastIndex = start;
  for (let mark; (mark = marks.exec(sql)); ) {
    depth += mark[0] === '/*' ? 1 : -1;
    if (depth === 0) return marks.lastIndex;
  }
  return sql.length;
}

function endsTransaction([first, second, third]) {
  if (['BEGIN', 'START', 'COMMIT', 'END', 'ABORT'].includes(first)) return true;
  if (first === 'PREPARE') return second === 'TRANSACTION';
  if (first !== 'ROLLBACK') return false;
  // ROLLBACK [WORK | TRANSACTION] TO savepoint does not end the transaction
  return !(second === 'TO' || (['WORK', 'TRANSACTION'].includes(second) && third === 'TO'));
}

/** Returns [{ command, line }] for every statement that controls the transaction. */
export function findTransactionCommands(sql) {
  const found = [];
  let words = [];
  let position = 0;
  let parentheses = 0; // CREATE RULE ... DO (command; command)
  let atomic = 0; // CREATE FUNCTION ... BEGIN ATOMIC command; command; END
  let previous;

  const finish = () => {
    if (endsTransaction(words)) {
      found.push({ command: words[0], line: sql.slice(0, position).split('\n').length });
    }
    words = [];
  };

  for (const { type, text, at } of tokens(sql)) {
    const word = type === 'word' ? text.toUpperCase() : null;
    if (text === ';' && parentheses === 0 && atomic === 0) {
      finish();
    } else {
      if (text === '(') parentheses++;
      if (text === ')') parentheses = Math.max(0, parentheses - 1);
      if (word === 'ATOMIC' && previous === 'BEGIN') atomic = 1;
      else if (atomic > 0 && word === 'CASE') atomic++;
      else if (atomic > 0 && word === 'END') atomic--;
      if (words.length === 0) position = at;
      if (words.length < 3) words.push(word ?? text);
    }
    previous = word;
  }
  finish();
  return found;
}
