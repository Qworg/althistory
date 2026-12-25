/**
 * What a person would want to know is wrong, thin or unfinished in a stored
 * graph (`GET /api/validate/graph`).
 *
 * It finds; it does not judge how a history ought to be. What it says must be
 * true of a graph of three events and of ten thousand, of a year and of a
 * hundred million, so nothing here is a number of days: a gap is long beside
 * the graph's own gaps, never beside "90 days".
 *
 *   - `problem`: a rule the importer applies is broken (`settleGraph`, the
 *     same findings as `GET /api/temporal/constraints`), or causes lead round
 *     to themselves.
 *   - `thin`: nothing is wrong, but something is missing.
 *   - `idea`: a suggestion.
 */

import {
  type WorldCalendarSet,
  addInstantMs,
  calendarIn,
  compareInstants,
  dateAt,
  dateCalendarOf,
  datePrecisionOf,
  instantOfAxisTime,
  msApart,
  toAxisTime,
  toInstant,
  worldPeriod,
} from '@althistory/calendar';
import type { ResolvedGraphData } from '@/repositories/VersionRepository';
import { arcsOf } from '@/services/entityRules';
import { type GraphProblem, type GraphRule, settleGraphInSteps } from '@/services/exportable';
import { stronglyConnected, successors } from '@/services/importPlan';
import { eachOnce, missingArcWarnings } from '@/services/storedGraph';
import { afterEvent } from '@/utils/rangeBound';
import { currentSignal, detachedFromRequest, raceAbort } from '@/utils/requestBudget';

export type FindingLevel = 'problem' | 'thin' | 'idea';

export type FindingKind =
  | Exclude<GraphRule, 'causal_cycle'>
  | 'event_arc_missing'
  | 'causal_loop'
  | 'long_gap'
  | 'no_links'
  | 'event_unlinked'
  | 'no_arcs'
  | 'event_without_arc'
  | 'arc_empty'
  | 'arc_uneven'
  | 'arc_same_span'
  | 'new_arc';

/** An event or arc a finding is about, with what a client needs to name it. */
export interface FindingRef {
  type: 'event' | 'arc';
  id: string;
  /** An event's description or an arc's name; left out when the graph does not hold it. */
  name?: string;
  timestamp?: string;
  /** How much of the date is known, as the event's own metadata records it. */
  metadata?: { datePrecision?: unknown; dateCalendar?: unknown };
  start_time?: string;
  end_time?: string;
  /** Not among the events and arcs the graph shows: there is nothing to open. */
  missing?: true;
}

export interface FindingItem {
  /** What was found, in one sentence, for a client that has no words of its own. */
  message: string;
  entities: FindingRef[];
  /** The stretch of time it is about. */
  start?: string;
  end?: string;
  /** How many events it is about, when `entities` names only some of them. */
  count?: number;
  details?: Record<string, unknown>;
}

export interface Finding {
  kind: FindingKind;
  level: FindingLevel;
  /** How many there are; `items` holds the first {@link MAX_ITEMS}. */
  total: number;
  items: FindingItem[];
}

/** A check there was too little to make: that it found nothing says nothing. */
export interface NotJudged {
  kind: 'long_gap' | 'arc_uneven';
  message: string;
  /** How many arcs, for `arc_uneven`. */
  count?: number;
}

export interface HistoryCheck {
  checked: { events: number; arcs: number; relationships: number };
  /** How many findings there are at each level, those `items` leaves out included. */
  totals: Record<FindingLevel, number>;
  findings: Finding[];
  notJudged: NotJudged[];
}

