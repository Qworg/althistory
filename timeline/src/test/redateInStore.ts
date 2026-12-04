/**
 * Test helper: re-date an event in its graph's stores directly.
 *
 * The engine (and the API) refuse a new date that puts a cause after its
 * effect (#59), so a test that needs that state -- one a graph written before
 * the check, or brought in by an import or a rollback, can still hold -- makes
 * it here: the live store, then the version, as the update used to.
 */

import { toInstant } from '@althistory/calendar';
import { getContainer } from '@/container';

export async function redateInStore(graphId: string, eventId: string, iso: string): Promise<void> {
  const container = getContainer();
  const scoped = await container.graphScopedRepositories(graphId);
  const updated = await scoped.eventRepository.update(eventId, { timestamp: toInstant(iso) });
  if (!updated) throw new Error(`No event ${eventId} in graph ${graphId}`);
  await container.graphWriteVersioningService.recordEvent(graphId, updated, 'update');
}
