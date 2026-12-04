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

import { toInstant } from '@althistory/calendar';
import * as crypto from 'crypto';
import { type CausalPair, isSimultaneous, isTemporalInversion, newlyInvertedLinks } from '@/utils/causalOrder';
import type { AlthistoryExport, ExportedArc, ExportedEvent, ExportedPressure, ExportedRelationship } from './ExportService';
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

export interface ImportPlan {
  readonly mode: ImportMode;
  /** The graph it goes into, or undefined for a new one. */
  readonly graphId: string | undefined;
  readonly events: readonly PlannedEvent[];
  readonly arcs: readonly PlannedEntity<ExportedArc>[];
  readonly links: readonly PlannedLink[];
  readonly pressures: readonly PlannedEntity<ExportedPressure>[];
  /** The id an entity the document names ends with: its copy's when it is renamed, else its own. */
  finalId(kind: ImportEntityKind, originalId: string): string;
  /** `replace`: what the graph holds that the document does not name, deleted. */
  readonly deletes: { events: string[]; arcs: string[]; relationships: string[]; pressures: string[] };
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
  const decide = (kind: ImportEntityKind, id: string): { action: PlannedAction; id: string } => {
    const settled = id === '' ? undefined : input.settle(kind, id);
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
  const finalId = (kind: ImportEntityKind, originalId: string): string => renamed.get(key(kind, originalId)) ?? originalId;

  // Arcs first: an event in a renamed arc follows it to the copy.
  const arcs = entries<ExportedArc>(data.arcs).map(({ entity, index }) => ({ index, originalId: entity.id, ...decide('arc', entity.id), data: entity }));
  const events = entries<ExportedEvent>(data.events).map(({ entity, index }) => ({
    index,
    originalId: entity.id,
    ...decide('event', entity.id),
    data: entity,
    time: instantOf(entity.timestamp),
  }));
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
    const missing = !link.causeGraphId && !present.has(cause) ? 'cause' : !link.effectGraphId && !present.has(effect) ? 'effect' : undefined;
    if (missing) {
      const eventId = missing === 'cause' ? link.cause_event_id : link.effect_event_id;
      return { index, originalId: entity.id, action: 'skip', id: entity.id, data: link, cause, effect, leftOut: { end: missing, eventId } };
    }
    return { index, originalId: entity.id, ...decide('relationship', entity.id), data: link, cause, effect };
  });
  const pressures = entries<ExportedPressure>(data.inferredPressures).map(({ entity, index }) => ({
    index,
    originalId: entity.id,
    ...decide('pressure', entity.id),
    data: entity,
  }));

  const deletes = { events: [] as string[], arcs: [] as string[], relationships: [] as string[], pressures: [] as string[] };
  if (mode === 'replace') {
    // The graph becomes the document: what it does not write goes.
    const written = (list: ReadonlyArray<{ id: string; action: PlannedAction }>): Set<string> =>
      new Set(list.filter((entity) => entity.action !== 'skip').map((entity) => entity.id));
    const gone = (stored: StoredRecord[], kept: Set<string>): string[] => stored.filter((entity) => !kept.has(entity.id)).map((entity) => entity.id);
    deletes.events = gone(graph.events, written(events));
    deletes.arcs = gone(graph.arcs, written(arcs));
    deletes.relationships = gone(graph.relationships, written(links));
    deletes.pressures = gone(graph.pressures, written(pressures));
  }

  return { mode, graphId: target, events, arcs, links, pressures, finalId, deletes };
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
  const refuse = (path: string, causeId: string, effectId: string): void => {
    const message = `Causal paradox: cause event (${causeId}) occurs after effect event (${effectId})`;
    if (said.has(`${path}\u0000${message}`)) return;
    said.add(`${path}\u0000${message}`);
    errors.push({ path, message, code: 'CAUSAL_PARADOX' });
  };

  for (const link of plan.links) {
    if (link.action === 'skip' || link.data.causeGraphId || link.data.effectGraphId) continue;
    const [causeTime, effectTime] = [final.get(link.cause), final.get(link.effect)];
    if (causeTime && effectTime && isTemporalInversion(causeTime, effectTime)) {
      refuse(`$.data.causalRelationships[${link.index}]`, link.data.cause_event_id, link.data.effect_event_id);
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
    for (const link of newlyInvertedLinks(kept, (id) => stored.get(id), (id) => final.get(id))) {
      const moved = redated.get(link.cause_event_id) ?? redated.get(link.effect_event_id)!;
      refuse(`$.data.events[${moved}].timestamp`, link.cause_event_id, link.effect_event_id);
    }
  }
  if (errors.length > 0) return errors;
  return cycleErrors(plan, graph, final, redated);
}

/**
 * Cycles in the graph a plan ends with. A cause may share its effect's moment,
 * so links between events at one moment can close a loop, which no link in
 * order can (every other link moves forward in time). A cycle the import
 * closes -- through a link it writes, or a link the graph keeps between events
 * it re-dates to one moment -- is refused; one the graph already held is left
 * to the validator, as every write leaves it.
 */
function cycleErrors(plan: ImportPlan, graph: ImportGraphState, final: ReadonlyMap<string, Date>, redated: ReadonlyMap<string, number>): ImportError[] {
  type Edge = { cause: string; effect: string; path?: string; label: [string, string] };
  const edges: Edge[] = [];
  const sameMoment = (cause: string, effect: string): boolean => {
    const [causeTime, effectTime] = [final.get(cause), final.get(effect)];
    return causeTime !== undefined && effectTime !== undefined && isSimultaneous(causeTime, effectTime);
  };
  for (const link of plan.links) {
    if (link.action === 'skip' || link.data.causeGraphId || link.data.effectGraphId) continue;
    if (sameMoment(link.cause, link.effect)) {
      edges.push({ cause: link.cause, effect: link.effect, path: `$.data.causalRelationships[${link.index}]`, label: [link.data.cause_event_id, link.data.effect_event_id] });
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
      edges.push({ cause, effect, path: moved === undefined ? undefined : `$.data.events[${moved}].timestamp`, label: [cause, effect] });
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

  const errors: ImportError[] = [];
  const said = new Set<string>();
  for (const edge of edges) {
    if (!edge.path || component.get(edge.cause) !== component.get(edge.effect)) continue;
    const message = `Causal cycle detected: the link "${edge.label[0]}" -> "${edge.label[1]}" closes a cycle among events at the same moment`;
    if (said.has(`${edge.path}\u0000${message}`)) continue;
    said.add(`${edge.path}\u0000${message}`);
    errors.push({ path: edge.path, message, code: 'CAUSAL_PARADOX' });
  }
  return errors;
}