/** How many of one kind are listed. */
export const MAX_ITEMS = 50;
/** How many events one item names. */
const MAX_NAMED = 12;
/** A gap is long when it is this many times the graph's median interval between dates... */
const LONG_GAP_TIMES = 5;
/** ...and at least this part of the whole span. */
const LONG_GAP_PART = 0.05;
/** Fewer events than this have no usual interval to be longer than, and no even spread to depart from. */
export const MIN_TO_JUDGE = 6;
/** An arc is uneven when one stretch without an event is this part of it... */
const UNEVEN_PART = 0.5;
/** ...and so long that no more than this part of arcs would have one if their events fell by chance. */
const UNEVEN_CHANCE = 0.01;
const DAY_MS = 86_400_000n;
/** Fewer events than this need no arc to be read. */
const MIN_ARC_WORTHY = 3;
/** More suggested arcs than this are no help: events further apart are then taken together. */
const MAX_NEW_ARCS = 12;

interface LiveEvent {
  id: string;
  description: string;
  timestamp: Date;
  metadata?: Record<string, unknown>;
  arcs: string[];
}

interface LiveArc {
  id: string;
  name: string;
  start: Date;
  end: Date;
  parent: string | null;
}

export interface HistoryCheckInput {
  graphId: string;
  /** The graph as its newest version holds it. */
  head: ResolvedGraphData;
  /** The graph as the live store holds it, which is what the app shows. */
  live: ResolvedGraphData;
  calendar?: WorldCalendarSet;
  missingGraphs?: ReadonlySet<string>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined;
const own = <T>(record: Record<string, T>, id: string): T | undefined =>
  Object.prototype.hasOwnProperty.call(record, id) ? record[id] : undefined;
const quoted = (ref: FindingRef): string => (ref.name === undefined ? `"${ref.id}"` : `"${ref.name}"`);

/**
 * How much of an arc one stretch without an event may take before it is more
 * than chance. Of `n` events, with two at the ends (as in an arc drawn round
 * them), the others cut it into `n - 1` stretches; the chance that one of these
 * takes more than `x` of it is at most `(n - 1) * (1 - x) ** (n - 2)`.
 */
function unevenPart(events: number): number {
  const stretches = events - 1;
  return Math.max(UNEVEN_PART, 1 - (UNEVEN_CHANCE / stretches) ** (1 / (stretches - 1)));
}

/** A stretch without an event. `previous` and `next` are what it lies between, where it does. */
interface Gap {
  start: Date;
  end: Date;
  ms: number;
  previous?: LiveEvent;
  next?: LiveEvent;
}

class Checker {
  private readonly events: LiveEvent[] = [];
  private readonly arcs = new Map<string, LiveArc>();
  private readonly byKind = new Map<FindingKind, Finding>();
  private readonly notJudged: NotJudged[] = [];
  /** See `after`. */
  private readonly ends = new Map<LiveEvent, Date>();
  /** Links whose two ends are events of this graph. */
  private readonly links: Array<{ cause: string; effect: string }> = [];
  /** Every event of this graph a link names, another graph's at its other end or not. */
  private readonly linked = new Set<string>();

  constructor(private readonly input: HistoryCheckInput) {
    const { live, graphId } = input;
    for (const [id, event] of Object.entries(live.events)) {
      const timestamp = toInstant(event.timestamp as string);
      if (toAxisTime(timestamp) === null) continue;
      const metadata = isObject(event.metadata) ? event.metadata : undefined;
      this.events.push({ id, description: text(event.description) ?? id, timestamp, metadata, arcs: arcsOf(metadata) });
    }
    this.events.sort((a, b) => compareInstants(a.timestamp, b.timestamp));
    for (const [id, arc] of Object.entries(live.arcs)) {
      const [start, end] = [toInstant(arc.start_time as string), toInstant(arc.end_time as string)];
      if (toAxisTime(start) === null || toAxisTime(end) === null) continue;
      const parent = text(isObject(arc.metadata) ? arc.metadata.parentArcId : undefined) ?? null;
      this.arcs.set(id, { id, name: text(arc.name) ?? id, start, end, parent: arc.level === 0 ? null : parent });
    }
    for (const link of Object.values(live.relationships)) {
      const elsewhere = (graph: unknown): boolean => text(graph) !== undefined && graph !== graphId;
      const [causeAway, effectAway] = [elsewhere(link.causeGraphId), elsewhere(link.effectGraphId)];
      const [cause, effect] = [String(link.cause_event_id), String(link.effect_event_id)];
      if (!causeAway) this.linked.add(cause);
      if (!effectAway) this.linked.add(effect);
      if (!causeAway && !effectAway) this.links.push({ cause, effect });
    }
  }

