import { describe, it, expect } from 'vitest';
import type { ResolvedGraphData } from '../repositories/VersionRepository';
import { adjustmentCounts, adjustmentWarnings, describeCounts, settleGraph } from './exportable';

const graph = (parts: Record<string, unknown>): ResolvedGraphData =>
  ({ events: {}, arcs: {}, relationships: {}, pressures: {}, ...parts }) as unknown as ResolvedGraphData;
const event = (id: string, timestamp: string, metadata?: unknown) => ({
  id,
  description: id,
  actor: 'A',
  target: 'B',
  timestamp: `${timestamp}T00:00:00.000Z`,
  metadata,
});
const arc = (id: string, from: string, to: string, extra = {}) => ({
  id,
  name: id.toUpperCase(),
  start_time: `${from}-01-01T00:00:00.000Z`,
  end_time: `${to}-01-01T00:00:00.000Z`,
  level: 0,
  ...extra,
});
const arcs = { v: arc('v', '1850', '1900') };
const link = (cause: string, effect: string, extra = {}) => ({
  cause_event_id: cause,
  effect_event_id: effect,
  weight: 0.2,
  confidence: 0.3,
  relationship_type: 'direct',
  ...extra,
});
const settle = (data: ResolvedGraphData, options = {}) => settleGraph(data, { graphId: 'g', ...options });

describe('settleGraph', () => {
  it('is the very same data when there is nothing to settle', () => {
    const data = graph({
      arcs,
      events: { a: event('a', '1860-01-01', { arcId: 'v' }), b: event('b', '1700-01-01') },
      relationships: { ab: link('b', 'a') },
    });
    expect(settle(data)).toEqual({ data, problems: [] });
    expect(settle(data).data).toBe(data);
  });

  it('keeps what it changes and what it leaves out, whole, in the graph’s order, and leaves the graph as it was', () => {
    const metadata = { arcId: 'v', arc_id: 'v', arc_ids: ['w', 'v'], note: 'n' };
    const data = graph({
      arcs: { ...arcs, w: arc('w', '1600', '1800') },
      events: { out: event('out', '1700-01-01', metadata), a: event('a', '1860-01-01', { arcId: 'v' }) },
      relationships: {
        gone: link('a', 'nobody', { evidence: 'A letter' }),
        odd: link('out', 'a', { weight: 'banana' }),
        good: link('out', 'a'),
        // Its other end is in another graph: not this one's to judge.
        across: link('elsewhere', 'a', { causeGraphId: 'other' }),
      },
    });
    const before = JSON.stringify(data);
    const { data: settled, adjustments } = settle(data);
    expect(Object.keys(settled.events)).toEqual(['out', 'a']);
    expect(settled.events.out.metadata).toEqual({ arc_ids: ['w'], note: 'n' });
    expect(Object.keys(settled.relationships)).toEqual(['odd', 'good', 'across']);
    expect(settled.relationships.odd).toMatchObject({ weight: 0.5, confidence: 0.3 });
    expect(adjustments).toEqual({
      counts: { eventsUnplaced: 1, linksLeftOut: 1, scoresReset: 1 },
      changed: [
        { type: 'event', id: 'out', reasons: [expect.stringMatching(/outside arc "V"/)], original: { metadata } },
        { type: 'relationship', id: 'odd', reasons: [expect.any(String)], original: { weight: 'banana' } },
      ],
      leftOut: [
        {
          type: 'relationship',
          id: 'gone',
          reasons: [expect.stringMatching(/nobody/)],
          record: { id: 'gone', ...link('a', 'nobody', { evidence: 'A letter' }) },
        },
      ],
    });
    expect(JSON.stringify(data)).toBe(before);
  });

  it('lifts a misplaced arc to the top level, its children with it', () => {
    const data = graph({
      arcs: {
        p: arc('p', '1900', '1910'),
        k: arc('k', '1950', '1960', { level: 1, metadata: { parentArcId: 'p', note: 'n' } }),
        kk: arc('kk', '1951', '1952', { level: 2, parent_arc_id: 'k' }),
        kkk: arc('kkk', '1951', '1952', { level: 3, parent_arc_id: 'kk' }),
      },
    });
    const { data: settled, adjustments, problems } = settle(data);
    expect(settled.arcs.k).toMatchObject({ level: 0, parent_arc_id: null, metadata: { note: 'n' } });
    expect(settled.arcs.kk).toMatchObject({ level: 1, parent_arc_id: 'k' });
    expect(settled.arcs.kkk).toMatchObject({ level: 2, parent_arc_id: 'kk' });
    // The one arc that broke a rule is the problem; the two that follow it are only told of.
    expect(problems.map(({ rule, entityId }) => [rule, entityId])).toEqual([['arc_within_parent', 'k']]);
    expect(adjustments!.counts).toEqual({ arcsLifted: 1, arcsRelevelled: 2 });
    expect(adjustments!.changed[0].original).toEqual({
      level: 1,
      parent_arc_id: 'p',
      metadata: { parentArcId: 'p', note: 'n' },
    });
  });

  it('opens a loop of links at one moment by leaving out the link that closes it, and no other', () => {
    const events = Object.fromEntries(['a', 'b', 'c', 'd'].map((id) => [id, event(id, '1900-01-01')]));
    const relationships = { ab: link('a', 'b'), bc: link('b', 'c'), ca: link('c', 'a'), cd: link('c', 'd') };
    const { data, problems } = settle(graph({ events, relationships }));
    expect(Object.keys(data.relationships)).toEqual(['ab', 'bc', 'cd']);
    expect(problems.map(({ rule, entityId }) => [rule, entityId])).toEqual([['causal_cycle', 'ca']]);
  });

  it('sets aside a link to a graph that is gone, and a reference that names nothing, and keeps the rest', () => {
    const reference = (referencedGraphId: string) => ({
      referencedGraphId,
      referencedEntityId: 'x',
      referencedEntityType: 'event',
    });
    const metadata = { crossGraphRefs: [reference('gone'), { referencedGraphId: 'here' }] };
    const data = graph({
      events: { a: event('a', '1900-01-01', metadata) },
      relationships: { l: link('x', 'a', { causeGraphId: 'gone' }), m: link('x', 'a', { causeGraphId: 'here' }) },
    });
    const { data: settled, adjustments } = settle(data, { missingGraphs: new Set(['gone']) });
    expect(settled.events.a.metadata).toEqual({ crossGraphRefs: [reference('gone')] });
    expect(Object.keys(settled.relationships)).toEqual(['m']);
    expect(adjustments!.changed[0].original).toEqual({ metadata });
  });

  it('judges a filtered export by all the graph’s arcs', () => {
    const data = graph({ events: { out: event('out', '1700-01-01', { arcId: 'v' }) } });
    expect(settle(data, { arcs: graph({ arcs }).arcs }).adjustments!.counts).toEqual({ eventsUnplaced: 1 });
  });
});

