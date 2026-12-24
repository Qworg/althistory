/**
 * An import, resolved before anything is written: the one plan both the
 * checks and the write use, and the one judgement of the causal order of the
 * graph it ends with.
 *
 * Every earlier round of the importer worked out separately, in the check
 * and in the write, where a link ends and at what date -- and every round
 * found another way the two disagreed (a renamed end, a kept end, a link that
 * names the graph it lands in, a manual choice). Here it is worked out once:
 *
 * - {@link planImport} turns the document, the graph it goes into, the mode
 *   and how each conflict is settled into what will be written: each
 *   entity's final id and what happens to it (new, overwritten, a renamed
 *   copy, or skipped so the graph keeps its own), each event's final date,
 *   and each link's final ends. A link that names the target graph for an
 *   end names the graph it lands in, so that id is dropped here, once; an
 *   end in another graph stays there.
 * - {@link judgeImportPlan} judges the graph the plan ends with: every link
 *   the plan writes, at its ends' final dates, and every link the graph keeps
 *   whose event the plan re-dates. A cause after its effect, or a cycle among
 *   events at one moment, is refused (`CAUSAL_PARADOX`), with a path into
 *   the document.
 *
 * A link with an end in this graph that the graph does not end with (an
 * event the import skips that the graph does not hold) is left out with it,
 * and says so (`leftOut`). Both importers -- the API's and the CLI's direct
 * one -- make the plan through `ImportService.planDocument` and write it and
 * nothing else; the dry checks (`/api/import/validate`,
 * `/validate-incremental`) make the same plan and judgement and write nothing.
 */

import * as crypto from 'crypto';
import { type WorldCalendarSet, compareInstants, toInstant } from '@althistory/calendar';
import { type CausalPair, isSimultaneous, isTemporalInversion, newlyInvertedLinks } from '@/utils/causalOrder';
import { type ArcNode, type HierarchyProblem, ArcHierarchyPlan, momentText } from './ArcHierarchyService';
import type {
  AlthistoryExport,
  ExportedArc,
  ExportedEvent,
  ExportedPressure,
  ExportedRelationship,
} from './ExportService';
import type { ImportError, ImportMode } from './ImportService';

export type ImportEntityKind = 'event' | 'arc' | 'relationship' | 'pressure';

/** How a conflict is settled: the graph keeps its own, the document's replaces it, or the document's is added as a copy. */
export type SettledConflict = 'skip' | 'overwrite' | 'rename';

/**
 * What the import does with one entity of the document: writes it under its
 * own id (`new`; `overwrite` when the graph already holds that id), writes it
 * as a copy under a fresh id (`rename`), or leaves the graph's as it is
 * (`skip`).
 */
export type PlannedAction = 'new' | 'overwrite' | 'rename' | 'skip';

/** An entity as the graph stores it. */
export type StoredRecord = Record<string, unknown> & { id: string };

/** The graph the import goes into, as it is before the import. */
export interface ImportGraphState {
  events: StoredRecord[];
  arcs: StoredRecord[];
  relationships: StoredRecord[];
  pressures: StoredRecord[];
}

/** A graph with nothing in it: a new graph's state. */
export function emptyGraphState(): ImportGraphState {
  return { events: [], arcs: [], relationships: [], pressures: [] };
}

export interface PlannedEntity<T> {
  /** Where it is in the document's list, for the path of what is refused. */
  readonly index: number;
  /** The id the document gives it. */
  readonly originalId: string;
  /** The id it is written under (a renamed copy's is fresh). */
  readonly id: string;
  readonly action: PlannedAction;
  /** The document's entity, as written. A link's has no id for the graph it lands in. */
  readonly data: T;
}

export interface PlannedEvent extends PlannedEntity<ExportedEvent> {
  /** The date it is written with (the document's); undefined when that cannot be read. */
  readonly time: Date | undefined;
  /**
   * The arcs its metadata placed it in that neither the document nor the
   * graph holds (a filtered export can leave an event's arc out): taken out
   * of its `data`, with a warning, rather than left naming nothing.
   */
  readonly droppedArcs?: readonly string[];
  /** Of those, the ones the graph holds, which `replace` drops because the document leaves them out. */
  readonly droppedHeldArcs?: readonly string[];
}

export interface PlannedLink extends PlannedEntity<ExportedRelationship> {
  /** The event it joins as its cause: a renamed event's copy, or the event of another graph it names. */
  readonly cause: string;
  readonly effect: string;
  /**
   * Set when the link is left out (`skip`) because an end of it in this graph
   * is not in the graph the import ends with: an event the document gives
   * that the import skips (a conflict settled `skip` on an event the graph
   * does not hold). Written, it would join nothing.
   */
  readonly leftOut?: { readonly end: 'cause' | 'effect'; readonly eventId: string };
}

/** What a left-out link's warning says (both importers report it in these words). */
export function leftOutMessage(link: PlannedLink): string | undefined {
  if (!link.leftOut) return undefined;
  return `The link ${link.data.cause_event_id} -> ${link.data.effect_event_id} was not imported: its ${link.leftOut.end} event (${link.leftOut.eventId}) is skipped and the graph does not hold it`;
}

export interface PlannedPressure extends PlannedEntity<ExportedPressure> {
  /**
   * The events and arcs it named that the graph does not end with (ones the
   * import skips that the graph does not hold): they are taken out of its
   * `data`, and a pressure left naming none of the events, or none of the
   * arcs, it named is left out (`skip`).
   */
  readonly dropped?: { readonly events: readonly string[]; readonly arcs: readonly string[] };
}

/** What kind of thing a plan warning says was left out. */
export type PlanWarningCode = 'LINK_LEFT_OUT' | 'PRESSURE_LEFT_OUT' | 'ARC_LEFT_OUT';

/** What the plan leaves out of what the document gives, as both importers warn of it. */
export function planWarnings(plan: ImportPlan): Array<{ path: string; message: string; code: PlanWarningCode }> {
  const warnings: Array<{ path: string; message: string; code: PlanWarningCode }> = [];
  for (const event of plan.events) {
    for (const arcId of event.droppedArcs ?? []) {
      warnings.push({
        path: `$.data.events[${event.index}].metadata`,
        code: 'ARC_LEFT_OUT',
        message: event.droppedHeldArcs?.includes(arcId)
          ? `The event ${event.originalId} names arc ${arcId}, which the document does not give: replaced by the document, the graph no longer holds it, so the event is imported without that arc`
          : `The event ${event.originalId} names arc ${arcId}, which neither the document nor the graph holds: it is imported without that arc`,
      });
    }
  }
  for (const link of plan.links) {
    const message = leftOutMessage(link);
    if (message) warnings.push({ path: `$.data.causalRelationships[${link.index}]`, message, code: 'LINK_LEFT_OUT' });
  }
  for (const pressure of plan.pressures) {
    if (!pressure.dropped) continue;
    const named = [
      ...pressure.dropped.events.map((id) => `event ${id}`),
      ...pressure.dropped.arcs.map((id) => `arc ${id}`),
    ].join(', ');
    warnings.push({
      path: `$.data.inferredPressures[${pressure.index}]`,
      code: 'PRESSURE_LEFT_OUT',
      message:
        pressure.action === 'skip'
          ? `The pressure ${pressure.originalId} was not imported: it named only what the import skips and the graph does not hold (${named})`
          : `The pressure ${pressure.originalId} no longer names ${named}: the import skips it and the graph does not hold it`,
    });
  }
  return warnings;
}

export interface ImportPlan {
  readonly mode: ImportMode;
  /** The graph it goes into, or undefined for a new one. */
  readonly graphId: string | undefined;
  readonly events: readonly PlannedEvent[];
  readonly arcs: readonly PlannedEntity<ExportedArc>[];
  readonly links: readonly PlannedLink[];
  readonly pressures: readonly PlannedPressure[];
  /** The id an entity the document names ends with: its copy's when it is renamed, else its own. */
  finalId(kind: ImportEntityKind, originalId: string): string;
  /** `replace`: what the graph holds that the document does not name, deleted. */
  readonly deletes: { events: string[]; arcs: string[]; relationships: string[]; pressures: string[] };
  /**
   * The graph's arcs the plan does not write whose level it changes: the
   * subtree under an arc it moves follows it, as an arc route moves it. Each
   * is the graph's record with its new level.
   */
  readonly relevelled: readonly StoredRecord[];
  /** The calendar its dates are shown in, in what the judgement says. */
  readonly calendar?: WorldCalendarSet;
  /** The arcs as the plan leaves them, built once for the plan and its judgement. */
  readonly arcHierarchy?: FinalHierarchy;
  /**
   * How each of the document's entities a conflict was raised for
   * (`kind:originalId`) was settled: an id the graph holds, or a new arc
   * outside its parent. The judgement tries the other choices on them to say
   * which refusals a choice clears (`settleable`).
   */
  readonly settled?: ReadonlyMap<string, SettledConflict>;
}

/** The arcs as a plan leaves them, and what does not fit. */
export interface FinalHierarchy {
  readonly hierarchy: ArcHierarchyPlan;
  /** Each arc the plan writes, by its final id, to its index in the document. */
  readonly written: ReadonlyMap<string, number>;
  readonly problems: readonly HierarchyProblem[];
}

export interface PlanInput {
  /** The document with its dates read (ISO 8601) and its link ids made unique. */
  readonly document: AlthistoryExport;
  /** The graph as it is ({@link emptyGraphState} for a new one). */
  readonly graph: ImportGraphState;
  readonly mode: ImportMode;
  /** The graph it goes into; undefined for a new graph. */
  readonly graphId: string | undefined;
  /**
   * How the conflict raised for an entity of the document is settled, or
   * undefined when none is. With a strategy it is the strategy for every
   * conflict; under `manual` it is the choice made for that conflict.
   */
  readonly settle: (kind: ImportEntityKind, id: string) => SettledConflict | undefined;
  /** The graph's world calendars (a new graph's: the document's), for the dates a refusal names. */
  readonly calendar?: WorldCalendarSet;
}

/** A link's end in the graph it lands in: no graph id, or the target graph's own. */
function isLocal(graphId: unknown, target: string | undefined): boolean {
  return graphId === undefined || graphId === null || graphId === '' || (target !== undefined && graphId === target);
}

/** A stored or written date, as the order of a cause and its effect is judged. */
function instantOf(value: unknown): Date | undefined {
  if (value instanceof Date) return value;
  return typeof value === 'string' || typeof value === 'number' ? toInstant(value) : undefined;
}

