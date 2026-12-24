/**
 * What a merge's result would break of the rules an import checks, that the
 * target does not break already.
 *
 * An export is always written so that it imports, by changing or leaving out
 * what breaks a rule (`exportable.ts`). So a merge is judged by those findings,
 * not by its export: one that would break a rule is refused, and what the
 * target broke before it is only said, as it is for a write of one record.
 */

import { toAxisTime, toInstant } from '@althistory/calendar';
import { arcSpan, distanceOutside } from './entityRules';
import type { GraphProblem } from './exportable';

type Span = { start_time?: string; end_time?: string } | undefined;

/** A loop of arcs, the same wherever it is entered. */
function loopFrom(ids: readonly string[]): string[] {
  const first = ids.reduce((least, id, at) => (id < ids[least] ? at : least), 0);
  return [...ids.slice(first), ...ids.slice(0, first)];
}

/**
 * What is wrong, however the records it is about are named, worded or numbered
 * now: a key for each thing the finding names, so that one of them put right
 * is not a new finding about the rest.
 */
function keysOf({ rule, entityType, entityId, message, details }: GraphProblem): string[] {
  const each = (values: unknown): string[] =>
    (Array.isArray(values) ? values : [null]).map((value) =>
      JSON.stringify([rule, entityType, entityId, details?.field, value])
    );
  switch (rule) {
    // The parents of every arc in the loop, whichever of them the finding names.
    case 'arc_parent_cycle':
      return [JSON.stringify([rule, loopFrom((details?.loop as string[] | undefined) ?? [entityId])])];
    case 'event_within_arc':
      return [JSON.stringify([rule, entityId, details?.arcId])];
    case 'arc_within_parent':
    case 'arc_level':
      return [JSON.stringify([rule, entityId, details?.parentArcId])];
    case 'arc_order':
    case 'causal_order':
      return [JSON.stringify([rule, entityId])];
    // Whichever link closes the loop now, it was in one before.
    case 'causal_cycle':
      return [JSON.stringify([rule, details?.causeEventId, details?.effectEventId])];
    case 'event_fields':
    case 'arc_fields':
      return each(details?.fields);
    case 'pressure_reference':
      return each(details?.missing);
    default:
      return [JSON.stringify([rule, entityType, entityId, details ?? message])];
  }
}

/** How long the first of two moments, as stored, follows the second. */
export function gapOf(first: unknown, second: unknown): bigint {
  const [from, to] = [second, first].map((moment) => toAxisTime(toInstant(moment as string)));
  return from === null || to === null ? 0n : to - from;
}

/** How far each moment the finding is about lies from where it should be: outside its arc, or past what it should precede. */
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
  if (rule === 'causal_order') return [gapOf(details?.causeTimestamp, details?.effectTimestamp)];
  if (rule === 'arc_order') return [gapOf(details?.start_time, details?.end_time)];
  return [];
}

/**
 * The problems of the merged graph (`now`) that the target (`before`) does not
 * have, or has less of: a record further outside its arc than it was, a cause
 * longer after its effect. `kept` counts the others.
 *
 * `before` is every fault of the target (`everyFault` of the settling), so
 * that one put right does not make a finding of the one it hid.
 */
export function problemsMade(
  now: readonly GraphProblem[],
  before: readonly GraphProblem[]
): { made: GraphProblem[]; kept: number } {
  const had = new Map(before.flatMap((problem) => keysOf(problem).map((key) => [key, problem])));
  const said = new Set<string>();
  const made = now.filter((problem) => {
    const keys = keysOf(problem);
    const was = keys.map((key) => had.get(key));
    if (was[0] && !was.includes(undefined)) {
      const far = distances(was[0]);
      if (!distances(problem).some((distance, at) => distance > far[at])) return false;
    }
    // Once, though it is found both as an export finds it and among the hidden ones.
    if (keys.every((key) => said.has(key))) return false;
    keys.forEach((key) => said.add(key));
    return true;
  });
  return { made, kept: now.length - made.length };
}
