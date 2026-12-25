/**
 * macOS and Windows take `./Words` and `./words` for one file, so of two
 * modules in a folder whose names differ only in case an import reads
 * whichever is found first: it built on Linux, and nowhere else.
 */
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..');

/** The names in a folder and those under it that one import could mean, as the import writes them. */
function alike(folder: string): string[][] {
  const named = new Map<string, string[]>();
  const pairs: string[][] = [];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) pairs.push(...alike(join(folder, entry.name)));
    const name = entry.name.replace(/\.tsx?$/, '');
    // Nothing imports a test, so only the whole name of one matters.
    const key = (/\.test$/.test(name) ? entry.name : name).toLowerCase();
    named.set(key, [...(named.get(key) ?? []), entry.name]);
  }
  for (const names of named.values()) {
    const spelled = new Set(names.map((name) => name.replace(/\.tsx?$/, '')));
    if (spelled.size > 1) pairs.push(names.map((name) => relative(ROOT, join(folder, name))));
  }
  return pairs;
}

describe('file names', () => {
  it.each(['frontend/src', 'timeline/src', 'calendar/src'])('of %s differ in more than case', (folder) => {
    expect(alike(join(ROOT, folder))).toEqual([]);
  });
});
