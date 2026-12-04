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
 * (`error: x`, or the shorthand `error`). A body built elsewhere and passed by
 * name cannot be read here, so every `res.status(4xx|5xx)` that answers with
 * `.json(...)` or `.send(...)` must build its body with `errorBody` (or
 * batch's `createBatchError`, which writes the same shape) in the call: a best
 * effort, since a status held in a variable is not seen.
 */
const SOURCE_ROOT = path.resolve(__dirname, '..');
const SCANNED = [path.join(SOURCE_ROOT, 'api'), path.join(SOURCE_ROOT, 'websocket'), path.join(SOURCE_ROOT, 'index.ts')];
const THE_HELPER = path.join(SOURCE_ROOT, 'api', 'errorResponse.ts');

function sourcesIn(entry: string): string[] {
  const stat = fs.statSync(entry);
  if (stat.isFile()) return entry.endsWith('.ts') && !entry.endsWith('.test.ts') ? [entry] : [];
  return fs.readdirSync(entry).flatMap((name) => sourcesIn(path.join(entry, name)));
}

/** The text of the bracketed span that opens at `start` (a `{` or a `(`), brackets balanced. */
function literalAt(text: string, start: number): string {
  const open = text[start] === '(' ? '(' : '{';
  const close = open === '(' ? ')' : '}';
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === open) depth++;
    else if (text[i] === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return text.slice(start);
}

/** Whether the literal has an `error` key of its own (not one inside a nested object), written out or as shorthand. */
function hasOwnErrorKey(literal: string): boolean {
  let depth = 0;
  for (let i = 0; i < literal.length; i++) {
    const char = literal[i];
    if (char === '{' || char === '[' || char === '(') depth++;
    else if (char === '}' || char === ']' || char === ')') depth--;
    else if (depth === 1 && /^error\s*(?::|,|\})/.test(literal.slice(i)) && !/[\w$.]/.test(literal[i - 1] ?? '')) return true;
  }
  return false;
}

/** The offsets in `text` where a body spells out an error by hand, or an error status answers without the helper. */
function handWrittenIn(text: string): number[] {
  const offsets: number[] = [];
  for (const match of text.matchAll(/(?:\.json|\.send|JSON\.stringify)\(\s*\{/g)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    if (hasOwnErrorKey(literalAt(text, open))) offsets.push(open);
  }
  for (const match of text.matchAll(/\.status\(\s*[45]\d\d\s*\)\s*\.(?:json|send)\(/g)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    if (!/\b(?:errorBody|createBatchError)\(/.test(literalAt(text, open))) offsets.push(open);
  }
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
    expect(handWrittenIn("res.status(503).json({ status: 'unhealthy', ...errorBody(where, code, message) })")).toHaveLength(0);
    expect(handWrittenIn('res.status(201).json(response)')).toHaveLength(0);
  });
});