  /** The whole check, with a pause wherever another request may go first. */
  *run(): Generator<undefined, HistoryCheck> {
    yield* this.rules();
    yield;
    this.loops();
    yield;
    this.gaps();
    this.unlinked();
    yield;
    this.placement();
    yield;
    this.arcContents();
    this.sameSpans();
    const findings = [...this.byKind.values()];
    const order: FindingLevel[] = ['problem', 'thin', 'idea'];
    findings.sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level));
    const totals: Record<FindingLevel, number> = { problem: 0, thin: 0, idea: 0 };
    for (const { level, total } of findings) totals[level] += total;
    const { live } = this.input;
    return {
      checked: {
        events: Object.keys(live.events).length,
        arcs: Object.keys(live.arcs).length,
        relationships: Object.keys(live.relationships).length,
      },
      totals,
      findings,
      notJudged: this.notJudged,
    };
  }

  private add(level: FindingLevel, kind: FindingKind, item: () => FindingItem): void {
    let finding = this.byKind.get(kind);
    if (!finding) this.byKind.set(kind, (finding = { kind, level, total: 0, items: [] }));
    finding.total++;
    if (finding.items.length < MAX_ITEMS) finding.items.push(item());
  }

  /** An event or arc by its id, from what the app shows, else from the newest version. */
  private ref(type: 'event' | 'arc', id: string): FindingRef {
    const kind = type === 'event' ? 'events' : 'arcs';
    const { live, head } = this.input;
    const shown = own(live[kind], id);
    const record = shown ?? own(head[kind], id);
    if (!record) return { type, id, missing: true };
    const gone = shown ? {} : { missing: true as const };
    if (type === 'arc') {
      const [start_time, end_time] = [text(record.start_time), text(record.end_time)];
      return { type, id, name: text(record.name), start_time, end_time, ...gone };
    }
    const metadata = isObject(record.metadata) ? record.metadata : {};
    const { datePrecision, dateCalendar } = metadata;
    return {
      type,
      id,
      name: text(record.description),
      timestamp: text(record.timestamp),
      ...(datePrecision === undefined ? {} : { metadata: { datePrecision, dateCalendar } }),
      ...gone,
    };
  }

  private refs(events: readonly LiveEvent[]): FindingRef[] {
    return events.slice(0, MAX_NAMED).map(({ id }) => this.ref('event', id));
  }

  // --- what is wrong --------------------------------------------------------

  private *rules(): Generator<undefined, void> {
    const { head, live, graphId, calendar, missingGraphs } = this.input;
    // `everyFault`: a record's first fault does not hide its others.
    const options = { graphId, calendar, everyFault: true };
    const inHead = (yield* settleGraphInSteps(head, { ...options, missingGraphs })).problems;
    yield;
    const inLive = (yield* settleGraphInSteps(live, options)).problems;
    yield;
    const problems: Array<Omit<GraphProblem, 'rule'> & { rule: GraphRule | 'event_arc_missing' }> = [
      ...eachOnce(saidOnce(inHead, head), saidOnce(inLive, live)),
      ...eachOnce(missingArcWarnings(head), missingArcWarnings(live)),
    ];
    for (const { rule, entityType, entityId, message, details } of problems) {
      // Said once for the whole loop: see `loops`.
      if (rule === 'causal_cycle') continue;
      this.add('problem', rule, () => ({ message, entities: this.about(entityType, entityId, details), details }));
    }
  }

  /** The events and arcs a rule's problem is about, the record itself first. */
  private about(type: GraphProblem['entityType'], id: string, details: Record<string, unknown> = {}): FindingRef[] {
    if (type === 'arc') {
      const parent = text(details.parentArcId);
      return [this.ref('arc', id), ...(parent === undefined ? [] : [this.ref('arc', parent)])];
    }
    if (type === 'event') {
      const arc = text(details.arcId);
      return [this.ref('event', id), ...(arc === undefined ? [] : [this.ref('arc', arc)])];
    }
    if (type === 'pressure') return [];
    const link = own(this.input.live.relationships, id) ?? own(this.input.head.relationships, id);
    if (!link) return [];
    // An end in another graph is no event of this one: it is not named here.
    return (['cause', 'effect'] as const).flatMap((end) => {
      const graph = text(link[`${end}GraphId`]);
      const eventId = text(link[`${end}_event_id`]);
      return eventId === undefined || (graph !== undefined && graph !== this.input.graphId)
        ? []
        : [this.ref('event', eventId)];
    });
  }

  /** One finding for each group of events whose causes lead round to themselves, with one way round. */
  private loops(): void {
    const next = successors(this.links.map(({ cause, effect }) => ({ from: cause, to: effect })));
    const component = stronglyConnected(next);
    const members = new Map<number, string[]>();
    for (const [id, number] of component) {
      const list = members.get(number);
      if (list) list.push(id);
      else members.set(number, [id]);
    }
    const when = new Map(this.events.map(({ id }, index) => [id, index]));
    for (const [number, ids] of members) {
      if (ids.length < 2) continue;
      // From the earliest of them, as a person would tell it.
      const first = ids.reduce((a, b) => ((when.get(b) ?? Infinity) < (when.get(a) ?? Infinity) ? b : a));
      this.add('problem', 'causal_loop', () => {
        const round = this.wayRound(first, next, (id) => component.get(id) === number);
        const entities = round.slice(0, MAX_NAMED).map((id) => this.ref('event', id));
        return {
          message: `Causes lead round to where they started: ${[...entities, entities[0]!].map(quoted).join(' to ')}`,
          entities,
          count: round.length,
          // Several loops can share events; the group is then larger than the one named.
          details: { eventsInLoops: ids.length },
        };
      });
    }
  }

  /** The shortest way from an event back to itself, inside its group. */
  private wayRound(
    start: string,
    next: ReadonlyMap<string, readonly string[]>,
    inside: (id: string) => boolean
  ): string[] {
    const cameFrom = new Map<string, string>();
    const queue = [start];
    for (let at = 0; at < queue.length; at++) {
      const id = queue[at]!;
      for (const to of next.get(id) ?? []) {
        if (to === start && id !== start) {
          const path = [id];
          while (path[path.length - 1] !== start) path.push(cameFrom.get(path[path.length - 1]!)!);
          return path.reverse();
        }
        if (to === start || cameFrom.has(to) || !inside(to)) continue;
        cameFrom.set(to, id);
        queue.push(to);
      }
    }
    return [start];
  }

  // --- what is thin ---------------------------------------------------------

  /**
   * The first moment after what is known of an event's date: it fills its
   * year, its month or its day. A date with a time is its own moment.
   */
  private after(event: LiveEvent): Date {
    const known = this.ends.get(event);
    if (known) return known;
    const { calendar } = this.input;
    let end = afterEvent(event, calendar);
    if (datePrecisionOf(event.metadata) === 'day') {
      const at = toAxisTime(event.timestamp)!;
      if (calendar) {
        const compiled = calendarIn(calendar, dateCalendarOf(event.metadata));
        const day = worldPeriod(compiled, dateAt(compiled, at), 'day');
        const last = day && day.start === at ? instantOfAxisTime(day.end) : null;
        if (last) end = addInstantMs(last, 1);
      } else if (at % DAY_MS === 0n) end = addInstantMs(event.timestamp, Number(DAY_MS));
    }
    this.ends.set(event, end);
    return end;
  }

  /**
   * What lies between neighbouring events, in order: one for each pair, of no
   * length where the first fills the time to the second. With `within`, also
   * what lies before the first and after the last in that arc.
   */
  private between(events: readonly LiveEvent[], within?: { start: Date; end: Date }): Gap[] {
    const gaps: Gap[] = [];
    let [from, previous] = [within?.start, undefined as LiveEvent | undefined];
    const upTo = (end: Date, next?: LiveEvent): void => {
      if (from) gaps.push({ start: from, end, ms: Math.max(0, msApart(from, end)), previous, next });
    };
    for (const event of events) {
      upTo(event.timestamp, event);
      const after = this.after(event);
      if (!from || compareInstants(after, from) >= 0) [from, previous] = [after, event];
    }
    if (within) upTo(within.end);
    return gaps;
  }

  /** A gap as it is told: from the day of the event before it, not from the day after. */
  private said({ start, end, previous }: Gap): { start: string; end: string } {
    const from = previous && datePrecisionOf(previous.metadata) === 'day' ? previous.timestamp : start;
    return { start: from.toISOString(), end: end.toISOString() };
  }

  /**
   * Stretches without an event that are long beside the graph's own. What is
   * usual is the time from one date to the next that has an event: events that
   * share a date, or fill their year, say nothing of how far apart dates are.
   */
  private gaps(): void {
    if (this.events.length === 0) return;
    const [first, last] = [this.events[0]!, this.events[this.events.length - 1]!];
    if (this.events.length < MIN_TO_JUDGE) {
      this.notJudged.push({
        kind: 'long_gap',
        message: `Long silences: fewer than ${MIN_TO_JUDGE} events are too few to tell what is usual`,
      });
      return;
    }
    const gaps = this.between(this.events);
    const usual = this.usualInterval();
    const long = Math.max(usual * LONG_GAP_TIMES, msApart(first.timestamp, last.timestamp) * LONG_GAP_PART);
    for (const gap of gaps) {
      const { ms, previous, next } = gap;
      if (ms <= 0 || ms < long || !previous || !next) continue;
      this.add('thin', 'long_gap', () => ({
        message: `Nothing happens between "${previous.description}" and "${next.description}", far longer than is usual in this history`,
        entities: [this.ref('event', previous.id), this.ref('event', next.id)],
        ...this.said(gap),
      }));
    }
  }

  /** The median time between neighbouring dates; of two the shorter, and none where there is only one to go by. */
  private usualInterval(): number {
    const lengths = this.events
      .slice(1)
      .map(({ timestamp }, index) => msApart(this.events[index]!.timestamp, timestamp))
      .filter((ms) => ms > 0)
      .sort((a, b) => a - b);
    if (lengths.length < 3) return lengths.length === 2 ? lengths[0]! : 0;
    return lengths[Math.floor(lengths.length / 2)]!;
  }

  private unlinked(): void {
    if (this.events.length < 2) return;
    if (this.linked.size === 0) {
      this.add('thin', 'no_links', () => ({
        message: 'No event is linked to another as its cause or its effect',
        entities: [],
        count: this.events.length,
      }));
      return;
    }
    for (const event of this.events) {
      if (this.linked.has(event.id)) continue;
      this.add('thin', 'event_unlinked', () => ({
        message: `"${event.description}" has no cause and no effect`,
        entities: [this.ref('event', event.id)],
      }));
    }
  }

  /**
   * The arc that runs over each of these events, the shortest where several
   * do. Each arc, the shortest first, takes the events no other has; `next`
   * leads past those taken, so an event is looked at about once in all.
   */
  private arcsOver(events: readonly LiveEvent[]): Array<LiveArc | undefined> {
    const over = new Array<LiveArc | undefined>(events.length).fill(undefined);
    const next = Array.from({ length: events.length + 1 }, (_, index) => index);
    const free = (from: number): number => {
      let at = from;
      while (next[at] !== at) at = next[at] = next[next[at]!]!;
      return at;
    };
    const shortestFirst = [...this.arcs.values()].sort((a, b) => msApart(a.start, a.end) - msApart(b.start, b.end));
    for (const arc of shortestFirst) {
      let [low, high] = [0, events.length];
      while (low < high) {
        const middle = (low + high) >> 1;
        if (compareInstants(events[middle]!.timestamp, arc.start) < 0) low = middle + 1;
        else high = middle;
      }
      for (
        let at = free(low);
        at < events.length && compareInstants(events[at]!.timestamp, arc.end) <= 0;
        at = free(at)
      ) {
        over[at] = arc;
        next[at] = at + 1;
      }
    }
    return over;
  }

  /** Events in no arc, and arcs that could hold them. */
  private placement(): void {
    const loose = this.events.filter(({ arcs }) => arcs.length === 0);
    if (this.arcs.size === 0) {
      if (this.events.length < MIN_ARC_WORTHY) return;
      this.add('thin', 'no_arcs', () => ({
        message: 'The history has no arcs, so its events are not grouped into periods',
        entities: [],
        count: this.events.length,
      }));
      this.newArcs(loose);
      return;
    }
    const uncovered: LiveEvent[] = [];
    const arcsOver = this.arcsOver(loose);
    for (const [index, event] of loose.entries()) {
      const over = arcsOver[index];
      if (!over) uncovered.push(event);
      this.add('thin', 'event_without_arc', () => ({
        message: `"${event.description}" is in no arc${over ? `; "${over.name}" runs over its date` : ''}`,
        entities: [this.ref('event', event.id), ...(over ? [this.ref('arc', over.id)] : [])],
      }));
    }
    this.newArcs(uncovered);
  }

  private arcContents(): void {
    // An arc holds what the arcs under it hold.
    const held = new Map<string, LiveEvent[]>([...this.arcs.keys()].map((id) => [id, []]));
    for (const event of this.events) {
      const into = new Set<string>();
      for (const named of event.arcs)
        for (
          let id: string | null = named;
          id !== null && this.arcs.has(id) && !into.has(id);
          id = this.arcs.get(id)!.parent
        )
          into.add(id);
      for (const id of into) held.get(id)!.push(event);
    }
    let tooFew = 0;
    // An arc is empty, or has an empty stretch, because one inside it has: that one is told, not both.
    const holdsArcs = new Set([...this.arcs.values()].map(({ parent }) => parent));
    const uneven = new Map<string, Gap>();
    for (const arc of this.arcs.values()) {
      const events = held.get(arc.id)!;
      if (events.length === 0) {
        if (holdsArcs.has(arc.id)) continue;
        this.add('thin', 'arc_empty', () => ({
          message: `No event is in the arc "${arc.name}"`,
          entities: [this.ref('arc', arc.id)],
        }));
        continue;
      }
      if (events.length < MIN_TO_JUDGE) {
        tooFew++;
        continue;
      }
      const widest = this.emptyStretch(events, arc);
      if (widest) uneven.set(arc.id, widest);
    }
    const told = new Set<string>();
    const stretch = (id: string, { start, end }: Gap): string =>
      JSON.stringify([id, start.toISOString(), end.toISOString()]);
    for (const [id, gap] of uneven) {
      const seen = new Set([id]);
      for (let up = this.arcs.get(id)!.parent; up !== null && !seen.has(up); up = this.arcs.get(up)?.parent ?? null) {
        seen.add(up);
        told.add(stretch(up, gap));
      }
    }
    for (const [id, gap] of uneven) {
      if (told.has(stretch(id, gap))) continue;
      const { name } = this.arcs.get(id)!;
      this.add('thin', 'arc_uneven', () => ({
        message: `Half or more of the arc "${name}" passes without an event, more than chance would leave`,
        entities: [this.ref('arc', id)],
        ...this.said(gap),
        count: held.get(id)!.length,
      }));
    }
    if (tooFew > 0) {
      this.notJudged.push({
        kind: 'arc_uneven',
        message: `Long empty stretches in ${tooFew} ${tooFew === 1 ? 'arc' : 'arcs'}: fewer than ${MIN_TO_JUDGE} events are too few to tell`,
        count: tooFew,
      });
    }
  }

  /** The widest stretch of an arc without one of its events, when it is wider than chance would leave. */
  private emptyStretch(events: readonly LiveEvent[], arc: { start: Date; end: Date }): Gap | undefined {
    const length = msApart(arc.start, arc.end);
    if (events.length < MIN_TO_JUDGE || length <= 0) return undefined;
    const widest = this.between(events, arc).reduce((a, b) => (b.ms > a.ms ? b : a));
    return widest.ms >= length * unevenPart(events.length) ? widest : undefined;
  }

  // --- ideas ----------------------------------------------------------------

  /** Arcs beside each other that cover the very same time: one may be the other, entered twice. */
  private sameSpans(): void {
    const bySpan = new Map<string, LiveArc[]>();
    for (const arc of this.arcs.values()) {
      const key = JSON.stringify([arc.parent, String(toAxisTime(arc.start)), String(toAxisTime(arc.end))]);
      const list = bySpan.get(key);
      if (list) list.push(arc);
      else bySpan.set(key, [arc]);
    }
    for (const arcs of bySpan.values()) {
      if (arcs.length < 2) continue;
      this.add('idea', 'arc_same_span', () => ({
        message: `${arcs.length} arcs beside each other cover the very same time`,
        entities: arcs.slice(0, MAX_NAMED).map(({ id }) => this.ref('arc', id)),
        count: arcs.length,
      }));
    }
  }

  /**
   * Runs of events that lie close together beside the rest, each a period an
   * arc could name. "Close" is measured by the events' own gaps, and widened
   * until there are few enough runs to read.
   */
  private newArcs(events: readonly LiveEvent[]): void {
    if (events.length < MIN_ARC_WORTHY) return;
    const apart = events.slice(1).map((event, index) => msApart(events[index]!.timestamp, event.timestamp));
    const positive = apart.filter((ms) => ms > 0).sort((a, b) => a - b);
    if (positive.length === 0) return;
    const runsWithin = (window: number): LiveEvent[][] => {
      const runs: LiveEvent[][] = [[events[0]!]];
      events.slice(1).forEach((event, index) => {
        if (apart[index]! <= window) runs[runs.length - 1]!.push(event);
        else runs.push([event]);
      });
      return runs.filter((run) => run.length >= MIN_ARC_WORTHY);
    };
    let window = positive[Math.floor(positive.length / 2)]! * 3;
    let runs = runsWithin(window);
    while (runs.length > MAX_NEW_ARCS) runs = runsWithin((window *= 2));
    // An arc with a long empty stretch is no period: what lies on either side of it may be one.
    const periods = runs.flatMap((run) => this.evenParts(run));
    const largest = [...periods].sort((a, b) => b.length - a.length).slice(0, MAX_NEW_ARCS);
    for (const run of periods.filter((period) => largest.includes(period))) {
      // The whole history in one arc says nothing about it.
      if (run.length === this.events.length) continue;
      const [first, last] = [run[0]!, run[run.length - 1]!];
      const { start, end } = this.spanOf(run);
      // At one moment, with a time: no arc can be drawn round them.
      if (compareInstants(start, end) >= 0) continue;
      this.add('idea', 'new_arc', () => ({
        message: `${run.length} events from "${first.description}" to "${last.description}" lie close together and are in no arc`,
        entities: this.refs(run),
        start: start.toISOString(),
        end: end.toISOString(),
        count: run.length,
      }));
    }
  }

  /** The arc a run of events would make: from the first to the last, or over the day they share. */
  private spanOf(run: readonly LiveEvent[]): { start: Date; end: Date } {
    const [first, last] = [run[0]!, run[run.length - 1]!];
    const end = compareInstants(first.timestamp, last.timestamp) < 0 ? last.timestamp : this.after(last);
    return { start: first.timestamp, end: end === last.timestamp ? end : addInstantMs(end, -1) };
  }

  /** A run of events, parted where the arc it would make has a long empty stretch, each part large enough for one. */
  private evenParts(run: readonly LiveEvent[]): LiveEvent[][] {
    const parts: LiveEvent[][] = [];
    const rest = [run];
    while (rest.length > 0) {
      const part = rest.pop()!;
      if (part.length < MIN_ARC_WORTHY) continue;
      const next = this.emptyStretch(part, this.spanOf(part))?.next;
      if (!next) {
        parts.push([...part]);
        continue;
      }
      const at = part.indexOf(next);
      rest.push(part.slice(at), part.slice(0, at));
    }
    return parts;
  }
}

