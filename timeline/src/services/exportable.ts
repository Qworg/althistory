/**
 * A graph's data as an export writes it: what an import takes back.
 *
 * Every write now keeps the rules the importer judges by (`entityRules.ts`),
 * but a graph can hold what was written before them, and its backup must still
 * restore. So the export settles, in the document alone, the three things that
 * made one unusable, and counts them in `metadata.adjustments`:
 *
 *   - an event dated outside the arc it is placed in leaves the arc; the arc's
 *     id is kept in its `metadata.unplacedArcId` (`eventsUnplaced`);
 *   - a link with an end in the graph that names no event of it is left out:
 *     it joins nothing (`linksLeftOut`);
 *   - a weight or a confidence that is no number from 0 to 1 is written as the
 *     default the app shows for it, 0.5 and 0.7 (`scoresReset`).
 *
 * The graph is not changed, and `GET /api/temporal/constraints` names each.
 */

import type { ResolvedGraphData } from '../repositories/VersionRepository';
import { arcSpan, isScore, placedEvent, placementProblems, withoutArcs } from './entityRules';

/** How many entities an export settled so that it can be imported; a kind with none is left out. */
export interface ExportAdjustments {
  eventsUnplaced?: number;
  linksLeftOut?: number;
  scoresReset?: number;
}

type Entity = Record<string, unknown>;

/** What a read shows for a link's score when the stored one is no score (`CausalService`). */
const SCORE_DEFAULTS = { weight: 0.5, confidence: 0.7 } as const;

/** `data` (the same object when there is nothing to settle), judging events by all the graph's `arcs`. */
export function exportableData(
  data: ResolvedGraphData,
  graphId: string,
  arcs: ResolvedGraphData['arcs'] = data.arcs
): { data: ResolvedGraphData; adjustments?: ExportAdjustments } {
  const events = new Map<string, Entity>();
  let eventsUnplaced = 0;
  for (const [id, event] of Object.entries(data.events as Record<string, Entity>)) {
    const outside = placementProblems(placedEvent({ ...event, id }), (arcId) => {
      const arc = Object.prototype.hasOwnProperty.call(arcs, arcId) ? (arcs[arcId] as Entity) : undefined;
      return arc && arcSpan({ ...(arc as { name: string }), id: arcId });
    }).flatMap((problem) => (problem.kind === 'outside' ? [problem.arcId] : []));
    if (outside.length === 0) continue;
    eventsUnplaced += 1;
    const metadata = withoutArcs(event.metadata as Entity, (arcId) => outside.includes(arcId));
    events.set(id, { ...event, metadata: { ...metadata, unplacedArcId: outside[0] } });
  }

  const relationships = new Map<string, Entity>();
  const leftOut = new Set<string>();
  let scoresReset = 0;
  const isHere = (rel: Entity, end: 'cause' | 'effect'): boolean => {
    const elsewhere = rel[`${end}GraphId`];
    if (typeof elsewhere === 'string' && elsewhere !== '' && elsewhere !== graphId) return true;
    return Object.prototype.hasOwnProperty.call(data.events, String(rel[`${end}_event_id`]));
  };
  for (const [id, rel] of Object.entries(data.relationships as Record<string, Entity>)) {
    if (!isHere(rel, 'cause') || !isHere(rel, 'effect')) {
      leftOut.add(id);
      continue;
    }
    const reset = (['weight', 'confidence'] as const).filter((field) => !isScore(rel[field]));
    if (reset.length === 0) continue;
    scoresReset += 1;
    relationships.set(id, {
      ...rel,
      ...Object.fromEntries(reset.map((field) => [field, SCORE_DEFAULTS[field]])),
    });
  }

  if (eventsUnplaced === 0 && leftOut.size === 0 && scoresReset === 0) return { data };
  // Each entity keeps its place in the document.
  const settled = <T>(from: Record<string, T>, changed: Map<string, Entity>, gone?: Set<string>): Record<string, T> =>
    Object.fromEntries(
      Object.entries(from).flatMap(([id, entity]) =>
        gone?.has(id) ? [] : [[id, (changed.get(id) as T | undefined) ?? entity]]
      )
    );
  return {
    data: {
      ...data,
      events: settled(data.events, events),
      relationships: settled(data.relationships, relationships, leftOut),
    },
    adjustments: {
      ...(eventsUnplaced > 0 ? { eventsUnplaced } : {}),
      ...(leftOut.size > 0 ? { linksLeftOut: leftOut.size } : {}),
      ...(scoresReset > 0 ? { scoresReset } : {}),
    },
  };
}
