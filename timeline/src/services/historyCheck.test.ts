/**
 * What `GET /api/validate/graph` finds in a stored graph: true of a small
 * graph, an empty one and a large one, in a world's calendar and in deep time.
 */
import { describe, expect, it } from 'vitest';
import { instantOfAxisTime, axisTimeOf } from '@althistory/calendar';
import type { ResolvedGraphData } from '@/repositories/VersionRepository';
import { MAX_ITEMS, checkHistory, type Finding, type FindingKind } from './historyCheck';

type Row = Record<string, unknown>;

const event = (id: string, timestamp: string, metadata?: Row): Row => ({
  id,
  description: `Event ${id}`,
  actor: 'A',
  target: 'B',
  timestamp,
  metadata,
});
const arc = (id: string, start_time: string, end_time: string, extra: Row = {}): Row => ({
  id,
  name: `Arc ${id}`,
  start_time,
  end_time,
  level: 0,
  ...extra,
});
const link = (cause: string, effect: string, extra: Row = {}): Row => ({
  id: `${cause}-${effect}`,
  cause_event_id: cause,
  effect_event_id: effect,
  relationship_type: 'direct',
  weight: 0.5,
  confidence: 0.5,
  ...extra,
});
const graph = (events: Row[], arcs: Row[] = [], links: Row[] = []): ResolvedGraphData => {
  const byId = (rows: Row[]) => Object.fromEntries(rows.map((row) => [String(row.id), row]));
  return { events: byId(events), arcs: byId(arcs), relationships: byId(links), pressures: {} };
};
const check = (data: ResolvedGraphData) => checkHistory({ graphId: 'g', head: data, live: data });
const found = (data: ResolvedGraphData, kind: FindingKind): Finding | undefined =>
  check(data).findings.find((finding) => finding.kind === kind);
const kinds = (data: ResolvedGraphData): string[] => check(data).findings.map(({ kind }) => kind);
const names = (finding: Finding | undefined): Array<Array<string | undefined>> =>
  (finding?.items ?? []).map(({ entities }) => entities.map(({ name }) => name));
const year = (n: number): string => `${n}-01-01T00:00:00.000Z`;

