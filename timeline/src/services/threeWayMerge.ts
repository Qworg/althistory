/**
 * The merge itself: two graphs and the version they had in common, combined
 * record by record. Nothing here reads or writes a store.
 *
 * A record changed on one side only takes that side's state, a deletion
 * included. One changed on both, differently, is a conflict; so is one that a
 * side deleted and the other changed or newly built on.
 *
 * **What a deletion takes with it follows the deletion.** Deleting an event
 * deletes its links; deleting an arc lets go of its events and moves its child
 * arcs up; both release the pressures that name them. Those are not edits a
 * person made to the links, events and arcs, so before comparing, each side is
 * read as if the deletion had left them alone (`beforeCascades`), and once the
 * outcome is known they are applied to it (`afterDeletions`). So an event that
 * is kept keeps its links, and one edited on one side while the other deleted
 * its arc is an edit and a deletion, not a conflict.
 *
 * **An arc's level follows from its parent.** It is one more than the parent's,
 * so moving an arc, or deleting one, changes the level of everything below it.
 * Those are not edits either: a level that fits its parent is left out of every
 * comparison, and once each arc's parent is known the levels are set from the
 * top down.
 *
 * With no common version (`bases: null`) nobody can say who changed what: every
 * difference is a conflict, a record only the source has is added, and nothing
 * is deleted.
 */

import { isDeepStrictEqual } from 'util';
import { toAxisTime } from '@althistory/calendar';
import type { EntityChanges, ResolvedGraphData } from '../repositories/VersionRepository';
import type { EntityType, ManualResolution, MergeChange, MergeConflict } from '../models/Graph';

type Entity = Record<string, unknown>;
type Tree = Record<EntityType, Map<string, Entity>>;

const KINDS = [
  ['event', 'events'],
  ['arc', 'arcs'],
  ['relationship', 'relationships'],
  ['pressure', 'pressures'],
] as const;

export interface ThreeWayInput {
  /**
   * The newest common versions, usually one; null for a two-way merge. A record
   * they disagree on has no one original, so it is a conflict where the sides differ.
   */
  bases: readonly ResolvedGraphData[] | null;
  target: ResolvedGraphData;
  source: ResolvedGraphData;
  targetGraphId: string;
  sourceGraphId: string;
  /**
   * Links each side deleted by themselves, before (or without) an event they
   * joined: a deletion of its own, not one that follows the event's.
   */
  deletedLinks?: Record<'target' | 'source', ReadonlySet<string>>;
  /** The choice for a record by `type:id`: for a conflict, or one that differs between the two. */
  choose: (key: string, conflict: MergeConflict | undefined) => ManualResolution | undefined;
}

export interface ThreeWayResult {
  conflicts: MergeConflict[];
  merged: ResolvedGraphData;
  /** What the target needs to become `merged`. */
  changes: EntityChanges;
}

export const recordKey = (type: EntityType, id: string): string => `${type}:${id}`;

function toTree(data: ResolvedGraphData): Tree {
  return {
    event: new Map(Object.entries(data.events)),
    arc: new Map(Object.entries(data.arcs)),
    relationship: new Map(Object.entries(data.relationships)),
    pressure: new Map(Object.entries(data.pressures)),
  };
}

function fromTree(tree: Tree): ResolvedGraphData {
  return {
    events: Object.fromEntries(tree.event),
    arcs: Object.fromEntries(tree.arc),
    relationships: Object.fromEntries(tree.relationship),
    pressures: Object.fromEntries(tree.pressure),
  };
}

function metadataOf(entity: Entity | undefined): Entity {
  const metadata = entity?.metadata;
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? (metadata as Entity) : {};
}

const named = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

/** An arc's parent, as the export reads it: the field, else what its metadata records. */
export function parentOfArc(arc: Entity | undefined): string | null {
  return named(arc?.parent_arc_id) ?? named(metadataOf(arc).parentArcId);
}

/** The arc an event is placed in. */
export function arcOfEvent(event: Entity | undefined): string | null {
  const metadata = metadataOf(event);
  return named(metadata.arcId) ?? named(metadata.arc_id);
}

