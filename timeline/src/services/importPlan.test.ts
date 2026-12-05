import { describe, it, expect } from 'vitest';
import { type WorldCalendarSet, formatInWorld, toAxisTime } from '@althistory/calendar';
import type { AlthistoryExport } from './ExportService';
import {
  type ImportGraphState,
  type SettledConflict,
  emptyGraphState,
  judgeEveryCheck,
  judgeImportPlan,
  leftOutMessage,
  planImport,
} from './importPlan';

const Y = (year: number): string => `${year}-01-01T00:00:00.000Z`;

function documentOf(
  events: Record<string, number>,
  links: Array<{ id: string; cause: string; effect: string; causeGraphId?: string; effectGraphId?: string }> = []
): AlthistoryExport {
  return {
    version: '1.0',
    metadata: {
      graphId: 'doc',
      graphName: 'doc',
      exportedAt: Y(2020),
      sourceVersion: '1.0.0',
      graphVersion: 0,
      checksum: '',
    },
    data: {
      events: Object.entries(events).map(([id, year]) => ({
        id,
        description: id,
        actor: 'A',
        target: 'B',
        timestamp: Y(year),
      })),
      arcs: [],
      causalRelationships: links.map(({ id, cause, effect, ...ends }) => ({
        id,
        cause_event_id: cause,
        effect_event_id: effect,
        weight: 0.5,
        confidence: 0.5,
        evidence: 'x',
        relationship_type: 'direct',
        ...ends,
      })),
      inferredPressures: [],
    },
  } as unknown as AlthistoryExport;
}

function graphOf(
  events: Record<string, number>,
  links: Array<{ id: string; cause: string; effect: string; causeGraphId?: string }> = []
): ImportGraphState {
  return {
    ...emptyGraphState(),
    events: Object.entries(events).map(([id, year]) => ({ id, timestamp: Y(year) })),
    relationships: links.map(({ id, cause, effect, ...ends }) => ({
      id,
      cause_event_id: cause,
      effect_event_id: effect,
      ...ends,
    })),
  };
}

/** Every entity the graph holds settled the same way: a strategy. */
const every =
  (graph: ImportGraphState, strategy: SettledConflict) =>
  (kind: string, id: string): SettledConflict | undefined =>
    (kind === 'event' ? graph.events : kind === 'relationship' ? graph.relationships : []).some(
      (entity) => entity.id === id
    )
      ? strategy
      : undefined;

