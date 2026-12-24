import { describe, it, expect } from 'vitest';
import type { ResolvedGraphData } from '../repositories/VersionRepository';
import { exportableData } from './exportable';

const graph = (parts: Record<string, unknown>): ResolvedGraphData =>
  ({ events: {}, arcs: {}, relationships: {}, pressures: {}, ...parts }) as unknown as ResolvedGraphData;
const event = (id: string, timestamp: string, metadata?: unknown) => ({ id, description: id, timestamp, metadata });
const arcs = {
  v: { id: 'v', name: 'V', start_time: '1850-01-01T00:00:00.000Z', end_time: '1900-01-01T00:00:00.000Z' },
};
const link = (cause: string, effect: string, extra = {}) => ({
  cause_event_id: cause,
  effect_event_id: effect,
  weight: 0.2,
  confidence: 0.3,
  ...extra,
});

describe('exportableData', () => {
  it('is the very same data when there is nothing to settle', () => {
    const data = graph({
      arcs,
      events: { a: event('a', '1860-01-01', { arcId: 'v' }), b: event('b', '1700-01-01') },
      relationships: { ab: link('b', 'a') },
    });
    const settled = exportableData(data, 'g');
    expect(settled.data).toBe(data);
    expect(settled.adjustments).toBeUndefined();
  });

  it('settles the three things, keeps the order, and leaves the graph as it was', () => {
    const data = graph({
      arcs,
      events: {
        out: event('out', '1700-01-01', { arcId: 'v', note: 'n' }),
        a: event('a', '1860-01-01', { arcId: 'v' }),
      },
      relationships: {
        gone: link('a', 'nobody'),
        odd: link('out', 'a', { weight: 'banana' }),
        good: link('out', 'a'),
        // Its other end is in another graph: not this one's to judge.
        across: link('elsewhere', 'a', { causeGraphId: 'other' }),
      },
    });
    const before = JSON.stringify(data);
    const { data: settled, adjustments } = exportableData(data, 'g');
    expect(adjustments).toEqual({ eventsUnplaced: 1, linksLeftOut: 1, scoresReset: 1 });
    expect(Object.keys(settled.events)).toEqual(['out', 'a']);
    expect(settled.events.out).toMatchObject({ metadata: { note: 'n', unplacedArcId: 'v' } });
    expect(Object.keys(settled.relationships)).toEqual(['odd', 'good', 'across']);
    expect(settled.relationships.odd).toMatchObject({ weight: 0.5, confidence: 0.3 });
    expect(JSON.stringify(data)).toBe(before);
  });

  it('judges a filtered export by all the graph’s arcs', () => {
    const data = graph({ events: { out: event('out', '1700-01-01', { arcId: 'v' }) } });
    expect(exportableData(data, 'g', graph({ arcs }).arcs).adjustments).toEqual({ eventsUnplaced: 1 });
  });
});
