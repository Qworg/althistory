/**
 * Cloud mode: whether Neo4j holds what the version files say it should.
 *
 * The entities are in Neo4j and their history is in files under the data
 * directory, so a backup of one restored without the other's leaves graphs
 * that look old or empty beside a complete version list. Local mode repairs a
 * live store that fell behind at startup (`liveStoreRepair.ts`). Here nothing
 * is changed: when Neo4j is the newer of the two, what only it holds is in no
 * version, and a rebuild from the head would delete it. A person decides, so
 * the server says what it found, in the log and in `GET /health`, and how to tell.
 *
 * The check runs once, beside the server, after it has started. It compares
 * counts (events, arcs, links), so it does not see an edit that leaves them
 * the same. Each graph's counts are in its metadata and all of Neo4j's come
 * from three queries; only a graph whose counts differ is looked at again,
 * against what a rebuild of its head would write: a head can hold what Neo4j
 * never does, such as a link to another graph's event.
 */

import type { GraphStanding } from '@/repositories/GraphRepository';
import { createLogger, ILogger } from '@/utils/logger';

/** How many entities of each kind the graph's live store holds, or should. */
export interface LiveCounts {
  events: number;
  arcs: number;
  relationships: number;
}

export interface LiveStoreCheckDependencies {
  /**
   * The graphs the data directory lists (deleted ones marked), with the counts
   * their metadata gives for their heads. A copy still filling and a graph
   * whose record cannot be read are not among them: `standing` knows those.
   */
  graphs(): Promise<Array<{ id: string; counts: LiveCounts; deleted?: boolean }>>;
  /** What the data directory has of a graph id now. */
  standing(graphId: string): Promise<GraphStanding>;
  /** What Neo4j holds of each graph, or of the one named, by graph id; fails after `timeoutMs`. */
  liveCounts(timeoutMs: number, graphId?: string): Promise<Map<string, LiveCounts>>;
  /** A graph's newest version, or null when it has none. */
  headVersion(graphId: string): Promise<{ version: number; timestamp: string } | null>;
  /** What a rebuild of the graph's head would write to Neo4j. */
  headCounts(graphId: string): Promise<LiveCounts>;
  /** Whether a write to the graph is under way, which leaves the two apart for a moment. */
  isWriting(graphId: string): boolean;
  logger?: ILogger;
  /** For a test: the limits below. */
  limits?: Partial<typeof LIMITS>;
}

const LIMITS = {
  /** How long the whole check may take; graphs it does not get to are reported as not checked. */
  totalMs: 60_000,
  /** How long one query may take. */
  queryMs: 20_000,
  /** How long to wait for a write to a graph to end, and how often. */
  retryMs: 1_000,
  retries: 5,
};

/** How many graphs the log names one by one. */
const LOGGED_GRAPHS = 20;

export interface LiveStoreDifference {
  graphId: string;
  /** The newest version when it was checked, and its date; absent when there is none to compare. */
  version?: number;
  timestamp?: string;
  head: LiveCounts;
  neo4j: LiveCounts;
  /** Why there is no head version to name: the graph is only in Neo4j, or has no readable version. */
  reason?: 'not-in-data' | 'no-version';
}

/** What `GET /health` says of it. No graph is named: anyone may read that answer. */
export interface LiveStoreStatus {
  state: 'checking' | 'matches' | 'differs' | 'unchecked';
  /** How many graphs differ. */
  graphs?: number;
  /** How many graphs could not be compared. */
  unchecked?: number;
  message?: string;
}

/** What to do about it, and how to tell when not to. */
export const LIVE_STORE_REMEDY =
  'If Neo4j is empty, or its backup is older than the newest version, the version files are the newer: ' +
  '`althistory graph rollback <id> <newest version>` writes that version to Neo4j. ' +
  'If the Neo4j backup is the later one, or Neo4j holds more than the version, do not roll back: ' +
  'what only Neo4j holds is in no version, and a rollback deletes it. ' +
  'Restore the data directory of the same day as the Neo4j backup instead.';

/** The graphs the check does not compare, whatever Neo4j holds of them. */
const LEFT_ALONE: ReadonlySet<GraphStanding> = new Set(['copying', 'deleted', 'removed']);

const NONE: LiveCounts = { events: 0, arcs: 0, relationships: 0 };

const same = (a: LiveCounts, b: LiveCounts): boolean =>
  a.events === b.events && a.arcs === b.arcs && a.relationships === b.relationships;