function entries<T>(list: unknown): Array<{ entity: T & { id: string }; index: number }> {
  if (!Array.isArray(list)) return [];
  const out: Array<{ entity: T & { id: string }; index: number }> = [];
  list.forEach((entity, index) => {
    if (entity && typeof entity === 'object') {
      const id = (entity as { id?: unknown }).id;
      out.push({ entity: { ...(entity as T), id: typeof id === 'string' ? id : '' } as T & { id: string }, index });
    }
  });
  return out;
}

/**
 * The plan of an import: what each entity of the document becomes, its final
 * id and date, and where each link ends. Pure: it writes nothing, and the same
 * input always makes the same plan (but for the fresh ids of renamed copies).
 */
export function planImport(input: PlanInput): ImportPlan {
  const { document, graph, mode } = input;
  const target = mode === 'create-new' ? undefined : input.graphId;
  const data = document.data ?? ({} as AlthistoryExport['data']);
  const held: Record<ImportEntityKind, Set<string>> = {
    event: new Set(graph.events.map((entity) => entity.id)),
    arc: new Set(graph.arcs.map((entity) => entity.id)),
    relationship: new Set(graph.relationships.map((entity) => entity.id)),
    pressure: new Set(graph.pressures.map((entity) => entity.id)),
  };
  const taken = new Set<string>([...held.event, ...held.arc, ...held.relationship, ...held.pressure]);
  const renamed = new Map<string, string>();
  const key = (kind: ImportEntityKind, id: string): string => `${kind}:${id}`;

  const freshId = (originalId: string): string => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const id = `${originalId}_imported_${Date.now()}_${Math.random().toString(36).slice(2, 11)}_${attempt}`;
      if (!taken.has(id)) return id;
    }
    return `${originalId}_imported_${crypto.randomUUID()}`;
  };
  const choices = new Map<string, SettledConflict>();
  const settledAs = (kind: ImportEntityKind, id: string): SettledConflict | undefined => {
    const settled = id === '' ? undefined : input.settle(kind, id);
    if (settled !== undefined) choices.set(`${kind}:${id}`, settled);
    return settled;
  };
  const decide = (kind: ImportEntityKind, id: string): { action: PlannedAction; id: string } => {
    const settled = settledAs(kind, id);
    if (settled === 'skip') return { action: 'skip', id };
    // A copy is of something the graph holds: a conflict on an entity it does
    // not (an event outside its arc, say) settled `rename` writes it under its own id.
    if (settled === 'rename' && held[kind].has(id)) {
      const copy = freshId(id);
      taken.add(copy);
      renamed.set(key(kind, id), copy);
      return { action: 'rename', id: copy };
    }
    return { action: held[kind].has(id) ? 'overwrite' : 'new', id };
  };
  const finalId = (kind: ImportEntityKind, originalId: string): string =>
    renamed.get(key(kind, originalId)) ?? originalId;

  // Arcs first: an event in a renamed arc follows it to the copy.
  const arcs = entries<ExportedArc>(data.arcs).map(({ entity, index }) => ({
    index,
    originalId: entity.id,
    ...decide('arc', entity.id),
    data: entity,
  }));
  // An arc an event names that the graph will not hold, and that the
  // document does not give, is taken out of it (with a warning): in a merge
  // one the graph holds stays; in `replace` only the document's arcs exist,
  // so one it leaves out is gone. An arc the document gives is judged on the
  // arcs the import ends with (an event in one the import skips is refused).
  const namedArcs = new Set<string>([...arcs.map((arc) => arc.originalId), ...(mode === 'merge' ? held.arc : [])]);
  const events = entries<ExportedEvent>(data.events).map(({ entity, index }): PlannedEvent => {
    const planned = {
      index,
      originalId: entity.id,
      ...decide('event', entity.id),
      data: entity,
      time: instantOf(entity.timestamp),
    };
    const dropped = arcsOf(entity.metadata).filter((id) => !namedArcs.has(id));
    if (dropped.length === 0) return planned;
    const metadata = { ...(entity.metadata as Record<string, unknown>) };
    if (typeof metadata.arcId === 'string' && dropped.includes(metadata.arcId)) delete metadata.arcId;
    if (Array.isArray(metadata.arc_ids)) {
      const kept = metadata.arc_ids.filter((id) => !(typeof id === 'string' && dropped.includes(id)));
      if (kept.length > 0) metadata.arc_ids = kept;
      else delete metadata.arc_ids;
    }
    const droppedHeld = dropped.filter((id) => held.arc.has(id));
    return {
      ...planned,
      data: { ...entity, metadata },
      droppedArcs: dropped,
      ...(droppedHeld.length > 0 ? { droppedHeldArcs: droppedHeld } : {}),
    };
  });
  // The events the graph ends with: in a merge, the graph's own (each is kept
  // or written over), and every event the import writes.
  const present = new Set<string>(mode === 'merge' ? held.event : []);
  for (const event of events) if (event.action !== 'skip' && event.id !== '') present.add(event.id);
  const links = entries<ExportedRelationship>(data.causalRelationships).map(({ entity, index }): PlannedLink => {
    const link: ExportedRelationship = { ...entity };
    // An end that names the graph the link lands in is an end in it.
    if (link.causeGraphId !== undefined && isLocal(link.causeGraphId, target)) delete link.causeGraphId;
    if (link.effectGraphId !== undefined && isLocal(link.effectGraphId, target)) delete link.effectGraphId;
    const cause = link.causeGraphId ? link.cause_event_id : finalId('event', link.cause_event_id);
    const effect = link.effectGraphId ? link.effect_event_id : finalId('event', link.effect_event_id);
    // An end in this graph that the import leaves out: the link goes with it.
    const missing =
      !link.causeGraphId && !present.has(cause)
        ? 'cause'
        : !link.effectGraphId && !present.has(effect)
          ? 'effect'
          : undefined;
    if (missing) {
      // Its choice is recorded all the same: another choice on its end may write it.
      settledAs('relationship', entity.id);
      const eventId = missing === 'cause' ? link.cause_event_id : link.effect_event_id;
      return {
        index,
        originalId: entity.id,
        action: 'skip',
        id: entity.id,
        data: link,
        cause,
        effect,
        leftOut: { end: missing, eventId },
      };
    }
    return { index, originalId: entity.id, ...decide('relationship', entity.id), data: link, cause, effect };
  });
  // The arcs the graph ends with, as for events.
  const presentArcs = new Set<string>(mode === 'merge' ? held.arc : []);
  for (const arc of arcs) if (arc.action !== 'skip' && arc.id !== '') presentArcs.add(arc.id);
  const pressures = entries<ExportedPressure>(data.inferredPressures).map(({ entity, index }): PlannedPressure => {
    // What it names that the graph will not hold is taken out of it; named
    // only that (of events, or of arcs), it goes with it.
    const keep = (list: unknown, kind: 'event' | 'arc'): { kept: string[]; gone: string[] } | undefined => {
      if (!Array.isArray(list)) return undefined;
      const there = kind === 'event' ? present : presentArcs;
      const kept: string[] = [];
      const gone: string[] = [];
      for (const id of list) (there.has(finalId(kind, String(id))) ? kept : gone).push(String(id));
      return { kept, gone };
    };
    const events = keep(entity.evidence_event_ids, 'event');
    const arcs = keep(entity.affected_arc_ids, 'arc');
    const droppedEvents = events?.gone ?? [];
    const droppedArcs = arcs?.gone ?? [];
    if (droppedEvents.length === 0 && droppedArcs.length === 0)
      return { index, originalId: entity.id, ...decide('pressure', entity.id), data: entity };
    const dropped = { events: droppedEvents, arcs: droppedArcs };
    const trimmed: ExportedPressure = {
      ...entity,
      ...(events ? { evidence_event_ids: events.kept } : {}),
      ...(arcs ? { affected_arc_ids: arcs.kept } : {}),
    };
    const emptied =
      (droppedEvents.length > 0 && events!.kept.length === 0) || (droppedArcs.length > 0 && arcs!.kept.length === 0);
    if (emptied) return { index, originalId: entity.id, action: 'skip', id: entity.id, data: trimmed, dropped };
    return { index, originalId: entity.id, ...decide('pressure', entity.id), data: trimmed, dropped };
  });

  const deletes = {
    events: [] as string[],
    arcs: [] as string[],
    relationships: [] as string[],
    pressures: [] as string[],
  };
  if (mode === 'replace') {
    // The graph becomes the document: what it does not write goes.
    const written = (list: ReadonlyArray<{ id: string; action: PlannedAction }>): Set<string> =>
      new Set(list.filter((entity) => entity.action !== 'skip').map((entity) => entity.id));
    const gone = (stored: StoredRecord[], kept: Set<string>): string[] =>
      stored.filter((entity) => !kept.has(entity.id)).map((entity) => entity.id);
    deletes.events = gone(graph.events, written(events));
    deletes.arcs = gone(graph.arcs, written(arcs));
    deletes.relationships = gone(graph.relationships, written(links));
    deletes.pressures = gone(graph.pressures, written(pressures));
  }

  // The arcs as the import leaves them, built once: the subtree under an arc
  // it moves follows it (a merge keeps the graph's arcs), and the judgement
  // reads the same hierarchy.
  const relevelled: StoredRecord[] = [];
  const arcHierarchy =
    arcs.length > 0 || events.some((event) => arcsOf(event.data.metadata).length > 0)
      ? finalHierarchy({ mode, arcs, finalId }, graph, input.calendar)
      : undefined;
  if (arcHierarchy && mode === 'merge') {
    for (const arc of graph.arcs) {
      if (arcHierarchy.written.has(arc.id)) continue;
      const node = arcHierarchy.hierarchy.get(arc.id);
      if (node && node.level !== (typeof arc.level === 'number' ? arc.level : 0))
        relevelled.push({ ...arc, level: node.level });
    }
  }

  return {
    mode,
    graphId: target,
    events,
    arcs,
    links,
    pressures,
    finalId,
    deletes,
    relevelled,
    calendar: input.calendar,
    arcHierarchy,
    settled: choices,
  };
}

/** The dates the causal checks read: the graph's, and the ones the plan ends with. */
interface CausalState {
  /** The graph's events' dates, by id. */
  readonly stored: ReadonlyMap<string, Date>;
  /** Each event's date in the graph the plan ends with, by its final id. */
  readonly final: ReadonlyMap<string, Date>;
  /** The graph's events the plan writes over with a date, to their index in the document. */
  readonly redated: ReadonlyMap<string, number>;
}

