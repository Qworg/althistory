/**
 * Put a deleted event back as it was: the same id, everything the version
 * store held of it, the links its deletion took and its place in the pressures
 * that rest on it.
 *
 * Undoing a deletion used to create the event again under a new id, which a
 * branch, a merge or an import then took for another event. No request can
 * choose an id (one that could would collide with, or claim, another graph's
 * history); this only ever gives back an id the graph itself deleted.
 *
 * Run it as the only write on the graph (`withGraphWrite`): it checks what is
 * there, then writes.
 *
 * What the graph no longer allows is left out and said: a link whose other
 * event is gone, or has moved so that it would run backwards, and a place in
 * an arc that is gone or no longer covers the event.
 */

import { toInstant } from '@althistory/calendar';
import type { Event } from '../models/Event';
import type { CausalRelationship } from '../models/relationships';
import {
  CausalParadoxError,
  DataCorruptionError,
  IntegrityError,
  NotFoundError,
  TemporalConstraintError,
  ValidationError,
} from '../utils/errors';
import type { StoredCausalRelationship } from './CausalService';
import type { BatchStep } from './GraphWriteVersioningService';
import type { Container } from '../container';
import { asRecord } from './LiveStoreSyncService';
import { assertNoPressureInTheWay } from './keptPressures';
import { entry } from './deletionHistory';
import { type ArcSpan, arcSpan, arcsOf, assertIdNotALinks, distanceOutside, withoutArcs } from './entityRules';
import { recordAsDatedNow } from './dateMoves';
import { arcOfEvent } from './threeWayMerge';

export interface RestoredEvent {
  event: Event;
  /** Links back, by id. */
  links: string[];
  /** Links that could not come back, and why. */
  lostLinks: Array<{ id: string; causeEventId: string; effectEventId: string; reason: string }>;
  /** The arc the event was in, when it could not go back into it. */
  releasedFromArc?: string;
  /** The version whose deletion this takes back. */
  deletedInVersion: number;
}

type Entity = Record<string, unknown>;

/** The deletion can be named but not taken back: never answered with an older state of the event. */
function unreadable(graphId: string, eventId: string, version: number, cause?: unknown): DataCorruptionError {
  return new DataCorruptionError(
    `Event ${eventId} cannot be restored: version ${version} of the graph, the last to hold it, cannot be read`,
    `graphs/${graphId}/versions/${version}.json`,
    'unreadable_version',
    undefined,
    undefined,
    cause instanceof Error ? cause : undefined
  );
}

