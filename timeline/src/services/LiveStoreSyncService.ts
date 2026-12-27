/**
 * Makes a graph's live entity store match the head of its version tree.
 *
 * The two stores are written in one direction in normal use: an API write lands
 * in the live store (which every entity route and the UI read) and
 * `GraphWriteVersioningService` mirrors it into the version tree. A handful of
 * operations work the other way round and write only the version tree:
 *
 *   - branching a graph (the branch's initial tree is the source's head),
 *   - rolling a graph back to an earlier version,
 *   - merging one graph into another,
 *   - importing a document, including approving an ingestion review job.
 *
 * Before this service existed nothing carried those writes back to the live
 * store, so a new branch looked empty, a rollback changed nothing on screen,
 * and approved ingestions never appeared. Each of those operations now calls
 * `materialize(graphId)` once its version commit has landed.
 *
 * Materializing replaces the live store wholesale rather than diffing it: the
 * version head is the record of what the graph is, and every entity keeps the
 * id it has in the tree, so later live writes keep mirroring onto the same
 * version entities. Pressures are not copied: the live store does not hold
 * them; they are inferred from the events on every read.
 */

import { compareInstants, toInstant } from '@althistory/calendar';
import type { ResolvedGraphData } from '@/repositories/VersionRepository';
import type { GraphScopedRepositories } from '@/container';
import type { StoredCausalRelationship } from './CausalService';
import type { ReplacedReason } from './ChangeFeedService';
import type { UnreadableRecord } from '@/models/Graph';
import { createLogger, ILogger } from '@/utils/logger';
import { deferLiveStoreSaves } from '@/utils/LocalGraphStore';
import type { LiveRebuildMarkerStore } from './liveRebuildMarkers';
import { arcSpanProblem, isArcLevel } from '@/models/Arc';
import { AppError, LiveStoreRebuildPendingError } from '@/utils/errors';
import { withGraphWrite } from '@/utils/graphWriteLock';
import { detachedFromRequest, rethrowCancellation } from '@/utils/requestBudget';

/** How long after a failed retry of a graph's rebuild the next may start. */
export const RETRY_INTERVAL_MS = 10_000;
/**
 * After this many failed rebuilds of a graph in a row, it is no longer retried
 * on its own: a head that cannot be rebuilt would otherwise be cleared and
 * written again every `RETRY_INTERVAL_MS` for good. A successful rebuild (a
 * rollback's or a re-import's) or a restart starts the count again.
 */
export const MAX_REBUILD_ATTEMPTS = 5;

export interface LiveStoreSyncConfig {
  /** The version head of a graph. */
  /** The head. `unreadable` collects the entries whose object cannot be read (they are left out). */
  checkout(graphId: string, options?: { unreadable?: UnreadableRecord[] }): Promise<ResolvedGraphData>;
  /** Repositories bound to one graph's live store. */
  scopedRepositories(graphId: string): Promise<GraphScopedRepositories>;
  /** Remove every live entity of one graph (and nothing of any other graph). */
  clearLiveStore(graphId: string): Promise<void>;
  /**
   * The number of the graph's head version (null: none yet). Read before the
   * head is, so the number recorded can only be older than what was written,
   * never newer.
   */
  headVersion?(graphId: string): Promise<number | null>;
  /** Record in the live store that it now holds that version (see `LocalGraphStore.setSyncedVersion`). */
  markSynced?(graphId: string, version: number | null): Promise<void>;
  /** Drop cached reads that could still describe the replaced entities. */
  invalidateCaches?(): Promise<void>;
  /**
   * Told once the live store holds the new head, so a watcher that refetches
   * on it sees the new graph (the live change feed's `replaced` message). A
   * failure here is logged and does not fail the operation that replaced the head.
   */
  onReplaced?(graphId: string, result: MaterializeResult, reason: ReplacedReason): void;
  /**
   * Where a rebuild that has begun and not finished is recorded (#87): before
   * the head is read or the live data cleared, and removed once the head is back in it, so
   * `resumeInterrupted` can finish one a crash or a refused transaction cut
   * short. Cloud mode only; local mode's startup repair does this for it.
   */
  markers?: LiveRebuildMarkerStore;
  /** Whether a graph still exists (a marker of a deleted graph is dropped, not rebuilt). */
  graphExists?(graphId: string): Promise<boolean>;
  logger?: ILogger;
}