/**
 * Whether a problem is more than what follows from another record's. An export
 * leaves out an event without an actor, and so each of its links and what its
 * arc holds; here the event is one problem, said of the event.
 */
function ofItsOwn(data: ResolvedGraphData): (problem: GraphProblem) => boolean {
  const there = (kind: 'events' | 'arcs', id: unknown): boolean => own(data[kind], String(id)) !== undefined;
  return ({ rule, details = {} }) => {
    if (rule === 'link_event_missing') return !there('events', details.eventId);
    if (rule === 'arc_parent_missing') return !there('arcs', details.parentArcId);
    if (rule !== 'pressure_reference' || !Array.isArray(details.missing)) return true;
    const kind = details.field === 'affected_arc_ids' ? 'arcs' : 'events';
    return !details.missing.every((id) => there(kind, id));
  };
}

/**
 * A graph's problems without those that only follow from another: see
 * `ofItsOwn`, and an arc's level is said once, and not of one whose parent is
 * missing or that is in a loop, which has no right level until that is mended.
 */
function saidOnce(problems: readonly GraphProblem[], data: ResolvedGraphData): GraphProblem[] {
  const kept = problems.filter(ofItsOwn(data));
  const said = new Set<unknown>();
  for (const { rule, entityId, details } of kept) {
    if (rule === 'arc_parent_missing') said.add(entityId);
    if (rule === 'arc_parent_cycle') for (const id of [entityId, ...((details?.loop as string[]) ?? [])]) said.add(id);
  }
  return kept.filter(({ rule, entityId }) => {
    if (rule !== 'arc_level') return true;
    if (said.has(entityId)) return false;
    said.add(entityId);
    return true;
  });
}

/** Check a stored graph, both as its newest version and as the live store hold it. */
export function checkHistory(input: HistoryCheckInput): HistoryCheck {
  const steps = new Checker(input).run();
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** The same check, letting other requests in between its steps. */
async function checkInTurns(input: HistoryCheckInput): Promise<HistoryCheck> {
  const steps = new Checker(input).run();
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Checks under way, by what they check. */
const underWay = new Map<string, Promise<HistoryCheck>>();

/**
 * Check a graph, or wait for the check of the very same state of it that is
 * under way (a second tab, an impatient "Check again"). It runs on after the
 * request that began it is gone, for the others that wait for it.
 *
 * @param state names what is checked: equal only for the same graph, unchanged
 */
export function sharedHistoryCheck(state: string, input: () => Promise<HistoryCheckInput>): Promise<HistoryCheck> {
  let check = underWay.get(state);
  if (!check) {
    check = detachedFromRequest(async () => checkInTurns(await input())).finally(() => underWay.delete(state));
    // Whoever waits hears of a failure; when nobody does any more, it is no unhandled one.
    check.catch(() => undefined);
    underWay.set(state, check);
  }
  const signal = currentSignal();
  return signal ? raceAbort(check, signal) : check;
}
