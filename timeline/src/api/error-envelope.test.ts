import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Every error the server answers is in one envelope,
 * `{ error: { code, message, ..., timestamp, path, requestId } }`, written by
 * `api/errorResponse.ts` (`sendError`, `errorBody`) or by the error handler,
 * which uses it (#116). A body written by hand drifts: the import router
 * answered `{ error: 'Conflict', message }`, the key routes had no
 * `requestId`, batch kept its timestamp in `details`.
 *
 * So no response body outside that module may spell out an `error` key: this
 * scans the sources that answer HTTP requests for a `.json({ ... error ... })`
 * or `.send({ ... })` literal, or a `JSON.stringify({ error ... })` one
 * (`error: x`, `'error': x`, or the shorthand `error`). A body built elsewhere
 * and passed by name cannot be read here, so every `res.status(4xx|5xx)` that
 * answers, with `.set(...)` (or `.header`, `.type`) chained between or not,
 * must build its body with `errorBody` (or batch's `createBatchError`, which
 * writes the same shape) in the call; and `.status(4xx|5xx).end()` and
 * `sendStatus(4xx|5xx)`, which send no envelope at all, are refused.
 *
 * Brackets, quotes and keys inside a string or a comment are text, so they
 * neither end a literal early nor count as a key. A regular-expression
 * literal is not read as one: a quote or a slash in it can still mislead the
 * scan (listed below with the other gaps).
 *
 * What it cannot see, and is left to review:
 * - a status set in one statement and the body sent in another
 *   (`res.status(400); ...; res.json(body)`), or a status held in a variable;
 * - an `errorBody(...)` that is in the call but not the body's own envelope
 *   (nested inside some other object, say);
 * - a body whose literal holds a regular expression with a quote, a slash or
 *   a bracket in it.
 */
const SOURCE_ROOT = path.resolve(__dirname, '..');
const SCANNED = [
  path.join(SOURCE_ROOT, 'api'),
  path.join(SOURCE_ROOT, 'websocket'),
  path.join(SOURCE_ROOT, 'index.ts'),
];
const THE_HELPER = path.join(SOURCE_ROOT, 'api', 'errorResponse.ts');

function sourcesIn(entry: string): string[] {
  const stat = fs.statSync(entry);
  if (stat.isFile()) return entry.endsWith('.ts') && !entry.endsWith('.test.ts') ? [entry] : [];
  return fs.readdirSync(entry).flatMap((name) => sourcesIn(path.join(entry, name)));
}

/** The index just past the string literal that opens at `start` (a quote or a backtick). */
function pastString(text: string, start: number): number {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === quote) return i + 1;
  }
  return text.length;
}

const QUOTES = new Set(["'", '"', '`']);

/** The index just past the comment that opens at `start` (`//` or `/*`), or `start` when none opens there. */
function pastComment(text: string, start: number): number {
  if (text[start] !== '/') return start;
  if (text[start + 1] === '/') {
    const end = text.indexOf('\n', start + 2);
    return end === -1 ? text.length : end;
  }
  if (text[start + 1] === '*') {
    const end = text.indexOf('*/', start + 2);
    return end === -1 ? text.length : end + 2;
  }
  return start;
}

/** The text of the bracketed span that opens at `start` (a `{` or a `(`), brackets balanced and strings skipped. */
function literalAt(text: string, start: number): string {
  const open = text[start] === '(' ? '(' : '{';
  const close = open === '(' ? ')' : '}';
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (QUOTES.has(text[i]!)) {
      i = pastString(text, i) - 1;
      continue;
    }
    const comment = pastComment(text, i);
    if (comment > i) {
      i = comment - 1;
      continue;
    }
    if (text[i] === open) depth++;
    else if (text[i] === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return text.slice(start);
}

/**
 * Whether the literal has an `error` key of its own (not one inside a nested
 * object): written out, quoted, or as shorthand. Text inside strings is not a key.
 */
function hasOwnErrorKey(literal: string): boolean {
  let depth = 0;
  for (let i = 0; i < literal.length; i++) {
    const char = literal[i]!;
    if (QUOTES.has(char)) {
      const end = pastString(literal, i);
      // A quoted key: `'error':` or `"error":`, at the literal's own depth.
      if (depth === 1 && /^\s*:/.test(literal.slice(end)) && literal.slice(i + 1, end - 1) === 'error' && char !== '`')
        return true;
      i = end - 1;
      continue;
    }
    const comment = pastComment(literal, i);
    if (comment > i) {
      i = comment - 1;
      continue;
    }
    if (char === '{' || char === '[' || char === '(') depth++;
    else if (char === '}' || char === ']' || char === ')') depth--;
    else if (depth === 1 && /^error\s*(?::|,|\})/.test(literal.slice(i)) && !/[\w$.]/.test(literal[i - 1] ?? ''))
      return true;
  }
  return false;
}

