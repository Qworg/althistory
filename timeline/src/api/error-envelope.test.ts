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
 * scans the sources that answer HTTP requests for a `.json({ ... error: ... })`
 * literal, or a `JSON.stringify({ error ... })` one.
 */
const SOURCE_ROOT = path.resolve(__dirname, '..');
const SCANNED = [path.join(SOURCE_ROOT, 'api'), path.join(SOURCE_ROOT, 'websocket'), path.join(SOURCE_ROOT, 'index.ts')];
const THE_HELPER = path.join(SOURCE_ROOT, 'api', 'errorResponse.ts');

function sourcesIn(entry: string): string[] {
  const stat = fs.statSync(entry);
  if (stat.isFile()) return entry.endsWith('.ts') && !entry.endsWith('.test.ts') ? [entry] : [];
  return fs.readdirSync(entry).flatMap((name) => sourcesIn(path.join(entry, name)));
}

/** The text of the object literal that opens at `start` (a `{`), braces balanced. */
function literalAt(text: string, start: number): string {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return text.slice(start);
}

/** Whether the literal has an `error` key of its own (not one inside a nested object). */
function hasOwnErrorKey(literal: string): boolean {
  let depth = 0;
  for (let i = 0; i < literal.length; i++) {
    const char = literal[i];
    if (char === '{' || char === '[' || char === '(') depth++;
    else if (char === '}' || char === ']' || char === ')') depth--;
    else if (depth === 1 && /^\berror\s*:/.test(literal.slice(i)) && !/[\w$.]/.test(literal[i - 1] ?? '')) return true;
  }
  return false;
}

describe('the error envelope', () => {
  it('is written only by api/errorResponse.ts: no route spells out an error body by hand', () => {
    const handWritten: string[] = [];
    for (const file of SCANNED.flatMap(sourcesIn)) {
      if (file === THE_HELPER) continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const match of text.matchAll(/(?:\.json|JSON\.stringify)\(\s*\{/g)) {
        const open = (match.index ?? 0) + match[0].length - 1;
        if (hasOwnErrorKey(literalAt(text, open))) {
          const line = text.slice(0, open).split('\n').length;
          handWritten.push(`${path.relative(SOURCE_ROOT, file)}:${line}`);
        }
      }
    }
    expect(handWritten).toEqual([]);
  });

  it('notices a hand-written body (the scan is not vacuous)', () => {
    expect(hasOwnErrorKey(literalAt("{ error: 'Conflict', message: 'x' }", 0))).toBe(true);
    expect(hasOwnErrorKey(literalAt('{\n  success: false,\n  error: { message },\n}', 0))).toBe(true);
    expect(hasOwnErrorKey(literalAt('{ success: true, data: { error: job.error } }', 0))).toBe(false);
    expect(hasOwnErrorKey(literalAt('{ ...errorBody(where, code, message) }', 0))).toBe(false);
  });
});