const INSTANTS: Partial<Record<EntityType, readonly string[]>> = {
  event: ['timestamp'],
  arc: ['start_time', 'end_time'],
};

/**
 * A record with every spelling of one state made one: an absent field and a
 * null one, no metadata and empty metadata, an arc's parent in its field or in
 * its metadata, and two spellings of one instant. An edit through the app
 * rewrites the whole record and may change any of these without meaning to.
 */
function plain(type: EntityType, entity: Entity): Entity {
  const out: Entity = {};
  for (const [field, value] of Object.entries(entity)) {
    if (value === undefined || value === null || field === 'metadata' || field === 'parent_arc_id') continue;
    out[field] = INSTANTS[type]?.includes(field) ? (toAxisTime(value) ?? value) : value;
  }
  if (type === 'arc') {
    const { parentArcId: _recorded, ...metadata } = metadataOf(entity);
    const field = entity.parent_arc_id;
    // A field that is no id at all is not "no parent": the checks on the result refuse it.
    const parent = typeof field === 'string' || field === undefined || field === null ? parentOfArc(entity) : field;
    if (parent !== null) out.parent_arc_id = parent;
    if (Object.keys(metadata).length > 0) out.metadata = metadata;
  } else if (entity.metadata && Object.keys(metadataOf(entity)).length > 0) {
    out.metadata = metadataOf(entity);
  }
  return out;
}

/** Whether two states of a record are one: both absent, or the same but for spelling. */
export function sameRecord(type: EntityType, a: Entity | undefined, b: Entity | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return isDeepStrictEqual(plain(type, a), plain(type, b));
}

/** The events a link joins, those of other graphs left out (`own`: the graphs whose events these are). */
function endsOf(link: Entity, own: ReadonlySet<string>): string[] {
  const here = (graph: unknown): boolean => !named(graph) || own.has(graph as string);
  const ends: string[] = [];
  if (here(link.causeGraphId) && named(link.cause_event_id)) ends.push(link.cause_event_id as string);
  if (here(link.effectGraphId) && named(link.effect_event_id)) ends.push(link.effect_event_id as string);
  return ends;
}

/** An arc's ancestors, nearest first, reading each from `find`; stops at one not found, or a loop. */
function ancestorsOf(arc: Entity, find: (id: string) => Entity | undefined): string[] {
  const chain: string[] = [];
  let parent = parentOfArc(arc);
  while (parent && !chain.includes(parent)) {
    chain.push(parent);
    parent = parentOfArc(find(parent));
  }
  return chain;
}

function placed(arc: Entity, parent: string | null): Entity {
  const { parentArcId: recorded, ...metadata } = metadataOf(arc);
  const next: Entity = { ...arc };
  if (parent || 'parent_arc_id' in arc) next.parent_arc_id = parent;
  if (recorded !== undefined) next.metadata = parent ? { ...metadata, parentArcId: parent } : metadata;
  return next;
}

/** The arcs whose level is not what their parent makes it (or whose parent is not there to say). */
function oddLevels(arcs: ReadonlyMap<string, Entity>): Set<string> {
  const odd = new Set<string>();
  for (const [id, arc] of arcs) {
    const parent = parentOfArc(arc);
    if (Number(arc.level) !== (parent === null ? 0 : Number(arcs.get(parent)?.level) + 1)) odd.add(id);
  }
  return odd;
}

/** A graph's records to compare, and which of its arcs have a level that says something of its own. */
interface Side {
  tree: Tree;
  odd: ReadonlySet<string>;
}

const sideOf = (tree: Tree, view = tree): Side => ({ tree: view, odd: oddLevels(tree.arc) });

/** Whether two sides hold one state of a record. */
function agree(type: EntityType, id: string, a: Side, b: Side): boolean {
  const read = ({ tree, odd }: Side): Entity | undefined => {
    const record = tree[type].get(id);
    if (type !== 'arc' || !record || odd.has(id)) return record;
    const { level: _follows, ...rest } = record;
    return rest;
  };
  return sameRecord(type, read(a), read(b));
}

