/**
 * What `GET /api/validate/graph` finds in a stored graph: true of a small
 * graph, an empty one and a large one, in a world's calendar and in deep time.
 */
import { describe, expect, it } from 'vitest';
import { type WorldCalendarSet, instantOfAxisTime, axisTimeOf } from '@althistory/calendar';
import type { ResolvedGraphData } from '@/repositories/VersionRepository';
import { RequestBudget, RequestCancelledError, runWithBudget } from '@/utils/requestBudget';
import { MAX_ITEMS, checkHistory, sharedHistoryCheck, type Finding, type FindingKind } from './historyCheck';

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
      notJudged: [],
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
    // Nor that an arc in one without a name has no parent; one that names no arc of the graph has none.
    const arcs = (parent: string) =>
      graph(
        [],
        [
          { ...arc('outer', year(1800), year(1900)), name: '' },
          arc('inner', year(1810), year(1820), { level: 1, parent_arc_id: parent }),
        ]
      );
    expect(found(arcs('outer'), 'arc_fields')?.total).toBe(1);
    expect(found(arcs('outer'), 'arc_parent_missing')).toBeUndefined();
    expect(found(arcs('gone'), 'arc_parent_missing')?.total).toBe(1);
  });

  it('says one thing of an arc whose parent is missing, or that is in a loop, and its level once', () => {
    const rules = (...arcs: Row[]): string[] =>
      check(graph([], arcs))
        .findings.filter(({ kind }) => /^arc_(parent|level)/.test(kind))
        .map(({ kind, total }) => `${kind} ${total}`);
    const at = (id: string, level: number, parent_arc_id?: string): Row =>
      arc(id, year(1800), year(1900), { level, ...(parent_arc_id ? { parent_arc_id } : {}) });
    expect(rules(at('a', 1, 'gone'))).toEqual(['arc_parent_missing 1']);
    expect(rules(at('a', 1, 'b'), at('b', 1, 'a'))).toEqual(['arc_parent_cycle 1']);
    expect(rules(at('a', 0), at('b', 0, 'a'))).toEqual(['arc_level 1']);
    // Its own wrong level is still said beside another arc's missing parent.
    expect(rules(at('a', 1, 'gone'), at('b', 3))).toEqual(['arc_parent_missing 1', 'arc_level 1']);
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
      [1801, 1802, 1803, 1804, 1805, 1806].map((n) => event(`e${n}`, year(n), { arcId: 'x' })),
      [arc('x', year(1800), year(1850)), arc('y', year(1800), year(1850))]
    );
    expect(names(found(data, 'arc_empty'))).toEqual([['Arc y']]);
    expect(found(data, 'arc_uneven')?.items[0]).toMatchObject({ start: year(1806), end: year(1850), count: 6 });
    expect(names(found(data, 'arc_same_span'))).toEqual([['Arc x', 'Arc y']]);
  });

  it('tells an arc’s emptiness once, of the arc it is in and not of those around it', () => {
    const inner = { level: 1, metadata: { parentArcId: 'era' } };
    const empty = graph(
      [event('a', year(1950))],
      [
        arc('era', year(1800), year(1900)),
        arc('in', year(1810), year(1820), inner),
        arc('also', year(1830), year(1840), inner),
      ]
    );
    expect(names(found(empty, 'arc_empty'))).toEqual([['Arc in'], ['Arc also']]);

    const thin = graph(
      [1800, 1801, 1802, 1803, 1804, 1900].map((n) => event(`e${n}`, year(n), { arcId: 'in' })),
      [arc('era', year(1800), year(1910)), arc('in', year(1800), year(1905), inner)]
    );
    expect(names(found(thin, 'arc_uneven'))).toEqual([['Arc in']]);
  });

  describe('what is long beside the rest', () => {
    const DAY = 86_400_000;
    const randoms = (seed: number) => (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const dated = (from: number, count: number, precision: string, arcId?: string): Row[] =>
      Array.from({ length: count }, (_, n) =>
        event(`${from + n}`, year(from + n), { datePrecision: precision, ...(arcId ? { arcId } : {}) })
      );

    it('finds the silence between two annals, whose years leave no gap in them', () => {
      const data = graph([...dated(1800, 20, 'year'), ...dated(1910, 20, 'year')]);
      expect(names(found(data, 'long_gap'))).toEqual([['Event 1819', 'Event 1910']]);
      expect(found(data, 'long_gap')?.items[0]).toMatchObject({ start: year(1820), end: year(1910) });
      // One set of annals has none.
      expect(found(graph(dated(1800, 40, 'year')), 'long_gap')).toBeUndefined();
    });

    it('finds the silence between two busy days', () => {
      const day = (n: number): Row[] => Array.from({ length: 5 }, (_, i) => event(`${n}/${i}`, year(n)));
      expect(found(graph([...day(1800), ...day(1900)]), 'long_gap')).toMatchObject({ total: 1 });
    });

    it.each([
      ['two events every ten years', [1900, 1910, 1920, 1930, 1940, 1950], 2],
      ['two for every election', [1900, 1904, 1908, 1912, 1916, 1920, 1924], 2],
      ['two for every Olympics, one of them not held', [1896, 1900, 1904, 1908, 1912, 1920, 1924], 2],
    ])('finds no silence in %s', (_what, years, each) => {
      for (const datePrecision of ['year', 'day']) {
        const events = years.flatMap((n) =>
          Array.from({ length: each }, (_, i) => event(`${n}/${i}`, year(n), { datePrecision }))
        );
        expect(found(graph(events), 'long_gap')).toBeUndefined();
      }
    });

    it('finds only the last silence of a list of years, and one after two busy days close together', () => {
      const list = graph([...dated(1900, 24, 'year'), ...dated(1929, 1, 'year')]);
      expect(names(found(list, 'long_gap'))).toEqual([['Event 1923', 'Event 1929']]);
      const days = ['1800-01-01', '1800-01-09', '1900-01-01'].flatMap((day) =>
        ['a', 'b'].map((n) => event(`${day}${n}`, `${day}T00:00:00.000Z`, { datePrecision: 'day' }))
      );
      expect(names(found(graph(days), 'long_gap'))).toEqual([['Event 1800-01-09b', 'Event 1900-01-01a']]);
    });

    it('seldom calls a silence long among years placed by chance', () => {
      const random = randoms(60);
      let [histories, intervals] = [0, 0];
      for (let round = 0; round < 300; round++) {
        const years = Array.from({ length: 30 }, () => 1900 + Math.floor(random() * 60)).sort((a, b) => a - b);
        const events = years.map((n, index) => event(`e${index}`, year(n), { datePrecision: 'year' }));
        const total = found(graph(events), 'long_gap')?.total ?? 0;
        if (total > 0) histories++;
        intervals += total;
      }
      // One in six or seven of them, and one in a hundred intervals between the dates.
      expect(histories).toBeLessThan(65);
      expect(intervals / 300).toBeLessThan(0.35);
    });

    it('takes no days beside each other for a gap, in a world with longer days too', () => {
      const WORLD: WorldCalendarSet = {
        version: 2,
        dayLength: 30 * 3600,
        primary: 'vael',
        calendars: [
          {
            id: 'vael',
            name: 'Vael',
            epoch: 0,
            eras: [{ label: 'AR', from: 1 }],
            time: { hoursPerDay: 30, minutesPerHour: 60, secondsPerMinute: 60 },
            parts: Array.from({ length: 10 }, (_, i) => ({ name: `Moon ${i + 1}`, days: 30 })),
          },
        ],
      };
      const days = (dayMs: number): ResolvedGraphData =>
        graph(
          Array.from({ length: 8 }, (_, n) => event(`d${n}`, new Date(n * dayMs).toISOString(), { arcId: 'x' })),
          [arc('x', new Date(0).toISOString(), new Date(7 * dayMs).toISOString())]
        );
      const kindsIn = (data: ResolvedGraphData, calendar?: WorldCalendarSet): string[] =>
        checkHistory({ graphId: 'g', head: data, live: data, calendar }).findings.map(({ kind }) => kind);
      expect(kindsIn(days(86_400_000))).toEqual(['no_links']);
      expect(kindsIn(days(30 * 3_600_000), WORLD)).toEqual(['no_links']);
    });

    it('says what it could not judge, rather than that it found nothing', () => {
      const few = graph(dated(1800, 5, 'year', 'x'), [arc('x', year(1800), year(1900))]);
      expect(found(few, 'long_gap')).toBeUndefined();
      expect(found(few, 'arc_uneven')).toBeUndefined();
      expect(check(few).notJudged).toMatchObject([{ kind: 'long_gap' }, { kind: 'arc_uneven', count: 1 }]);
      const enough = graph(dated(1800, 6, 'year', 'x'), [arc('x', year(1800), year(1900))]);
      expect(check(enough).notJudged).toEqual([]);
      expect(found(enough, 'arc_uneven')).toMatchObject({ total: 1 });
    });

    it.each([6, 8, 12, 20, 60])('hardly ever calls an arc of %i events placed by chance uneven', (count) => {
      const random = randoms(count);
      let [loose, tight] = [0, 0];
      for (let round = 0; round < 300; round++) {
        const at = Array.from({ length: count }, () => Math.floor(random() * 3000)).sort((a, b) => a - b);
        const events = at.map((n, index) => event(`e${index}`, new Date(n * DAY).toISOString(), { arcId: 'x' }));
        const uneven = (start: number, end: number): boolean =>
          found(
            graph(events, [arc('x', new Date(start * DAY).toISOString(), new Date(end * DAY).toISOString())]),
            'arc_uneven'
          ) !== undefined;
        if (uneven(0, 3000)) loose++;
        if (uneven(at[0]!, at[at.length - 1]!)) tight++;
      }
      expect(loose).toBeLessThanOrEqual(9);
      expect(tight).toBeLessThanOrEqual(9);
    });

    it('never finds fault with an arc it suggested, once it is made', () => {
      let made = 0;
      for (let round = 1; round <= 200; round++) {
        const random = randoms(round * 7919);
        let at = 0;
        // Bursts, crowded days, and gaps from a day to centuries.
        const events = Array.from({ length: 5 + Math.floor(random() * 60) }, (_, index) => {
          at += random() < 0.3 ? 0 : Math.floor(Math.exp(random() * (round % 11)));
          const datePrecision = ['day', 'day', 'month', 'year'][Math.floor(random() * 4)];
          return event(`e${index}`, new Date(at * DAY).toISOString(), { datePrecision });
        });
        const data = graph(events);
        // The arc is made over the dates suggested, with the events it was suggested for.
        const ideas = found(data, 'new_arc')?.items ?? [];
        const arcs = ideas.map(({ start, end }, index) => arc(`new${index}`, start!, end!));
        const placed = [...events];
        for (const [index, { entities, count }] of ideas.entries()) {
          const first = events.findIndex(({ id }) => id === entities[0]!.id);
          for (const row of events.slice(first, first + count!)) {
            placed[events.indexOf(row)] = { ...row, metadata: { ...(row.metadata as Row), arcId: `new${index}` } };
          }
        }
        made += arcs.length;
        const faults = check(graph(placed, arcs)).findings.filter(({ kind }) => /^arc_|^event_within_arc/.test(kind));
        expect(faults, `round ${round}`).toEqual([]);
      }
      expect(made).toBeGreaterThan(200);
    });
  });

  describe('a check shared by those who ask at once', () => {
    it('is made once for one state of a graph, outlives the request that began it, and is made anew after', async () => {
      const data = graph([event('a', year(1800))]);
      let reads = 0;
      const input = async () => {
        reads++;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { graphId: 'g', head: data, live: data };
      };
      const budget = new RequestBudget(1, () => undefined);
      budget.start();
      const first = runWithBudget(budget, () => sharedHistoryCheck('g@1', input));
      const second = sharedHistoryCheck('g@1', input);
      const other = sharedHistoryCheck('g@2', input);
      await expect(first).rejects.toBeInstanceOf(RequestCancelledError);
      expect((await second).checked.events).toBe(1);
      await other;
      expect(reads).toBe(2);
      await sharedHistoryCheck('g@1', input);
      expect(reads).toBe(3);
    });

    it('lets others in while it runs', async () => {
      const data = graph(Array.from({ length: 50 }, (_, n) => event(`e${n}`, year(1800 + n))));
      let turns = 0;
      const tick = (): void => {
        turns++;
        timer = setImmediate(tick);
      };
      let timer = setImmediate(tick);
      await sharedHistoryCheck('g@3', async () => ({ graphId: 'g', head: data, live: data }));
      clearImmediate(timer);
      expect(turns).toBeGreaterThanOrEqual(4);
    });
  });

  it('names the shortest arc over each of many events as a look at every arc would', () => {
    const DAY = 86_400_000;
    let seed = 11;
    const random = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const iso = (day: number): string => new Date(day * DAY).toISOString();
    const events = Array.from({ length: 50 }, (_, n) => [`e${n}`, Math.floor(random() * 1000)] as const);
    const arcs = Array.from({ length: 80 }, (_, n) => {
      const start = Math.floor(random() * 1000);
      return [`a${n}`, start, start + 1 + Math.floor(random() ** 3 * 400)] as const;
    });
    const items = found(
      graph(
        events.map(([id, day]) => event(id, iso(day))),
        arcs.map(([id, start, end]) => arc(id, iso(start), iso(end)))
      ),
      'event_without_arc'
    )!.items;
    expect(items).toHaveLength(50);
    for (const [id, day] of events) {
      const over = arcs.filter(([, start, end]) => start <= day && day <= end);
      const shortest = Math.min(...over.map(([, start, end]) => end - start));
      const named = items.find(({ entities }) => entities[0]!.id === id)!.entities[1]?.id;
      const chosen = arcs.find(([arcId]) => arcId === named);
      expect(chosen ? chosen[2] - chosen[1] : Infinity).toBe(shortest);
      if (chosen) expect(over).toContain(chosen);
    }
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