describe('checkHistory', () => {
  it('finds nothing in an empty graph, and nothing in one lone event', () => {
    expect(check(graph([]))).toEqual({
      checked: { events: 0, arcs: 0, relationships: 0 },
      totals: { problem: 0, thin: 0, idea: 0 },
      findings: [],
    });
    expect(kinds(graph([event('a', year(1800))]))).toEqual([]);
  });

  it('finds nothing in a small history that is in order', () => {
    const data = graph(
      ['a', 'b', 'c'].map((id, index) => event(id, year(1801 + index * 4), { arcId: 'x' })),
      [arc('x', year(1800), year(1810))],
      [link('a', 'b'), link('b', 'c')]
    );
    expect(check(data).findings).toEqual([]);
  });

  it('names the events and arcs of a broken rule, the date with its precision', () => {
    const data = graph(
      [event('a', year(1900), { arcId: 'x', datePrecision: 'year' }), event('b', year(1850), { arcId: 'gone' })],
      [arc('x', year(1800), year(1810))],
      [link('a', 'b')]
    );
    expect(found(data, 'event_within_arc')).toMatchObject({
      level: 'problem',
      total: 1,
      items: [
        {
          entities: [
            { type: 'event', name: 'Event a', timestamp: year(1900), metadata: { datePrecision: 'year' } },
            { type: 'arc', name: 'Arc x', start_time: year(1800) },
          ],
        },
      ],
    });
    // The cause first, then the effect.
    expect(names(found(data, 'causal_order'))).toEqual([['Event a', 'Event b']]);
    expect(found(data, 'event_arc_missing')?.items[0]?.entities[1]).toEqual({ type: 'arc', id: 'gone', missing: true });
  });

  it('says an event with a field missing is that, and not that its links lead nowhere', () => {
    const data = graph([{ ...event('a', year(1800)), actor: '' }, event('b', year(1801))], [], [link('a', 'b')]);
    expect(found(data, 'event_fields')?.total).toBe(1);
    expect(found(data, 'link_event_missing')).toBeUndefined();
  });

  it('says a loop of causes once, by the shortest way round, also among events at one moment', () => {
    const at = year(1800);
    const simultaneous = graph(
      ['a', 'b', 'c'].map((id) => event(id, at)),
      [],
      [link('a', 'b'), link('b', 'a'), link('b', 'c')]
    );
    const loop = found(simultaneous, 'causal_loop');
    expect(loop?.total).toBe(1);
    expect(names(loop)).toEqual([['Event a', 'Event b']]);
    expect(kinds(simultaneous)).not.toContain('causal_cycle');

    // Through a link that runs backwards in time.
    const long = graph(
      ['a', 'b', 'c'].map((id, index) => event(id, year(1800 + index))),
      [],
      [link('a', 'b'), link('b', 'c'), link('c', 'a')]
    );
    expect(names(found(long, 'causal_loop'))).toEqual([['Event a', 'Event b', 'Event c']]);
  });

  it('finds no loop through another graph', () => {
    const data = graph(
      [event('a', year(1800)), event('b', year(1801))],
      [],
      [link('a', 'b'), link('b', 'a', { effectGraphId: 'other' })]
    );
    expect(found(data, 'causal_loop')).toBeUndefined();
  });

  it('calls a gap long beside the gaps of the history itself', () => {
    const spaced = (from: number, step: number): Row[] =>
      Array.from({ length: 8 }, (_, index) => event(`e${index}`, year(from + index * step)));
    // Evenly spread over centuries: no gap is out of the ordinary.
    expect(found(graph(spaced(1000, 100)), 'long_gap')).toBeUndefined();
    const broken = found(graph([...spaced(1000, 5), event('late', year(1400))]), 'long_gap');
    expect(names(broken)).toEqual([['Event e7', 'Event late']]);
    expect(broken?.items[0]).toMatchObject({ start: year(1035), end: year(1400) });
  });

  it('finds the gap in deep time', () => {
    const DAY = 86_400_000;
    const ago = (millions: number): string =>
      instantOfAxisTime(axisTimeOf(-millions * 1e6 * 365 * DAY)!)!.toISOString();
    const events = [250, 248, 246, 244, 242, 240, 66].map((millions) => event(`m${millions}`, ago(millions)));
    expect(names(found(graph(events), 'long_gap'))).toEqual([['Event m240', 'Event m66']]);
  });

  it('says once that nothing is linked, and names the events left out when some are', () => {
    const events = ['a', 'b', 'c'].map((id, index) => event(id, year(1800 + index)));
    expect(found(graph(events), 'no_links')).toMatchObject({ total: 1, items: [{ count: 3 }] });
    const some = graph(events, [], [link('a', 'b')]);
    expect(found(some, 'no_links')).toBeUndefined();
    expect(names(found(some, 'event_unlinked'))).toEqual([['Event c']]);
    // A link to another graph's event is a link.
    const across = graph(events, [], [link('a', 'b'), link('c', 'z', { effectGraphId: 'other' })]);
    expect(found(across, 'event_unlinked')).toBeUndefined();
  });

  it('names the shortest arc that runs over an event in none', () => {
    const data = graph(
      [event('a', year(1805)), event('b', year(1806), { arcId: 'in' })],
      [
        arc('out', year(1800), year(1900)),
        arc('in', year(1804), year(1810), { level: 1, metadata: { parentArcId: 'out' } }),
      ]
    );
    expect(names(found(data, 'event_without_arc'))).toEqual([['Event a', 'Arc in']]);
    // The outer arc holds what the inner one does.
    expect(found(data, 'arc_empty')).toBeUndefined();
  });

  it('finds arcs with no event, half without one, and two over the very same time', () => {
    const data = graph(
      [1801, 1802, 1803].map((n) => event(`e${n}`, year(n), { arcId: 'x' })),
      [arc('x', year(1800), year(1820)), arc('y', year(1800), year(1820))]
    );
    expect(names(found(data, 'arc_empty'))).toEqual([['Arc y']]);
    expect(found(data, 'arc_uneven')?.items[0]).toMatchObject({ start: year(1803), end: year(1820), count: 3 });
    expect(names(found(data, 'arc_same_span'))).toEqual([['Arc x', 'Arc y']]);
  });

  it('suggests an arc for events close together, and never one for the whole history', () => {
    const run = (from: number, prefix: string): Row[] =>
      [0, 1, 2, 3].map((n) => event(`${prefix}${n}`, year(from + n)));
    const ideas = found(graph([...run(1800, 'a'), ...run(1900, 'b')]), 'new_arc');
    expect(ideas?.items.map(({ start, end, count }) => [start, end, count])).toEqual([
      [year(1800), year(1803), 4],
      [year(1900), year(1903), 4],
    ]);
    expect(found(graph(run(1800, 'a')), 'new_arc')).toBeUndefined();
  });

  it('lists a page of a large graph, counts it all, and suggests few enough arcs to read', () => {
    let seed = 7;
    const random = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;
    let day = 0;
    const events = Array.from({ length: 5000 }, (_, index) =>
      event(
        `e${index}`,
        new Date(Date.UTC(1800, 0, 1) + (day += 1 + Math.floor(random() * 9)) * 86_400_000).toISOString()
      )
    );
    const data = graph(events, [], [link('e0', 'e1')]);
    const unlinked = found(data, 'event_unlinked');
    expect(unlinked?.total).toBe(4998);
    expect(unlinked?.items).toHaveLength(MAX_ITEMS);
    expect(found(data, 'new_arc')?.total ?? 0).toBeLessThanOrEqual(12);
  });
});
