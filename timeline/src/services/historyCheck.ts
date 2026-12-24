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

import { type WorldCalendarSet, compareInstants, msApart, toAxisTime, toInstant } from '@althistory/calendar';
import type { Event } from '@/models/Event';
import type { ResolvedGraphData } from '@/repositories/VersionRepository';
import { arcsOf } from '@/services/entityRules';
import { type GraphProblem, type GraphRule, settleGraph } from '@/services/exportable';
import { stronglyConnected, successors } from '@/services/importPlan';
import { eachOnce, missingArcWarnings } from '@/services/storedGraph';
import { eventGaps } from '@/services/temporalGaps';
import { afterEvent } from '@/utils/rangeBound';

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

export interface HistoryCheck {
  checked: { events: number; arcs: number; relationships: number };
  /** How many findings there are at each level, those `items` leaves out included. */
  totals: Record<FindingLevel, number>;
  findings: Finding[];
}

/** How many of one kind are listed. */
export const MAX_ITEMS = 50;
/** How many events one item names. */
const MAX_NAMED = 12;
/** A gap is long when it is this many times the graph's median gap... */
const LONG_GAP_TIMES = 5;
/** ...and at least this part of the whole span. */
const LONG_GAP_PART = 0.05;
/** Fewer gaps than this have no usual length to be longer than. */
const MIN_GAPS = 5;
/** An arc with this many events can be uneven. */
const MIN_ARC_EVENTS = 3;
/** ...when one stretch without any is this part of it. */
const UNEVEN_PART = 0.5;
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

class Checker {
  private readonly events: LiveEvent[] = [];
  private readonly arcs = new Map<string, LiveArc>();
  private readonly byKind = new Map<FindingKind, Finding>();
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

  run(): HistoryCheck {
    this.rules();
    this.loops();
    this.gaps();
    this.unlinked();
    this.placement();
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

  private rules(): void {
    const { head, live, graphId, calendar, missingGraphs } = this.input;
    // `everyFault`: an event without an actor is one problem, not also a
    // missing event for each of its links, which is how an export sees it.
    const options = { graphId, calendar, everyFault: true };
    const problems: Array<Omit<GraphProblem, 'rule'> & { rule: GraphRule | 'event_arc_missing' }> = [
      ...eachOnce(settleGraph(head, { ...options, missingGraphs }).problems, settleGraph(live, options).problems),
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

  /** The first moment after the last of these events. */
  private endOf(events: readonly LiveEvent[]): Date {
    let end = events[0]!.timestamp;
    for (const event of events) {
      const after = afterEvent(event, this.input.calendar);
      if (compareInstants(after, end) > 0) end = after;
    }
    return end;
  }

  private gapsOf(events: readonly LiveEvent[], start: Date, end: Date, minMs: number) {
    // `eventGaps` reads an event's id, description, moment and precision.
    return eventGaps(events as unknown as Event[], { start, end }, minMs, this.input.calendar);
  }

  /** Stretches without an event that are long beside the graph's own. */
  private gaps(): void {
    if (this.events.length <= MIN_GAPS) return;
    const [start, end] = [this.events[0]!.timestamp, this.endOf(this.events)];
    const gaps = this.gapsOf(this.events, start, end, 0);
    if (gaps.length < MIN_GAPS) return;
    const lengths = gaps.map(({ durationMs }) => durationMs).sort((a, b) => a - b);
    const usual = lengths[Math.floor(lengths.length / 2)]!;
    const long = Math.max(usual * LONG_GAP_TIMES, msApart(start, end) * LONG_GAP_PART);
    for (const gap of gaps) {
      if (gap.durationMs < long || !gap.previous || !gap.next) continue;
      const { previous, next } = gap;
      this.add('thin', 'long_gap', () => ({
        message: `Nothing happens between "${previous.name}" and "${next.name}", far longer than is usual in this history`,
        entities: [this.ref('event', previous.id), this.ref('event', next.id)],
        start: gap.start,
        end: gap.end,
      }));
    }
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

  /** The arc that runs over a moment, the shortest where several do. */
  private arcOver(arcs: readonly LiveArc[], at: Date): LiveArc | undefined {
    return arcs.find(({ start, end }) => compareInstants(start, at) <= 0 && compareInstants(at, end) <= 0);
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
    const shortestFirst = [...this.arcs.values()].sort((a, b) => msApart(a.start, a.end) - msApart(b.start, b.end));
    const uncovered: LiveEvent[] = [];
    for (const event of loose) {
      const over = this.arcOver(shortestFirst, event.timestamp);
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
    for (const arc of this.arcs.values()) {
      const events = held.get(arc.id)!;
      if (events.length === 0) {
        this.add('thin', 'arc_empty', () => ({
          message: `No event is in the arc "${arc.name}"`,
          entities: [this.ref('arc', arc.id)],
        }));
        continue;
      }
      const length = msApart(arc.start, arc.end);
      if (events.length < MIN_ARC_EVENTS || length <= 0) continue;
      const widest = this.gapsOf(events, arc.start, arc.end, length * UNEVEN_PART)[0];
      if (!widest) continue;
      this.add('thin', 'arc_uneven', () => ({
        message: `Half or more of the arc "${arc.name}" passes without an event`,
        entities: [this.ref('arc', arc.id)],
        start: widest.start,
        end: widest.end,
        count: events.length,
      }));
    }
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
    for (const run of runs) {
      // The whole history in one arc says nothing about it.
      if (run.length === this.events.length) continue;
      const [first, last] = [run[0]!, run[run.length - 1]!];
      this.add('idea', 'new_arc', () => ({
        message: `${run.length} events from "${first.description}" to "${last.description}" lie close together and are in no arc`,
        entities: this.refs(run),
        start: first.timestamp.toISOString(),
        end: last.timestamp.toISOString(),
        count: run.length,
      }));
    }
  }
}

/** Check a stored graph, both as its newest version and as the live store hold it. */
export function checkHistory(input: HistoryCheckInput): HistoryCheck {
  return new Checker(input).run();
}