export async function restoreDeletedEvent(
  container: Pick<Container, 'graphRepository' | 'graphScopedRepositories' | 'graphWriteVersioningService'>,
  graphId: string,
  eventId: string
): Promise<RestoredEvent> {
  const { graphRepository, graphWriteVersioningService: versioning } = container;
  const { eventRepository, arcRepository, causalService } = await container.graphScopedRepositories(graphId);
  if (await eventRepository.findById(eventId)) {
    throw new IntegrityError(`Event ${eventId} is in the graph: there is nothing to restore`, 'event_exists');
  }

  // Each version records what it deleted, so only the one before the newest
  // deletion is read.
  const { versions } = await graphRepository.getVersionHistory(graphId, Number.MAX_SAFE_INTEGER, 0);
  const deletion = versions.find(({ changes }) =>
    changes.deleted.some((it) => it.type === 'event' && it.id === eventId)
  );
  if (!deletion) {
    throw new NotFoundError(
      `No deletion of an event with ID ${eventId} was found in the graph's history`,
      'Event',
      eventId
    );
  }
  const from = deletion.version - 1;
  const then = await graphRepository.getTreeAt(graphId, from);
  if (!then || !entry(then.events, eventId)) throw unreadable(graphId, eventId, from);

  // Links the graph has lost since, and the pressures as they were and as they are.
  const now = await graphRepository.getTreeAt(graphId, versions[0].version);
  const lost = Object.keys(then.relationships).filter((id) => !entry(now?.relationships, id));
  const taken = new Set(deletion.changes.deleted.filter((it) => it.type === 'relationship').map((it) => it.id));
  const before = await graphRepository
    .checkoutSelected(
      graphId,
      { events: [eventId], relationships: lost, pressures: 'all' },
      { strict: (type, id) => type === 'event' || (type === 'relationship' && taken.has(id)) },
      from
    )
    .catch((error: unknown) => {
      throw unreadable(graphId, eventId, from, error);
    });
  const { pressures: currentPressures } = await graphRepository.checkoutSelected(graphId, { pressures: 'all' });
  const held = entry(before.events, eventId);
  if (!held || Number.isNaN(toInstant(held.timestamp as string).getTime())) throw unreadable(graphId, eventId, from);
  // A calendar changed since, its dates kept as written, has moved every date but this one.
  const stored = recordAsDatedNow(versions, from, 'event', eventId, held);
  const timestamp = toInstant(stored.timestamp as string);

  let record: Entity = { ...stored, id: eventId, metadata: asRecord(stored.metadata) };
  let releasedFromArc: string | undefined;
  // The one placement rule, for every arc it was in, whatever field named it.
  const first = arcOfEvent(record);
  const lostArcs = new Set<string>();
  for (const arcId of new Set([...(first ? [first] : []), ...arcsOf(record.metadata)])) {
    const arc = await arcRepository.findById(arcId);
    const span: ArcSpan | undefined = arc ? arcSpan(arc) : undefined;
    if (!span || distanceOutside(timestamp, span) !== 0n) lostArcs.add(arcId);
  }
  if (lostArcs.size > 0) {
    record = { ...record, metadata: withoutArcs(record.metadata as Entity, (arcId) => lostArcs.has(arcId)) };
    [releasedFromArc] = lostArcs;
  }

  // An arc's id is refused by the repository.
  await assertIdNotALinks(eventId, causalService);
  await assertNoPressureInTheWay(container, graphId, eventId, 'event');
  const event = await eventRepository.create({
    id: eventId,
    description: String(record.description),
    actor: String(record.actor),
    target: String(record.target),
    timestamp,
    metadata: asRecord(record.metadata),
  });

  try {
    const lostLinks: RestoredEvent['lostLinks'] = [];
    const links: StoredCausalRelationship[] = [];
    const elsewhere = new Map<string, Entity>();
    const recorded = new Map<string, Entity>([[`event:${eventId}`, record]]);
    for (const [id, link] of Object.entries(before.relationships)) {
      const [causeEventId, effectEventId] = [String(link.cause_event_id), String(link.effect_event_id)];
      const local = (graph: unknown): boolean => !graph || graph === graphId;
      const ours =
        (causeEventId === eventId && local(link.causeGraphId)) ||
        (effectEventId === eventId && local(link.effectGraphId));
      if (!ours) continue;
      const pressure = entry(currentPressures, id);
      if (pressure || (await eventRepository.findById(id)) || (await arcRepository.findById(id))) {
        lostLinks.push({
          id,
          causeEventId,
          effectEventId,
          reason: pressure ? 'a kept pressure has its id now' : 'another record has its id now',
        });
        continue;
      }
      if (!local(link.causeGraphId) || !local(link.effectGraphId)) {
        // The live store does not hold a link to another graph's event.
        elsewhere.set(id, link);
        continue;
      }
      const cause = causeEventId === eventId ? event : await eventRepository.findById(causeEventId);
      const effect = effectEventId === eventId ? event : await eventRepository.findById(effectEventId);
      if (!cause || !effect) {
        lostLinks.push({ id, causeEventId, effectEventId, reason: 'the event at the other end no longer exists' });
        continue;
      }
      try {
        links.push(
          await causalService.createCausalLink(
            cause,
            effect,
            {
              relationship_type: (link.relationship_type ?? 'direct') as CausalRelationship['relationship_type'],
              weight: Number(link.weight ?? 0.5),
              confidence: Number(link.confidence ?? 0.5),
              evidence: String(link.evidence ?? ''),
            },
            { id, storedText: true }
          )
        );
        recorded.set(`relationship:${id}`, link);
      } catch (error) {
        if (!isRefusal(error)) throw error;
        lostLinks.push({ id, causeEventId, effectEventId, reason: error.message });
      }
    }

    const pressures = new Map<string, Entity>();
    for (const [id, pressure] of Object.entries(currentPressures)) {
      const rested = entry(before.pressures, id)?.evidence_event_ids;
      const rests = Array.isArray(pressure.evidence_event_ids) ? (pressure.evidence_event_ids as unknown[]) : [];
      if (!Array.isArray(rested) || !rested.includes(eventId) || rests.includes(eventId)) continue;
      const again = rested.filter((each) => each === eventId || rests.includes(each));
      pressures.set(id, {
        ...pressure,
        evidence_event_ids: [...again, ...rests.filter((each) => !again.includes(each))],
      });
    }

    const steps: BatchStep[] = [
      { operation: 'create', type: 'event', id: eventId },
      ...links.map(({ id }) => ({ operation: 'create' as const, type: 'relationship' as const, id })),
    ];
    await versioning.recordBatch(
      graphId,
      {
        events: new Map([[eventId, event]]),
        links: links.map((live) => ({
          cause_event_id: live.cause_event_id,
          effect_event_id: live.effect_event_id,
          live: [live],
        })),
        crossGraphLinks: elsewhere,
        pressures,
        versionOnly: recorded,
      },
      steps,
      { announceIfNotVersioned: false, summary: `Restored event “${event.description}”` }
    );
    return {
      event,
      links: [...links.map(({ id }) => id), ...elsewhere.keys()],
      lostLinks,
      ...(releasedFromArc ? { releasedFromArc } : {}),
      deletedInVersion: deletion.version,
    };
  } catch (error) {
    // Not versioned, so not kept: its links go with it.
    await eventRepository.delete(eventId).catch(() => {
      versioning.announceNotVersioned(graphId, 'create', 'event', eventId, { description: event.description });
    });
    throw error;
  }
}

/** A link the graph's rules refuse now, as opposed to a store that failed. */
function isRefusal(error: unknown): error is Error {
  return (
    error instanceof ValidationError || error instanceof CausalParadoxError || error instanceof TemporalConstraintError
  );
}