/** One side as it would read had its deletions touched only the records it deleted. */
function beforeCascades(
  base: Tree,
  side: Tree,
  own: ReadonlySet<string>,
  deletedLinks: ReadonlySet<string> | undefined
): Tree {
  const gone = (type: 'event' | 'arc', id: string | null): boolean =>
    id !== null && base[type].has(id) && !side[type].has(id);
  const lost = [...base.event.keys()].some((id) => gone('event', id));
  const lostArcs = [...base.arc.keys()].some((id) => gone('arc', id));
  if (!lost && !lostArcs) return side;

  const view: Tree = {
    event: new Map(side.event),
    arc: new Map(side.arc),
    relationship: new Map(side.relationship),
    pressure: new Map(side.pressure),
  };
  for (const [id, link] of base.relationship) {
    if (
      !side.relationship.has(id) &&
      !deletedLinks?.has(id) &&
      endsOf(link, own).some((event) => gone('event', event))
    ) {
      view.relationship.set(id, link);
    }
  }
  if (lostArcs) {
    for (const [id, event] of side.event) {
      const was = base.event.get(id);
      if (!was || !gone('arc', arcOfEvent(was)) || arcOfEvent(event) !== null) continue;
      const { arcId, arc_id: arcIdOlder } = metadataOf(was);
      view.event.set(id, {
        ...event,
        metadata: {
          ...metadataOf(event),
          ...(arcId !== undefined ? { arcId } : {}),
          ...(arcIdOlder !== undefined ? { arc_id: arcIdOlder } : {}),
        },
      });
    }
    for (const [id, arc] of side.arc) {
      const was = base.arc.get(id);
      if (!was) continue;
      const parent = parentOfArc(was);
      if (!gone('arc', parent)) continue;
      // Moved up by the deletion and by nothing else; otherwise someone placed it.
      const chain = ancestorsOf(was, (arcId) => base.arc.get(arcId));
      const liftedTo = chain.find((arcId) => !gone('arc', arcId)) ?? null;
      if (parentOfArc(arc) !== liftedTo) continue;
      const { parentArcId: _now, ...metadata } = metadataOf(arc);
      const recorded = metadataOf(was).parentArcId;
      view.arc.set(id, {
        ...arc,
        parent_arc_id: parent,
        metadata: recorded === undefined ? metadata : { ...metadata, parentArcId: recorded },
      });
    }
  }
  for (const [id, pressure] of side.pressure) {
    const was = base.pressure.get(id);
    if (!was) continue;
    let next = pressure;
    for (const [field, type] of [
      ['evidence_event_ids', 'event'],
      ['affected_arc_ids', 'arc'],
    ] as const) {
      const before = was[field];
      if (!Array.isArray(before) || !before.some((each) => gone(type, String(each)))) continue;
      const kept = before.filter((each) => !gone(type, String(each)));
      if (isDeepStrictEqual(pressure[field], kept)) next = { ...next, [field]: before };
    }
    view.pressure.set(id, next);
  }
  return view;
}

/** What a side added or changed that rests on an event or an arc the other side deleted. */
function dependentsOf(
  type: 'event' | 'arc',
  id: string,
  side: Side,
  base: Side,
  linksByEvent: Map<string, string[]>,
  placedByArc: Map<string, Array<{ entityType: EntityType; entityId: string }>>
): Array<{ entityType: EntityType; entityId: string }> {
  if (type === 'arc') return placedByArc.get(id) ?? [];
  return (linksByEvent.get(id) ?? [])
    .filter((linkId) => !agree('relationship', linkId, side, base))
    .map((entityId) => ({ entityType: 'relationship' as const, entityId }));
}

