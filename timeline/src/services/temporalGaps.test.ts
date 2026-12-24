import { describe, it, expect } from 'vitest';
import type { Arc } from '@/models/Arc';
import { arcGaps } from './temporalGaps';

const at = (year: number): Date => new Date(Date.UTC(year, 0, 1));
const arc = (id: string, from: number, to: number): Arc =>
  ({ id, name: id, start_time: at(from), end_time: at(to) }) as Arc;
const shape = (arcs: Arc[]) =>
  arcGaps(arcs, { start: at(1800), end: at(1900) }, 0).map((gap) => [
    gap.start.slice(0, 4),
    gap.end.slice(0, 4),
    gap.previous?.id ?? null,
    gap.next?.id ?? null,
  ]);

describe('arcGaps', () => {
  it('is the whole range when there is nothing in it', () => {
    expect(shape([])).toEqual([['1800', '1900', null, null]]);
  });

  it('counts overlapping and nested arcs once, and names the one that ran longest', () => {
    expect(shape([arc('long', 1810, 1850), arc('inside', 1820, 1830), arc('after', 1860, 1870)])).toEqual([
      ['1800', '1810', null, 'long'],
      ['1850', '1860', 'long', 'after'],
      ['1870', '1900', 'after', null],
    ]);
  });

  it('is clipped to the range by arcs that run past its ends', () => {
    expect(shape([arc('early', 1700, 1810), arc('late', 1890, 2000)])).toEqual([['1810', '1890', 'early', 'late']]);
    expect(shape([arc('all', 1700, 2000)])).toEqual([]);
  });
});
