import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { type WorldCalendarSet, formatInWorld, toAxisTime } from '@althistory/calendar';
import type { AlthistoryExport } from './ExportService';
import { type ImportError, ImportService } from './ImportService';
import {
  type ImportGraphState,
  type SettledConflict,
  emptyGraphState,
  judgeEveryCheck,
  judgeImportPlan,
  type SearchMeter,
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
        message: 'Causal paradox: cause event "E" (2000-01-01) occurs after effect event "N" (1950-01-01)',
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
        message: 'Causal paradox: cause event "A" (1800-01-01) occurs after effect event "B" (1710-01-01)',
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
        message:
          'Causal cycle detected: the link "C" (1850-01-01) -> "D" (1850-01-01) closes a cycle among events at the same moment',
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

    it('marks a refusal settleable only when a choice the conflict step offers clears it', () => {
      const graph: ImportGraphState = { ...graphOf({ G: 1050 }), arcs: [arcRecord({ id: 'K', from: 1000, to: 1100 })] };
      // A new arc N (1000 to 1100) with a new event in it at 1500: the service raises no conflict for either
      // (an event is checked against the arcs the graph holds), so no choice changes that.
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
      // The same event in the graph's arc K, which the document gives too. The service raises a conflict for K
      // (an id the graph holds) and one for E (outside K as the graph holds it). Kept (skip), E is not written and
      // nothing is refused; here K is kept and E written.
      const conflictsOfKAndE = (kind: string, id: string): SettledConflict | undefined =>
        kind === 'arc' ? 'skip' : kind === 'event' && id === 'E' ? 'overwrite' : undefined;
      // Given wider, overwriting K settles it.
      const held = planImport({
        document: withArcs(documentOf({ E: 1500 }), [{ id: 'K', from: 1000, to: 1600 }], { E: 'K' }),
        graph,
        mode: 'merge',
        graphId: 'g1',
        settle: conflictsOfKAndE,
      });
      expect(judgeImportPlan(held, graph)).toEqual([
        expect.objectContaining({ code: 'ARC_HIERARCHY_VIOLATION', settleable: true }),
      ]);
      // Given with the span the graph holds, K is too narrow kept, written over or copied; leaving E out (its own
      // conflict's skip) still settles it (#150).
      const narrow = planImport({
        document: withArcs(documentOf({ E: 1500 }), [{ id: 'K', from: 1000, to: 1100 }], { E: 'K' }),
        graph,
        mode: 'merge',
        graphId: 'g1',
        settle: conflictsOfKAndE,
      });
      expect(judgeImportPlan(narrow, graph)).toEqual([
        expect.objectContaining({ code: 'ARC_HIERARCHY_VIOLATION', settleable: true }),
      ]);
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
          message: 'Causal paradox: cause event "A" (1900-01-01) occurs after effect event "B" (1800-01-01)',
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
      // In the world's dates alone (#177: the ISO instant stood beside each).
      const named = (year: number): string => formatInWorld(vael, toAxisTime(Y(year))!);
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

    const graphArcIds = some(['a0', 'a1', 'a2', 'a3'], 4);
    const graphLevels = new Map<string, number>();
    const graphArcs = graphArcIds.map((id, i) => arcRow(id, graphArcIds.slice(0, i), graphLevels));
    const arcPool = ['a0', 'a1', 'a2', 'a3', 'b0', 'b1'];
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
    // Now and then an arc given just as the graph holds it (a re-import), which no choice on it moves, or in its
    // place with a new span (a re-import that edits it), which moves only what its span bounds.
    const documentArcs = documentArcIds.map((id) => {
      const held = graphArcs.find((arc) => arc.id === id);
      const roll = next();
      if (held && roll < 0.25) return { ...held };
      if (held && roll < 0.5) {
        const [from, to] = span();
        return { ...held, start_time: Y(from), end_time: Y(to) };
      }
      return arcRow(id, arcPool, documentLevels);
    });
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
  function verdicts(c: Case): Array<{ error: ImportError; settleable: boolean; clearable: boolean; message: string }> {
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
      error,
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

  /**
   * Each refusal the service raises, for documents its checks let through, against every combination of the
   * choices on the conflicts it raises: those refused by the judgement itself (not by the format or date checks
   * before it), checked with each base strategy, until `runs` such checks are judged.
   */
  async function throughService(
    generate: (seed: number) => Pick<Case, 'graph' | 'document'>,
    bases: readonly SettledConflict[],
    runs: number
  ): Promise<{ wrong: string[]; judged: number; settleable: number; unsettleable: number }> {
    const dataDir = mkdtempSync(join(tmpdir(), 'settleable-'));
    try {
      const service = new ImportService({ dataDir });
      let graph = emptyGraphState();
      // The graph the import goes into, as the service would read it from the store.
      (service as unknown as { loadExistingGraph: () => Promise<ImportGraphState> }).loadExistingGraph = async () =>
        graph;
      // It is held: a check of an import into a graph that is not there is a 404.
      (service as unknown as { requireTarget: () => Promise<void> }).requireTarget = async () => undefined;
      const holds = (kind: string, id: string): boolean =>
        (kind === 'event' ? graph.events : kind === 'arc' ? graph.arcs : graph.relationships).some(
          (entity) => entity.id === id
        );
      const said = (list: Array<{ path: string; message: string }>): string =>
        list.map((error) => `${error.path}\u0000${error.message}`).join('\n');
      const result = { wrong: [] as string[], judged: 0, settleable: 0, unsettleable: 0 };
      for (let seed = 1; result.judged < runs && seed < 50000; seed++) {
        const c = generate(seed);
        graph = c.graph;
        for (const strategy of bases) {
          if (result.judged >= runs) break;
          // The wizard's check: a merge, every conflict settled by the strategy.
          const checked = await service.checkImport(structuredClone(c.document), {
            mode: 'merge',
            graphId: 'g1',
            conflictResolution: strategy,
          });
          if (checked.valid) continue;
          // The Conflicts step's choices: one per entity the service raises a conflict for.
          const conflicts = new Map<string, SettledConflict[]>();
          for (const conflict of checked.conflicts)
            if (conflict.entityType !== 'pressure')
              conflicts.set(
                `${conflict.entityType}:${conflict.entityId}`,
                holds(conflict.entityType, conflict.entityId) ? ['skip', 'overwrite', 'rename'] : ['skip', 'overwrite']
              );
          if (combinations(conflicts).length > 243) continue;
          const base = new Map([...conflicts.keys()].map((key) => [key, strategy]));
          const verdict = verdicts({ ...c, conflicts, base });
          if (said(verdict.map((each) => each.error)) !== said(checked.errors)) continue;
          result.judged++;
          checked.errors.forEach((error, i) => {
            if (error.settleable === true) result.settleable++;
            else result.unsettleable++;
            if ((error.settleable === true) !== verdict[i]!.clearable)
              result.wrong.push(
                `seed ${seed}, ${strategy}: ${error.settleable ? 'marked' : 'not marked'}, ${error.path}: ${error.message}`
              );
          });
        }
      }
      return result;
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }

  it('holds through the service: for documents its checks let through, with the conflicts it raises', async () => {
    const { wrong, judged, settleable } = await throughService(caseOf, ['skip'], 300);
    expect(wrong).toEqual([]);
    expect(judged).toBe(300);
    expect(settleable).toBeGreaterThan(20);
  });

  /**
   * A tree the graph holds, re-imported in part (some arcs given in their place with a new span, some moved, some
   * re-levelled), with new arcs below, in either order: the shape that moves under a copy of an arc, and cascades.
   * (After the review's generator.)
   */
  function treeCaseOf(seed: number): Pick<Case, 'graph' | 'document'> {
    const next = random(seed * 47 + 3);
    const int = (n: number): number => Math.floor(next() * n);
    const pick = <T>(list: readonly T[]): T => list[int(list.length)]!;
    const years = [1000, 1100, 1200, 1300, 1400, 1500];
    const within = (from: number, to: number): [number, number] => {
      const inside = years.filter((year) => year >= from && year <= to);
      if (inside.length < 2) return [from, to > from ? to : from + 100];
      const first = int(inside.length - 1);
      return [inside[first]!, inside[first + 1 + int(inside.length - 1 - first)]!];
    };
    type Row = { id: string; parent: string | null; level: number; from: number; to: number };
    const held: Row[] = [];
    const add = (id: string, parent: Row | null): Row => {
      const [from, to] = parent && next() >= 0.12 ? within(parent.from, parent.to) : within(1000, 1500);
      const level = next() < 0.1 ? int(4) : parent ? parent.level + 1 : 0;
      const row = { id, parent: parent?.id ?? null, level, from, to };
      held.push(row);
      return row;
    };
    const k0 = add('k0', null);
    const k1 = next() < 0.7 ? add('k1', k0) : k0;
    const P = add('P', k1);
    for (let i = 0, leaves = 2 + int(3); i < leaves; i++) add(`l${i}`, next() < 0.8 ? P : k1);
    // Now and then a cycle of parents in the graph.
    if (next() < 0.1) k0.parent = P.id;
    const given = new Map<string, Row>();
    const order: string[] = [];
    for (const row of held) {
      if (order.length >= 5 || next() > 0.55) continue;
      const roll = next();
      let again: Row;
      if (roll < 0.55) {
        // In its place: its span alone may be new.
        const [from, to] = within(1000, 1500);
        const span = next();
        again =
          span < 0.35
            ? { ...row, from, to }
            : span < 0.6
              ? { ...row, from: Math.max(1000, row.from - 100), to: Math.min(1500, row.to + 100) }
              : span < 0.8 && row.to - row.from > 100
                ? { ...row, to: row.to - 100 }
                : { ...row };
      } else if (roll < 0.8) {
        // Moved.
        const parent = next() < 0.2 ? null : pick(held.filter((other) => other.id !== row.id));
        const [from, to] = parent && next() < 0.7 ? within(parent.from, parent.to) : within(1000, 1500);
        const level = parent ? (next() < 0.8 ? parent.level + 1 : int(4)) : 0;
        again = { id: row.id, parent: parent?.id ?? null, level, from, to };
      } else {
        // Re-levelled.
        again = { ...row, level: row.parent === null ? 0 : next() < 0.5 ? row.level + 1 : Math.max(0, row.level - 1) };
      }
      given.set(row.id, again);
      order.push(row.id);
    }
    for (const id of ['xa', 'xb', 'xc'].slice(0, int(4))) {
      const parent = pick([...held, ...[...given.values()].filter((row) => !held.some((one) => one.id === row.id))]);
      const placed = given.get(parent.id) ?? parent;
      const [from, to] = next() < 0.7 ? within(placed.from, placed.to) : within(1000, 1500);
      const level = given.has(parent.id) ? placed.level + 1 : next() < 0.85 ? parent.level + 1 : int(4);
      given.set(id, { id, parent: parent.id, level, from, to });
      order.push(id);
    }
    // What the format check asks of the document's own arcs: no cycle among them, and each a level below and
    // within the parent it gives.
    for (const row of given.values()) {
      const seen = new Set([row.id]);
      for (let at = row.parent; at && given.has(at); at = given.get(at)!.parent) {
        if (seen.has(at)) {
          row.parent = null;
          break;
        }
        seen.add(at);
      }
      if (row.parent === null) row.level = 0;
    }
    for (let pass = 0; pass < 8; pass++)
      for (const row of given.values()) {
        const parent = row.parent === null ? undefined : given.get(row.parent);
        if (!parent) continue;
        row.level = parent.level + 1;
        if (row.from < parent.from || row.to > parent.to) {
          row.from = Math.max(row.from, parent.from);
          row.to = Math.min(row.to, parent.to);
          if (row.from >= row.to) [row.from, row.to] = [parent.from, parent.to];
        }
      }
    if (next() < 0.5) order.reverse();
    const arcRow = (row: Row) => ({
      id: row.id,
      name: row.id,
      description: row.id,
      level: row.level,
      parent_arc_id: row.parent,
      start_time: Y(row.from),
      end_time: Y(row.to),
    });
    const document = documentOf({});
    (document.data as unknown as { arcs: unknown[] }).arcs = order.map((id) => arcRow(given.get(id)!));
    return { graph: { ...emptyGraphState(), arcs: held.map(arcRow) }, document };
  }

  it('holds through the service for re-imported trees, kept, written over or copied (third review)', async () => {
    const { wrong, judged, settleable, unsettleable } = await throughService(
      treeCaseOf,
      ['skip', 'overwrite', 'rename'],
      1500
    );
    expect(wrong).toEqual([]);
    expect(judged).toBe(1500);
    expect(settleable).toBeGreaterThan(50);
    expect(unsettleable).toBeGreaterThan(50);
  });

  it('judges 30,000 cycles at one moment in time that grows with the document, not with its square (first review)', () => {
    // 30,000 pairs of events the graph holds, each pair joined both ways at one moment: 60,000 cycle refusals.
    const years: Record<string, number> = {};
    const links: Array<{ id: string; cause: string; effect: string }> = [];
    for (let pair = 0; pair < 30000; pair++) {
      years[`p${pair}a`] = years[`p${pair}b`] = 1500;
      links.push({ id: `p${pair}x`, cause: `p${pair}a`, effect: `p${pair}b` });
      links.push({ id: `p${pair}y`, cause: `p${pair}b`, effect: `p${pair}a` });
    }
    const graph = graphOf(years);
    const input = {
      document: documentOf(years, links),
      graph,
      mode: 'merge' as const,
      graphId: 'g1',
      // Every event is one the graph holds, so each has its conflict, kept.
      settle: (kind: string): SettledConflict | undefined => (kind === 'event' ? 'skip' : undefined),
    };
    const plan = planImport(input);
    const meter: SearchMeter = { spent: 0, gaveUp: 0 };
    const started = performance.now();
    expect(judgeImportPlan(plan, graph, meter)).toHaveLength(60000);
    const judged = performance.now() - started;
    // The work is deterministic: each pair's search tries 9 combinations of 3 links' work (27), and the budget
    // holds 3,703 of them; the other 26,297 are marked untried.
    expect(meter).toEqual({ spent: 3703 * 27, gaveUp: 30000 - 3703 });
    // And the time stays near it: about 0.4 s here, some seconds on a busy machine. Before, each search filtered
    // every link (about 100 s).
    expect(judged).toBeLessThan(20_000);
  });

  it('does not charge a search no choice can change (second review)', () => {
    // A ring of 100,001 links at one moment among events the graph holds and the document does not give: no
    // conflict, so no choice; every link is refused, and none is settleable.
    const size = 100001;
    const years: Record<string, number> = {};
    const links: Array<{ id: string; cause: string; effect: string }> = [];
    for (let i = 0; i < size; i++) {
      years[`r${i}`] = 1500;
      links.push({ id: `l${i}`, cause: `r${i}`, effect: `r${(i + 1) % size}` });
    }
    const graph = graphOf(years);
    const meter: SearchMeter = { spent: 0, gaveUp: 0 };
    const refused = judgeImportPlan(
      planImport({
        document: documentOf({}, links),
        graph,
        mode: 'merge',
        graphId: 'g1',
        settle: every(graph, 'skip'),
      }),
      graph,
      meter
    );
    expect(refused).toHaveLength(size);
    // Before, its one search was charged 100,002 and, past the budget, marked every link settleable.
    expect(refused.filter((error) => error.settleable)).toEqual([]);
    expect(meter).toEqual({ spent: 0, gaveUp: 0 });
  });

  it('searches the cheap refusals before a dear one, so the dear one does not starve them (second review)', () => {
    // First in the document, a ring of 130 links at one moment through 6 events the graph holds (each a
    // conflict, 729 combinations) and 124 new ones: 729 x 131 = 95,499 of the budget's 100,000.
    const years: Record<string, number> = {};
    const held: Record<string, number> = {};
    const links: Array<{ id: string; cause: string; effect: string }> = [];
    for (let i = 0; i < 130; i++) {
      (i < 6 ? held : years)[`d${i}`] = 1500;
      links.push({ id: `dl${i}`, cause: `d${i}`, effect: `d${(i + 1) % 130}` });
    }
    // Then 4,000 pairs joined both ways at one moment, each of an event the graph holds and a new one: 3
    // combinations of 3 links' work (9), 36,000 in all. Kept, written over or copied, the held one closes the
    // cycle still, so none is settleable; but a search starved of budget would mark each.
    for (let pair = 0; pair < 4000; pair++) {
      held[`c${pair}a`] = 1500;
      years[`c${pair}b`] = 1500;
      links.push({ id: `c${pair}x`, cause: `c${pair}a`, effect: `c${pair}b` });
      links.push({ id: `c${pair}y`, cause: `c${pair}b`, effect: `c${pair}a` });
    }
    const graph = graphOf(held);
    const meter: SearchMeter = { spent: 0, gaveUp: 0 };
    const refused = judgeImportPlan(
      planImport({
        document: documentOf({ ...held, ...years }, links),
        graph,
        mode: 'merge',
        graphId: 'g1',
        settle: every(graph, 'overwrite'),
      }),
      graph,
      meter
    );
    expect(refused).toHaveLength(130 + 8000);
    const cheap = refused.filter((error) => /"c\d+[ab]"/.test(error.message));
    expect(cheap).toHaveLength(8000);
    // Before, the ring went first and left budget for 500 pairs: the other 3,500 were marked untried.
    expect(cheap.filter((error) => error.settleable)).toEqual([]);
    // The ring, too dear for what is left, is the one search given up.
    expect(meter).toEqual({ spent: 4000 * 9, gaveUp: 1 });
  });

  it('does not try the choices of arcs above that give the graph’s arc as it is (first review)', () => {
    // A chain of 200 arcs; the document gives 9 of them as the graph holds them (each a conflict) and 50 new
    // arcs at level 0 under the bottom one. Nothing a choice does to the chain moves them: none is settleable.
    const graph: ImportGraphState = {
      ...emptyGraphState(),
      arcs: Array.from({ length: 200 }, (_, i) => ({
        id: `a${i}`,
        name: `a${i}`,
        start_time: Y(1000),
        end_time: Y(2000),
        level: i,
        parent_arc_id: i === 0 ? null : `a${i - 1}`,
      })),
    };
    const given = (id: string, parent: string | null, level: number) => ({
      id,
      name: id,
      description: id,
      start_time: Y(1000),
      end_time: Y(2000),
      level,
      parent_arc_id: parent,
    });
    const document = documentOf({});
    (document.data as unknown as { arcs: unknown[] }).arcs = [
      ...Array.from({ length: 9 }, (_, i) => given(`a${i * 20}`, i === 0 ? null : `a${i * 20 - 1}`, i * 20)),
      ...Array.from({ length: 50 }, (_, j) => given(`leaf${j}`, 'a199', 0)),
    ];
    const refused = judgeImportPlan(
      planImport({
        document,
        graph,
        mode: 'merge',
        graphId: 'g1',
        settle: (kind, id) => (kind === 'arc' && id.startsWith('a') ? 'skip' : undefined),
      }),
      graph
    );
    expect(refused).toHaveLength(50);
    // Before, nine conflicts above (3^9 combinations, past what a search tries) marked each settleable.
    expect(refused.filter((error) => error.settleable)).toEqual([]);
  });

  it('does not take an arc whose span alone the document changes to move the arcs below it (third review)', () => {
    // A re-import of a chain of 30 arcs the graph holds, each a conflict, the root given a wider span; and 100
    // new leaves under the bottom at a level that fits under no choice.
    const chain = (id: number, to: number) => ({
      id: `a${id}`,
      name: `a${id}`,
      description: `a${id}`,
      start_time: Y(1000),
      end_time: Y(to),
      level: id,
      parent_arc_id: id === 0 ? null : `a${id - 1}`,
    });
    const graph: ImportGraphState = {
      ...emptyGraphState(),
      arcs: Array.from({ length: 30 }, (_, i) => chain(i, 2000)),
    };
    const document = documentOf({});
    (document.data as unknown as { arcs: unknown[] }).arcs = [
      chain(0, 2100),
      ...Array.from({ length: 29 }, (_, i) => chain(i + 1, 2000)),
      ...Array.from({ length: 100 }, (_, j) => ({ ...chain(0, 2000), id: `leaf${j}`, level: 5, parent_arc_id: 'a29' })),
    ];
    const meter: SearchMeter = { spent: 0, gaveUp: 0 };
    const refused = judgeImportPlan(
      planImport({ document, graph, mode: 'merge', graphId: 'g1', settle: every(graph, 'overwrite') }),
      graph,
      meter
    );
    expect(refused).toHaveLength(100);
    // Before, the root's new span counted as moving the 29 arcs below it, each then varied: past the 9 a search
    // varies, every leaf was marked settleable untried.
    expect(refused.filter((error) => error.settleable)).toEqual([]);
    expect(meter.gaveUp).toBe(0);
  });

  it('tries a copy of a parent the document gives in its place, when the arc it moves cascades (third review)', () => {
    const arc = (id: string, parent: string | null, level: number, to = 1500) => ({
      id,
      name: id,
      description: id,
      start_time: Y(1000),
      end_time: Y(to),
      level,
      parent_arc_id: parent,
    });
    const graph: ImportGraphState = {
      ...emptyGraphState(),
      arcs: [arc('k0', null, 0), arc('k1', 'k0', 1), arc('P', 'k1', 2), arc('l3', 'P', 3)],
    };
    // xa first, a level too high under l3; then P and k1, each in its place.
    const document = documentOf({});
    (document.data as unknown as { arcs: unknown[] }).arcs = [
      arc('xa', 'l3', 2, 1100),
      arc('P', 'k1', 2),
      arc('k1', 'k0', 1),
    ];
    const settled = (k1: SettledConflict, P: SettledConflict) =>
      planImport({
        document,
        graph,
        mode: 'merge',
        graphId: 'g1',
        settle: (kind, id) => (kind !== 'arc' ? undefined : id === 'k1' ? k1 : id === 'P' ? P : undefined),
      });
    const [refusal] = judgeImportPlan(settled('skip', 'skip'), graph);
    expect(refusal).toMatchObject({ code: 'ARC_HIERARCHY_VIOLATION', path: '$.data.arcs[0]', settleable: true });
    // Copying k1 moves P (written over) under the copy, and the move cascades: xa, below it, takes its level.
    expect(judgeImportPlan(settled('rename', 'overwrite'), graph)).toEqual([]);
  });

  it('gives up on a search the budget cannot pay for before it makes its combinations (third review)', () => {
    // 5,000 chains of 6 arcs the graph holds, each moved by the document under a new root (each a conflict:
    // 729 combinations), with a new arc under each that fits the document's chain and not the graph's.
    const arc = (id: string, parent: string | null, level: number) => ({
      id,
      name: id,
      description: id,
      start_time: Y(1000),
      end_time: Y(2000),
      level,
      parent_arc_id: parent,
    });
    const graph: ImportGraphState = { ...emptyGraphState(), arcs: [arc('R0', null, 0), arc('R', 'R0', 1)] };
    const given: unknown[] = [arc('S', null, 0)];
    for (let chain = 0; chain < 5000; chain++) {
      for (let k = 0; k < 6; k++) {
        graph.arcs.push(arc(`c${chain}_${k}`, k === 0 ? 'R' : `c${chain}_${k - 1}`, k + 2));
        given.push(arc(`c${chain}_${k}`, k === 0 ? 'S' : `c${chain}_${k - 1}`, k + 1));
      }
      given.push(arc(`x${chain}`, `c${chain}_5`, 7));
    }
    const document = documentOf({});
    (document.data as unknown as { arcs: unknown[] }).arcs = given;
    const held = new Set(graph.arcs.map((each) => each.id));
    const plan = planImport({
      document,
      graph,
      mode: 'merge',
      graphId: 'g1',
      settle: (kind, id) => (kind === 'arc' && held.has(id) ? 'skip' : undefined),
    });
    const meter: SearchMeter = { spent: 0, gaveUp: 0 };
    // Counted, not timed: a combination is a map with an entry per choice, so what is made shows in the entries.
    let entries = 0;
    const set = Map.prototype.set;
    Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
      entries++;
      return set.call(this, key, value);
    };
    let refused: unknown[];
    try {
      refused = judgeImportPlan(plan, graph, meter);
    } finally {
      Map.prototype.set = set;
    }
    expect(refused).toHaveLength(5000);
    // Eight searches fit the budget (each 729 builds of its lineage); the other 4,992 give up before walking
    // anything or making a combination. Before, each made its 729 combinations first and walked its lineage.
    expect(meter).toEqual({ spent: 99224, gaveUp: 4992 });
    // Some 18 entries an arc; with every combination made first, over 1,000.
    expect(entries / graph.arcs.length).toBeLessThan(50);
  });

  it('searches the leaves under a root the document moves as one, each exactly (third review)', () => {
    // A chain of 200 arcs the graph holds. The document moves its root a0 under a new arc, a level down, which
    // takes the whole chain a level down; and hangs 3,000 new leaves under the bottom: 1,500 at the level the
    // graph's chain puts them at (keeping a0, or copying it, puts them in place), 1,500 at a level that fits
    // under no choice.
    const graph: ImportGraphState = {
      ...emptyGraphState(),
      arcs: Array.from({ length: 200 }, (_, i) => ({
        id: `a${i}`,
        name: `a${i}`,
        start_time: Y(1000),
        end_time: Y(2000),
        level: i,
        parent_arc_id: i === 0 ? null : `a${i - 1}`,
      })),
    };
    const given = (id: string, parent: string | null, level: number) => ({
      id,
      name: id,
      description: id,
      start_time: Y(1000),
      end_time: Y(2000),
      level,
      parent_arc_id: parent,
    });
    const document = documentOf({});
    (document.data as unknown as { arcs: unknown[] }).arcs = [
      given('top', null, 0),
      given('a0', 'top', 1),
      ...Array.from({ length: 3000 }, (_, j) => given(`leaf${j}`, 'a199', j % 2 === 0 ? 200 : 5)),
    ];
    const meter: SearchMeter = { spent: 0, gaveUp: 0 };
    const refused = judgeImportPlan(
      planImport({
        document,
        graph,
        mode: 'merge',
        graphId: 'g1',
        settle: (kind, id) => (kind === 'arc' && id === 'a0' ? 'overwrite' : undefined),
      }),
      graph,
      meter
    );
    expect(refused).toHaveLength(3000);
    const fits = refused.filter((error) => /^Arc "leaf\d+" is at level 200,/.test(error.message));
    expect(fits).toHaveLength(1500);
    expect(fits.every((error) => error.settleable === true)).toBe(true);
    // Before, each leaf searched the chain on its own, and the budget ran out after some 160: the rest were
    // marked settleable without trying.
    expect(refused.filter((error) => error.settleable)).toHaveLength(1500);
    // One search for all 3,000: the lineage (3,201 arcs) walked once, and a build charged for each of a0's three
    // choices (the plan's own is not built).
    expect(meter).toEqual({ spent: 3201 + 3 * (200 + 3002 + 1), gaveUp: 0 });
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
