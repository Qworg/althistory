/**
 * What a merge's result would break of the rules an import checks, that the
 * target does not break already.
 *
 * An export is always written so that it imports, by changing or leaving out
 * what breaks a rule (`exportable.ts`). So a merge is judged by those findings,
 * not by its export: one that would break a rule is refused, and what the
 * target broke before it is only said, as it is for a write of one record.
 */

import { toInstant } from '@althistory/calendar';
import { arcSpan, distanceOutside } from './entityRules';
import type { GraphProblem } from './exportable';

type Span = { start_time?: string; end_time?: string } | undefined;

/** A loop of arcs, the same wherever it is entered. */
function loopFrom(ids: readonly string[]): string[] {
  const first = ids.reduce((least, id, at) => (id < ids[least] ? at : least), 0);
  return [...ids.slice(first), ...ids.slice(0, first)];
}

/** The problem, however the records it is about are named or worded now. */
function keyOf({ rule, entityType, entityId, message, details }: GraphProblem): string {
  switch (rule) {
    // The parents of every arc in the loop, whichever of them the finding names.
    case 'arc_parent_cycle':
      return JSON.stringify([rule, loopFrom((details?.loop as string[] | undefined) ?? [entityId])]);
    case 'event_within_arc':
      return JSON.stringify([rule, entityId, details?.arcId]);
    case 'arc_within_parent':
      return JSON.stringify([rule, entityId, details?.parentArcId]);
    default:
      return JSON.stringify([rule, entityType, entityId, details ?? message]);
  }
}

/** How far each moment the finding is about lies outside the arc it should be in. */
function distances({ rule, details }: GraphProblem): bigint[] {
  const outside = (moments: Array<string | undefined>, span: Span): bigint[] =>
    moments.map((moment) =>
      distanceOutside(moment === undefined ? undefined : toInstant(moment), arcSpan({ id: '', name: '', ...span }))
    );
  if (rule === 'event_within_arc') return outside([details?.timestamp as string], details?.span as Span);
  if (rule === 'arc_within_parent') {
    const span = details?.span as Span;
    return outside([span?.start_time, span?.end_time], details?.parentSpan as Span);
  }
  return [];
}

/**
 * The problems of the merged graph (`now`) that the target (`before`) does not
 * have, or has less of: a record further outside its arc than it was. `kept`
 * counts the others.
 */
export function problemsMade(
  now: readonly GraphProblem[],
  before: readonly GraphProblem[]
): { made: GraphProblem[]; kept: number } {
  const had = new Map(before.map((problem) => [keyOf(problem), problem]));
  const made = now.filter((problem) => {
    const was = had.get(keyOf(problem));
    if (!was) return true;
    const far = distances(was);
    return distances(problem).some((distance, at) => distance > far[at]);
  });
  return { made, kept: now.length - made.length };
}