describe('records that could not be read', () => {
  const data = graph({
    events: { a: event('a', '1900-01-01') },
    arcs: { k: arc('k', '1950', '1960', { level: 1, parent_arc_id: 'lost-arc' }) },
    relationships: { l: link('a', 'lost') },
  });
  const unreadable = [
    { type: 'event' as const, id: 'lost' },
    { type: 'arc' as const, id: 'lost-arc' },
  ];

  it('are named as left out with no record, and what named them says why it changed', () => {
    const { adjustments, data: settled } = settle(data, { unreadable });
    expect(adjustments!.counts).toEqual({ unreadable: 2, arcsLifted: 1, linksLeftOut: 1 });
    expect(adjustments!.leftOut).toEqual([
      {
        type: 'event',
        id: 'lost',
        reasons: ['The event lost could not be read: its file is damaged or missing'],
        record: null,
      },
      expect.objectContaining({ type: 'arc', id: 'lost-arc', record: null }),
      {
        type: 'relationship',
        id: 'l',
        reasons: ['Link l names the event lost, which could not be read'],
        record: { id: 'l', ...link('a', 'lost') },
      },
    ]);
    expect(adjustments!.changed[0].reasons[0]).toContain('names a parent that could not be read');
    expect(Object.keys(settled.relationships)).toEqual([]);
    expect(settle(data, { unreadable, filtered: true }).adjustments!.leftOut[0].reasons[0]).toContain('filters');
  });

  it('are told apart by an import from those the file keeps', () => {
    const { adjustments } = settle(data, { unreadable });
    const warnings = adjustmentWarnings({ adjustments });
    const messages = warnings.map(({ message }) => message);
    expect(warnings.map(({ code }) => code)).toEqual([
      'EXPORT_UNREADABLE',
      'EXPORT_ADJUSTED',
      'EXPORT_UNREADABLE',
      'EXPORT_UNREADABLE',
      'EXPORT_ADJUSTED',
      'EXPORT_ADJUSTED',
    ]);
    expect(messages[0]).toContain('could not read 2 of the records');
    expect(messages[1]).toContain('changed or left out 2 of its records');
    expect(messages).toContain(
      'The export left out event "lost": The event lost could not be read: its file is damaged or missing'
    );
    const alone = settle(graph({}), { unreadable: unreadable.slice(0, 1) }).adjustments!;
    expect(adjustmentCounts({ metadata: { adjustments: alone } })).toEqual({ unreadable: 1 });
    expect(adjustmentWarnings({ adjustments: alone })).toHaveLength(2);
  });

  it('are counted by the list of them, not by the number in the file', () => {
    const { adjustments } = settle(data, { unreadable });
    for (const said of [99, 1.5, 0, -1, 'x', undefined]) {
      const odd = { ...adjustments!, counts: { ...adjustments!.counts, unreadable: said } };
      expect(adjustmentCounts({ metadata: { adjustments: odd } })).toEqual(adjustments!.counts);
      expect(adjustmentWarnings({ adjustments: odd })).toEqual(adjustmentWarnings({ adjustments }));
    }
    const none = { counts: { unreadable: 3 }, changed: [], leftOut: [] };
    expect(adjustmentCounts({ metadata: { adjustments: none } })).toBeUndefined();
    expect(adjustmentCounts({ metadata: { adjustments: { ...none, counts: { linksLeftOut: 1.5 } } } })).toBeUndefined();
  });

  it('are named on import before the records the file keeps', () => {
    const changed = Array.from({ length: 150 }, (_, i) => ({ type: 'arc', id: `a${i}`, reasons: ['It is misplaced'] }));
    const leftOut = [{ type: 'event', id: 'lost', reasons: ['Its file is damaged'], record: null }];
    const warnings = adjustmentWarnings({ adjustments: { counts: {}, changed, leftOut } });
    expect(warnings[2]).toMatchObject({ path: '$.metadata.adjustments.leftOut[0]', code: 'EXPORT_UNREADABLE' });
    expect(warnings.at(-1)).toMatchObject({ code: 'EXPORT_ADJUSTED', message: expect.stringMatching(/^And 51 more/) });
  });

  it('change nothing when there are none', () => {
    const whole = graph({ events: { a: event('a', '1900-01-01') } });
    const settled = settle(whole, { unreadable: [] });
    expect(settled.data).toBe(whole);
    expect(settled.adjustments).toBeUndefined();
  });
});

