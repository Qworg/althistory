import { describe, it, expect } from 'vitest';
import {
  MAX_ID_LENGTH,
  arcSpan,
  arcsOf,
  confidenceProblem,
  distanceOutside,
  isScore,
  metadataProblem,
  placedEvent,
  placementProblems,
  refuseArcSpan,
  sameValue,
  suppliedIdProblem,
  withoutArcs,
} from './entityRules';

const arc = arcSpan({ id: 'v', name: 'Victorian', start_time: '1850-01-01', end_time: '1900-12-31T23:59:59.999Z' });
const at = (timestamp: string, metadata: unknown = { arcId: 'v' }) =>
  placedEvent({ id: 'e', description: 'E', timestamp, metadata });
const arcOf = (id: string) => (id === 'v' ? arc : undefined);

describe('the rules of an entity', () => {
  it('a score is a number from 0 to 1', () => {
    expect([0, 0.5, 1].every(isScore)).toBe(true);
    expect([NaN, -0.1, 1.1, Infinity, '0.5', true, null, undefined, [1]].some(isScore)).toBe(false);
  });

  it('an id is text a URL can name', () => {
    for (const id of [undefined, null, 'a', 'évènement 1', 'a.b', 'x'.repeat(MAX_ID_LENGTH)])
      expect(suppliedIdProblem(id), String(id)).toBeUndefined();
    for (const id of [
      5,
      true,
      {},
      [],
      '',
      ' ',
      'a ',
      'a/b',
      'a\\b',
      'a\nb',
      '.',
      '..',
      '__proto__',
      'x'.repeat(MAX_ID_LENGTH + 1),
    ])
      expect(suppliedIdProblem(id), JSON.stringify(id)).toBeDefined();
  });

  it('metadata is an object, whose arc is text; one already held may stay', () => {
    for (const metadata of [undefined, null, {}, { arcId: 'v' }, { arcId: null }])
      expect(metadataProblem(metadata)).toBeUndefined();
    for (const metadata of ['x', 5, [1], { arcId: 5 }]) expect(metadataProblem(metadata)).toBeDefined();
    expect(metadataProblem({ arcId: 5 }, { arcId: 5 })).toBeUndefined();
  });

  it('a confidence is a score in the metadata; one already held may stay', () => {
    for (const metadata of [undefined, null, {}, 'x', { confidence: null }, { confidence: 0 }, { confidence: 1 }])
      expect(confidenceProblem({ metadata }), JSON.stringify(metadata)).toBeUndefined();
    for (const confidence of [NaN, 7, '0.5', true, [1]])
      expect(confidenceProblem({ metadata: { confidence } }), String(confidence)).toMatch(/from 0 to 1/);
    expect(confidenceProblem({ metadata: { confidence: [7] } }, { confidence: [7] })).toBeUndefined();
    expect(confidenceProblem({ metadata: { confidence: 8 } }, { confidence: 7 })).toBeDefined();
    expect(confidenceProblem({ confidence: 0.5 }, { confidence: 0.5 })).toMatch(/belongs in metadata/);
    expect(confidenceProblem({ confidence: null })).toMatch(/belongs in metadata/);
  });

  it('reads the arcs an event names by either key, and takes some out', () => {
    const metadata = { arcId: 'v', arc_ids: ['v', 'w', 5], note: 'n' };
    expect(arcsOf(metadata)).toEqual(['v', 'w']);
    expect(withoutArcs(metadata, (id) => id === 'v')).toEqual({ arc_ids: ['w', 5], note: 'n' });
    expect(withoutArcs(metadata, () => false)).toBe(metadata);
  });
});

describe('an event against its arc', () => {
  it('is within it at both of its ends, and a distance from it outside', () => {
    expect(distanceOutside(at('1850-01-01').time, arc)).toBe(0n);
    expect(distanceOutside(at('1900-12-31T23:59:59.999Z').time, arc)).toBe(0n);
    expect(distanceOutside(at('1901-01-01').time, arc)).toBe(1n);
    expect(distanceOutside(at('1849-12-31T23:59:59Z').time, arc)).toBe(1000n);
    // Past what a Date can hold.
    expect(distanceOutside(at('-300000-01-01').time, arc) > 0n).toBe(true);
  });

  it('is a problem when the arc is missing or it lies outside', () => {
    expect(placementProblems(at('1860'), arcOf)).toEqual([]);
    expect(placementProblems(at('1200'), arcOf).map(({ kind }) => kind)).toEqual(['outside']);
    expect(placementProblems(at('1860', { arcId: 'nope' }), arcOf).map(({ kind }) => kind)).toEqual(['missing']);
  });

  it('that was already outside is a problem only when the change makes it worse', () => {
    const before = { event: at('1200'), arcOf };
    expect(placementProblems(at('1200'), arcOf, before)).toEqual([]);
    expect(placementProblems(at('1300'), arcOf, before)).toEqual([]);
    expect(placementProblems(at('1100'), arcOf, before)).toHaveLength(1);
    // Placed there by this very change: no excuse.
    expect(placementProblems(at('1200'), arcOf, { event: at('1200', {}), arcOf })).toHaveLength(1);
    const gone = { event: at('1860', { arcId: 'nope' }), arcOf };
    expect(placementProblems(at('1870', { arcId: 'nope' }), arcOf, gone)).toEqual([]);
  });

  it('names the events an arc would leave, five at most', () => {
    const problems = [1, 2, 3, 4, 5, 6, 7].flatMap((n) =>
      placementProblems(
        placedEvent({ id: `e${n}`, description: `E${n}`, timestamp: '1200', metadata: { arcId: 'v' } }),
        arcOf
      )
    );
    expect(() => refuseArcSpan(problems, () => 'then')).toThrow(
      /7 events in it would fall outside: "E1" \(then\).*"E5" \(then\) and 2 more\./
    );
  });
});

describe('sameValue', () => {
  it('compares dates by their moment and objects whatever the order of their keys', () => {
    expect(sameValue(new Date(5), new Date(5))).toBe(true);
    expect(sameValue(new Date(5), new Date(6))).toBe(false);
    expect(sameValue({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toBe(true);
    expect(sameValue({ a: 1 }, { a: 2 })).toBe(false);
    expect(sameValue([1, 2], [2, 1])).toBe(false);
  });
});
