/**
 * Put a deleted arc back as it was: the same id, everything the version store
 * held of it, the events and child arcs its deletion let go of, and its place
 * in the pressures that act on it (see `restoreDeletedEvent.ts` for why the id
 * matters).
 *
 * Only what the deletion did is taken back. An event put in another arc since,
 * or a child arc moved elsewhere, stays where it was put; what the graph no
 * longer allows (a parent that is gone, a date outside the arc) is left out.
 * Both are said in the answer.
 *
 * Run it as the only write on the graph (`withGraphWrite`): it checks what is
 * there, then writes.
 */

import { compareInstants, toInstant } from '@althistory/calendar';
import type { Arc } from '../models/Arc';
import type { Event } from '../models/Event';
import { IntegrityError } from '../utils/errors';
import { deferLiveStoreSaves } from '../utils/LocalGraphStore';
import type { BatchStep } from './GraphWriteVersioningService';
import type { Container } from '../container';
import { ArcHierarchyService } from './ArcHierarchyService';
import { recordAsDatedNow } from './dateMoves';
import { entry, findDeletion, unreadableDeletion } from './deletionHistory';
import { assertNoPressureInTheWay } from './keptPressures';
import { arcsOf, assertIdNotALinks, withoutArcs } from './entityRules';
import { asRecord } from './LiveStoreSyncService';
import { arcOfEvent, parentOfArc } from './threeWayMerge';

/** Something of the arc's that did not come back to it, and why. */
export interface LeftOut {
  id: string;
  reason: string;
}

export interface RestoredArc {
  arc: Arc;
  /** Events back in the arc, by id. */
  events: string[];
  /** Child arcs back under it, by id. */
  childArcs: string[];
  /** Events that were in it and stay as they are now. */
  leftEvents: LeftOut[];
  /** Child arcs that were under it and stay as they are now. */
  leftChildArcs: LeftOut[];
  /** The parent it was under, when it could not go back there: it is top level. */
  releasedFromParent?: string;
  /** The version whose deletion this takes back. */
  deletedInVersion: number;
}

type Entity = Record<string, unknown>;
type RestoreContainer = Pick<Container, 'graphRepository' | 'graphScopedRepositories' | 'graphWriteVersioningService'>;

const GONE = 'it no longer exists';

export async function restoreDeletedArc(
  container: RestoreContainer,
  graphId: string,
  arcId: string
): Promise<RestoredArc> {
  // The arc, its children and its events are saved once, when all are done.
  return deferLiveStoreSaves(() => restoreNow(container, graphId, arcId));
}