export function mergeThreeWay(input: ThreeWayInput): ThreeWayResult {
  const own: ReadonlySet<string> = new Set([input.targetGraphId, input.sourceGraphId]);
  const target = toTree(input.target);
  const actualSource = toTree(input.source);
  const bases = (input.bases ?? []).map(toTree);
  const base: Tree | undefined = bases[0];
  const [was, ...others] = bases.map((tree) => sideOf(tree));
  const ours = base ? beforeCascades(base, target, own, input.deletedLinks?.target) : target;
  const theirs = base ? beforeCascades(base, actualSource, own, input.deletedLinks?.source) : actualSource;
  const [mySide, otherSide] = [sideOf(target, ours), sideOf(actualSource, theirs)];

  // The records the common versions disagree on, by `type:id`.
  const unsettled = new Set<string>();
  for (const other of others) {
    for (const [type] of KINDS) {
      for (const id of new Set([...base[type].keys(), ...other.tree[type].keys()])) {
        if (!agree(type, id, was, other)) unsettled.add(recordKey(type, id));
      }
    }
  }

  // Who a record's state comes from: decided for each, then the conflicts by choice.
  const taken = new Map<string, 'target' | 'source'>();
  const conflicts = new Map<string, MergeConflict>();
  const conflict = (type: EntityType, id: string, reason: MergeConflict['reason']): void => {
    const original = unsettled.has(recordKey(type, id)) ? undefined : base?.[type].get(id);
    conflicts.set(recordKey(type, id), {
      entityType: type,
      entityId: id,
      sourceVersion: theirs[type].get(id) ?? null,
      targetVersion: ours[type].get(id) ?? null,
      ...(original ? { baseVersion: original } : {}),
      reason,
      // Neither side is right by itself; the edit is what would be lost for good by the other choice.
      suggestedResolution: reason === 'target-deleted' ? 'keep-source' : 'keep-target',
    });
  };

  for (const [type] of KINDS) {
    for (const id of new Set([...ours[type].keys(), ...theirs[type].keys()])) {
      const mine = ours[type].get(id);
      const other = theirs[type].get(id);
      const key = recordKey(type, id);
      if (agree(type, id, mySide, otherSide)) {
        taken.set(key, 'target');
      } else if (!base) {
        if (mine && other) conflict(type, id, 'differs');
        else taken.set(key, mine ? 'target' : 'source');
      } else if (unsettled.has(key)) {
        conflict(type, id, 'differs');
      } else {
        if (agree(type, id, mySide, was)) taken.set(key, 'source');
        else if (agree(type, id, otherSide, was)) taken.set(key, 'target');
        else if (!mine) conflict(type, id, 'target-deleted');
        else if (!other) conflict(type, id, 'source-deleted');
        else conflict(type, id, base[type].has(id) ? 'both-changed' : 'both-added');
      }
    }
  }

  if (base) {
    const index = (side: Tree) => {
      const linksByEvent = new Map<string, string[]>();
      for (const [id, link] of side.relationship) {
        for (const event of new Set(endsOf(link, own))) {
          const known = linksByEvent.get(event);
          if (known) known.push(id);
          else linksByEvent.set(event, [id]);
        }
      }
      const placedByArc = new Map<string, Array<{ entityType: EntityType; entityId: string }>>();
      const place = (entityType: 'event' | 'arc', entityId: string, arc: string | null, was: string | null): void => {
        if (!arc || arc === was) return;
        const known = placedByArc.get(arc);
        if (known) known.push({ entityType, entityId });
        else placedByArc.set(arc, [{ entityType, entityId }]);
      };
      for (const [id, event] of side.event) place('event', id, arcOfEvent(event), arcOfEvent(base.event.get(id)));
      for (const [id, arc] of side.arc) place('arc', id, parentOfArc(arc), parentOfArc(base.arc.get(id)));
      return { linksByEvent, placedByArc };
    };
    const sides = [
      { deleted: target, reason: 'target-deleted', other: otherSide, ...index(theirs) },
      { deleted: actualSource, reason: 'source-deleted', other: mySide, ...index(ours) },
    ] as const;
    for (const type of ['event', 'arc'] as const) {
      for (const id of base[type].keys()) {
        if (unsettled.has(recordKey(type, id))) continue;
        for (const { deleted, reason, other, linksByEvent, placedByArc } of sides) {
          if (deleted[type].has(id) || !other.tree[type].has(id)) continue;
          const dependents = dependentsOf(type, id, other, was, linksByEvent, placedByArc);
          if (dependents.length === 0) continue;
          const key = recordKey(type, id);
          if (!conflicts.has(key)) {
            taken.delete(key);
            conflict(type, id, reason);
          }
          conflicts.get(key)!.dependents = dependents;
        }
      }
    }
  }

  // The outcome, before what its deletions take with them.
  const merged: Tree = { event: new Map(), arc: new Map(), relationship: new Map(), pressure: new Map() };
  const written: Written = { references: new Map(), levels: new Set() };
  for (const [type] of KINDS) {
    for (const id of new Set([...ours[type].keys(), ...theirs[type].keys()])) {
      const key = recordKey(type, id);
      const mine = ours[type].get(id);
      const other = theirs[type].get(id);
      const found = conflicts.get(key);
      const choice = found || !agree(type, id, mySide, otherSide) ? input.choose(key, found) : undefined;
      let state: Entity | undefined;
      if (typeof choice === 'object') {
        state = { ...(mine ?? other), ...choice.value, id };
        const known = new Set([mine, other].flatMap((record) => (record ? referencesOf(type, record, own) : [])));
        const chosen = referencesOf(type, state, own).filter((each) => !known.has(each));
        if (chosen.length > 0) written.references.set(key, new Set(chosen));
        const level = Number(state.level);
        if (type === 'arc' && level !== Number(mine?.level) && level !== Number(other?.level)) written.levels.add(id);
      } else {
        const side = choice ? (choice === 'keep-source' ? 'source' : 'target') : (taken.get(key) ?? 'target');
        state = side === 'source' ? other : mine;
      }
      if (state) merged[type].set(id, state);
    }
  }
  afterDeletions(merged, [...bases, target, actualSource], [...bases, ours, theirs], written, own);
  settleLevels(merged.arc, target.arc, mySide.odd, written.levels);

  const changes: EntityChanges = { added: [], modified: [], deleted: [] };
  for (const [type] of KINDS) {
    for (const [id, state] of merged[type]) {
      const before = target[type].get(id);
      if (before && sameRecord(type, before, state)) {
        // As the target spells it.
        merged[type].set(id, before);
        continue;
      }
      const data = type === 'relationship' ? localLink(state, own) : state;
      merged[type].set(id, data);
      changes[before ? 'modified' : 'added'].push({ type, id, data });
    }
    for (const id of target[type].keys()) if (!merged[type].has(id)) changes.deleted.push({ type, id });
  }
  return { conflicts: [...conflicts.values()], merged: fromTree(merged), changes };
}