/** What a rebuild of the live store reports to a person: entities it refused, arcs it kept against a rule. */
export interface RebuildReport {
  skipped: MaterializeResult['skipped'];
  warnings: string[];
}

export interface MaterializeResult {
  events: number;
  arcs: number;
  relationships: number;
  /** Entities in the tree the live store refused, with the reason. */
  skipped: Array<{ type: 'event' | 'arc' | 'relationship'; id: string; reason: string }>;
  /**
   * Arcs kept though they break a rule of the hierarchy a write now enforces
   * (an arc outside its parent's time span, written before the rule): they are
   * materialized so no data is lost, and reported here.
   */
  warnings?: string[];
}

/** Lets the job that rebuilds a graph follow the rebuild, and stop it. */
export interface MaterializeControl {
  /** Called before each entity is written. Throwing stops the rebuild, which leaves the live store half written. */
  onProgress?(done: number, total: number): void;
  /**
   * Let other requests run now and then. In local mode a rebuild never waits
   * for anything outside the process, so without this no request (a cancel, a
   * status poll) is answered until it ends. Only for a graph nothing can open
   * yet: any other would be read half built.
   */
  yieldToOthers?: boolean;
}

/**
 * Called after an operation replaced a graph's version head. `reason` names the
 * operation, for the live change feed; a caller that does not say is `sync`.
 */
export type HeadReplacedHook = (
  graphId: string,
  reason?: ReplacedReason,
  control?: MaterializeControl
) => Promise<void>;

