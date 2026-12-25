/**
 * A stored graph read whole, for the checks that judge it as it stands
 * (`GET /api/temporal/constraints`, `GET /api/validate/graph`).
 */

import { toAxisTime } from '@althistory/calendar';
import type { GraphScopedRepositories } from '@/container';
import type { ResolvedGraphData } from '@/repositories/VersionRepository';
import { placedEvent, placementMessage, placementProblems } from '@/services/entityRules';
import type { GraphProblem } from '@/services/exportable';

export const EMPTY_GRAPH: ResolvedGraphData = { events: {}, arcs: {}, relationships: {}, pressures: {} };

/** What the live store holds, in the form a version holds it. */
export async function liveGraph({
  eventRepository,
  arcRepository,
  causalService,
}: Pick<GraphScopedRepositories, 'eventRepository' | 'arcRepository' | 'causalService'>): Promise<ResolvedGraphData> {
  const [events, arcs, links] = await Promise.all([
    eventRepository.findAll(),
    arcRepository.findAll(),
    causalService.getAllRelationships(),
  ]);
  const iso = (moment: Date): string | null => (toAxisTime(moment) === null ? null : moment.toISOString());
  const byId = <T extends { id: string }>(list: T[], record: (item: T) => Record<string, unknown>) =>
    Object.fromEntries(list.map((item) => [item.id, record(item)]));
  return {
    events: byId(events, ({ id, description, actor, target, timestamp, metadata }) => ({
      id,
      description,
      actor,
      target,
      timestamp: iso(timestamp),
      metadata,
    })),
    arcs: byId(arcs, ({ id, name, start_time, end_time, level, metadata }) => ({
      id,
      name,
      start_time: iso(start_time),
      end_time: iso(end_time),
      level,
      metadata,
    })),
    relationships: byId(links, (link) => ({ ...link })),
    pressures: {},
  };
}

/** Findings of two readings of one graph, each finding once. */
export function eachOnce<T extends { rule: string; entityId: string; details?: Record<string, unknown> }>(
  first: T[],
  second: T[]
): T[] {
  const keyOf = ({ rule, entityId, details }: T): string =>
    JSON.stringify([rule, entityId, details?.arcId ?? details?.field ?? details?.eventId]);
  const known = new Set(first.map(keyOf));
  return [...first, ...second.filter((finding) => !known.has(keyOf(finding)))];
}

/**
 * The events placed in an arc the graph does not hold. An import takes such an
 * event without the arc, so it is a warning and not a violation.
 */
export function missingArcWarnings(
  data: ResolvedGraphData
): Array<Omit<GraphProblem, 'rule'> & { rule: 'event_arc_missing' }> {
  return Object.entries(data.events).flatMap(([id, event]) =>
    placementProblems(placedEvent({ ...event, id }), (arcId) =>
      Object.prototype.hasOwnProperty.call(data.arcs, arcId) ? { id: arcId, name: arcId } : undefined
    ).map((problem) => ({
      rule: 'event_arc_missing' as const,
      entityType: 'event' as const,
      entityId: id,
      message: placementMessage(problem, String),
      details: { arcId: problem.arcId },
    }))
  );
}