/** A link that comes in from the source names neither graph for an end: both of its events are here now. */
function localLink(link: Entity, own: ReadonlySet<string>): Entity {
  const names = (['causeGraphId', 'effectGraphId'] as const).filter((field) => own.has(link[field] as string));
  if (names.length === 0) return link;
  const local = { ...link };
  for (const field of names) delete local[field];
  return local;
}

/** What a person wrote into a combined record that neither side of it has. */
interface Written {
  /** The events and arcs it names, by `type:id` of the record. */
  references: Map<string, ReadonlySet<string>>;
  /** The arcs given a level. */
  levels: Set<string>;
}

/** The events or the arc a link, an event or an arc names. */
function referencesOf(type: EntityType, record: Entity, own: ReadonlySet<string>): string[] {
  if (type === 'relationship') return endsOf(record, own);
  const arc = type === 'event' ? arcOfEvent(record) : type === 'arc' ? parentOfArc(record) : null;
  return arc === null ? [] : [arc];
}

/**
 * Apply to the outcome what each of its deletions takes with it, as the app's
 * own deletes do. Only a record that was there (in a common version or on
 * either side) counts as deleted: a reference to something that never was is
 * left, for the checks on the result to refuse. So is one that a person wrote
 * in a combined record.
 */
function afterDeletions(
  merged: Tree,
  known: readonly Tree[],
  arcs: readonly Tree[],
  written: Written,
  own: ReadonlySet<string>
): void {
  const gone = (type: 'event' | 'arc', id: string | null): boolean =>
    id !== null && !merged[type].has(id) && known.some((tree) => tree[type].has(id));
  /** Whether a record names something deleted, and not because a person wrote it so. */
  const lost = (type: EntityType, id: string, record: Entity): boolean => {
    const names = referencesOf(type, record, own).filter((each) =>
      gone(type === 'relationship' ? 'event' : 'arc', each)
    );
    return names.length > 0 && !names.some((each) => written.references.get(recordKey(type, id))?.has(each));
  };

  for (const [id, link] of merged.relationship) if (lost('relationship', id, link)) merged.relationship.delete(id);
  for (const [id, event] of merged.event) {
    if (!lost('event', id, event)) continue;
    const { arcId: _arc, arc_id: _older, ...metadata } = metadataOf(event);
    merged.event.set(id, { ...event, metadata });
  }
  // Read every arc's place before any is moved.
  const find = (id: string): Entity | undefined =>
    merged.arc.get(id) ?? arcs.map((tree) => tree.arc.get(id)).find((arc) => arc !== undefined);
  const moves: Array<[string, Entity]> = [];
  for (const [id, arc] of merged.arc) {
    if (!lost('arc', id, arc)) continue;
    moves.push([id, placed(arc, ancestorsOf(arc, find).find((arcId) => !gone('arc', arcId)) ?? null)]);
  }
  for (const [id, arc] of moves) merged.arc.set(id, arc);
  for (const [id, pressure] of merged.pressure) {
    let next = pressure;
    for (const [field, type] of [
      ['evidence_event_ids', 'event'],
      ['affected_arc_ids', 'arc'],
    ] as const) {
      const names = next[field];
      if (!Array.isArray(names) || !names.some((each) => gone(type, String(each)))) continue;
      next = { ...next, [field]: names.filter((each) => !gone(type, String(each))) };
    }
    if (next !== pressure) merged.pressure.set(id, next);
  }
}