function causalState(plan: ImportPlan, graph: ImportGraphState): CausalState {
  const stored = new Map<string, Date>();
  for (const event of graph.events) {
    const time = instantOf(event.timestamp);
    if (time) stored.set(event.id, time);
  }
  // `replace` and a new graph end with the document's events only.
  const final = plan.mode === 'merge' ? new Map(stored) : new Map<string, Date>();
  const redated = new Map<string, number>();
  for (const event of plan.events) {
    if (event.action === 'skip' || !event.time || event.id === '') continue;
    final.set(event.id, event.time);
    if (event.action === 'overwrite') redated.set(event.id, event.index);
  }
  return { stored, final, redated };
}

/**
 * What a refusal is about, whatever path or words it is reported with: the
 * check, and the entities of the document (by the ids it gives them) or of
 * the graph that it judges. A choice clears a refusal when, the plan made
 * with it, none of its subjects is refused.
 */
type About = { readonly subject: string } & (
  | { readonly check: 'order'; readonly link: PlannedLink }
  | { readonly check: 'kept-order' }
  | { readonly check: 'cycle'; readonly event: string }
  | { readonly check: 'arc'; readonly arcs: readonly string[] }
  | { readonly check: 'event-arc'; readonly event: string; readonly arc: string }
);

const subjectOf = (...parts: string[]): string => parts.join('\u0000');

interface Refusal {
  readonly error: ImportError;
  readonly about: About[];
}

/** The refusals of one check, each said once (a path and a message). */
class Refusals {
  readonly list: Refusal[] = [];
  private readonly said = new Map<string, Refusal>();
  add(code: ImportError['code'], path: string, message: string, about: About): void {
    const said = this.said.get(`${path}\u0000${message}`);
    if (said) {
      if (!said.about.some((known) => known.subject === about.subject)) said.about.push(about);
      return;
    }
    const refusal: Refusal = { error: { path, message, code }, about: [about] };
    this.said.set(`${path}\u0000${message}`, refusal);
    this.list.push(refusal);
  }
}

/**
 * The causal order of the graph a plan ends with. Every link the plan writes
 * is judged at the final dates of the events it joins -- the document's for
 * an event it writes (or a renamed copy), the stored one for an event the
 * graph keeps or alone holds -- and so is every link the graph keeps whose
 * event the plan re-dates (one already out of order before is left to the
 * validator, as every re-dating path leaves it: see `newlyInvertedLinks`).
 * An end in another graph is not judged here, even when this graph holds an
 * event with the same id.
 *
 * In a merge, a refusal that some choice on the conflicts it involves clears
 * carries `settleable: true` (see {@link ChoiceSearch}): the import wizard
 * checks before the choices are made, and shows only those as warnings.
 */
export function judgeImportPlan(plan: ImportPlan, graph: ImportGraphState, meter?: SearchMeter): ImportError[] {
  const state = causalState(plan, graph);
  const order = orderRefusals(plan, graph, state);
  const refused =
    order.length > 0 ? order : [...cycleRefusals(plan, graph, state), ...hierarchyRefusals(plan, graph, state)];
  if (refused.length === 0) return [];
  if (plan.mode !== 'merge') return refused.map(({ error }) => error);
  const search = new ChoiceSearch(plan, graph, state);
  const settleable = search.clearsEach(refused.map(({ about }) => about));
  if (meter) {
    meter.spent = search.spent;
    meter.gaveUp = search.gaveUp;
  }
  return refused.map(({ error }, i) => (settleable[i] ? { ...error, settleable: true } : error));
}

/**
 * What the search behind `settleable` did for one judgement: the work it
 * charged to its budget (at most {@link SEARCH_BUDGET}), and how many
 * searches it gave up on, past a bound, marking their refusals untried.
 * Deterministic for a plan, so a test can hold the search to it.
 */
export interface SearchMeter {
  spent: number;
  gaveUp: number;
}

/**
 * Every check's refusals of the graph a plan ends with, each with what it is
 * about (its subjects) and without `settleable`: the cycles and the arcs are
 * judged even when a link is out of order, which `judgeImportPlan` reports
 * alone. For the property that `settleable` is exact: a refusal is cleared by
 * a choice when the plan made with it refuses none of its subjects.
 */
export function judgeEveryCheck(
  plan: ImportPlan,
  graph: ImportGraphState
): Array<{ error: ImportError; subjects: string[] }> {
  const state = causalState(plan, graph);
  return [
    ...orderRefusals(plan, graph, state),
    ...cycleRefusals(plan, graph, state),
    ...hierarchyRefusals(plan, graph, state),
  ].map(({ error, about }) => ({ error, subjects: about.map((each) => each.subject) }));
}

/**
 * How a refusal names an event of a graph with world calendars: by what
 * happened, and its date as the world writes it (docs/specs/world-calendars.md,
 * Req 18). Null for a graph without them, whose messages name ids.
 */
function worldNaming(
  { calendar, events }: ImportPlan,
  graph: ImportGraphState
): ((id: string, at: Date | undefined) => string) | null {
  if (!calendar) return null;
  const when = momentText(calendar);
  let descriptions: Map<string, unknown> | undefined;
  return (id, at) => {
    descriptions ??= new Map([
      ...graph.events.map((event) => [event.id, event.description] as const),
      ...events.filter((event) => event.action !== 'skip').map((event) => [event.id, event.data.description] as const),
    ]);
    const description = descriptions.get(id);
    return `"${typeof description === 'string' && description ? description : id}" (${when(at)})`;
  };
}

/** A cause after its effect: each link the plan writes, and each the graph keeps whose event it re-dates. */
function orderRefusals(plan: ImportPlan, graph: ImportGraphState, { stored, final, redated }: CausalState): Refusal[] {
  const refusals = new Refusals();
  const named = worldNaming(plan, graph);
  // `cause` and `effect` are the ids the graph ends with, `causeId` and `effectId` those the document gives.
  const message = (causeId: string, effectId: string, cause = causeId, effect = effectId): string =>
    named
      ? `Causal paradox: cause event ${named(cause, final.get(cause))} occurs after effect event ${named(effect, final.get(effect))}`
      : `Causal paradox: cause event (${causeId}) occurs after effect event (${effectId})`;

  for (const link of plan.links) {
    if (link.action === 'skip' || link.data.causeGraphId || link.data.effectGraphId) continue;
    const [causeTime, effectTime] = [final.get(link.cause), final.get(link.effect)];
    if (causeTime && effectTime && isTemporalInversion(causeTime, effectTime)) {
      refusals.add(
        'CAUSAL_PARADOX',
        `$.data.causalRelationships[${link.index}]`,
        message(link.data.cause_event_id, link.data.effect_event_id, link.cause, link.effect),
        { check: 'order', link, subject: subjectOf('order', 'link', String(link.index)) }
      );
    }
  }

  if (plan.mode === 'merge' && redated.size > 0) {
    // The graph's links the plan does not write over (a link the document
    // gives under the same id and overwrites is judged above, as written).
    const replaced = new Set(plan.links.filter((link) => link.action === 'overwrite').map((link) => link.id));
    const kept: CausalPair[] = [];
    for (const link of graph.relationships) {
      const { cause_event_id: cause, effect_event_id: effect, causeGraphId, effectGraphId } = link;
      if (replaced.has(link.id) || typeof cause !== 'string' || typeof effect !== 'string') continue;
      if (!isLocal(causeGraphId, plan.graphId) || !isLocal(effectGraphId, plan.graphId)) continue;
      if (redated.has(cause) || redated.has(effect)) kept.push({ cause_event_id: cause, effect_event_id: effect });
    }
    for (const link of newlyInvertedLinks(
      kept,
      (id) => stored.get(id),
      (id) => final.get(id)
    )) {
      const moved = redated.get(link.cause_event_id) ?? redated.get(link.effect_event_id)!;
      refusals.add(
        'CAUSAL_PARADOX',
        `$.data.events[${moved}].timestamp`,
        message(link.cause_event_id, link.effect_event_id),
        { check: 'kept-order', subject: subjectOf('order', 'kept', link.cause_event_id, link.effect_event_id) }
      );
    }
  }
  return refusals.list;
}

/** The parent an arc names: its `parent_arc_id`, else its metadata's `parentArcId` (the order the export reads). */
export function parentOf(arc: Record<string, unknown>): string | null {
  const field = arc.parent_arc_id;
  if (typeof field === 'string' && field.trim() !== '') return field.trim();
  const metadata = arc.metadata;
  const recorded =
    metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>).parentArcId : undefined;
  return typeof recorded === 'string' && recorded.trim() !== '' ? recorded.trim() : null;
}

/** The arcs an event's metadata places it in: `arcId`, and the older `arc_ids`. */
function arcsOf(metadata: unknown): string[] {
  if (!metadata || typeof metadata !== 'object') return [];
  const { arcId, arc_ids: arcIds } = metadata as { arcId?: unknown; arc_ids?: unknown };
  const named = typeof arcId === 'string' && arcId !== '' ? [arcId] : [];
  if (Array.isArray(arcIds))
    for (const id of arcIds) if (typeof id === 'string' && id !== '' && !named.includes(id)) named.push(id);
  return named;
}

/** A graph's arc as the hierarchy holds it. */
function storedArcNode(arc: StoredRecord): ArcNode {
  const parent = parentOf(arc);
  return {
    id: arc.id,
    name: typeof arc.name === 'string' ? arc.name : arc.id,
    level: typeof arc.level === 'number' ? arc.level : 0,
    parent,
    metaParent: parent,
    start: instantOf(arc.start_time),
    end: instantOf(arc.end_time),
  };
}

/** A document's arc as the plan writes it, under the parent it ends with. */
function arcRequest(
  arc: PlannedEntity<ExportedArc>,
  finalId: ImportPlan['finalId']
): Parameters<ArcHierarchyPlan['create']>[0] {
  const named = parentOf(arc.data as unknown as Record<string, unknown>);
  return {
    name: arc.data.name,
    // Without a level it follows its parent, as an arc route places it.
    level: typeof arc.data.level === 'number' ? arc.data.level : undefined,
    start_time: arc.data.start_time,
    end_time: arc.data.end_time,
    parent_arc_id: named === null ? null : finalId('arc', named),
  };
}

/**
 * The arcs as the plan leaves them: in a merge the graph's, with every arc the
 * plan writes laid over them in order (an overwrite as an edit, a new arc or a
 * renamed copy as a create, under the parent it ends with); otherwise the
 * document's alone. `written` maps each arc the plan writes to its index.
 */