describe('what is said of the adjustments', () => {
  it('counts them in words', () => {
    expect(describeCounts({ arcsLifted: 1, linksLeftOut: 2, eventsLeftOut: 0 })).toEqual(
      ['arc moved to the top level', 'links left out'].map((words, i) => `${i + 1} ${words}`)
    );
  });

  it('warns of each on import, a hundred by name, and of nothing in a block that is not one', () => {
    const record = (_: unknown, i: number) => ({ type: 'arc', id: `a${i}`, reasons: ['It is misplaced'] });
    const adjustments = { counts: {}, changed: Array.from({ length: 150 }, record), leftOut: [] };
    const warnings = adjustmentWarnings({ adjustments });
    expect(warnings).toHaveLength(102);
    expect(warnings[0].message).toMatch(/150 of its records\. Keep the file/);
    expect(warnings[1]).toEqual({
      path: '$.metadata.adjustments.changed[0]',
      message: 'The export changed arc "a0": It is misplaced',
      code: 'EXPORT_ADJUSTED',
    });
    expect(warnings[101].message).toMatch(/50 more/);
    for (const odd of [undefined, 'x', [], { changed: 3 }, { changed: [null, 4] }, { eventsUnplaced: 1 }])
      expect(adjustmentWarnings({ adjustments: odd })).toEqual([]);
    expect(adjustmentWarnings('x')).toEqual([]);
  });
});