/** The index past any `.set(...)`, `.header(...)` or `.type(...)` calls chained at `from`. */
function pastChainedSetters(text: string, from: number): number {
  let at = from;
  for (;;) {
    const setter = /^\s*\.(?:set|header|type)\(/.exec(text.slice(at));
    if (!setter) return at;
    const open = at + setter[0].length - 1;
    at = open + literalAt(text, open).length;
  }
}

/** The offsets in `text` where a body spells out an error by hand, or an error status answers without the helper. */
function handWrittenIn(text: string): number[] {
  const offsets: number[] = [];
  for (const match of text.matchAll(/(?:\.json|\.send|JSON\.stringify)\(\s*\{/g)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    if (hasOwnErrorKey(literalAt(text, open))) offsets.push(open);
  }
  for (const match of text.matchAll(/\.status\(\s*[45]\d\d\s*\)/g)) {
    const after = pastChainedSetters(text, (match.index ?? 0) + match[0].length);
    const answer = /^\s*\.(json|send|end)\(/.exec(text.slice(after));
    if (!answer) continue;
    const open = after + answer[0].length - 1;
    if (answer[1] === 'end' || !/\b(?:errorBody|createBatchError)\(/.test(literalAt(text, open)))
      offsets.push(match.index ?? 0);
  }
  for (const match of text.matchAll(/\.sendStatus\(\s*[45]\d\d\s*\)/g)) offsets.push(match.index ?? 0);
  return offsets;
}

describe('the error envelope', () => {
  it('is written only by api/errorResponse.ts: no route spells out an error body by hand', () => {
    const handWritten: string[] = [];
    for (const file of SCANNED.flatMap(sourcesIn)) {
      if (file === THE_HELPER) continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const offset of handWrittenIn(text)) {
        handWritten.push(`${path.relative(SOURCE_ROOT, file)}:${text.slice(0, offset).split('\n').length}`);
      }
    }
    expect(handWritten).toEqual([]);
  });

  it('notices a hand-written body (the scan is not vacuous)', () => {
    expect(hasOwnErrorKey(literalAt("{ error: 'Conflict', message: 'x' }", 0))).toBe(true);
    expect(hasOwnErrorKey(literalAt('{\n  success: false,\n  error: { message },\n}', 0))).toBe(true);
    expect(hasOwnErrorKey(literalAt('{ success: true, data: { error: job.error } }', 0))).toBe(false);
    expect(hasOwnErrorKey(literalAt('{ ...errorBody(where, code, message) }', 0))).toBe(false);
    // The shorthand, and `.send`.
    expect(handWrittenIn('res.json({ success: false, error });')).toHaveLength(1);
    expect(handWrittenIn('res.send({ error, requestId });')).toHaveLength(1);
    expect(handWrittenIn('res.json({ success: true, errors: [] });')).toHaveLength(0);
    // A body built elsewhere and answered with an error status.
    expect(handWrittenIn('const body = { error: x };\nres.status(400).json(body);')).toHaveLength(1);
    expect(handWrittenIn('res.status(500).send(response)')).toHaveLength(1);
    expect(handWrittenIn('res.status(404).json(errorBody(where, code, message))')).toHaveLength(0);
    expect(handWrittenIn("res.status(400).json(createBatchError(req, 'X', 'y'))")).toHaveLength(0);
    expect(
      handWrittenIn("res.status(503).json({ status: 'unhealthy', ...errorBody(where, code, message) })")
    ).toHaveLength(0);
    expect(handWrittenIn('res.status(201).json(response)')).toHaveLength(0);
  });

  it('notices quoted keys, chained setters, an empty error answer, and is not fooled by strings', () => {
    // Quoted keys.
    expect(handWrittenIn("res.json({ 'error': 'Conflict' })")).toHaveLength(1);
    expect(handWrittenIn('res.json({ "error": { message } })')).toHaveLength(1);
    // Setters chained between the status and the body.
    expect(handWrittenIn("res.status(429).set('Retry-After', '5').json({ message: 'slow' })")).toHaveLength(1);
    expect(
      handWrittenIn("res.status(429).set('Retry-After', String(n)).header('X', 'y').json(errorBody(where, c, m))")
    ).toHaveLength(0);
    // An error status with no body at all.
    expect(handWrittenIn('res.sendStatus(404)')).toHaveLength(1);
    expect(handWrittenIn('res.status(500).end()')).toHaveLength(1);
    expect(handWrittenIn('res.sendStatus(204)')).toHaveLength(0);
    // Braces and keys inside strings are text: neither ends the literal early nor counts as a key.
    expect(hasOwnErrorKey(literalAt("{ message: 'a } error: b', ok: true }", 0))).toBe(false);
    expect(hasOwnErrorKey(literalAt("{ message: 'a } b', error: x }", 0))).toBe(true);
    expect(hasOwnErrorKey(literalAt('{ note: `error: ${x}` }', 0))).toBe(false);
    expect(handWrittenIn("res.status(400).json(sendLater('(', body))")).toHaveLength(1);
  });

  it('reads comments as text, not as code', () => {
    // An apostrophe in a comment opens no string, so the key after it is still seen.
    expect(hasOwnErrorKey(literalAt("{\n  // the graph's own\n  error: x,\n}", 0))).toBe(true);
    expect(hasOwnErrorKey(literalAt("{ /* don't */ error: x }", 0))).toBe(true);
    // A key or a brace in a comment is neither a key nor the literal's end.
    expect(hasOwnErrorKey(literalAt('{\n  // error: x }\n  ok: true,\n}', 0))).toBe(false);
    expect(hasOwnErrorKey(literalAt('{ /* } error: x */ ok: true }', 0))).toBe(false);
    expect(
      handWrittenIn("res.status(404).json(\n  // the caller's mistake\n  errorBody(where, code, message)\n)")
    ).toHaveLength(0);
  });
});