function finalHierarchy(
  plan: Pick<ImportPlan, 'mode' | 'arcs' | 'finalId'>,
  graph: ImportGraphState,
  calendar: WorldCalendarSet | undefined
): FinalHierarchy {
  const nodes = new Map<string, ArcNode>();
  if (plan.mode === 'merge') for (const arc of graph.arcs) nodes.set(arc.id, storedArcNode(arc));
  const hierarchy = new ArcHierarchyPlan(nodes, momentText(calendar));
  const written = new Map<string, number>();
  for (const arc of plan.arcs) {
    if (arc.action === 'skip' || arc.id === '') continue;
    const request = arcRequest(arc, plan.finalId);
    // Written whole: a parent it names at level 0 is a contradiction, not a promotion.
    if (arc.action === 'overwrite' && hierarchy.get(arc.id)) hierarchy.update(arc.id, request, { asWritten: true });
    else hierarchy.create({ ...request, id: arc.id });
    written.set(arc.id, arc.index);
  }
  // Judged once, which also settles the level of each arc that follows its parent.
  return { hierarchy, written, problems: hierarchy.problemList() };
}

/**
 * What an arc's problem is about: the arc and the one it names beside it (its
 * parent, or the parent it does not fit), by the ids the document gives them
 * (a renamed copy is its original's), and whether it is the arc's place (its
 * parent and level) or its span.
 */
function arcSubject(problem: HierarchyProblem, original: (id: string) => string): string {
  const check = problem.kind === 'time-parent' || problem.kind === 'time-child' ? 'span' : 'place';
  return subjectOf('arc', check, original(problem.id), problem.other === undefined ? '' : original(problem.other));
}

/** Each arc the plan writes, by its final id, to the id the document gives it. */
function arcOrigins(plan: ImportPlan): Map<string, string> {
  const origins = new Map<string, string>();
  for (const arc of plan.arcs) if (arc.id !== '') origins.set(arc.id, arc.originalId);
  return origins;
}

/** Whether a moment falls outside an arc's span (not judged when either is unknown). */
function outsideOf(time: Date | undefined, arc: ArcNode | null): boolean {
  if (!time || !arc?.start || !arc.end) return false;
  return compareInstants(time, arc.start) < 0 || compareInstants(time, arc.end) > 0;
}

/**
 * The arc hierarchy the plan ends with, judged as every other write of an arc
 * is (`ArcHierarchyPlan`, the rules of the arc routes and the CLI): each arc
 * the plan writes against the parent it ends with -- one that exists, a
 * level below it, within its span -- and the arcs the graph keeps under one
 * whose span the plan changes; and each event against the arc it ends in:
 * one the plan writes, or one whose arc the plan writes, outside that arc's
 * final span is refused, and so is an event placed in an arc of the document
 * the import leaves out. What the graph already held out of place, the plan
 * not touching it, is left to the validator.
 */
function hierarchyRefusals(plan: ImportPlan, graph: ImportGraphState, { final }: CausalState): Refusal[] {
  if (!plan.arcHierarchy) return [];
  const { hierarchy, written, problems } = plan.arcHierarchy;
  const merge = plan.mode === 'merge';
  const refusals = new Refusals();
  const origins = arcOrigins(plan);
  const original = (id: string): string => origins.get(id) ?? id;
  for (const problem of problems) {
    const at = written.get(problem.id) ?? (problem.other !== undefined ? written.get(problem.other) : undefined);
    const arcs = [original(problem.id), ...(problem.other === undefined ? [] : [original(problem.other)])];
    refusals.add('ARC_HIERARCHY_VIOLATION', at === undefined ? '$.data.arcs' : `$.data.arcs[${at}]`, problem.message, {
      check: 'arc',
      arcs,
      subject: arcSubject(problem, original),
    });
  }

  // Each event against the arc it ends in, its dates in the graph's calendar.
  const when = momentText(plan.calendar);
  const naming = worldNaming(plan, graph);
  // An arc the document or the graph names that the graph will not end with:
  // one the import skips that the graph does not hold, or one `replace` drops.
  const known = new Set<string>([...graph.arcs.map((arc) => arc.id), ...plan.arcs.map((arc) => arc.originalId)]);
  // `arcIds`: each arc it is placed in, as its final id and the id it is named by.
  const judge = (
    eventId: string,
    time: Date | undefined,
    arcIds: Array<[string, string]>,
    path: string,
    finalId = eventId
  ): void => {
    for (const [arcId, named] of arcIds) {
      const arc = hierarchy.get(arcId);
      const about: About = {
        check: 'event-arc',
        event: eventId,
        arc: named,
        subject: subjectOf('event-arc', eventId, named),
      };
      if (!arc && known.has(arcId)) {
        refusals.add(
          'ARC_HIERARCHY_VIOLATION',
          path,
          `Event "${eventId}" is placed in arc "${arcId}", which the graph would not hold after the import (it skips it, or replaces the graph without it)`,
          about
        );
        continue;
      }
      if (arc && time && outsideOf(time, arc)) {
        refusals.add(
          'ARC_HIERARCHY_VIOLATION',
          path,
          `Event ${naming?.(finalId, time) ?? `"${eventId}" (${when(time)})`} falls outside arc "${arc.name}" (${when(arc.start)} to ${when(arc.end)})`,
          about
        );
      }
    }
  };
  const planned = new Set<string>();
  for (const event of plan.events) {
    if (event.action === 'skip' || event.id === '') continue;
    planned.add(event.id);
    judge(
      event.originalId,
      event.time,
      arcsOf(event.data.metadata).map((id) => [plan.finalId('arc', id), id]),
      `$.data.events[${event.index}].timestamp`,
      event.id
    );
  }
  if (merge && written.size > 0) {
    // The graph's own events in an arc the plan writes (a new span, say).
    for (const event of graph.events) {
      if (planned.has(event.id)) continue;
      const arcIds = arcsOf(event.metadata).filter((id) => written.has(id));
      if (arcIds.length === 0) continue;
      judge(
        event.id,
        final.get(event.id),
        arcIds.map((id) => [id, id]),
        `$.data.arcs[${written.get(arcIds[0]!)}]`
      );
    }
  }
  return refusals.list;
}

/**
 * The strongly connected components of a directed graph (Tarjan's, with its
 * own stack: a long chain must not overflow the call stack), each node to its
 * component's number.
 */
function stronglyConnected(next: ReadonlyMap<string, readonly string[]>): Map<string, number> {
  const order = new Map<string, number>();
  const low = new Map<string, number>();
  const component = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  let counter = 0;
  let components = 0;
  for (const start of next.keys()) {
    if (order.has(start)) continue;
    const frames: Array<{ node: string; child: number }> = [{ node: start, child: 0 }];
    order.set(start, counter);
    low.set(start, counter++);
    stack.push(start);
    onStack.add(start);
    while (frames.length > 0) {
      const frame = frames[frames.length - 1]!;
      const children = next.get(frame.node) ?? [];
      if (frame.child < children.length) {
        const child = children[frame.child++]!;
        if (!order.has(child)) {
          order.set(child, counter);
          low.set(child, counter++);
          stack.push(child);
          onStack.add(child);
          frames.push({ node: child, child: 0 });
        } else if (onStack.has(child)) {
          low.set(frame.node, Math.min(low.get(frame.node)!, order.get(child)!));
        }
        continue;
      }
      frames.pop();
      const parent = frames[frames.length - 1];
      if (parent) low.set(parent.node, Math.min(low.get(parent.node)!, low.get(frame.node)!));
      if (low.get(frame.node) === order.get(frame.node)) {
        let member: string;
        do {
          member = stack.pop()!;
          onStack.delete(member);
          component.set(member, components);
        } while (member !== frame.node);
        components++;
      }
    }
  }
  return component;
}

/** A directed graph from its edges, for {@link stronglyConnected}. */
function successors(edges: Iterable<{ from: string; to: string }>): Map<string, string[]> {
  const next = new Map<string, string[]>();
  for (const { from, to } of edges) {
    const list = next.get(from);
    if (list) list.push(to);
    else next.set(from, [to]);
  }
  return next;
}

/**
 * Cycles in the graph a plan ends with. A cause may share its effect's moment,
 * so links between events at one moment can close a loop, which no link in
 * order can (every other link moves forward in time). A cycle the import
 * closes -- through a link it writes, or a link the graph keeps between events
 * it re-dates to one moment -- is refused; one the graph already held is left
 * to the validator, as every write leaves it.
 */
function cycleRefusals(plan: ImportPlan, graph: ImportGraphState, { final, redated }: CausalState): Refusal[] {
  type Edge = { from: string; to: string; path?: string; label: [string, string]; about: About };
  const edges: Edge[] = [];
  const sameMoment = (cause: string, effect: string): boolean => {
    const [causeTime, effectTime] = [final.get(cause), final.get(effect)];
    return causeTime !== undefined && effectTime !== undefined && isSimultaneous(causeTime, effectTime);
  };
  for (const link of plan.links) {
    if (link.action === 'skip' || link.data.causeGraphId || link.data.effectGraphId) continue;
    if (!sameMoment(link.cause, link.effect)) continue;
    edges.push({
      from: link.cause,
      to: link.effect,
      path: `$.data.causalRelationships[${link.index}]`,
      label: [link.data.cause_event_id, link.data.effect_event_id],
      about: {
        check: 'cycle',
        event: link.data.cause_event_id,
        subject: subjectOf('cycle', 'link', String(link.index)),
      },
    });
  }
  if (plan.mode === 'merge') {
    // The graph's links the plan does not write over.
    const replaced = new Set(plan.links.filter((link) => link.action === 'overwrite').map((link) => link.id));
    for (const link of graph.relationships) {
      const { cause_event_id: cause, effect_event_id: effect, causeGraphId, effectGraphId } = link;
      if (replaced.has(link.id) || typeof cause !== 'string' || typeof effect !== 'string') continue;
      if (!isLocal(causeGraphId, plan.graphId) || !isLocal(effectGraphId, plan.graphId)) continue;
      if (!sameMoment(cause, effect)) continue;
      const moved = redated.get(cause) ?? redated.get(effect);
      edges.push({
        from: cause,
        to: effect,
        path: moved === undefined ? undefined : `$.data.events[${moved}].timestamp`,
        label: [cause, effect],
        about: { check: 'cycle', event: cause, subject: subjectOf('cycle', 'kept', cause, effect) },
      });
    }
  }
  if (!edges.some((edge) => edge.path)) return [];

  // A link closes a cycle when its two ends are in one component.
  const component = stronglyConnected(successors(edges));
  const refusals = new Refusals();
  const named = worldNaming(plan, graph);
  for (const edge of edges) {
    if (!edge.path || component.get(edge.from) !== component.get(edge.to)) continue;
    refusals.add(
      'CAUSAL_PARADOX',
      edge.path,
      named
        ? `Causal cycle detected: the link ${named(edge.from, final.get(edge.from))} -> ${named(edge.to, final.get(edge.to))} closes a cycle among events at the same moment`
        : `Causal cycle detected: the link "${edge.label[0]}" -> "${edge.label[1]}" closes a cycle among events at the same moment`,
      edge.about
    );
  }
  return refusals.list;
}

