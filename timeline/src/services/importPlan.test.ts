import { describe, it, expect } from 'vitest';
import { type WorldCalendarSet, formatInWorld, toAxisTime } from '@althistory/calendar';
import type { AlthistoryExport } from './ExportService';
import {
  type ImportGraphState,
  type SettledConflict,
  emptyGraphState,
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
      // The same event in the graph's arc K, which the document gives too: overwriting K could settle it.
      const held = planImport({
        document: withArcs(documentOf({ E: 1500 }), [{ id: 'K', from: 1000, to: 1100 }], { E: 'K' }),
        graph,
        mode: 'merge',
        graphId: 'g1',
        settle: (kind) => (kind === 'arc' ? 'skip' : undefined),
      });
      expect(judgeImportPlan(held, graph)).toEqual([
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