describe('planImport and judgeImportPlan', () => {
  it('sends a link to a renamed end to its copy, dropping an id that names the target graph, and judges it at the copy’s date', () => {
    const graph = graphOf({ E: 2000 });
    const plan = planImport({
      document: documentOf({ E: 1900, N: 1950 }, [{ id: 'n1', cause: 'E', effect: 'N', causeGraphId: 'g1' }]),
      graph,
      mode: 'merge',
      graphId: 'g1',
      settle: every(graph, 'rename'),
    });
    const [link] = plan.links;
    expect(plan.events.map((event) => [event.originalId, event.action])).toEqual([
      ['E', 'rename'],
      ['N', 'new'],
    ]);
    expect(link!.cause).toBe(plan.finalId('event', 'E'));
    expect(link!.cause).not.toBe('E');
    expect(link!.data.causeGraphId).toBeUndefined();
    expect(judgeImportPlan(plan, graph)).toEqual([]);
    // Kept, E stays at 2000, after N.
    const kept = planImport({
      document: documentOf({ E: 1900, N: 1950 }, [{ id: 'n1', cause: 'E', effect: 'N', causeGraphId: 'g1' }]),
      graph,
      mode: 'merge',
      graphId: 'g1',
      settle: every(graph, 'skip'),
    });
    // E is in a conflict, so a choice (overwrite, rename) could settle it.
    expect(judgeImportPlan(kept, graph)).toEqual([
      {
        path: '$.data.causalRelationships[0]',
        message: 'Causal paradox: cause event (E) occurs after effect event (N)',
        code: 'CAUSAL_PARADOX',
        settleable: true,
      },
    ]);
  });

  it('judges the graph’s own links an overwrite re-dates, but not one the document writes over under its id', () => {
    const graph = graphOf({ A: 1700, B: 1710, C: 1650 }, [{ id: 'l1', cause: 'A', effect: 'B' }]);
    const redated = planImport({
      document: documentOf({ A: 1800 }),
      graph,
      mode: 'merge',
      graphId: 'g1',
      settle: every(graph, 'overwrite'),
    });
    expect(judgeImportPlan(redated, graph)).toEqual([
      {
        path: '$.data.events[0].timestamp',
        message: 'Causal paradox: cause event (A) occurs after effect event (B)',
        code: 'CAUSAL_PARADOX',
        settleable: true,
      },
    ]);
    const replaced = planImport({
      document: documentOf({ A: 1800 }, [{ id: 'l1', cause: 'C', effect: 'A' }]),
      graph,
      mode: 'merge',
      graphId: 'g1',
      settle: every(graph, 'overwrite'),
    });
    expect(replaced.links[0]).toMatchObject({ action: 'overwrite', cause: 'C', effect: 'A' });
    expect(judgeImportPlan(replaced, graph)).toEqual([]);
  });

  it('does not judge an end in another graph against this graph’s event of the same id', () => {
    const graph = graphOf({ E: 2000, N: 1950 });
    const plan = planImport({
      document: documentOf({}, [{ id: 'x1', cause: 'E', effect: 'N', causeGraphId: 'elsewhere' }]),
      graph,
      mode: 'merge',
      graphId: 'g1',
      settle: () => undefined,
    });
    expect(plan.links[0]).toMatchObject({ cause: 'E', data: { causeGraphId: 'elsewhere' } });
    expect(judgeImportPlan(plan, graph)).toEqual([]);
  });

  it('in replace, ends with the document’s events only, and deletes what it does not name', () => {
    const graph = graphOf({ A: 1700, B: 1710, Z: 1500 }, [{ id: 'l1', cause: 'A', effect: 'B' }]);
    const plan = planImport({
      document: documentOf({ A: 1800, B: 1710 }),
      graph,
      mode: 'replace',
      graphId: 'g1',
      settle: () => undefined,
    });
    expect(plan.events.map((event) => event.action)).toEqual(['overwrite', 'overwrite']);
    expect(plan.deletes).toEqual({ events: ['Z'], arcs: [], relationships: ['l1'], pressures: [] });
    expect(judgeImportPlan(plan, graph)).toEqual([]);
  });

  it('writes a new event a conflict settles `rename` under its own id, and leaves out a link to a new event it skips (sixth review)', () => {
    const graph = graphOf({ E: 1700 });
    // N is new, but a conflict names it (an event outside its arc, say).
    const settle =
      (choice: SettledConflict) =>
      (kind: string, id: string): SettledConflict | undefined =>
        kind === 'event' && id === 'N' ? choice : undefined;
    const document = documentOf({ N: 2000 }, [{ id: 'x1', cause: 'E', effect: 'N' }]);
    const renamed = planImport({ document, graph, mode: 'merge', graphId: 'g1', settle: settle('rename') });
    expect(renamed.events[0]).toMatchObject({ action: 'new', id: 'N' });
    expect(renamed.links[0]).toMatchObject({ action: 'new', cause: 'E', effect: 'N' });
    const skipped = planImport({ document, graph, mode: 'merge', graphId: 'g1', settle: settle('skip') });
    expect(skipped.events[0]).toMatchObject({ action: 'skip' });
    expect(skipped.links[0]).toMatchObject({ action: 'skip', leftOut: { end: 'effect', eventId: 'N' } });
    expect(leftOutMessage(skipped.links[0]!)).toMatch(
      /The link E -> N was not imported: its effect event \(N\) is skipped/
    );
    // A held event kept under skip is still there: its link is written.
    const held = graphOf({ E: 1700, N: 1800 });
    expect(
      planImport({ document, graph: held, mode: 'merge', graphId: 'g1', settle: every(held, 'skip') }).links[0]
    ).toMatchObject({ action: 'new' });
  });

  it('refuses a link that closes a cycle among events at one moment, but not a cycle the graph already held (sixth review)', () => {
    const graph = graphOf({ C: 1850, D: 1850, P: 1900, Q: 1900 }, [
      { id: 'l1', cause: 'D', effect: 'C' },
      { id: 'p1', cause: 'P', effect: 'Q' },
      { id: 'p2', cause: 'Q', effect: 'P' },
    ]);
    const closing = planImport({
      document: documentOf({}, [{ id: 'l3', cause: 'C', effect: 'D' }]),
      graph,
      mode: 'merge',
      graphId: 'g1',
      settle: () => undefined,
    });
    expect(judgeImportPlan(closing, graph)).toEqual([
      {
        path: '$.data.causalRelationships[0]',
        message: 'Causal cycle detected: the link "C" -> "D" closes a cycle among events at the same moment',
        code: 'CAUSAL_PARADOX',
      },
    ]);
    // Overwriting l1 (D -> C) with C -> D leaves no cycle; an unrelated link leaves the graph's own P <-> Q to the validator.
    const replacing = planImport({
      document: documentOf({}, [
        { id: 'l1', cause: 'C', effect: 'D' },
        { id: 'l5', cause: 'C', effect: 'P' },
      ]),
      graph,
      mode: 'merge',
      graphId: 'g1',
      settle: every(graph, 'overwrite'),
    });
    expect(judgeImportPlan(replacing, graph)).toEqual([]);
    // A long chain at one moment is walked without recursion.
    const chain = Object.fromEntries(Array.from({ length: 20000 }, (_, i) => [`e${i}`, 1850]));
    const links = Array.from({ length: 20000 }, (_, i) => ({
      id: `c${i}`,
      cause: `e${i}`,
      effect: `e${(i + 1) % 20000}`,
    }));
    const loop = planImport({
      document: documentOf(chain, links),
      graph: emptyGraphState(),
      mode: 'create-new',
      graphId: undefined,
      settle: () => undefined,
    });
    expect(judgeImportPlan(loop, emptyGraphState())).toHaveLength(20000);
  });
  describe('arcs (eighth review)', () => {
    type ArcRow = { id: string; from: number; to: number; level?: number; parent?: string | null };
    const arcRecord = ({ id, from, to, level = 0, parent = null }: ArcRow) => ({
      id,
      name: id,
      description: id,
      start_time: Y(from),
      end_time: Y(to),
      level,
      parent_arc_id: parent,
    });
    const withArcs = (
      document: AlthistoryExport,
      arcs: ArcRow[],
      placed: Record<string, string> = {}
    ): AlthistoryExport => {
      const data = document.data as unknown as { arcs: unknown[]; events: Array<{ id: string; metadata?: unknown }> };
      data.arcs = arcs.map(arcRecord);
      for (const event of data.events) if (placed[event.id]) event.metadata = { arcId: placed[event.id] };
      return document;
    };

    it('marks as settleable only a refusal that involves an entity the graph holds', () => {
      const graph: ImportGraphState = { ...graphOf({ G: 1050 }), arcs: [arcRecord({ id: 'K', from: 1000, to: 1100 })] };
      // A new arc N (1000 to 1100) with a new event in it at 1500: no choice changes that.
      const fresh = planImport({
        document: withArcs(documentOf({ E: 1500 }), [{ id: 'N', from: 1000, to: 1100 }], { E: 'N' }),
        graph,
        mode: 'merge',
        graphId: 'g1',
        settle: every(graph, 'skip'),
      });
      const [refusal] = judgeImportPlan(fresh, graph);
      expect(refusal).toMatchObject({ code: 'ARC_HIERARCHY_VIOLATION', path: '$.data.events[0].timestamp' });
      expect(refusal!.settleable).toBeUndefined();
      // The same event in the graph's arc K, which the document gives wider: overwriting K settles it.
      const held = planImport({
        document: withArcs(documentOf({ E: 1500 }), [{ id: 'K', from: 1000, to: 1600 }], { E: 'K' }),
        graph,
        mode: 'merge',
        graphId: 'g1',
        settle: (kind) => (kind === 'arc' ? 'skip' : undefined),
      });
      expect(judgeImportPlan(held, graph)).toEqual([
        expect.objectContaining({ code: 'ARC_HIERARCHY_VIOLATION', settleable: true }),
      ]);
      // Given with the span the graph holds, K is too narrow whatever is chosen: kept, written over or copied (#150).
      const narrow = planImport({
        document: withArcs(documentOf({ E: 1500 }), [{ id: 'K', from: 1000, to: 1100 }], { E: 'K' }),
        graph,
        mode: 'merge',
        graphId: 'g1',
        settle: (kind) => (kind === 'arc' ? 'skip' : undefined),
      });
      const [unsettled] = judgeImportPlan(narrow, graph);
      expect(unsettled).toMatchObject({ code: 'ARC_HIERARCHY_VIOLATION', path: '$.data.events[0].timestamp' });
      expect(unsettled!.settleable).toBeUndefined();
      // A paradox among new events only stands whatever is chosen.
      const paradox = planImport({
        document: documentOf({ A: 1900, B: 1800 }, [{ id: 'l', cause: 'A', effect: 'B' }]),
        graph,
        mode: 'merge',
        graphId: 'g1',
        settle: every(graph, 'skip'),
      });
      expect(judgeImportPlan(paradox, graph)).toEqual([
        {
          path: '$.data.causalRelationships[0]',
          message: 'Causal paradox: cause event (A) occurs after effect event (B)',
          code: 'CAUSAL_PARADOX',
        },
      ]);
    });

    it('names the dates of a refusal in the graph’s world calendar', () => {
      const vael = {
        version: 2,
        dayLength: 30 * 3600,
        primary: 'reckoning',
        calendars: [
          {
            id: 'reckoning',
            name: 'the Reckoning',
            parts: ['Lowtide', 'Greywater', 'Thaw', 'Seedtide'].map((name) => ({ name, days: 30 })),
            epoch: 0,
            eras: [{ label: 'AR', from: 1 }],
          },
        ],
      } as unknown as WorldCalendarSet;
      const document = withArcs(
        documentOf({ E: 1990 }),
        [
          { id: 'P', from: 1972, to: 1980 },
          { id: 'C', from: 1975, to: 1985, level: 1, parent: 'P' },
        ],
        { E: 'P' }
      );
      const plan = planImport({
        document,
        graph: emptyGraphState(),
        mode: 'create-new',
        graphId: undefined,
        settle: () => undefined,
        calendar: vael,
      });
      const messages = judgeImportPlan(plan, emptyGraphState()).map((error) => error.message);
      const named = (year: number): string => `${formatInWorld(vael, toAxisTime(Y(year))!)} (${Y(year)})`;
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.stringContaining(
            `Arc "C" (${named(1975)} to ${named(1985)}) must lie within its parent "P" (${named(1972)} to ${named(1980)})`
          ),
          `Event "E" (${named(1990)}) falls outside arc "P" (${named(1972)} to ${named(1980)})`,
        ])
      );
      expect(named(1972)).toMatch(/AR/);
    });

    it('moves a chain of 5,000 arcs under a new root in a merge without re-indexing on every move', () => {
      const n = 5000;
      const chain = Array.from(
        { length: n },
        (_, i): ArcRow => ({ id: `a${i}`, from: 1000, to: 9000, level: i, parent: i === 0 ? null : `a${i - 1}` })
      );
      const graph: ImportGraphState = { ...emptyGraphState(), arcs: chain.map(arcRecord) };
      const moved = [
        ...chain.map((arc) => ({ ...arc, level: arc.level! + 1, parent: arc.parent ?? 'X' })).reverse(),
        { id: 'X', from: 500, to: 9500 },
      ];
      const started = performance.now();
      const plan = planImport({
        document: withArcs(documentOf({}), moved),
        graph,
        mode: 'merge',
        graphId: 'g1',
        settle: () => 'overwrite',
      });
      expect(judgeImportPlan(plan, graph)).toEqual([]);
      // Before: about 6 s (3 s to plan, 3 s to judge); now tens of milliseconds.
      expect(performance.now() - started).toBeLessThan(1500);
    });
  });
});