type Choice = SettledConflict;
/** One component of the links that could join events at one moment: its events, and its links. */
/**
 * The arc refusals that vary the same arcs above their own, searched as one
 * (see `ChoiceSearch.searchArcs`).
 */
interface ArcGroup {
  /** The arcs whose choices every member tries: those above the members, and any member arc with arcs below. */
  readonly shared: string[];
  /** Each member's subject: its arcs, and the one of them that is a leaf with a choice of its own, if any. */
  readonly members: Map<string, { readonly arcs: readonly string[]; readonly own?: string }>;
  cost?: number;
  searched: boolean;
  /** The members' subjects some choice clears; undefined when the search gave up. */
  cleared?: ReadonlySet<string>;
}

interface PossibleComponent {
  readonly events: string[];
  readonly links: PlannedLink[];
  readonly kept: Array<{ id: string; cause: string; effect: string }>;
}
/** A choice for some of the conflicts (`kind:id`); every other entity is as the plan settled it. */
type Assignment = ReadonlyMap<string, Choice>;
type ConflictKind = 'event' | 'arc' | 'relationship';

/**
 * How many combinations of choices one search tries at most (six entities
 * with three choices each), and how much work all the searches of one
 * judgement may do (in entities judged). Past either, a refusal is marked
 * `settleable` without trying: see {@link ChoiceSearch}.
 */
const MOST_COMBINATIONS = 729;
const SEARCH_BUDGET = 100_000;
/** How many arcs' choices one arc's search varies at most (each offers two at least, and 2^10 is past 729). */
const MOST_VARIED = 9;

/** The id a search gives an entity's renamed copy (a plan gives it a fresh one). */
const COPY = '\u0000copy\u0000';
const copyOf = (id: string): string => `${COPY}${id}`;

/**
 * Whether some choice on the conflicts of a merge clears a refusal, so the
 * import wizard, which checks before the choices are made, can tell a refusal
 * the conflict step can settle (a warning) from one it cannot (an error).
 *
 * The choices are those the conflict step offers: for each entity of the
 * document's with a conflict (an id the graph holds, or a new arc or event
 * outside its arc), keep the graph's (`skip`), write the document's over it
 * (`overwrite`), or add the document's as a copy (`rename`, which for an
 * entity the graph does not hold writes it under its own id). One choice
 * settles every conflict of an entity. A refusal is cleared by a combination
 * of choices when, the plan made with them, none of its subjects (see
 * `About`) is refused: the same link out of order, the same cycle link, the
 * same arc out of place or out of its parent's span, the same event outside
 * the same arc.
 *
 * Each check is tried on only the entities that can change it, exactly within
 * the bounds below:
 * - a link out of order: the link's own choice and its two events' (at most
 *   27 combinations, each judged on its own);
 * - an event outside its arc: the event's choice and the arc's (at most 9);
 * - a cycle at one moment: every choice in the component of links that could
 *   join events at one moment under some choice (outside it no choice adds
 *   or removes a link of the cycle);
 * - an arc out of place or out of span: the two arcs' choices and those of
 *   every arc above either, as the graph or the document places it (the
 *   level each follows, the cycle it is on and its parent all come from
 *   above), each combination judged by building the hierarchy again -- but
 *   of the arcs above, only those whose choice could move them (see
 *   `varyingArcs`: an arc the document gives in its place, its span alone
 *   new, moves nothing below it). The refusals that vary the same arcs above
 *   theirs share one search, so the leaves under one lineage cost one build
 *   of it per combination, not one each (see `searchArcs`);
 * - a link of the graph's out of order at a date the import writes over:
 *   always (keeping the graph's event keeps its date).
 *
 * Past {@link MOST_COMBINATIONS} for one search (or {@link MOST_VARIED} arcs
 * for an arc's), or {@link SEARCH_BUDGET} for all of them, a refusal is
 * marked settleable without trying, so the flag is exact only within these
 * bounds. Each search charges the budget before it builds its combinations,
 * and the components it searches are bucketed once, so one judgement does
 * work in the size of the document and the graph plus the bounded search.
 * The searches run cheapest first (see `clearsEach`), so one dear search
 * does not leave the cheap ones after it untried; and a search with no
 * conflict to vary answers that the refusal stands, charging nothing.
 * Marking without trying is the
 * safe direction: a refusal wrongly marked settleable lets the wizard pass
 * Validate and the import then refuses with its reasons (an extra step),
 * while one wrongly marked unsettleable blocks an import some choices allow.
 *
 * It judges each refusal on its own: two refusals that need opposite choices
 * are each settleable, though no one set of choices clears both.
 */
class ChoiceSearch {
  private readonly held: Record<ConflictKind, ReadonlySet<string>>;
  private readonly events = new Map<string, PlannedEvent>();
  private readonly arcs = new Map<string, PlannedEntity<ExportedArc>>();
  private readonly links = new Map<string, PlannedLink>();
  private readonly storedEvents = new Map<string, StoredRecord>();
  private readonly storedArcs = new Map<string, StoredRecord>();
  /** Where each of the graph's arcs is in its list. */
  private readonly storedArcOrder = new Map<string, number>();
  /** Every arc the document gives under an id, in its order. */
  private readonly givenArcs = new Map<string, Array<PlannedEntity<ExportedArc>>>();
  private readonly arcOrigins: Map<string, string>;
  private budget = SEARCH_BUDGET;
  /** How many searches gave up past a bound (see {@link SearchMeter}). */
  gaveUp = 0;
  /** Each arc's node under a choice. */
  private readonly nodes = new Map<string, ArcNode | null>();
  /** The links that could join events at one moment under some choice, and their components. */
  private possible?: {
    component: Map<string, number>;
    /** Per component: its events, and the links with both ends in it. */
    within: Map<number, PossibleComponent>;
  };
  /** Per arc, the arcs at or above it whose choice is tried (see `varyingArcs`). */
  private varying?: ReadonlyMap<string, readonly string[] | null>;
  /** Every arc the graph or the document names as a parent. */
  private parentsNamed?: Set<string>;
  /** The arc searches, by the arcs they share (see `arcGroup`), and each arc refusal's, by its subject. */
  private readonly arcGroups = new Map<string, ArcGroup>();
  private readonly arcGroupOf = new Map<string, ArcGroup | null | undefined>();
  /** The cycle subjects some choice clears, per component of `possible`. */
  private readonly cycleClears = new Map<number, ReadonlySet<string>>();
  /** Per component of `possible`, the entities its search varies (see `cycleEntities`). */
  private readonly cycleVaried = new Map<number, Array<readonly [ConflictKind, string]>>();
  /** Per component of `possible`, what its search would charge (see `cost`). */
  private readonly cycleCost = new Map<number, number>();
  /** Per arc, an estimate of how many arcs are at or above it (see `varyingArcs`). */
  private above?: ReadonlyMap<string, number>;

  constructor(
    private readonly plan: ImportPlan,
    private readonly graph: ImportGraphState,
    private readonly state: CausalState
  ) {
    this.held = {
      event: new Set(graph.events.map((entity) => entity.id)),
      arc: new Set(graph.arcs.map((entity) => entity.id)),
      relationship: new Set(graph.relationships.map((entity) => entity.id)),
    };
    const index = <T extends { originalId: string }>(list: readonly T[], into: Map<string, T>): void => {
      for (const entity of list)
        if (entity.originalId !== '' && !into.has(entity.originalId)) into.set(entity.originalId, entity);
    };
    index(plan.events, this.events);
    index(plan.arcs, this.arcs);
    index(plan.links, this.links);
    for (const event of graph.events) this.storedEvents.set(event.id, event);
    graph.arcs.forEach((arc, at) => {
      this.storedArcs.set(arc.id, arc);
      this.storedArcOrder.set(arc.id, at);
    });
    for (const arc of plan.arcs) {
      const list = this.givenArcs.get(arc.originalId);
      if (list) list.push(arc);
      else this.givenArcs.set(arc.originalId, [arc]);
    }
    this.arcOrigins = arcOrigins(plan);
  }

  /** The work charged to the budget so far. */
  get spent(): number {
    return SEARCH_BUDGET - this.budget;
  }

  /**
   * For each refusal, whether some choice clears it. The searches run
   * cheapest first (see `cost`), so that one search too dear for what is left
   * of the budget is marked untried, not every search after it.
   */
  clearsEach(refusals: ReadonlyArray<readonly About[]>): boolean[] {
    // Each arc refusal joins its group first, so that a group's cost counts every member.
    for (const about of refusals.flat()) if (about.check === 'arc') this.arcGroup(about.arcs, about.subject);
    const costs = refusals.map((about) => about.reduce((sum, each) => sum + this.cost(each), 0));
    const order = refusals.map((_, i) => i).sort((one, other) => costs[one]! - costs[other]! || one - other);
    const clears: boolean[] = [];
    for (const i of order) clears[i] = this.clears(refusals[i]!);
    return clears;
  }

  /**
   * What searching for a subject would charge the budget: nothing for a check
   * that is not charged (a link out of order, an event outside its arc, a
   * link the graph keeps), a search already made or one that is not tried
   * (no conflict to vary, or past {@link MOST_COMBINATIONS}); else its
   * combinations times the work of judging each. An estimate for the order
   * only: an arc's counts each arc above it once per path.
   */
  private cost(about: About): number {
    if (about.check === 'cycle') {
      const component = this.possibleLinks().component.get(about.event);
      if (component === undefined || this.cycleClears.has(component)) return 0;
      // Once per component: each of its refusals asks.
      let cost = this.cycleCost.get(component);
      if (cost === undefined) {
        const { links, kept } = this.possibleLinks().within.get(component)!;
        cost = this.combinations(this.cycleEntities(component)) * (links.length + kept.length + 1);
        this.cycleCost.set(component, cost);
      }
      return cost;
    }
    if (about.check === 'arc') {
      if (this.conflicted('arc', about.arcs[0]!) && !this.held.arc.has(about.arcs[0]!)) return 0;
      const group = this.arcGroup(about.arcs, about.subject);
      if (!group || group.searched) return 0;
      if (group.cost === undefined) {
        // Its lineage: its members, and the arcs above the deepest of them.
        let above = 1;
        for (const { arcs } of group.members.values())
          for (const id of arcs) above = Math.max(above, this.arcsAbove().get(id) ?? 1);
        const size = group.members.size + above;
        const combinations =
          (group.shared.length === 0 ? 1 : this.combinations(group.shared.map((id) => ['arc', id] as const))) *
          this.slots(group);
        group.cost = combinations === 0 ? 0 : size + combinations * (2 * size + 1);
      }
      return group.cost;
    }
    return 0;
  }

