/**
 * Finding pressures: stretches of a history whose events use the words of one
 * kind of pressure ({@link detectPressures}).
 *
 * It only reads. A pressure it finds is a suggestion; one a person keeps is
 * stored by `keptPressures.ts`.
 *
 * The window an event is read in follows the graph's own time scale
 * ({@link detectionWindow}): four times the usual gap between two events, so
 * hours count in a crisis of two weeks, decades in a kingdom's history and
 * ages in deep time. The window slides: every event can open one, so two
 * events near each other are always seen together.
 */

import { createHash } from 'crypto';
import { type AxisTime, compareInstants, toAxisTime, toInstant, type WorldCalendarSet } from '@althistory/calendar';
import type { Event } from '@/models/Event';
import { type IInferredPressure, InferredPressure, type PressureType } from '@/models/InferredPressure';
import { formatHistoricalSpan, isFormattedSpan } from '@/utils/historicalDate';

/** How many usual gaps a window holds: about five evenly spread events. */
const GAPS_IN_WINDOW = 4;
/** The least a window may be, as a share of the time the middle 80% of the events take. */
const LEAST_SHARE = 60n;
/** The window where there are too few events to have a scale of their own, in the graph's days. */
const DAYS_WITHOUT_SCALE = 30;
/** The least a pressure needs: two events, and this score. */
const MIN_EVENTS = 2;
const MIN_CONFIDENCE = 0.3;

const TYPES: readonly PressureType[] = ['economic', 'social', 'political', 'environmental'];

const compare = (a: AxisTime, b: AxisTime): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * How long a window the events call for, in ms. `times` in order.
 *
 * The usual gap is the median one between two moments, so a few far-off
 * events (a creation, a forecast) do not stretch it. Where events crowd
 * together in short bursts of a long history it would be hours, and every
 * burst its own pressure; a sixtieth of the time most events take is the
 * least a window is then.
 */
export function detectionWindow(times: readonly AxisTime[], dayMs: number): AxisTime {
  const gaps: AxisTime[] = [];
  for (let i = 1; i < times.length; i++) if (times[i]! > times[i - 1]!) gaps.push(times[i]! - times[i - 1]!);
  if (gaps.length < 2) return BigInt(Math.round(DAYS_WITHOUT_SCALE * dayMs));
  gaps.sort(compare);
  const usual = gaps[Math.floor(gaps.length / 2)]!;
  const edge = Math.floor(times.length / 10);
  const most = times[times.length - 1 - edge]! - times[edge]!;
  const window = usual * BigInt(GAPS_IN_WINDOW);
  return window > most / LEAST_SHARE ? window : most / LEAST_SHARE;
}

/**
 * How strongly the words point one way, 0 to 0.9: the share of the window's
 * events that use them and how many do. Not a probability that it is so.
 */
function confidenceOf(relevant: number, all: number): number {
  return Math.min(0.9, 0.3 + (relevant / all) * 0.4 + 0.05 * Math.min(4, relevant - 1));
}

/**
 * The id of a pressure of this kind resting on these events: the same each
 * time it is found, so that a client can name it, keep it and know it again.
 */
export function pressureId(type: PressureType, evidenceEventIds: readonly string[]): string {
  const hash = createHash('sha256').update(JSON.stringify([type, [...evidenceEventIds].sort()]));
  return `pressure_${hash.digest('hex').slice(0, 24)}`;
}

/** Where in `times`, in order, the first after `moment` is. */
function firstAfter(times: readonly AxisTime[], moment: AxisTime): number {
  let [low, high] = [0, times.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (times[middle]! > moment) high = middle;
    else low = middle + 1;
  }
  return low;
}

interface Window {
  from: number;
  /** One past the last event. */
  to: number;
  confidence: number;
}

/**
 * The pressures of a set of events, the surest first. A generator, so that a
 * caller can let other work run: it yields after every small piece.
 */
export function* pressuresIn(
  events: readonly Event[],
  mentions: (event: Event, type: PressureType) => boolean,
  calendar?: WorldCalendarSet
): Generator<void, InferredPressure[]> {
  // An event whose date cannot be read has no place in time.
  const placed = events
    .flatMap((event) => {
      const time = toAxisTime(event.timestamp);
      return time === null ? [] : [{ event, time }];
    })
    .sort((a, b) => compare(a.time, b.time));
  yield;
  const times = placed.map(({ time }) => time);
  const window = detectionWindow(times, calendar ? calendar.dayLength * 1000 : 86_400_000);

  const found: InferredPressure[] = [];
  for (const type of TYPES) {
    /** Where in `placed` the events that use the type's words are. */
    const relevant: number[] = [];
    for (let i = 0; i < placed.length; i++) {
      if (mentions(placed[i]!.event, type)) relevant.push(i);
      if (i % 100 === 99) yield;
    }
    // How many events of any kind a window holds that has these of the kind in its middle.
    const around = (from: number, to: number): number => {
      const [start, end] = [times[relevant[from]!]!, times[relevant[to - 1]!]!];
      const room = (window - (end - start)) / 2n;
      return firstAfter(times, end + room) - firstAfter(times, start - room - 1n);
    };

    // The surest window, then the surest in what is left on either side of it:
    // an event is evidence for one pressure of a kind, not for every window it is in.
    const stretches: Array<[number, number]> = [[0, relevant.length]];
    for (let stretch = stretches.pop(); stretch; stretch = stretches.pop()) {
      const [low, high] = stretch;
      let best: Window | undefined;
      for (let from = low, to = low; from < high; from++) {
        if (to < from) to = from;
        while (to < high && times[relevant[to]!]! - times[relevant[from]!]! <= window) to++;
        if (to - from < MIN_EVENTS) continue;
        const confidence = confidenceOf(to - from, around(from, to));
        if (
          !best ||
          confidence > best.confidence ||
          (confidence === best.confidence && to - from > best.to - best.from)
        )
          best = { from, to, confidence };
      }
      yield;
      if (!best || best.confidence < MIN_CONFIDENCE) continue;
      const evidence = relevant.slice(best.from, best.to).map((index) => placed[index]!.event);
      found.push(pressureOn(type, best.confidence, evidence, calendar));
      stretches.push([best.to, high], [low, best.from]);
    }
  }
  return found.sort(surestFirst);
}