async function restoreNow(container: RestoreContainer, graphId: string, arcId: string): Promise<RestoredArc> {
  const { graphRepository, graphWriteVersioningService: versioning } = container;
  const { eventRepository, arcRepository, causalService } = await container.graphScopedRepositories(graphId);
  if (await arcRepository.findById(arcId)) {
    throw new IntegrityError(`Arc ${arcId} is in the graph: there is nothing to restore`, 'arc_exists');
  }

  const deletion = await findDeletion(graphRepository, graphId, 'arc', arcId, { a: 'an arc', resource: 'Arc' });
  const what = `Arc ${arcId}`;
  const then = await graphRepository.getTreeAt(graphId, deletion.from);
  if (!entry(then?.arcs, arcId)) throw unreadableDeletion(graphId, what, deletion.from);
  // Its deletion changed every event and arc it let go of, so only what differs from the version after is read.
  const after = await graphRepository.getTreeAt(graphId, deletion.version);
  if (!after) throw unreadableDeletion(graphId, what, deletion.version);
  const changedBy = (kind: 'events' | 'arcs'): string[] =>
    Object.keys(then![kind]).filter((id) => then![kind][id] !== entry(after[kind], id));
  const before = await graphRepository
    .checkoutSelected(
      graphId,
      { events: changedBy('events'), arcs: changedBy('arcs'), pressures: 'all' },
      { strict: (type) => type === 'arc' || type === 'event' },
      deletion.from
    )
    .catch((error: unknown) => {
      throw unreadableDeletion(graphId, what, deletion.from, error);
    });
  const held = entry(before.arcs, arcId);
  if (!held || [held.start_time, held.end_time].some((at) => Number.isNaN(toInstant(at as string).getTime()))) {
    throw unreadableDeletion(graphId, what, deletion.from);
  }
  // A calendar changed since, its dates kept as written, has moved every date but this arc's.
  const stored = recordAsDatedNow(deletion.versions, deletion.from, 'arc', arcId, held);
  const start = toInstant(stored.start_time as string);
  const end = toInstant(stored.end_time as string);

  const wereChildren = Object.keys(before.arcs).filter((id) => id !== arcId && parentOfArc(before.arcs[id]) === arcId);
  const lifted = (await graphRepository.checkoutSelected(graphId, { arcs: wereChildren }, {}, deletion.version)).arcs;
  const { pressures: currentPressures } = await graphRepository.checkoutSelected(graphId, { pressures: 'all' });

  // The arcs as they are now, each with its parent.
  const arcs = new Map((await arcRepository.findAll()).map((arc) => [arc.id, arc]));
  const heads = await versioning.headArcs(graphId, [...arcs.keys()]);
  const parentNow = (id: string): string | null =>
    parentOfArc(entry(heads, id)) ?? parentOfArc({ metadata: arcs.get(id)?.metadata });
  const contains = (outer: { start_time: Date; end_time: Date }, from: Date, to: Date): boolean =>
    compareInstants(from, outer.start_time) >= 0 && compareInstants(to, outer.end_time) <= 0;

  const wasUnder = parentOfArc(stored);
  const parentArc = wasUnder ? arcs.get(wasUnder) : undefined;
  const parent = parentArc && contains(parentArc, start, end) ? wasUnder : null;
  /** The parent, and every arc above it: none of them can go under the arc. */
  const above = new Set<string>();
  for (let at = parent; at !== null && !above.has(at); at = parentNow(at)) above.add(at);

  const leftChildArcs: LeftOut[] = [];
  const children: string[] = [];
  const span = { start_time: start, end_time: end };
  for (const id of wereChildren) {
    const child = arcs.get(id);
    const why = !child
      ? GONE
      : // Where the deletion put it is where nobody has moved it from.
        parentNow(id) !== parentOfArc(entry(lifted, id))
        ? 'it was moved to another place since'
        : above.has(id)
          ? 'the arc is now under it'
          : !contains(span, child.start_time, child.end_time)
            ? 'its dates no longer lie within the arc'
            : null;
    if (why) leftChildArcs.push({ id, reason: why });
    else children.push(id);
  }

  const metadata = { ...asRecord(stored.metadata) };
  if (parent !== wasUnder) delete metadata.parentArcId;
  const session = new ArcHierarchyService(versioning).open(graphId, { arcRepository, eventRepository });
  const create = {
    id: arcId,
    name: String(stored.name),
    description: typeof stored.description === 'string' ? stored.description : undefined,
    start_time: start,
    end_time: end,
    metadata,
    parent_arc_id: parent,
  };
  const moves = children.map((id) => ({ kind: 'update' as const, id, data: { parent_arc_id: arcId } }));
  // An event's id is refused by the repository.
  await assertIdNotALinks(arcId, causalService);
  await assertNoPressureInTheWay(container, graphId, arcId, 'arc');
  await session.preflight([{ kind: 'create', data: create }, ...moves]);

  /** Events given back to the arc, as they are now. */
  const members = new Map<string, Event>();
  const leftEvents: LeftOut[] = [];
  try {
    const arc = await session.create(create);
    for (const move of moves) await session.update(move.id, move.data);
    await session.finish();

    for (const [id, was] of Object.entries(before.events)) {
      const spelled = asRecord(was.metadata) ?? {};
      const single = arcOfEvent(was) === arcId;
      if (!single && !arcsOf(spelled).includes(arcId)) continue;
      const event = await eventRepository.findById(id);
      if (!event) {
        leftEvents.push({ id, reason: GONE });
        continue;
      }
      // Its one arc; the older list (`arc_ids`) can hold others beside this one.
      const elsewhere = single ? arcOfEvent({ metadata: event.metadata }) : null;
      if (elsewhere) {
        const name = arcs.get(elsewhere)?.name;
        leftEvents.push({ id, reason: name ? `it is in the arc “${name}” now` : 'it is in another arc now' });
      } else if (!contains(span, event.timestamp, event.timestamp)) {
        leftEvents.push({ id, reason: 'its date does not lie within the arc' });
      } else {
        const metadata: Entity = { ...event.metadata };
        for (const key of ['arcId', 'arc_id']) if (spelled[key] === arcId) metadata[key] = arcId;
        const listed = spelled.arc_ids;
        if (Array.isArray(listed) && listed.includes(arcId)) {
          const now = Array.isArray(metadata.arc_ids) ? (metadata.arc_ids as unknown[]) : [];
          const again = listed.filter((each) => each === arcId || now.includes(each));
          metadata.arc_ids = [...again, ...now.filter((each) => !again.includes(each))];
        }
        const updated = await eventRepository.update(id, { metadata });
        if (updated) members.set(id, updated);
      }
    }

    const pressures = new Map<string, Entity>();
    for (const [id, pressure] of Object.entries(currentPressures)) {
      const acted = entry(before.pressures, id)?.affected_arc_ids;
      const acts = Array.isArray(pressure.affected_arc_ids) ? (pressure.affected_arc_ids as unknown[]) : [];
      if (!Array.isArray(acted) || !acted.includes(arcId) || acts.includes(arcId)) continue;
      const again = acted.filter((each) => each === arcId || acts.includes(each));
      pressures.set(id, { ...pressure, affected_arc_ids: [...again, ...acts.filter((each) => !again.includes(each))] });
    }

    const edit = session.edit('');
    const written = new Map(edit.updated.map((each) => [each.id, each]));
    // What the version store held, with what this restore decided laid over it.
    const record: Entity = { ...stored, level: arc.level, metadata };
    if ('parent_arc_id' in record) record.parent_arc_id = parent;
    const parents = new Map([...(edit.parents ?? [])].filter(([id]) => id !== arcId));
    const steps: BatchStep[] = [
      { operation: 'create', type: 'arc', id: arcId },
      ...edit.updated
        .filter(({ id }) => id !== arcId)
        .map(({ id }) => ({ operation: 'update' as const, type: 'arc' as const, id })),
      ...[...members.keys()].map((id) => ({ operation: 'update' as const, type: 'event' as const, id })),
    ];
    await versioning.recordBatch(
      graphId,
      {
        arcs: written,
        events: members,
        parents,
        pressures,
        versionOnly: new Map([[`arc:${arcId}`, record]]),
      },
      steps,
      { announceIfNotVersioned: false, summary: `Restored arc “${arc.name}”` }
    );
    return {
      arc,
      events: [...members.keys()],
      childArcs: children,
      leftEvents,
      leftChildArcs,
      ...(wasUnder && !parent ? { releasedFromParent: wasUnder } : {}),
      deletedInVersion: deletion.version,
    };
  } catch (error) {
    // Not versioned, so not kept: the events and child arcs go back to where they were.
    let undone = true;
    for (const id of members.keys()) {
      try {
        const event = await eventRepository.findById(id);
        if (!event) continue;
        await eventRepository.update(id, { metadata: withoutArcs(event.metadata, (each) => each === arcId) ?? {} });
      } catch {
        undone = false;
      }
    }
    const failures = await session.undo();
    if (!undone || failures.length > 0) {
      versioning.announceNotVersioned(graphId, 'create', 'arc', arcId, { name: String(stored.name) });
    }
    throw error;
  }
}