/** How long a rebuild that yields runs between two yields. */
const YIELD_EVERY_MS = 20;

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asDate(value: unknown): Date | undefined {
  // Read as the import validated it and every other reader reads it.
  const date = toInstant(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** An entity's metadata as an object, from the head's or from text. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  // The live store keeps metadata as a JSON string; a tree written from it can
  // carry the string form.
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * What the rebuild does with an entity's write that failed: an entity the
 * live store refuses for what it holds (a client error: a rule it breaks, an
 * id it repeats) is skipped and reported, as it always was; anything else --
 * the database refusing writes, a dropped connection, a cancellation -- fails
 * the rebuild, so a store that is half written is never taken for a whole
 * one. Its marker stays, and it is tried again.
 */
function skipOrThrow(error: unknown, type: string, id: string): string {
  rethrowCancellation(error);
  if (error instanceof AppError && error.statusCode < 500) return reasonOf(error);
  throw Object.assign(new Error(`Rebuilding the live store failed writing ${type} ${id}: ${reasonOf(error)}`), {
    cause: error,
  });
}

/** Why a head's link cannot be in the live store with `events`, or undefined when it can. */
function linkProblem(data: Record<string, unknown>, graphId: string, events: ReadonlySet<string>): string | undefined {
  const cause = asString(data.cause_event_id);
  const effect = asString(data.effect_event_id);
  if (!cause || !effect) return 'missing cause_event_id or effect_event_id';
  // A link with an end in another graph joins that graph's event, which
  // the live store does not hold -- even when this graph holds an event
  // with the same id: written as a link here, it joined the wrong event.
  const elsewhere = [data.causeGraphId, data.effectGraphId].find(
    (end) => typeof end === 'string' && end !== '' && end !== graphId
  );
  if (elsewhere !== undefined) return `it joins an event of another graph (${String(elsewhere)})`;
  // A link to an event the head lacks, or one skipped above, is the data's
  // fault, not the database's: reported, and not tried.
  const absent = [cause, effect].find((eventId) => !events.has(eventId));
  return absent === undefined ? undefined : `its event ${absent} is not in the live store`;
}

/** How many of a head's entities a rebuild would write to the live store: those it would not skip. */
function nonBlank(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

export function liveCountsOf(
  graphId: string,
  head: ResolvedGraphData
): { events: number; arcs: number; relationships: number } {
  const arcs = Object.values(head.arcs).filter(({ name, start_time, end_time, level }) => {
    const [start, end] = [asDate(start_time), asDate(end_time)];
    // As the rebuild hands them to Arc: a missing or non-number level becomes 1.
    return (
      nonBlank(name) &&
      isArcLevel(asNumber(level, 1)) &&
      start &&
      end &&
      arcSpanProblem(compareInstants(start, end)) === null
    );
  });
  const events = new Set(
    Object.entries(head.events)
      .filter(
        ([, { description, actor, target, timestamp }]) =>
          nonBlank(description) && nonBlank(actor) && nonBlank(target) && asDate(timestamp)
      )
      .map(([id]) => id)
  );
  const links = Object.values(head.relationships).filter((link) => linkProblem(link, graphId, events) === undefined);
  return { events: events.size, arcs: arcs.length, relationships: links.length };
}

export class LiveStoreSyncService {
  private readonly config: LiveStoreSyncConfig;
  private readonly logger: ILogger;
  /** One materialization per graph at a time; a second waits for the first. */
  private readonly inFlight = new Map<string, Promise<MaterializeResult>>();
  /** What the last rebuild of each graph could not write or kept against a rule, until a response takes it. */
  private readonly reports = new Map<string, RebuildReport>();
  /**
   * Cloud graphs whose rebuild failed in this process, with the reason it ran
   * for: their live data may be half cleared, so `ensureLive` rebuilds them
   * again before a request reads them.
   */
  private readonly unfinished = new Map<string, ReplacedReason>();
  /** The retry under way for a graph, which concurrent requests share. */
  private readonly retrying = new Map<string, Promise<void>>();
  /** When each graph's last retry failed: another waits `RETRY_INTERVAL_MS`. */
  private readonly lastFailure = new Map<string, number>();
  /** How many rebuilds of each graph have failed in a row (see `MAX_REBUILD_ATTEMPTS`). */
  private readonly failures = new Map<string, number>();

  constructor(config: LiveStoreSyncConfig) {
    this.config = config;
    this.logger = config.logger ?? createLogger('LiveStoreSyncService');
  }

  /**
   * What the last rebuild of a graph reported, once (null when it had nothing to
   * say). The response of the import, rollback or merge that caused it carries it.
   */
  takeReport(graphId: string): RebuildReport | null {
    const report = this.reports.get(graphId) ?? null;
    this.reports.delete(graphId);
    return report;
  }

  async materialize(
    graphId: string,
    reason: ReplacedReason = 'sync',
    control?: MaterializeControl
  ): Promise<MaterializeResult> {
    // No write lands while the live store is replaced: it would be cleared
    // away, or written to a store half of the old graph and half of the new.
    // (The operation that replaced the head usually holds the turn already.)
    return withGraphWrite(graphId, () => this.materializeNow(graphId, reason, control));
  }

  private async materializeNow(
    graphId: string,
    reason: ReplacedReason,
    control?: MaterializeControl
  ): Promise<MaterializeResult> {
    const previous = this.inFlight.get(graphId);
    const run = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(() =>
      this.replace(graphId, reason, control)
    );
    this.inFlight.set(graphId, run);
    try {
      return await run;
    } finally {
      if (this.inFlight.get(graphId) === run) this.inFlight.delete(graphId);
    }
  }

  /**
   * Rebuild the live store from the head, saving it once at the end rather
   * than after each of its entities (a write saves the store whole), and
   * record which version it then holds, so a restart can tell whether it
   * still matches the head (#56).
   */
  private async replace(
    graphId: string,
    reason: ReplacedReason,
    control?: MaterializeControl
  ): Promise<MaterializeResult> {
    try {
      // Recorded first, before the head is read or anything is deleted, so a
      // rebuild cut short at any point after this is found and finished
      // (#87). The version commit lands before `materialize` is called; a
      // crash in the moment between the two is the one it cannot see.
      await this.config.markers?.begin(graphId, reason);
      const result = await deferLiveStoreSaves(async () => {
        const version = this.config.headVersion ? await this.config.headVersion(graphId) : undefined;
        const rebuilt = await this.rebuild(graphId, reason, control);
        if (version !== undefined) await this.config.markSynced?.(graphId, version);
        return rebuilt;
      });
      this.unfinished.delete(graphId);
      this.lastFailure.delete(graphId);
      this.failures.delete(graphId);
      return result;
    } catch (error) {
      // Cloud mode: the graph's live data may now be half cleared. It is not
      // served as it is: its next request rebuilds it first (`ensureLive`).
      if (this.config.markers) {
        this.unfinished.set(graphId, reason);
        const failures = (this.failures.get(graphId) ?? 0) + 1;
        this.failures.set(graphId, failures);
        if (failures === MAX_REBUILD_ATTEMPTS) {
          this.logger.error(
            `GRAPH UNAVAILABLE: rebuilding the live store of graph ${graphId} from its head has failed ${failures} times in a row ` +
              'and is no longer retried. Its requests are refused (503) until it is rolled back or re-imported, or the server restarts.',
            { graphId, reason, error: reasonOf(error) }
          );
        }
      }
      throw error;
    }
  }

  /**
   * Before a request reads or writes a graph: if its rebuild failed in this
   * process (cloud mode), the request is refused at once with a 503 -- the
   * graph's live data may be half cleared, and is never served as the graph
   * -- and a rebuild is started in the background, if none is running and
   * the last failed at least `RETRY_INTERVAL_MS` ago. The rebuild runs on a
   * budget of its own, not the request's: a large head may take far longer
   * than a request may wait. After `MAX_REBUILD_ATTEMPTS` failures in a row
   * no rebuild is started: the request is still refused, with a message that
   * says a rollback or a re-import will repair the graph. A graph with no
   * failed rebuild costs a map lookup.
   */
  async ensureLive(graphId: string): Promise<void> {
    const reason = this.unfinished.get(graphId);
    if (reason === undefined) return;
    const stopped = (this.failures.get(graphId) ?? 0) >= MAX_REBUILD_ATTEMPTS;
    if (!stopped) this.retryInBackground(graphId, reason);
    throw new LiveStoreRebuildPendingError(graphId, stopped);
  }

  /** Forget a graph that is gone for good: it is not rebuilt again, now or at the next start. */
  async forget(graphId: string): Promise<void> {
    this.reports.delete(graphId);
    this.unfinished.delete(graphId);
    this.lastFailure.delete(graphId);
    this.failures.delete(graphId);
    await this.config.markers?.end(graphId);
  }

  /** The background rebuild of a graph under way, if any (settles, never rejects); for tests and shutdown. */
  retryOf(graphId: string): Promise<void> | undefined {
    return this.retrying.get(graphId);
  }

  private retryInBackground(graphId: string, reason: ReplacedReason): void {
    if (this.retrying.has(graphId)) return;
    const failedAt = this.lastFailure.get(graphId);
    if (failedAt !== undefined && Date.now() - failedAt < RETRY_INTERVAL_MS) return;
    this.logger.warn('Rebuilding a live store whose last rebuild failed; the graph is refused until it is back', {
      graphId,
      reason,
    });
    const retry = detachedFromRequest(() => this.materialize(graphId, reason)).then(
      () => {
        this.logger.info('Rebuilt a live store whose last rebuild had failed; the graph is served again', { graphId });
      },
      (error: unknown) => {
        this.lastFailure.set(graphId, Date.now());
        this.logger.error('A live-store rebuild failed again; it is tried again on a later request', {
          graphId,
          error: reasonOf(error),
        });
      }
    );
    this.retrying.set(graphId, retry);
    void retry.then(() => this.retrying.delete(graphId));
  }

  /**
   * Finish every rebuild a stopped process left unfinished (#87): its graph's
   * live data may be half deleted or half written, and the head it was
   * replacing is already committed. Run at startup, before requests. A graph
   * that has since been deleted loses its marker; a rebuild that fails again
   * keeps it, for the next start, is tried again before the graph's next
   * request (`ensureLive`), and does not stop the others.
   */
  async resumeInterrupted(): Promise<{ resumed: string[]; failed: string[] }> {
    const outcome = { resumed: [] as string[], failed: [] as string[] };
    const markers = this.config.markers;
    if (!markers) return outcome;
    for (const marker of await markers.list()) {
      try {
        if (this.config.graphExists && !(await this.config.graphExists(marker.graphId))) {
          await markers.end(marker.graphId);
          continue;
        }
        this.logger.warn('Finishing a live-store rebuild a stopped process left unfinished', {
          graphId: marker.graphId,
          reason: marker.reason,
          startedAt: marker.startedAt,
        });
        await this.materialize(marker.graphId, marker.reason);
        outcome.resumed.push(marker.graphId);
      } catch (error) {
        this.logger.error(
          'Could not finish an interrupted live-store rebuild; it is tried again before the graph is next served, and at the next start',
          {
            graphId: marker.graphId,
            error: reasonOf(error),
          }
        );
        outcome.failed.push(marker.graphId);
      }
    }
    return outcome;
  }

  private async rebuild(
    graphId: string,
    reason: ReplacedReason,
    control?: MaterializeControl
  ): Promise<MaterializeResult> {
    const unreadable: UnreadableRecord[] = [];
    const tree = await this.config.checkout(graphId, { unreadable });
    const { eventRepository, arcRepository, causalService } = await this.config.scopedRepositories(graphId);
    await this.config.clearLiveStore(graphId);

    const result: MaterializeResult = { events: 0, arcs: 0, relationships: 0, skipped: [], warnings: [] };
    // An entity the head names whose stored object cannot be read is reported, never dropped in silence.
    for (const { type, id } of unreadable) {
      if (type === 'event' || type === 'arc' || type === 'relationship') {
        result.skipped.push({ type, id, reason: 'its object in the version store cannot be read' });
      }
    }
    const total =
      Object.keys(tree.arcs).length + Object.keys(tree.events).length + Object.keys(tree.relationships).length;
    let done = 0;
    let yieldedAt = Date.now();
    const step = async (): Promise<void> => {
      control?.onProgress?.(done++, total);
      if (control?.yieldToOthers && Date.now() - yieldedAt >= YIELD_EVERY_MS) {
        await new Promise((resolve) => setImmediate(resolve));
        yieldedAt = Date.now();
      }
    };
    const spans = new Map<string, { name: string; start: Date; end: Date; parent: string | null }>();
    /** The events written, which a link may join. */
    const written = new Set<string>();

    for (const [id, data] of Object.entries(tree.arcs)) {
      if (control) await step();
      const start = asDate(data.start_time);
      const end = asDate(data.end_time);
      const name = asString(data.name);
      if (!start || !end || !name) {
        result.skipped.push({ type: 'arc', id, reason: 'missing name, start_time or end_time' });
        continue;
      }
      // The live store reads an arc's parent from `metadata.parentArcId`; the
      // head's is its `parent_arc_id` first (as the export reads it). A head
      // written before the importers recorded the parent there can hold none,
      // or a stale one, so the live arc records the head's parent: the head
      // itself, which is history, is left as it is. A top-level arc has no
      // parent, whatever an older head (or one a rollback brings back) says,
      // as a write of the head drops it (`consistentParent`).
      const level = asNumber(data.level, 1);
      const parent =
        level === 0 ? null : asString(data.parent_arc_id) || (asString(asRecord(data.metadata)?.parentArcId) ?? null);
      const stored = asRecord(data.metadata);
      const { parentArcId: _recorded, ...rest } = stored ?? {};
      const metadata = parent ? { ...rest, parentArcId: parent } : stored && 'parentArcId' in stored ? rest : stored;
      try {
        await arcRepository.create(
          {
            id,
            name,
            description: asString(data.description),
            start_time: start,
            end_time: end,
            level,
            metadata,
          },
          { validated: true, fromHead: true }
        );
        spans.set(id, { name, start, end, parent });
        result.arcs += 1;
      } catch (error) {
        result.skipped.push({ type: 'arc', id, reason: skipOrThrow(error, 'arc', id) });
      }
    }

    // The head is the truth and is rebuilt whole, so an arc that sits outside
    // its parent's span is still written; it is reported, never dropped.
    for (const [id, span] of spans) {
      const parent = span.parent ? spans.get(span.parent) : undefined;
      if (parent && (compareInstants(span.start, parent.start) < 0 || compareInstants(span.end, parent.end) > 0)) {
        result.warnings!.push(`Arc "${span.name}" (${id}) lies outside its parent "${parent.name}"'s time span`);
      }
    }

    for (const [id, data] of Object.entries(tree.events)) {
      if (control) await step();
      const timestamp = asDate(data.timestamp);
      const description = asString(data.description);
      const actor = asString(data.actor);
      const target = asString(data.target);
      if (!timestamp || !description || !actor || !target) {
        result.skipped.push({ type: 'event', id, reason: 'missing description, actor, target or timestamp' });
        continue;
      }
      try {
        await eventRepository.create(
          { id, description, actor, target, timestamp, metadata: asRecord(data.metadata) },
          { fromHead: true }
        );
        result.events += 1;
        written.add(id);
      } catch (error) {
        result.skipped.push({ type: 'event', id, reason: skipOrThrow(error, 'event', id) });
      }
    }

    for (const [id, data] of Object.entries(tree.relationships)) {
      if (control) await step();
      const problem = linkProblem(data, graphId, written);
      if (problem !== undefined) {
        result.skipped.push({ type: 'relationship', id, reason: problem });
        continue;
      }
      const cause = data.cause_event_id as string;
      const effect = data.effect_event_id as string;
      const relationship: StoredCausalRelationship = {
        id,
        cause_event_id: cause,
        effect_event_id: effect,
        weight: asNumber(data.weight, 0.5),
        confidence: asNumber(data.confidence, 0.5),
        evidence: asString(data.evidence) ?? '',
        relationship_type: (asString(data.relationship_type) ??
          'direct') as StoredCausalRelationship['relationship_type'],
      };
      try {
        await causalService.restoreCausalLink(relationship);
        result.relationships += 1;
      } catch (error) {
        result.skipped.push({ type: 'relationship', id, reason: skipOrThrow(error, 'relationship', id) });
      }
    }

    await this.config.invalidateCaches?.();

    // The head is back in the live store. A marker left behind only costs a
    // second rebuild at the next start, so failing to remove it fails nothing.
    try {
      await this.config.markers?.end(graphId);
    } catch (error) {
      this.logger.warn('Could not remove a finished live-store rebuild marker', { graphId, error: reasonOf(error) });
    }

    try {
      this.config.onReplaced?.(graphId, result, reason);
    } catch (error) {
      this.logger.warn('Could not announce a replaced graph head', { graphId, error: reasonOf(error) });
    }

    if (result.skipped.length > 0 || result.warnings!.length > 0) {
      this.reports.set(graphId, { skipped: result.skipped, warnings: result.warnings! });
    } else {
      this.reports.delete(graphId);
    }
    if (result.warnings!.length > 0) {
      this.logger.warn('Some arcs break the hierarchy rules and were kept', { graphId, warnings: result.warnings });
    }
    if (result.skipped.length > 0) {
      this.logger.warn('Some version entities could not be written to the live store', {
        graphId,
        skipped: result.skipped,
      });
    }
    this.logger.info('Live store materialized from the version head', {
      graphId,
      events: result.events,
      arcs: result.arcs,
      relationships: result.relationships,
    });
    return result;
  }
}
