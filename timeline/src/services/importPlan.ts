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
   * The document's entities a conflict was raised for (`kind:originalId`):
   * an id the graph holds, or a new arc outside its parent. A choice on one
   * of them may change the judgement.
   */
  readonly conflicted?: ReadonlySet<string>;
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
  const conflicted = new Set<string>();
  const decide = (kind: ImportEntityKind, id: string): { action: PlannedAction; id: string } => {
    const settled = id === '' ? undefined : input.settle(kind, id);
    if (settled !== undefined) conflicted.add(`${kind}:${id}`);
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
    conflicted,
  };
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
 */
export function judgeImportPlan(plan: ImportPlan, graph: ImportGraphState): ImportError[] {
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

  const errors: ImportError[] = [];
  const said = new Set<string>();
  const settle = settleableOf(plan, graph);
  const refuse = (path: string, causeId: string, effectId: string, settleable: boolean): void => {
    const message = `Causal paradox: cause event (${causeId}) occurs after effect event (${effectId})`;
    if (said.has(`${path}\u0000${message}`)) return;
    said.add(`${path}\u0000${message}`);
    errors.push({ path, message, code: 'CAUSAL_PARADOX', ...(settleable ? { settleable: true } : {}) });
  };

  for (const link of plan.links) {
    if (link.action === 'skip' || link.data.causeGraphId || link.data.effectGraphId) continue;
    const [causeTime, effectTime] = [final.get(link.cause), final.get(link.effect)];
    if (causeTime && effectTime && isTemporalInversion(causeTime, effectTime)) {
      const settleable =
        settle.link(link.originalId) ||
        settle.event(link.data.cause_event_id) ||
        settle.event(link.data.effect_event_id);
      refuse(
        `$.data.causalRelationships[${link.index}]`,
        link.data.cause_event_id,
        link.data.effect_event_id,
        settleable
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
      // A link the graph keeps, out of order only at a date the import writes over: keeping the graph's date settles it.
      refuse(`$.data.events[${moved}].timestamp`, link.cause_event_id, link.effect_event_id, true);
    }
  }
  if (errors.length > 0) return errors;
  return [...cycleErrors(plan, graph, final, redated, settle), ...hierarchyErrors(plan, graph, final, settle)];
}

/**
 * Whether a choice could change a refusal: one that involves an entity of
 * the document's with a conflict the user settles (in a merge): an id the
 * graph already holds, or a new arc outside its parent. A refusal that
 * involves only entities without one stands whatever is chosen. The wizard checks a merge
 * before the choices are made, and shows only these as warnings.
 */
interface Settleable {
  event(id: string): boolean;
  arc(id: string): boolean;
  link(id: string): boolean;
}
function settleableOf(plan: ImportPlan, graph: ImportGraphState): Settleable {
  if (plan.mode !== 'merge') return { event: () => false, arc: () => false, link: () => false };
  // Every entity of the document's with a conflict the user settles (an id
  // the graph holds, or a new arc outside its parent), and every one the
  // graph holds that the document gives.
  const conflicted = (
    kind: ImportEntityKind,
    planned: ReadonlyArray<{ originalId: string }>,
    held: StoredRecord[]
  ): Set<string> => {
    const holds = new Set(held.map((entity) => entity.id));
    return new Set(
      planned
        .map((entity) => entity.originalId)
        .filter((id) => id !== '' && (holds.has(id) || plan.conflicted?.has(`${kind}:${id}`)))
    );
  };
  const events = conflicted('event', plan.events, graph.events);
  const arcs = conflicted('arc', plan.arcs, graph.arcs);
  const links = conflicted('relationship', plan.links, graph.relationships);
  // A renamed copy is the conflicted original's.
  const original = new Map<string, string>();
  for (const arc of plan.arcs) original.set(arc.id, arc.originalId);
  for (const event of plan.events) original.set(`event:${event.id}`, event.originalId);
  return {
    event: (id) => events.has(original.get(`event:${id}`) ?? id),
    arc: (id) => arcs.has(original.get(id) ?? id),
    link: (id) => links.has(id),
  };
}

/** The parent an arc names: its `parent_arc_id`, else its metadata's `parentArcId` (the order the export reads). */
function parentOf(arc: Record<string, unknown>): string | null {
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
function hierarchyErrors(
  plan: ImportPlan,
  graph: ImportGraphState,
  final: ReadonlyMap<string, Date>,
  settle: Settleable
): ImportError[] {
  if (!plan.arcHierarchy) return [];
  return hierarchyProblems(plan, graph, final, plan.arcHierarchy, settle);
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
  const merge = plan.mode === 'merge';
  const nodes = new Map<string, ArcNode>();
  if (merge) {
    for (const arc of graph.arcs) {
      const parent = parentOf(arc);
      nodes.set(arc.id, {
        id: arc.id,
        name: typeof arc.name === 'string' ? arc.name : arc.id,
        level: typeof arc.level === 'number' ? arc.level : 0,
        parent,
        metaParent: parent,
        start: instantOf(arc.start_time),
        end: instantOf(arc.end_time),
      });
    }
  }
  const hierarchy = new ArcHierarchyPlan(nodes, momentText(calendar));
  const written = new Map<string, number>();
  for (const arc of plan.arcs) {
    if (arc.action === 'skip' || arc.id === '') continue;
    const named = parentOf(arc.data as unknown as Record<string, unknown>);
    const request = {
      name: arc.data.name,
      // Without a level it follows its parent, as an arc route places it.
      level: typeof arc.data.level === 'number' ? arc.data.level : undefined,
      start_time: arc.data.start_time,
      end_time: arc.data.end_time,
      parent_arc_id: named === null ? null : plan.finalId('arc', named),
    };
    // Written whole: a parent it names at level 0 is a contradiction, not a promotion.
    if (arc.action === 'overwrite' && hierarchy.get(arc.id)) hierarchy.update(arc.id, request, { asWritten: true });
    else hierarchy.create({ id: arc.id, ...request });
    written.set(arc.id, arc.index);
  }
  // Judged once, which also settles the level of each arc that follows its parent.
  return { hierarchy, written, problems: hierarchy.problemList() };
}

function hierarchyProblems(
  plan: ImportPlan,
  graph: ImportGraphState,
  final: ReadonlyMap<string, Date>,
  { hierarchy, written, problems }: FinalHierarchy,
  settle: Settleable
): ImportError[] {
  const merge = plan.mode === 'merge';
  const errors: ImportError[] = [];
  const said = new Set<string>();
  const refuse = (path: string, message: string, settleable: boolean): void => {
    if (said.has(`${path}\u0000${message}`)) return;
    said.add(`${path}\u0000${message}`);
    errors.push({ path, message, code: 'ARC_HIERARCHY_VIOLATION', ...(settleable ? { settleable: true } : {}) });
  };
  for (const problem of problems) {
    const at = written.get(problem.id) ?? (problem.other !== undefined ? written.get(problem.other) : undefined);
    const settleable = settle.arc(problem.id) || (problem.other !== undefined && settle.arc(problem.other));
    refuse(at === undefined ? '$.data.arcs' : `$.data.arcs[${at}]`, problem.message, settleable);
  }

  // Each event against the arc it ends in, its dates in the graph's calendar.
  const when = momentText(plan.calendar);
  // An arc the document or the graph names that the graph will not end with:
  // one the import skips that the graph does not hold, or one `replace` drops.
  const known = new Set<string>([...graph.arcs.map((arc) => arc.id), ...plan.arcs.map((arc) => arc.originalId)]);
  const judge = (
    eventId: string,
    time: Date | undefined,
    arcIds: string[],
    path: string,
    eventSettleable: boolean
  ): void => {
    for (const arcId of arcIds) {
      const arc = hierarchy.get(arcId);
      const settleable = eventSettleable || settle.arc(arcId);
      if (!arc && known.has(arcId)) {
        refuse(
          path,
          `Event "${eventId}" is placed in arc "${arcId}", which the graph would not hold after the import (it skips it, or replaces the graph without it)`,
          settleable
        );
        continue;
      }
      if (!arc || !arc.start || !arc.end || !time) continue;
      if (compareInstants(time, arc.start) < 0 || compareInstants(time, arc.end) > 0) {
        refuse(
          path,
          `Event "${eventId}" (${when(time)}) falls outside arc "${arc.name}" (${when(arc.start)} to ${when(arc.end)})`,
          settleable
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
      arcsOf(event.data.metadata).map((id) => plan.finalId('arc', id)),
      `$.data.events[${event.index}].timestamp`,
      settle.event(event.id)
    );
  }
  if (merge && written.size > 0) {
    // The graph's own events in an arc the plan writes (a new span, say).
    for (const event of graph.events) {
      if (planned.has(event.id)) continue;
      const arcIds = arcsOf(event.metadata).filter((id) => written.has(id));
      if (arcIds.length === 0) continue;
      judge(event.id, final.get(event.id), arcIds, `$.data.arcs[${written.get(arcIds[0]!)}]`, false);
    }
  }
  return errors;
}

/**
 * Cycles in the graph a plan ends with. A cause may share its effect's moment,
 * so links between events at one moment can close a loop, which no link in
 * order can (every other link moves forward in time). A cycle the import
 * closes -- through a link it writes, or a link the graph keeps between events
 * it re-dates to one moment -- is refused; one the graph already held is left
 * to the validator, as every write leaves it.
 */
function cycleErrors(
  plan: ImportPlan,
  graph: ImportGraphState,
  final: ReadonlyMap<string, Date>,
  redated: ReadonlyMap<string, number>,
  settle: Settleable
): ImportError[] {
  type Edge = { cause: string; effect: string; path?: string; label: [string, string]; settleable: boolean };
  const edges: Edge[] = [];
  const sameMoment = (cause: string, effect: string): boolean => {
    const [causeTime, effectTime] = [final.get(cause), final.get(effect)];
    return causeTime !== undefined && effectTime !== undefined && isSimultaneous(causeTime, effectTime);
  };
  for (const link of plan.links) {
    if (link.action === 'skip' || link.data.causeGraphId || link.data.effectGraphId) continue;
    if (sameMoment(link.cause, link.effect)) {
      const settleable = settle.link(link.originalId) || settle.event(link.cause) || settle.event(link.effect);
      edges.push({
        cause: link.cause,
        effect: link.effect,
        path: `$.data.causalRelationships[${link.index}]`,
        label: [link.data.cause_event_id, link.data.effect_event_id],
        settleable,
      });
    }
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
      // A link of the graph's the document gives under its id: the choice on
      // that conflict (overwrite it, or skip it) may break the cycle.
      edges.push({
        cause,
        effect,
        path: moved === undefined ? undefined : `$.data.events[${moved}].timestamp`,
        label: [cause, effect],
        settleable: moved !== undefined || settle.link(link.id) || settle.event(cause) || settle.event(effect),
      });
    }
  }
  if (!edges.some((edge) => edge.path)) return [];

  // The strongly connected components of the same-moment links (Tarjan's,
  // with its own stack: a long chain must not overflow the call stack). A
  // link closes a cycle when its two ends are in one component.
  const next = new Map<string, string[]>();
  for (const edge of edges) {
    const effects = next.get(edge.cause);
    if (effects) effects.push(edge.effect);
    else next.set(edge.cause, [edge.effect]);
  }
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

  // A cycle a choice could break: one of its links, or one of its events,
  // is in a conflict the user settles.
  const settleableComponents = new Set<number>();
  for (const edge of edges)
    if (edge.settleable && component.get(edge.cause) === component.get(edge.effect))
      settleableComponents.add(component.get(edge.cause)!);
  const errors: ImportError[] = [];
  const said = new Set<string>();
  for (const edge of edges) {
    if (!edge.path || component.get(edge.cause) !== component.get(edge.effect)) continue;
    const message = `Causal cycle detected: the link "${edge.label[0]}" -> "${edge.label[1]}" closes a cycle among events at the same moment`;
    if (said.has(`${edge.path}\u0000${message}`)) continue;
    said.add(`${edge.path}\u0000${message}`);
    const settleable = settleableComponents.has(component.get(edge.cause)!);
    errors.push({ path: edge.path, message, code: 'CAUSAL_PARADOX', ...(settleable ? { settleable: true } : {}) });
  }
  return errors;
}
