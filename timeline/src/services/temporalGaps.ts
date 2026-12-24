/**
 * The gaps of a range of time (`GET /api/temporal/gaps`): the stretches of it
 * in which nothing happens, or no arc runs.
 */

import { type WorldCalendarSet, compareInstants, msApart } from '@althistory/calendar';
import type { Arc } from '@/models/Arc';
import type { Event, TimeRange } from '@/models/Event';
import { afterEvent } from '@/utils/rangeBound';

/** The event or arc a gap follows or runs up to. */
interface GapEdge {
  id: string;
  /** An event's description, or an arc's name. */
  name: string;
}

export interface TemporalGap {
  start: string;
  end: string;
  durationMs: number;
  /** What ends where the gap starts; null when it starts with the range. */
  previous: GapEdge | null;
  /** What starts where the gap ends; null when it ends with the range. */
  next: GapEdge | null;
}

interface Span extends GapEdge {
  start: Date;
  /** The first moment after it. */
  end: Date;
}

/**
 * What the spans, in order of their start, leave uncovered of a range (whose
 * `end` is the first moment after it), each stretch at least `minMs` long.
 */
function gapsBetween(spans: readonly Span[], range: TimeRange, minMs: number): TemporalGap[] {
  const gaps: TemporalGap[] = [];
  let from = range.start;
  let previous: GapEdge | null = null;
  const close = (to: Date, next: GapEdge | null): void => {
    const durationMs = msApart(from, to);
    if (durationMs > 0 && durationMs >= minMs)
      gaps.push({ start: from.toISOString(), end: to.toISOString(), durationMs, previous, next });
  };
  for (const { id, name, start, end } of spans) {
    close(start, { id, name });
    if (previous === null || compareInstants(end, from) >= 0) {
      if (compareInstants(end, from) > 0) from = end;
      previous = { id, name };
    }
  }
  if (compareInstants(range.end, from) > 0) close(range.end, null);
  return gaps;
}

/**
 * The stretches with no event. One dated to a month or a year is taken to fill
 * it: what is known of its date does not make the rest of the month a gap.
 */
export function eventGaps(
  events: readonly Event[],
  range: TimeRange,
  minMs: number,
  calendar?: WorldCalendarSet
): TemporalGap[] {
  const spans = events.map((event) => ({
    id: event.id,
    name: event.description,
    start: event.timestamp,
    end: afterEvent(event, calendar),
  }));
  return gapsBetween(spans, range, minMs);
}

/** The stretches no arc runs through, whatever its level. */
export function arcGaps(arcs: readonly Arc[], range: TimeRange, minMs: number): TemporalGap[] {
  const spans = arcs.map((arc) => ({ id: arc.id, name: arc.name, start: arc.start_time, end: arc.end_time }));
  return gapsBetween(spans, range, minMs);
}
