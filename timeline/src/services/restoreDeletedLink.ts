/**
 * Put a deleted causal link back as it was, under the same id (see
 * `restoreDeletedEvent.ts` for why the id matters).
 *
 * It is made by the rules a new link is: both its events must be there, in
 * the order a cause takes. A link deleted with one of its events is that
 * event's to bring back; alone it returns only once both are there again.
 *
 * Run it as the only write on the graph (`withGraphWrite`): it checks what is
 * there, then writes.
 */

import type { CausalRelationship } from '../models/relationships';
import { IntegrityError, NotFoundError, ValidationError } from '../utils/errors';
import type { StoredCausalRelationship } from './CausalService';
import type { Container } from '../container';
import { assertIdNotAPressures, keptPressureIds } from './keptPressures';
import { entry, findDeletion, unreadableDeletion } from './deletionHistory';

export interface RestoredLink {
  relationship: StoredCausalRelationship;
  /** The version whose deletion this takes back. */
  deletedInVersion: number;
}

export async function restoreDeletedLink(
  container: Pick<Container, 'graphRepository' | 'graphScopedRepositories' | 'graphWriteVersioningService'>,
  graphId: string,
  linkId: string
): Promise<RestoredLink> {
  const { graphRepository, graphWriteVersioningService: versioning } = container;
  const { eventRepository, arcRepository, causalService } = await container.graphScopedRepositories(graphId);
  const inHead = await graphRepository.checkoutSelected(graphId, { relationships: [linkId] });
  if (
    entry(inHead.relationships, linkId) ||
    (await causalService.getAllRelationships()).some((relationship) => relationship.id === linkId)
  ) {
    throw new IntegrityError(`Causal link ${linkId} is in the graph: there is nothing to restore`, 'link_exists');
  }

  const deletion = await findDeletion(graphRepository, graphId, 'relationship', linkId, {
    a: 'a causal link',
    resource: 'CausalRelationship',
  });
  // Ids are one set across a graph.
  const taken = (await eventRepository.findById(linkId))
    ? 'an event'
    : (await arcRepository.findById(linkId)) && 'an arc';
  if (taken) throw new ValidationError(`The id "${linkId}" is already used by ${taken} in this graph`, 'id', linkId);
  await assertIdNotAPressures(linkId, keptPressureIds(graphRepository, graphId));
  const what = `Causal link ${linkId}`;
  const before = await graphRepository
    .checkoutSelected(graphId, { relationships: [linkId] }, { strict: true }, deletion.from)
    .catch((error: unknown) => {
      throw unreadableDeletion(graphId, what, deletion.from, error);
    });
  const stored = entry(before.relationships, linkId);
  if (!stored) throw unreadableDeletion(graphId, what, deletion.from);

  const [causeEventId, effectEventId] = [String(stored.cause_event_id), String(stored.effect_event_id)];
  const relationship: CausalRelationship = {
    relationship_type: (stored.relationship_type ?? 'direct') as CausalRelationship['relationship_type'],
    weight: Number(stored.weight ?? 0.5),
    confidence: Number(stored.confidence ?? 0.5),
    evidence: String(stored.evidence ?? ''),
  };
  const local = (graph: unknown): boolean => !graph || graph === graphId;
  const steps = [{ operation: 'create' as const, type: 'relationship' as const, id: linkId }];
  const summary = 'Restored a causal link';

  if (!local(stored.causeGraphId) || !local(stored.effectGraphId)) {
    // The live store does not hold a link to another graph's event: only its end here can be checked.
    for (const [id, graph] of [
      [causeEventId, stored.causeGraphId],
      [effectEventId, stored.effectGraphId],
    ] as const) {
      if (local(graph) && !(await eventRepository.findById(id))) throw endGone(id);
    }
    await versioning.recordBatch(graphId, { crossGraphLinks: new Map([[linkId, stored]]) }, steps, {
      announceIfNotVersioned: false,
      summary,
    });
    return {
      relationship: { id: linkId, cause_event_id: causeEventId, effect_event_id: effectEventId, ...relationship },
      deletedInVersion: deletion.version,
    };
  }

  const cause = await eventRepository.findById(causeEventId);
  if (!cause) throw endGone(causeEventId);
  const effect = await eventRepository.findById(effectEventId);
  if (!effect) throw endGone(effectEventId);

  const live = await causalService.createCausalLink(cause, effect, relationship, { id: linkId, storedText: true });
  try {
    await versioning.recordBatch(
      graphId,
      {
        links: [{ cause_event_id: causeEventId, effect_event_id: effectEventId, live: [live] }],
        versionOnly: new Map([[`relationship:${linkId}`, stored]]),
      },
      steps,
      { announceIfNotVersioned: false, summary: `${summary}: “${cause.description}” → “${effect.description}”` }
    );
  } catch (error) {
    // Not versioned, so not kept.
    await causalService.deleteCausalLinkById(live).catch(() => {
      versioning.announceNotVersioned(graphId, 'create', 'relationship', linkId);
    });
    throw error;
  }
  return { relationship: live, deletedInVersion: deletion.version };
}

function endGone(eventId: string): NotFoundError {
  return new NotFoundError(
    'The causal link cannot be restored: one of its events is no longer in the graph',
    'Event',
    eventId
  );
}