/**
 * Give every arc the level its parent makes it, from the top down. Left alone:
 * a level that was wrong in the target already and that the merge does not
 * touch, one a person wrote, and the arcs of a loop or under a parent that is
 * not there, which the checks on the result refuse.
 */
function settleLevels(
  arcs: Map<string, Entity>,
  target: ReadonlyMap<string, Entity>,
  odd: ReadonlySet<string>,
  written: ReadonlySet<string>
): void {
  const settled = new Set<string>();
  for (const start of arcs.keys()) {
    const line: string[] = [];
    let id: string | null = start;
    while (id !== null && arcs.has(id) && !settled.has(id) && !line.includes(id)) {
      line.push(id);
      id = parentOfArc(arcs.get(id));
    }
    // It ends at the top, at an arc already settled, or nowhere (a loop, or no such arc).
    const grounded = id === null || settled.has(id);
    for (const each of line.reverse()) {
      settled.add(each);
      if (!grounded || written.has(each)) continue;
      const arc = arcs.get(each)!;
      const parent = parentOfArc(arc);
      const was = target.get(each);
      if (was && odd.has(each) && parentOfArc(was) === parent && was.level === arc.level) continue;
      const level = parent === null ? 0 : Number(arcs.get(parent)?.level) + 1;
      if (Number(arc.level) !== level && Number.isFinite(level)) arcs.set(each, { ...arc, level });
    }
  }
}

/** What a person calls each changed record. */
export function describeChanges(
  changes: EntityChanges,
  before: ResolvedGraphData,
  after: ResolvedGraphData
): MergeChange[] {
  const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
  const labelOf = (type: EntityType, id: string, data: Entity | undefined, graph: ResolvedGraphData): string => {
    if (type === 'relationship' && data) {
      const end = (event: unknown): string => text(graph.events[String(event)]?.description) ?? String(event);
      return `${end(data.cause_event_id)} → ${end(data.effect_event_id)}`;
    }
    return text(type === 'arc' ? data?.name : data?.description) ?? id;
  };
  const section = (graph: ResolvedGraphData, type: EntityType) => graph[KINDS.find(([kind]) => kind === type)![1]];
  return [
    ...changes.added.map(({ type, id, data }) => ({
      type,
      id,
      change: 'added' as const,
      label: labelOf(type, id, data, after),
    })),
    ...changes.modified.map(({ type, id, data }) => ({
      type,
      id,
      change: 'modified' as const,
      label: labelOf(type, id, data, after),
    })),
    ...changes.deleted.map(({ type, id }) => ({
      type,
      id,
      change: 'deleted' as const,
      label: labelOf(type, id, section(before, type)[id], before),
    })),
  ].map(({ type, id, change, label }) => ({ entityType: type, entityId: id, change, label }));
}