  /** How many combinations a search of these entities tries: 0 when none has a conflict, or past {@link MOST_COMBINATIONS}. */
  private combinations(entities: ReadonlyArray<readonly [ConflictKind, string]>): number {
    let count = 1;
    let open = 0;
    const seen = new Set<string>();
    for (const [kind, id] of entities) {
      const key = `${kind}:${id}`;
      if (seen.has(key) || !this.conflicted(kind, id)) continue;
      seen.add(key);
      open++;
      count *= this.options(kind, id).length;
      if (count > MOST_COMBINATIONS) return 0;
    }
    return open === 0 ? 0 : count;
  }

  /** Whether some choice clears every subject of a refusal (each on its own). */
  clears(about: readonly About[]): boolean {
    return about.every((each) => {
      switch (each.check) {
        case 'order':
          return this.clearsOrder(each.link);
        case 'kept-order':
          // Only an overwrite re-dates the graph's event; keeping it (skip) keeps its date.
          return true;
        case 'cycle':
          return this.clearsCycle(each.event, each.subject);
        case 'arc':
          return this.clearsArc(each.arcs, each.subject);
        case 'event-arc':
          return this.clearsEventArc(each.event, each.arc);
      }
    });
  }

  private planned(kind: ConflictKind): ReadonlyMap<string, PlannedEntity<unknown>> {
    return kind === 'event' ? this.events : kind === 'arc' ? this.arcs : this.links;
  }

  /** Whether the conflict step offers a choice on an entity: the document gives it, with a conflict. */
  private conflicted(kind: ConflictKind, id: string): boolean {
    return this.planned(kind).has(id) && (this.held[kind].has(id) || this.plan.settled?.has(`${kind}:${id}`) === true);
  }

  /** The choices that do different things: a copy of what the graph does not hold is the entity itself. */
  private options(kind: ConflictKind, id: string): Choice[] {
    return this.held[kind].has(id) ? ['skip', 'overwrite', 'rename'] : ['skip', 'overwrite'];
  }

  /** What an entity's choice is under an assignment: its own there, else the plan's. */
  private choice(kind: ConflictKind, id: string, assignment: Assignment): Choice {
    let chosen = assignment.get(`${kind}:${id}`);
    if (chosen === undefined) {
      const entity = this.planned(kind).get(id);
      if (!entity) return 'skip';
      if (kind === 'relationship' && (entity as PlannedLink).leftOut)
        chosen = this.plan.settled?.get(`relationship:${id}`) ?? 'overwrite';
      else chosen = entity.action === 'skip' ? 'skip' : entity.action === 'rename' ? 'rename' : 'overwrite';
    }
    return chosen === 'rename' && !this.held[kind].has(id) ? 'overwrite' : chosen;
  }

  /**
   * Every combination of choices on the conflicts among `entities`; undefined
   * past {@link MOST_COMBINATIONS}, or when judging each (`workEach`) would
   * overrun the budget, which is charged before any combination is made.
   * None when no entity has a conflict: the only combination is the plan's,
   * which is refused, so a search that can change nothing charges nothing.
   */
  private assignments(
    entities: ReadonlyArray<readonly [ConflictKind, string]>,
    workEach = 0
  ): Assignment[] | undefined {
    const open = new Map<string, readonly [ConflictKind, string]>();
    for (const [kind, id] of entities) if (this.conflicted(kind, id)) open.set(`${kind}:${id}`, [kind, id]);
    if (open.size === 0) return [];
    let count = 1;
    for (const [kind, id] of open.values()) count *= this.options(kind, id).length;
    if (count > MOST_COMBINATIONS) return this.giveUp();
    if (workEach > 0 && !this.spend(count * workEach)) return this.giveUp();
    let all: Array<Map<string, Choice>> = [new Map()];
    for (const [key, [kind, id]] of open)
      all = all.flatMap((assignment) => this.options(kind, id).map((choice) => new Map(assignment).set(key, choice)));
    return all;
  }

  /** A search past a bound: its refusals are marked without trying. */
  private giveUp(): undefined {
    this.gaveUp++;
    return undefined;
  }

  /** Charge a search's work to the budget; false when it would overrun it. */
  private spend(work: number): boolean {
    if (work > this.budget) return false;
    this.budget -= work;
    return true;
  }

  /** Where a link's end in this graph lands: the event or its copy, and its date; undefined when the graph does not end with it. */
  private end(id: string, assignment: Assignment): { node: string; time: Date | undefined } | undefined {
    const event = this.events.get(id);
    const choice = event ? this.choice('event', id, assignment) : 'skip';
    if (choice === 'skip') return this.held.event.has(id) ? { node: id, time: this.state.stored.get(id) } : undefined;
    if (choice === 'rename') return { node: copyOf(id), time: event!.time };
    return { node: id, time: event!.time ?? this.state.stored.get(id) };
  }

  /** The date a link the graph keeps reads for one of its events (a copy leaves the graph's event as it is). */
  private keptTime(id: string, assignment: Assignment): Date | undefined {
    const time = this.events.get(id)?.time;
    return time && this.choice('event', id, assignment) === 'overwrite' ? time : this.state.stored.get(id);
  }

  /** Whether the import writes over the graph's event with a date of its own. */
  private redates(id: string, assignment: Assignment): boolean {
    return (
      this.held.event.has(id) &&
      this.events.get(id)?.time !== undefined &&
      this.choice('event', id, assignment) === 'overwrite'
    );
  }

  /** Whether the document's link is written over the graph's of the same id. */
  private replaces(link: PlannedLink, assignment: Assignment): boolean {
    if (!this.held.relationship.has(link.originalId)) return false;
    if (this.choice('relationship', link.originalId, assignment) !== 'overwrite') return false;
    return (
      (!!link.data.causeGraphId || this.end(link.data.cause_event_id, assignment) !== undefined) &&
      (!!link.data.effectGraphId || this.end(link.data.effect_event_id, assignment) !== undefined)
    );
  }

  /** A link the document writes, out of order: skipped, or with an event kept, copied or left out, it may not be. */
  private clearsOrder(link: PlannedLink): boolean {
    if (this.conflicted('relationship', link.originalId)) return true;
    const { cause_event_id: cause, effect_event_id: effect } = link.data;
    for (const assignment of this.assignments([
      ['event', cause],
      ['event', effect],
    ])!) {
      const [from, to] = [this.end(cause, assignment), this.end(effect, assignment)];
      if (!from?.time || !to?.time || !isTemporalInversion(from.time, to.time)) return true;
    }
    return false;
  }

  /** An event outside its arc, or in one the graph will not hold. */
  private clearsEventArc(event: string, arc: string): boolean {
    for (const assignment of this.assignments([
      ['event', event],
      ['arc', arc],
    ])!)
      if (!this.placedOutside(event, arc, assignment)) return true;
    return false;
  }

  /** Whether an event is refused in an arc: the document's (or its copy), or the graph's own in an arc the plan writes. */
  private placedOutside(eventId: string, arcId: string, assignment: Assignment): boolean {
    const event = this.events.get(eventId);
    const choice = event ? this.choice('event', eventId, assignment) : 'skip';
    if (event && choice !== 'skip' && arcsOf(event.data.metadata).includes(arcId)) {
      const arc = this.arcNode(arcId, assignment);
      if (arc ? outsideOf(event.time, arc) : this.storedArcs.has(arcId) || this.arcs.has(arcId)) return true;
    }
    const stored = this.storedEvents.get(eventId);
    if (
      stored &&
      !(event && choice === 'overwrite') &&
      this.arcs.has(arcId) &&
      this.choice('arc', arcId, assignment) === 'overwrite' &&
      arcsOf(stored.metadata).includes(arcId)
    )
      return outsideOf(this.state.stored.get(eventId), this.arcNode(arcId, assignment));
    return false;
  }

  /** An arc as the plan with an assignment leaves it (its span is its own choice's alone); null when it is not there. */
  private arcNode(id: string, assignment: Assignment): ArcNode | null {
    const arc = this.arcs.get(id);
    const choice = arc ? this.choice('arc', id, assignment) : 'skip';
    const key = `${choice}\u0000${id}`;
    const known = this.nodes.get(key);
    if (known !== undefined) return known;
    const stored = this.storedArcs.get(id);
    let node: ArcNode | null = stored ? storedArcNode(stored) : null;
    if (arc && choice !== 'skip') {
      const overwrite = node !== null && choice === 'overwrite';
      const alone = new ArcHierarchyPlan(new Map(overwrite ? [[id, node!]] : []));
      const request = arcRequest(arc, (_kind, named) => named);
      if (overwrite) alone.update(id, request, { asWritten: true });
      else alone.create({ ...request, id: choice === 'rename' ? copyOf(id) : id });
      node = alone.get(choice === 'rename' ? copyOf(id) : id);
    }
    this.nodes.set(key, node);
    return node;
  }

  /** An arc out of place or out of its parent's span: answered by its group's search. */
  private clearsArc(arcs: readonly string[], subject: string): boolean {
    // A new arc with a conflict, skipped, is not there to be out of place.
    if (this.conflicted('arc', arcs[0]!) && !this.held.arc.has(arcs[0]!)) return true;
    const group = this.arcGroup(arcs, subject);
    if (group === undefined) return this.giveUp() ?? true;
    // Nothing that could move it has a choice: it stands.
    if (group === null) return false;
    const cleared = this.searchArcs(group);
    return cleared === undefined || cleared.has(subject);
  }

