/**
 * What a transaction finds, kept so that it can put it back: the events it
 * updates or deletes, the links it deletes (or that go with a deleted event),
 * and what it creates. The arcs are the hierarchy session's to put back.
 */

import type { Event } from '@/models/Event';
import type { EventRepository } from '@/repositories/EventRepository';
import type { ArcHierarchySession } from '@/services/ArcHierarchyService';
import type { CausalService, StoredCausalRelationship } from '@/services/CausalService';
import { NotFoundError } from '@/utils/errors';
import { createLogger } from '@/utils/logger';

const logger = createLogger('BatchRoutes');

export interface UndoFailure {
  type: 'event' | 'arc' | 'relationship';
  id: string;
  error: string;
}

export class TransactionUndo {
  /** Every event the transaction updated or deleted, as it was. */
  readonly events = new Map<string, Event>();
  readonly createdEvents: string[] = [];
  readonly createdLinks: StoredCausalRelationship[] = [];
  /** The graph's links before the first delete; undefined while nothing was deleted. */
  private links?: StoredCausalRelationship[];

  constructor(
    private readonly eventRepository: EventRepository,
    private readonly causalService: CausalService,
    private readonly arcs: ArcHierarchySession
  ) {}

  /** Before a step changes or deletes an event. */
  keepEvent(event: Event | null): void {
    if (event && !this.events.has(event.id) && !this.createdEvents.includes(event.id)) {
      // An arc deleted earlier may have let go of it already: what it was before that is what goes back.
      this.events.set(event.id, this.arcs.eventBefore(event.id) ?? event);
    }
  }

  /** Before a step deletes a link, or an event whose links go with it. */
  async keepLinks(): Promise<void> {
    if (this.links) return;
    const own = new Set(this.createdLinks.map((link) => link.id));
    const all = (await this.causalService.getAllRelationships()) as StoredCausalRelationship[];
    this.links = all.filter((link) => !own.has(link.id));
  }

  /** Put everything back as it was. Returns what could not be. */
  async undo(): Promise<UndoFailure[]> {
    const failures: UndoFailure[] = [];
    const attempt = async (type: UndoFailure['type'], id: string, work: () => Promise<unknown>): Promise<void> => {
      try {
        await work();
      } catch (error) {
        logger.error('Rollback failed', error, { type, id });
        failures.push({ type, id, error: error instanceof Error ? error.message : String(error) });
      }
    };

    // What it created goes first: a deleted arc comes back with its id, which an event made here may hold.
    // A link goes by its id: by its events would take another link between the same two.
    for (const link of [...this.createdLinks].reverse()) {
      await attempt('relationship', link.id, async () => {
        try {
          await this.causalService.deleteCausalLinkById(link);
        } catch (error) {
          // Gone with an event a later step deleted.
          if (!(error instanceof NotFoundError)) throw error;
        }
      });
    }
    for (const id of [...this.createdEvents].reverse()) {
      await attempt('event', id, () => this.eventRepository.delete(id));
    }
    try {
      for (const { id, error } of await this.arcs.undo()) failures.push({ type: 'arc', id, error });
    } catch (error) {
      await attempt('arc', '*', () => Promise.reject(error));
    }
    for (const [id, before] of this.events) await attempt('event', id, () => this.restoreEvent(before));
    await this.restoreLinks(attempt);
    return failures;
  }

  private async restoreEvent(before: Event): Promise<void> {
    const { id, description, actor, target, timestamp } = before;
    const fields = { description, actor, target, timestamp, metadata: before.metadata ?? {} };
    if (await this.eventRepository.findById(id)) await this.eventRepository.update(id, fields);
    else await this.eventRepository.create({ id, ...fields });
  }

  private async restoreLinks(
    attempt: (type: UndoFailure['type'], id: string, work: () => Promise<unknown>) => Promise<void>
  ): Promise<void> {
    if (!this.links) return;
    // Counted, not a set: in Neo4j two old links between the same events can share an id.
    const present = new Map<string, number>();
    await attempt('relationship', '*', async () => {
      for (const { id } of (await this.causalService.getAllRelationships()) as StoredCausalRelationship[])
        present.set(id, (present.get(id) ?? 0) + 1);
      for (const link of this.links!) {
        const count = present.get(link.id) ?? 0;
        if (count > 0) present.set(link.id, count - 1);
        else await attempt('relationship', link.id, () => this.causalService.restoreCausalLink(link));
      }
    });
  }
}