/**
 * `settleable` is exact (#150): for random merge documents against random
 * graphs, a refusal is marked settleable if and only if some combination of
 * the choices the conflict step offers (skip, overwrite or rename for each
 * entity of the document's with a conflict, one choice per entity) makes the
 * plan refuse none of what it is about (`judgeEveryCheck`'s subjects). The
 * oracle tries every combination, planning and judging the whole document
 * each time.
 */
describe('settleable, against every combination of choices (#150)', () => {
  /** A seeded generator (mulberry32), so a failure names the seed that makes it. */
  const random = (seed: number): (() => number) => {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const YEARS = [1000, 1100, 1200, 1300];

  interface Case {
    graph: ImportGraphState;
    document: AlthistoryExport;
    /** The entities with a conflict (`kind:id`), each with the choices that do different things. */
    conflicts: Map<string, SettledConflict[]>;
    /** The choices the check is made with. */
    base: Map<string, SettledConflict>;
  }

  /** A graph and a merge document over a few shared ids, so ids collide, dates coincide and arcs nest or do not. */
  function caseOf(seed: number): Case {
    const next = random(seed);
    const int = (n: number): number => Math.floor(next() * n);
    const pick = <T>(list: readonly T[]): T => list[int(list.length)]!;
    const some = <T>(list: readonly T[], most: number): T[] =>
      list.filter(() => next() < 0.5).slice(0, Math.max(0, int(most + 1)));
    const span = (): [number, number] => {
      const [a, b] = [pick(YEARS), pick(YEARS)];
      return a <= b ? [a, b] : [b, a];
    };
    const arcRow = (id: string, parents: readonly string[], levels: Map<string, number>) => {
      const [from, to] = span();
      const parent = parents.length > 0 && next() < 0.6 ? pick(parents) : null;
      const level =
        next() < 0.2 ? undefined : next() < 0.8 ? (parent === null ? 0 : (levels.get(parent) ?? 0) + 1) : int(3);
      levels.set(id, level ?? 0);
      return {
        id,
        name: id,
        description: id,
        start_time: Y(from),
        end_time: Y(to),
        ...(level === undefined ? {} : { level }),
        parent_arc_id: parent,
      };
    };

    const graphArcIds = some(['a0', 'a1', 'a2'], 3);
    const graphLevels = new Map<string, number>();
    const graphArcs = graphArcIds.map((id, i) => arcRow(id, graphArcIds.slice(0, i), graphLevels));
    const arcPool = ['a0', 'a1', 'a2', 'b0', 'b1'];
    const graphEventIds = some(['g0', 'g1', 'g2', 'g3'], 4);
    const graph: ImportGraphState = {
      ...emptyGraphState(),
      events: graphEventIds.map((id) => ({
        id,
        timestamp: Y(pick(YEARS)),
        ...(graphArcIds.length > 0 && next() < 0.4 ? { metadata: { arcId: pick(graphArcIds) } } : {}),
      })),
      arcs: graphArcs as unknown as ImportGraphState['arcs'],
      relationships:
        graphEventIds.length === 0
          ? []
          : Array.from({ length: int(4) }, (_, i) => ({
              id: `l${i}`,
              cause_event_id: pick(graphEventIds),
              effect_event_id: pick(graphEventIds),
            })),
    };

    const documentEvents = some(['g0', 'g1', 'g2', 'g3', 'n0', 'n1', 'n2'], 5);
    const documentArcIds = some(arcPool, 3);
    const documentLevels = new Map(graphLevels);
    const documentArcs = documentArcIds.map((id) => arcRow(id, arcPool, documentLevels));
    const ends = [...new Set([...documentEvents, ...graphEventIds])];
    const linkIds = some(['l0', 'l1', 'l2', 'l3', 'm0', 'm1', 'm2'], 4);
    const document = documentOf(
      Object.fromEntries(documentEvents.map((id) => [id, pick(YEARS)])),
      ends.length === 0 ? [] : linkIds.map((id) => ({ id, cause: pick(ends), effect: pick(ends) }))
    );
    const data = document.data as unknown as { arcs: unknown[]; events: Array<{ metadata?: unknown }> };
    data.arcs = documentArcs;
    for (const event of data.events) if (next() < 0.5) event.metadata = { arcId: pick(arcPool) };

    // Every id the graph holds is a conflict; so, now and then, is a new event or arc (one outside its arc or parent).
    const conflicts = new Map<string, SettledConflict[]>();
    const holds = (list: Array<{ id: string }>, id: string): boolean => list.some((entity) => entity.id === id);
    const offer = (kind: string, id: string, held: boolean): void => {
      if (held || next() < 0.3)
        conflicts.set(`${kind}:${id}`, held ? ['skip', 'overwrite', 'rename'] : ['skip', 'overwrite']);
    };
    for (const id of documentEvents) offer('event', id, holds(graph.events, id));
    for (const id of documentArcIds) offer('arc', id, holds(graph.arcs, id));
    for (const id of linkIds) if (holds(graph.relationships, id)) offer('relationship', id, true);
    // Half check as the wizard does (every conflict kept), half with choices made.
    const allSkip = next() < 0.5;
    const base = new Map(
      [...conflicts].map(([key, options]): [string, SettledConflict] => [key, allSkip ? 'skip' : pick(options)])
    );
    return { graph, document, conflicts, base };
  }

  const planWith = ({ graph, document }: Case, choices: ReadonlyMap<string, SettledConflict>) =>
    planImport({
      document,
      graph,
      mode: 'merge',
      graphId: 'g1',
      settle: (kind, id) => choices.get(`${kind}:${id}`),
    });

  /** Every combination of the conflicts' choices. */
  const combinations = (conflicts: Map<string, SettledConflict[]>): Array<Map<string, SettledConflict>> => {
    let all: Array<Map<string, SettledConflict>> = [new Map()];
    for (const [key, options] of conflicts)
      all = all.flatMap((combination) => options.map((choice) => new Map(combination).set(key, choice)));
    return all;
  };

  /** Each refusal of the check, and whether some combination of choices clears it. */
  function verdicts(c: Case): Array<{ settleable: boolean; clearable: boolean; message: string }> {
    const plan = planWith(c, c.base);
    const refused = judgeImportPlan(plan, c.graph);
    if (refused.length === 0) return [];
    const subjects = new Map(
      judgeEveryCheck(plan, c.graph).map(({ error, subjects }) => [`${error.path}\u0000${error.message}`, subjects])
    );
    const open = refused.map((error) => subjects.get(`${error.path}\u0000${error.message}`)!);
    const clearable = open.map(() => false);
    for (const combination of combinations(c.conflicts)) {
      const present = new Set(judgeEveryCheck(planWith(c, combination), c.graph).flatMap((judged) => judged.subjects));
      open.forEach((list, i) => {
        if (!clearable[i] && list.every((subject) => !present.has(subject))) clearable[i] = true;
      });
      if (clearable.every(Boolean)) break;
    }
    return refused.map((error, i) => ({
      settleable: error.settleable === true,
      clearable: clearable[i]!,
      message: `${error.path}: ${error.message}`,
    }));
  }

  it('marks a refusal settleable exactly when some choice clears it, over 2,000 random merges', () => {
    let refusals = 0;
    let settleable = 0;
    const wrong: string[] = [];
    for (let seed = 1, tried = 0; tried < 2000; seed++) {
      const c = caseOf(seed);
      if (combinations(c.conflicts).length > 243) continue;
      tried++;
      for (const verdict of verdicts(c)) {
        refusals++;
        if (verdict.settleable) settleable++;
        if (verdict.settleable !== verdict.clearable)
          wrong.push(`seed ${seed}: ${verdict.settleable ? 'marked' : 'not marked'}, ${verdict.message}`);
      }
    }
    expect(wrong).toEqual([]);
    // The generator reaches both kinds, in numbers.
    expect(settleable).toBeGreaterThan(50);
    expect(refusals - settleable).toBeGreaterThan(50);
  });

  it('past the combinations it tries, marks a refusal settleable rather than block one a choice might settle', () => {
    // A cycle at one moment through events the graph holds, at the date the document gives them too: kept,
    // written over or copied, each stays at that moment, so no choice opens it.
    const ring = (size: number) => {
      const years = Object.fromEntries(Array.from({ length: size }, (_, i) => [`e${i}`, 1850]));
      const graph = graphOf(years);
      const document = documentOf(
        years,
        Array.from({ length: size }, (_, i) => ({ id: `c${i}`, cause: `e${i}`, effect: `e${(i + 1) % size}` }))
      );
      const refused = judgeImportPlan(
        planImport({ document, graph, mode: 'merge', graphId: 'g1', settle: every(graph, 'skip') }),
        graph
      );
      expect(refused).toHaveLength(size);
      return refused.map((error) => error.settleable === true);
    };
    // Six events, three choices each: 729 combinations, all tried.
    expect(ring(6)).toEqual(Array(6).fill(false));
    // Seven: 2,187, more than a search tries, so the import is left to judge it.
    expect(ring(7)).toEqual(Array(7).fill(true));
  });
});