/** The surest first; of two as sure, the one resting on more events, then the earlier. */
export function surestFirst(a: IInferredPressure, b: IInferredPressure): number {
  if (a.confidence_score !== b.confidence_score) return b.confidence_score - a.confidence_score;
  if (a.evidence_event_ids.length !== b.evidence_event_ids.length)
    return b.evidence_event_ids.length - a.evidence_event_ids.length;
  const [x, y] = [toAxisTime(a.time_range?.start ?? ''), toAxisTime(b.time_range?.start ?? '')];
  if (x !== null && y !== null && x !== y) return compare(x, y);
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** What a pressure's evidence events say of it: how each reads, and the time they span. `events` in any order. */
export function restingOn(events: readonly Event[]): Pick<InferredPressure, 'evidence' | 'time_range'> {
  const dated = events.flatMap((event) => {
    const time = toAxisTime(event.timestamp);
    return time === null ? [] : [{ event, time }];
  });
  dated.sort((a, b) => compare(a.time, b.time));
  const [first, last] = [dated[0]?.event, dated[dated.length - 1]?.event];
  return {
    evidence: dated.map(({ event }) => `Event: ${event.description} (${event.timestamp.toISOString()})`),
    ...(first && last
      ? { time_range: { start: first.timestamp.toISOString(), end: last.timestamp.toISOString() } }
      : {}),
  };
}

/** An event as far as a description needs it: a stored one has its date as text. */
export interface Dated {
  timestamp: Date | string;
}

/** What the detection says of a pressure it finds in these events (in time order). */
function clusterText(type: PressureType, events: readonly Dated[], calendar: WorldCalendarSet | undefined): string {
  const name = type.charAt(0).toUpperCase() + type.slice(1);
  const span = formatHistoricalSpan(events[0]!.timestamp, events[events.length - 1]!.timestamp, calendar);
  return `${name} pressure detected in cluster ${span}`;
}

/** Whether a text is the detection's sentence ({@link currentDescription}) and nothing more: what a person added stays. */
export function isOwnSentence(text: string, calendar: WorldCalendarSet | undefined): boolean {
  if (/^(?:Economic|Social|Political|Environmental) pressure: none of the events it was found in is left$/.test(text)) {
    return true;
  }
  const span = /^(?:Economic|Social|Political|Environmental) pressure detected in cluster (.*)$/.exec(text)?.[1];
  return span !== undefined && isFormattedSpan(span, calendar);
}

/**
 * A kept pressure's description, for the events it still rests on. The
 * detection's words name the time its events span, so they are said again of
 * what is left; a person's own words stay. `writtenIn` are the calendars the
 * description was written with, when the graph has had others since.
 */
export function currentDescription(
  description: string,
  type: PressureType,
  events: readonly Dated[],
  calendar: WorldCalendarSet | undefined,
  writtenIn: WorldCalendarSet | undefined = calendar
): string {
  if (!isOwnSentence(description, calendar) && !isOwnSentence(description, writtenIn)) return description;
  if (events.length === 0) {
    return `${type.charAt(0).toUpperCase()}${type.slice(1)} pressure: none of the events it was found in is left`;
  }
  const inOrder = [...events].sort((a, b) => compareInstants(toInstant(a.timestamp), toInstant(b.timestamp)));
  return clusterText(type, inOrder, calendar);
}

function pressureOn(
  type: PressureType,
  confidence: number,
  events: Event[],
  calendar: WorldCalendarSet | undefined
): InferredPressure {
  const ids = events.map((event) => event.id);
  return new InferredPressure({
    id: pressureId(type, ids),
    description: clusterText(type, events, calendar),
    confidence_score: confidence,
    pressure_type: type,
    evidence_event_ids: ids,
    ...restingOn(events),
  });
}

/** How long the detection may hold the process before it lets other work run, in ms. */
const TURN_MS = 12;

/** {@link pressuresIn}, letting the process answer other requests as it goes. */
export async function runInTurns<T>(work: Generator<void, T>): Promise<T> {
  let turn = performance.now();
  for (;;) {
    const step = work.next();
    if (step.done) return step.value;
    if (performance.now() - turn > TURN_MS) {
      await new Promise((resolve) => setImmediate(resolve));
      turn = performance.now();
    }
  }
}
