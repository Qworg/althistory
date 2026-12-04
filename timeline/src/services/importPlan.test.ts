import { describe, it, expect } from 'vitest';
import type { AlthistoryExport } from './ExportService';
import { type ImportGraphState, type SettledConflict, emptyGraphState, judgeImportPlan, planImport } from './importPlan';

const Y = (year: number): string => `${year}-01-01T00:00:00.000Z`;

function documentOf(events: Record<string, number>, links: Array<{ id: string; cause: string; effect: string; causeGraphId?: string; effectGraphId?: string }> = []): AlthistoryExport {
  return {
    version: '1.0',
    metadata: { graphId: 'doc', graphName: 'doc', exportedAt: Y(2020), sourceVersion: '1.0.0', graphVersion: 0, checksum: '' },
    data: {
      events: Object.entries(events).map(([id, year]) => ({ id, description: id, actor: 'A', target: 'B', timestamp: Y(year) })),
      arcs: [],
      causalRelationships: links.map(({ id, cause, effect, ...ends }) => ({ id, cause_event_id: cause, effect_event_id: effect, weight: 0.5, confidence: 0.5, evidence: 'x', relationship_type: 'direct', ...ends })),
      inferredPressures: [],
    },
  } as unknown as AlthistoryExport;
}

function graphOf(events: Record<string, number>, links: Array<{ id: string; cause: string; effect: string; causeGraphId?: string }> = []): ImportGraphState {
  return {
    ...emptyGraphState(),
    events: Object.entries(events).map(([id, year]) => ({ id, timestamp: Y(year) })),
    relationships: links.map(({ id, cause, effect, ...ends }) => ({ id, cause_event_id: cause, effect_event_id: effect, ...ends })),
  };
}

/** Every entity the graph holds settled the same way: a strategy. */
const every = (graph: ImportGraphState, strategy: SettledConflict) => (kind: string, id: string): SettledConflict | undefined =>
  (kind === 'event' ? graph.events : kind === 'relationship' ? graph.relationships : []).some((entity) => entity.id === id) ? strategy : undefined;

describe('planImport and judgeImportPlan', () => {
  it('sends a link to a renamed end to its copy, dropping an id that names the target graph, and judges it at the copy’s date', () => {
    const graph = graphOf({ E: 2000 });
    const plan = planImport({ document: documentOf({ E: 1900, N: 1950 }, [{ id: 'n1', cause: 'E', effect: 'N', causeGraphId: 'g1' }]), graph, mode: 'merge', graphId: 'g1', settle: every(graph, 'rename') });
    const [link] = plan.links;
    expect(plan.events.map((event) => [event.originalId, event.action])).toEqual([['E', 'rename'], ['N', 'new']]);
    expect(link!.cause).toBe(plan.finalId('event', 'E'));
    expect(link!.cause).not.toBe('E');
    expect(link!.data.causeGraphId).toBeUndefined();
    expect(judgeImportPlan(plan, graph)).toEqual([]);
    // Kept, E stays at 2000, after N.
    const kept = planImport({ document: documentOf({ E: 1900, N: 1950 }, [{ id: 'n1', cause: 'E', effect: 'N', causeGraphId: 'g1' }]), graph, mode: 'merge', graphId: 'g1', settle: every(graph, 'skip') });
    expect(judgeImportPlan(kept, graph)).toEqual([
      { path: '$.data.causalRelationships[0]', message: 'Causal paradox: cause event (E) occurs after effect event (N)', code: 'CAUSAL_PARADOX' },
    ]);
  });

  it('judges the graph’s own links an overwrite re-dates, but not one the document writes over under its id', () => {
    const graph = graphOf({ A: 1700, B: 1710, C: 1650 }, [{ id: 'l1', cause: 'A', effect: 'B' }]);
    const redated = planImport({ document: documentOf({ A: 1800 }), graph, mode: 'merge', graphId: 'g1', settle: every(graph, 'overwrite') });
    expect(judgeImportPlan(redated, graph)).toEqual([{ path: '$.data.events[0].timestamp', message: 'Causal paradox: cause event (A) occurs after effect event (B)', code: 'CAUSAL_PARADOX' }]);
    const replaced = planImport({ document: documentOf({ A: 1800 }, [{ id: 'l1', cause: 'C', effect: 'A' }]), graph, mode: 'merge', graphId: 'g1', settle: every(graph, 'overwrite') });
    expect(replaced.links[0]).toMatchObject({ action: 'overwrite', cause: 'C', effect: 'A' });
    expect(judgeImportPlan(replaced, graph)).toEqual([]);
  });

  it('does not judge an end in another graph against this graph’s event of the same id', () => {
    const graph = graphOf({ E: 2000, N: 1950 });
    const plan = planImport({ document: documentOf({}, [{ id: 'x1', cause: 'E', effect: 'N', causeGraphId: 'elsewhere' }]), graph, mode: 'merge', graphId: 'g1', settle: () => undefined });
    expect(plan.links[0]).toMatchObject({ cause: 'E', data: { causeGraphId: 'elsewhere' } });
    expect(judgeImportPlan(plan, graph)).toEqual([]);
  });

  it('in replace, ends with the document’s events only, and deletes what it does not name', () => {
    const graph = graphOf({ A: 1700, B: 1710, Z: 1500 }, [{ id: 'l1', cause: 'A', effect: 'B' }]);
    const plan = planImport({ document: documentOf({ A: 1800, B: 1710 }), graph, mode: 'replace', graphId: 'g1', settle: () => undefined });
    expect(plan.events.map((event) => event.action)).toEqual(['overwrite', 'overwrite']);
    expect(plan.deletes).toEqual({ events: ['Z'], arcs: [], relationships: ['l1'], pressures: [] });
    expect(judgeImportPlan(plan, graph)).toEqual([]);
  });
});