  /**
   * The search an arc refusal joins: null when no choice could move its arcs,
   * undefined past {@link MOST_VARIED}. Refusals that vary the same arcs, but
   * for a leaf of their own (an arc no arc names as its parent, whose choice
   * moves nothing but itself), share one, so that the leaves under one
   * lineage cost one search of it, not one each.
   */
  private arcGroup(arcs: readonly string[], subject: string): ArcGroup | null | undefined {
    if (this.arcGroupOf.has(subject)) return this.arcGroupOf.get(subject);
    const varied = this.variedArcs(arcs);
    let group: ArcGroup | null | undefined = varied === undefined ? undefined : null;
    if (varied && varied.length > 0) {
      const own = varied.includes(arcs[0]!) && !this.namedParents().has(arcs[0]!) ? arcs[0] : undefined;
      const shared = varied.filter((id) => id !== own).sort();
      const key = shared.join('\u0000');
      group = this.arcGroups.get(key);
      if (!group) this.arcGroups.set(key, (group = { shared, members: new Map(), searched: false }));
      group.members.set(subject, { arcs, own });
    }
    this.arcGroupOf.set(subject, group);
    return group;
  }

  /** How many choices a group tries for its members' own leaves: as many as the most any one offers. */
  private slots(group: ArcGroup): number {
    let slots = 1;
    for (const { own } of group.members.values())
      if (own !== undefined) slots = Math.max(slots, this.options('arc', own).length);
    return slots;
  }

  /**
   * The subjects of a group's members that some choice clears; undefined
   * when it gave up (past the combinations, or the budget). One build of the
   * hierarchy of every member's lineage per combination of the shared
   * choices and per slot, in which each member's own leaf takes its slot's
   * choice: the leaves are below no arc, so each member's arcs are as its own
   * lineage alone would leave them (see `lineage`), and every member is tried
   * with every choice of its own against every combination of the shared.
   */
  private searchArcs(group: ArcGroup): ReadonlySet<string> | undefined {
    if (group.searched) return group.cleared;
    group.searched = true;
    const members = [...group.members];
    const slots = this.slots(group);
    const shared = group.shared.map((id) => ['arc', id] as const);
    // Counted, and the budget asked, before anything is walked or made.
    const builds = (shared.length === 0 ? 1 : this.combinations(shared)) * slots;
    if (builds === 0 || builds > MOST_COMBINATIONS) return this.giveUp();
    // Each build holds every member's arcs at least: past what is left, give up at no cost.
    if (builds * (members.length + 1) > this.budget) return this.giveUp();
    const within = this.lineage(members.flatMap(([, { arcs }]) => arcs));
    if (!within) return this.giveUp();
    // In the order the whole hierarchy is built in: the graph's arcs as it lists them, the document's as it does.
    const stored = within
      .filter((id) => this.storedArcs.has(id))
      .sort((one, other) => this.storedArcOrder.get(one)! - this.storedArcOrder.get(other)!)
      .map((id) => this.storedArcs.get(id)!);
    const given = within.flatMap((id) => this.givenArcs.get(id) ?? []).sort((one, other) => one.index - other.index);
    if (!this.spend(builds * (stored.length + given.length + 1))) return this.giveUp();
    const tries: Assignment[] = shared.length === 0 ? [new Map()] : this.assignments(shared)!;
    const planned = (id: string): Choice => this.choice('arc', id, new Map());
    const cleared = new Set<string>();
    search: for (const assignment of tries) {
      const shared = new Map<string, Choice>();
      for (const id of group.shared) {
        const choice = this.choice('arc', id, assignment);
        if (choice !== planned(id)) shared.set(id, choice);
      }
      for (let slot = 0; slot < slots; slot++) {
        const changed = new Map(shared);
        for (const [, { own }] of members) {
          if (own === undefined) continue;
          const options = this.options('arc', own);
          const choice = this.choice(
            'arc',
            own,
            new Map([[`arc:${own}`, options[Math.min(slot, options.length - 1)]!]])
          );
          if (choice !== planned(own)) changed.set(own, choice);
        }
        // Only a choice that differs from the plan's changes the hierarchy (and with none, every refusal stands).
        if (changed.size === 0) continue;
        const problems = this.arcProblems(stored, given, changed);
        for (const [subject, { own }] of members)
          if (slot < (own === undefined ? 1 : this.options('arc', own).length) && !problems.has(subject))
            cleared.add(subject);
        if (cleared.size === members.length) break search;
      }
    }
    group.cleared = cleared;
    return cleared;
  }

  /** The parents an arc names: the graph's, and the document's. */
  private parentsOf(id: string): string[] {
    const stored = this.storedArcs.get(id);
    const given = this.arcs.get(id)?.data as unknown as Record<string, unknown> | undefined;
    const parents: string[] = [];
    for (const parent of [stored ? parentOf(stored) : null, given ? parentOf(given) : null])
      if (parent !== null && !parents.includes(parent)) parents.push(parent);
    return parents;
  }

  /**
   * The arcs whose choice is tried for a problem of these arcs: them, if they
   * have a conflict, and every arc above them whose choice could move them
   * (see `varyingArcs`). Undefined when there are more than a search tries.
   */
  private variedArcs(arcs: readonly string[]): string[] | undefined {
    const varying = this.varyingArcs();
    const varied = new Set<string>();
    for (const id of arcs) {
      if (this.conflicted('arc', id)) varied.add(id);
      const above = varying.get(id);
      if (above === null) return undefined;
      for (const each of above ?? []) varied.add(each);
    }
    return varied.size > MOST_VARIED ? undefined : [...varied];
  }

  /**
   * For each arc, the arcs at or above it, as the graph or the document places
   * each, whose choice could move it -- change its parent or its level, or
   * whether it is on a cycle of parents (null past {@link MOST_VARIED}):
   * - an arc with a conflict whose place a choice changes (not `placeFixed`);
   * - the graph's arc with a conflict that the document names as this one's
   *   parent (a copy of it takes this one under it), unless the document
   *   gives it at its place with a level (so the copy is where it is) and
   *   this one is new, or nothing below this one is out of level when it is
   *   written over (the move under the copy cascades: see `cascadesInert`);
   * - below either, any arc with a conflict at all: kept, it follows what
   *   moved above it, and written, it keeps the level the document gives.
   * An arc's span bounds its children's alone, and its children's problems
   * name it beside them, so it is tried for those.
   * Worked out once, over the components of the parent links (a cycle of
   * parents is one), parents before children, so that a wide tree under a
   * deep chain costs its arcs, not its arcs times its depth.
   */
  private varyingArcs(): ReadonlyMap<string, readonly string[] | null> {
    if (this.varying) return this.varying;
    const ids = new Set<string>([...this.storedArcs.keys(), ...this.arcs.keys()]);
    const edges: Array<{ from: string; to: string }> = [];
    for (const id of ids) for (const parent of this.parentsOf(id)) edges.push({ from: id, to: parent });
    const component = stronglyConnected(successors(edges));
    // Tarjan's numbers a component after every component it reaches: parents come first.
    const members = new Map<number, string[]>();
    let lone = component.size;
    for (const id of new Set([...ids, ...component.keys()])) {
      const at = component.get(id) ?? lone++;
      const list = members.get(at);
      if (list) list.push(id);
      else members.set(at, [id]);
    }
    // Children first: below each component, the first place the document writes an arc, and whether the graph
    // holds an arc out of level there; a cycle of parents is below itself.
    const firstBelow = new Map<number, number>();
    const misplacedBelow = new Set<number>();
    const cyclic = new Set<number>();
    for (const at of [...members.keys()].sort((one, other) => other - one)) {
      const group = members.get(at)!;
      if (group.length > 1 || group.some((id) => this.parentsOf(id).includes(id))) cyclic.add(at);
      for (const id of group) {
        const first = cyclic.has(at)
          ? -Infinity
          : Math.min(firstBelow.get(at) ?? Infinity, ...(this.givenArcs.get(id) ?? []).map((arc) => arc.index));
        const misplaced = cyclic.has(at) || misplacedBelow.has(at) || this.storedMisplaced(id);
        for (const parent of this.parentsOf(id)) {
          const theirs = component.get(parent)!;
          if (theirs === at) continue;
          firstBelow.set(theirs, Math.min(firstBelow.get(theirs) ?? Infinity, first));
          if (misplaced) misplacedBelow.add(theirs);
        }
      }
    }
    // Whether writing the graph's arc over under another parent id (a copy of the one it names) changes nothing
    // below it: `ArcHierarchyPlan.update` moves it and cascades, which re-levels only an arc below it out of level
    // by then -- one the graph holds so, or one the document writes before it.
    const cascadesInert = (id: string): boolean => {
      const at = component.get(id);
      const given = this.givenArcs.get(id) ?? [];
      if (at === undefined || given.length !== 1 || cyclic.has(at) || misplacedBelow.has(at)) return false;
      return (firstBelow.get(at) ?? Infinity) > given[0]!.index;
    };
    const varying = new Map<string, readonly string[] | null>();
    const counted = new Map<string, number>();
    for (const at of [...members.keys()].sort((one, other) => one - other)) {
      const group = members.get(at)!;
      let above: Set<string> | null = new Set<string>();
      let count = group.length;
      for (const id of group) {
        const given = this.arcs.get(id)?.data as unknown as Record<string, unknown> | undefined;
        const named = given ? parentOf(given) : null;
        for (const parent of this.parentsOf(id)) {
          if (above && parent === named && this.held.arc.has(parent) && this.conflicted('arc', parent)) {
            // A copy at the graph's arc's own place (its parent, and a level given) holds this one as it does --
            // created there (a new arc), or written over there with nothing below it to re-level.
            const level = (this.arcs.get(parent)?.data as unknown as Record<string, unknown> | undefined)?.level;
            const inert = !this.held.arc.has(id) || cascadesInert(id);
            if (!this.placeFixed(parent) || typeof level !== 'number' || !inert) above.add(parent);
          }
          if (component.get(parent) === at) continue;
          count = Math.min(count + (counted.get(parent) ?? 1), Number.MAX_SAFE_INTEGER);
          const theirs = varying.get(parent);
          if (theirs === null) above = null;
          else if (above) for (const each of theirs ?? []) above.add(each);
        }
      }
      for (const id of group) counted.set(id, count);
      if (above) {
        for (const id of group) if (this.conflicted('arc', id) && !this.placeFixed(id)) above.add(id);
        if (above.size > 0) for (const id of group) if (this.conflicted('arc', id)) above.add(id);
      }
      const result = above === null || above.size > MOST_VARIED ? null : [...above];
      for (const id of group) varying.set(id, result);
    }
    this.varying = varying;
    this.above = counted;
    return varying;
  }