const said = ({ events, arcs, relationships }: LiveCounts): string =>
  `${events} event${events === 1 ? '' : 's'}, ${arcs} arc${arcs === 1 ? '' : 's'} and ${relationships} link${relationships === 1 ? '' : 's'}`;

export class LiveStoreCheck {
  private readonly differences = new Map<string, LiveStoreDifference>();
  private state: 'checking' | 'done' | 'failed' = 'checking';
  private unchecked = 0;
  private stopped = false;
  private readonly logger: ILogger;
  private readonly limits: typeof LIMITS;

  constructor(private readonly deps: LiveStoreCheckDependencies) {
    this.logger = deps.logger ?? createLogger('LiveStoreCheck');
    this.limits = { ...LIMITS, ...deps.limits };
  }

  /** Compare every graph and log what differs. Never rejects: a check that fails is logged, and stops nothing. */
  async run(): Promise<LiveStoreDifference[]> {
    const deadline = Date.now() + this.limits.totalMs;
    try {
      const graphs = await this.deps.graphs();
      const known = new Map(graphs.map((graph) => [graph.id, graph]));
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        this.unchecked += graphs.filter(({ deleted }) => !deleted).length;
      } else {
        const live = await this.withDeadline(
          this.deps.liveCounts(Math.max(1, Math.min(this.limits.queryMs, remaining))),
          remaining
        );
        // Neo4j may hold a graph the list does not name. That alone says
        // little: it may be new since the list was read, a copy still filling,
        // or one whose record is damaged. `lookAgain` tells those from a graph
        // the data directory does not have (only Neo4j's backup was restored).
        const unlisted = [...live.keys()]
          .filter((id) => !known.has(id))
          .map((id) => ({ id, counts: NONE, deleted: false }));
        for (const { id, counts, deleted } of [...unlisted, ...graphs]) {
          if (this.stopped) return [];
          if (deleted) continue;
          const neo4j = live.get(id) ?? NONE;
          if (same(counts, neo4j)) continue;
          if (Date.now() >= deadline) {
            this.unchecked++;
            continue;
          }
          await this.lookAgain(id, deadline, counts, neo4j).catch(async (error: unknown) => {
            // A graph that went while it was read is no graph that could not be.
            if (await this.isLeftAlone(id).catch(() => false)) return;
            this.unchecked++;
            if (!this.stopped)
              this.logger.warn(`Could not compare graph ${id} in Neo4j with its newest version`, { error });
          });
        }
      }
      this.state = 'done';
    } catch (error) {
      this.state = 'failed';
      if (!this.stopped) this.logger.warn('Could not compare the graphs in Neo4j with their versions', { error });
    }
    if (!this.stopped) this.report();
    return [...this.differences.values()];
  }

  /** A read given until the whole check's deadline at most, so one slow answer cannot outlive it. */
  private async withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('the check ran past its time')), Math.max(1, ms));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Whether the graph is not compared now: a copy is not whole yet, and a deleted graph is no one's to mend. */
  private async isLeftAlone(graphId: string): Promise<boolean> {
    return LEFT_ALONE.has(await this.deps.standing(graphId));
  }

  /** Keep a difference, unless the graph was deleted while it was being read. */
  private async found(difference: LiveStoreDifference): Promise<void> {
    if ((await this.isLeftAlone(difference.graphId)) || this.stopped) return;
    this.differences.set(difference.graphId, difference);
  }

  /** Whether a graph whose counts differ really does, read while nothing writes to it. */
  private async lookAgain(
    graphId: string,
    deadline: number,
    metadataCounts: LiveCounts,
    observed: LiveCounts
  ): Promise<void> {
    for (let attempt = 0; attempt <= this.limits.retries && !this.stopped; attempt++) {
      if (attempt > 0) {
        const wait = Math.min(this.limits.retryMs, deadline - Date.now());
        if (wait <= 0) break;
        await new Promise((resolve) => setTimeout(resolve, wait).unref());
        if (this.stopped) return;
      }
      if (Date.now() >= deadline) break;
      // Before the wait for a write: a copy and a removal hold the graph's turn for as long as they take.
      const standing = await this.deps.standing(graphId);
      if (this.stopped || LEFT_ALONE.has(standing)) return;
      if (this.deps.isWriting(graphId)) continue;
      if (standing === 'absent') {
        this.differences.set(graphId, { graphId, head: NONE, neo4j: observed, reason: 'not-in-data' });
        return;
      }
      if (standing === 'damaged') {
        // It is here, so it is not a graph only Neo4j has, and there is nothing sound to compare it with.
        this.unchecked++;
        this.logger.warn(
          `Graph ${graphId}: its record in the data directory (graphs/${graphId}/graph.json) cannot be read, so it was ` +
            `not compared. Neo4j holds ${said(observed)}: do not remove them. Restore the record from a backup of the data directory.`
        );
        return;
      }
      const head = await this.deps.headVersion(graphId);
      if (this.stopped) return;
      if (!head) {
        // Its first write began since: the version comes with it.
        if (this.deps.isWriting(graphId)) continue;
        // No version to compare or roll back to. If Neo4j holds something and
        // the metadata differs, say so rather than taking the silence for a match.
        await this.found({ graphId, head: metadataCounts, neo4j: observed, reason: 'no-version' });
        return;
      }
      if (Date.now() >= deadline) break;
      const left = deadline - Date.now();
      const neo4j =
        (
          await this.withDeadline(this.deps.liveCounts(Math.max(1, Math.min(this.limits.queryMs, left)), graphId), left)
        ).get(graphId) ?? NONE;
      if (this.stopped) return;
      const leftForHead = deadline - Date.now();
      if (leftForHead <= 0) break;
      const expected = await this.withDeadline(this.deps.headCounts(graphId), leftForHead);
      if (this.stopped) return;
      // A write since then: neither count says anything of the other.
      const now = await this.deps.headVersion(graphId);
      if (this.stopped) return;
      if (this.deps.isWriting(graphId) || now?.version !== head.version) continue;
      if (!same(expected, neo4j)) await this.found({ graphId, ...head, head: expected, neo4j });
      return;
    }
    this.unchecked++;
  }

  private report(): void {
    const found = [...this.differences.values()];
    if (found.length === 0) return;
    this.logger.warn(
      `Neo4j does not hold what the version files say for ${found.length} graph${found.length === 1 ? '' : 's'}: ` +
        'was only one of the two restored from a backup, or were the backups of different days? ' +
        `Nothing was changed. ${LIVE_STORE_REMEDY}`
    );
    for (const { graphId, version, timestamp, head, neo4j, reason } of found.slice(0, LOGGED_GRAPHS)) {
      if (reason === 'not-in-data') {
        this.logger.warn(
          `Graph ${graphId}: Neo4j holds ${said(neo4j)}, but the data directory has no graph of that id. ` +
            'If the graph was deleted for good after the Neo4j backup was made, this is what is left of it: leave the data directory as it is. ' +
            'If the data directory is the older of the two, or lost graphs, restore the one of the same day as the Neo4j backup, and keep a copy of the present one first: it may hold newer versions of other graphs.'
        );
      } else if (reason === 'no-version' || version === undefined || timestamp === undefined) {
        this.logger.warn(
          `Graph ${graphId}: no newest version can be read, so a rebuild would write ${said(head)}; Neo4j holds ${said(neo4j)}. ` +
            'If Neo4j holds more, do not clear it: what only Neo4j holds is in no version. Restore a data directory that has the graph.'
        );
      } else {
        this.logger.warn(
          `Graph ${graphId}: its newest version, ${version} of ${timestamp}, holds ${said(head)}; Neo4j holds ${said(neo4j)}. ` +
            `If the version is the newer: althistory graph rollback ${graphId} ${version}`
        );
      }
    }
    if (found.length > LOGGED_GRAPHS) this.logger.warn(`And ${found.length - LOGGED_GRAPHS} more graphs`);
  }

  /** The graph was rebuilt from its head, or is gone: it differs no more. */
  settled(graphId: string): void {
    this.differences.delete(graphId);
  }

  /** The server is stopping: the check ends without a word. */
  stop(): void {
    this.stopped = true;
  }

  status(): LiveStoreStatus {
    const unchecked = this.unchecked > 0 ? { unchecked: this.unchecked } : {};
    const graphs = this.differences.size;
    if (graphs > 0) {
      const message =
        `Neo4j does not hold what the version files say for ${graphs} graph${graphs === 1 ? '' : 's'}; ` +
        `the server's log names ${graphs === 1 ? 'it' : 'them'}. ${LIVE_STORE_REMEDY}`;
      return { state: 'differs', graphs, ...unchecked, message };
    }
    if (this.state === 'checking') return { state: 'checking' };
    return { state: this.state === 'failed' || this.unchecked > 0 ? 'unchecked' : 'matches', ...unchecked };
  }
}