  /** Per arc, how many arcs are at or above it, counting one once per path to it (an estimate, for `cost`). */
  private arcsAbove(): ReadonlyMap<string, number> {
    if (!this.above) this.varyingArcs();
    return this.above!;
  }

  /**
   * Whether no choice on an arc changes its place, with nothing above it
   * moved: the document gives the graph's arc under the parent the graph
   * holds it under, at the level it holds it at or none (its span may
   * differ). Kept, it is the graph's; written over, it keeps its parent and
   * level; copied, the copy is a new arc and the graph's stays. (The
   * document's arcs that name it then go under the copy, which can move what
   * is below them: `varyingArcs` judges that.)
   */
  private placeFixed(id: string): boolean {
    const stored = this.storedArcs.get(id);
    const given = this.arcs.get(id);
    if (!stored || !given) return false;
    const data = given.data as unknown as Record<string, unknown>;
    const level = typeof stored.level === 'number' ? stored.level : 0;
    if (typeof data.level === 'number' && data.level !== level) return false;
    return parentOf(data) === parentOf(stored);
  }

  /** Whether the graph holds an arc at a level that is not its parent's + 1 (as `ArcHierarchyPlan` reads it). */
  private storedMisplaced(id: string): boolean {
    const stored = this.storedArcs.get(id);
    const parent = stored ? parentOf(stored) : null;
    const above = parent === null ? undefined : this.storedArcs.get(parent);
    if (!stored || !above) return false;
    return storedArcNode(stored).level !== storedArcNode(above).level + 1;
  }

  /** Every arc the graph or the document names as a parent. */
  private namedParents(): ReadonlySet<string> {
    if (!this.parentsNamed) {
      this.parentsNamed = new Set<string>();
      for (const id of new Set([...this.storedArcs.keys(), ...this.arcs.keys()]))
        for (const parent of this.parentsOf(id)) this.parentsNamed.add(parent);
    }
    return this.parentsNamed;
  }

  /**
   * These arcs and every arc above them, as the graph or the document places
   * each: the hierarchy a search builds again. For a document that passes the
   * format check (`ImportService.validateFormat`), what the hierarchy says of
   * an arc -- its parent, its level (which may follow its parent's, or move
   * with an arc above it), whether it is on a cycle of parents, its span and
   * its parent's -- comes from these alone. An arc below can matter only when
   * the document creates an arc before the parent it names at a level that
   * does not follow it (`ArcHierarchyPlan.markFrom` then marks a parent that
   * does not exist yet), which the format check refuses. Undefined past the
   * budget.
   */
  private lineage(ids: readonly string[]): string[] | undefined {
    const seen = new Set(ids);
    const queue = [...seen];
    for (let next = 0; next < queue.length; next++) {
      if (!this.spend(1)) return undefined;
      for (const parent of this.parentsOf(queue[next]!)) {
        if (seen.has(parent)) continue;
        seen.add(parent);
        queue.push(parent);
      }
    }
    return queue;
  }

  /**
   * The subjects of the arc problems of the hierarchy a set of choices
   * leaves, built of these arcs alone (a lineage, or several: see `lineage`),
   * the graph's and the document's, each in its order.
   */
  private arcProblems(
    stored: ImportGraphState['arcs'],
    given: ReadonlyArray<PlannedEntity<ExportedArc>>,
    changed: ReadonlyMap<string, Choice>
  ): ReadonlySet<string> {
    const arcs = given.map((arc): PlannedEntity<ExportedArc> => {
      const choice = changed.get(arc.originalId);
      if (choice === undefined || arc.id === '') return arc;
      if (choice === 'skip') return { ...arc, action: 'skip', id: arc.originalId };
      if (choice === 'rename') return { ...arc, action: 'rename', id: copyOf(arc.originalId) };
      return { ...arc, action: this.held.arc.has(arc.originalId) ? 'overwrite' : 'new', id: arc.originalId };
    });
    const finalId = (kind: ImportEntityKind, id: string): string => {
      const choice = kind === 'arc' ? changed.get(id) : undefined;
      if (choice === undefined) return this.plan.finalId(kind, id);
      return choice === 'rename' ? copyOf(id) : id;
    };
    const { problems } = finalHierarchy(
      { mode: this.plan.mode, arcs, finalId },
      { ...this.graph, arcs: stored },
      undefined
    );
    const original = (id: string): string =>
      id.startsWith(COPY) ? id.slice(COPY.length) : (this.arcOrigins.get(id) ?? id);
    return new Set(problems.map((problem) => arcSubject(problem, original)));
  }

  /** A link that closes a cycle at one moment. */
  private clearsCycle(event: string, subject: string): boolean {
    const component = this.possibleLinks().component.get(event);
    if (component === undefined) return true;
    let clearable = this.cycleClears.get(component);
    if (!clearable) {
      clearable = this.clearableCycles(component);
      this.cycleClears.set(component, clearable);
    }
    return clearable.has(subject);
  }

  /**
   * Every link that could join two events at one moment under some choice
   * (each event at the graph's date or the document's), and the strongly
   * connected components they make. Every cycle under any choice lies within
   * one of these (a copy counted as its original).
   */
  private possibleLinks(): NonNullable<ChoiceSearch['possible']> {
    if (this.possible) return this.possible;
    const dates = (id: string): Date[] =>
      [this.state.stored.get(id), this.events.get(id)?.time].filter((time): time is Date => time !== undefined);
    const together = (cause: string, effect: string): boolean =>
      dates(cause).some((one) => dates(effect).some((other) => isSimultaneous(one, other)));
    const links = this.plan.links.filter(
      (link) =>
        !link.data.causeGraphId &&
        !link.data.effectGraphId &&
        together(link.data.cause_event_id, link.data.effect_event_id)
    );
    const kept: Array<{ id: string; cause: string; effect: string }> = [];
    for (const link of this.graph.relationships) {
      const { cause_event_id: cause, effect_event_id: effect, causeGraphId, effectGraphId } = link;
      if (typeof cause !== 'string' || typeof effect !== 'string') continue;
      if (!isLocal(causeGraphId, this.plan.graphId) || !isLocal(effectGraphId, this.plan.graphId)) continue;
      if (together(cause, effect)) kept.push({ id: link.id, cause, effect });
    }
    const component = stronglyConnected(
      successors([
        ...links.map((link) => ({ from: link.data.cause_event_id, to: link.data.effect_event_id })),
        ...kept.map((link) => ({ from: link.cause, to: link.effect })),
      ])
    );
    // Bucketed once, so each component's search reads only its own (a filter per component was quadratic).
    const within = new Map<number, PossibleComponent>();
    const bucket = (at: number): PossibleComponent => {
      let found = within.get(at);
      if (!found) within.set(at, (found = { events: [], links: [], kept: [] }));
      return found;
    };
    for (const [id, at] of component) bucket(at).events.push(id);
    for (const link of links) {
      const at = component.get(link.data.cause_event_id);
      if (at !== undefined && at === component.get(link.data.effect_event_id)) bucket(at).links.push(link);
    }
    for (const link of kept) {
      const at = component.get(link.cause);
      if (at !== undefined && at === component.get(link.effect)) bucket(at).kept.push(link);
    }
    this.possible = { component, within };
    return this.possible;
  }

  /** The entities whose choices can change the cycles in one component of `possible`. */
  private cycleEntities(component: number): ReadonlyArray<readonly [ConflictKind, string]> {
    const known = this.cycleVaried.get(component);
    if (known) return known;
    const { events, links, kept } = this.possibleLinks().within.get(component) ?? { events: [], links: [], kept: [] };
    const entities: Array<readonly [ConflictKind, string]> = [];
    for (const id of events) entities.push(['event', id]);
    for (const link of links) entities.push(['relationship', link.originalId]);
    for (const link of kept) {
      // The document's link of the same id: overwriting it takes the graph's away, unless its end is left out.
      const writes = this.links.get(link.id);
      if (writes)
        entities.push(
          ['relationship', writes.originalId],
          ['event', writes.data.cause_event_id],
          ['event', writes.data.effect_event_id]
        );
    }
    this.cycleVaried.set(component, entities);
    return entities;
  }

  /** The cycle subjects in one component that some combination of its choices clears. */
  private clearableCycles(component: number): ReadonlySet<string> {
    const { links, kept } = this.possibleLinks().within.get(component) ?? { links: [], kept: [] };
    const subjects = new Set([
      ...links.map((link) => subjectOf('cycle', 'link', String(link.index))),
      ...kept.map((link) => subjectOf('cycle', 'kept', link.cause, link.effect)),
    ]);
    const tries = this.assignments(this.cycleEntities(component), links.length + kept.length + 1);
    if (!tries) return subjects;
    const cleared = new Set<string>();
    for (const assignment of tries) {
      const closing = this.cyclesUnder(assignment, links, kept);
      for (const subject of subjects) if (!closing.has(subject)) cleared.add(subject);
      if (cleared.size === subjects.size) break;
    }
    return cleared;
  }

  /** The cycle subjects refused under an assignment, among these links. */
  private cyclesUnder(
    assignment: Assignment,
    links: readonly PlannedLink[],
    kept: ReadonlyArray<{ id: string; cause: string; effect: string }>
  ): Set<string> {
    const edges: Array<{ from: string; to: string; subject: string; judged: boolean }> = [];
    for (const link of links) {
      if (this.choice('relationship', link.originalId, assignment) === 'skip') continue;
      const [from, to] = [
        this.end(link.data.cause_event_id, assignment),
        this.end(link.data.effect_event_id, assignment),
      ];
      if (!from?.time || !to?.time || !isSimultaneous(from.time, to.time)) continue;
      edges.push({
        from: from.node,
        to: to.node,
        subject: subjectOf('cycle', 'link', String(link.index)),
        judged: true,
      });
    }
    for (const link of kept) {
      const writes = this.links.get(link.id);
      if (writes && this.replaces(writes, assignment)) continue;
      const [from, to] = [this.keptTime(link.cause, assignment), this.keptTime(link.effect, assignment)];
      if (!from || !to || !isSimultaneous(from, to)) continue;
      edges.push({
        from: link.cause,
        to: link.effect,
        subject: subjectOf('cycle', 'kept', link.cause, link.effect),
        judged: this.redates(link.cause, assignment) || this.redates(link.effect, assignment),
      });
    }
    const component = stronglyConnected(successors(edges));
    return new Set(
      edges
        .filter((edge) => edge.judged && component.get(edge.from) === component.get(edge.to))
        .map((edge) => edge.subject)
    );
  }
}
