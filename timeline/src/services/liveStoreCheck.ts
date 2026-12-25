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

import { createLogger, ILogger } from '@/utils/logger';

/** How many entities of each kind the graph's live store holds, or should. */
export interface LiveCounts {
  events: number;
  arcs: number;
  relationships: number;
}

export interface LiveStoreCheckDependencies {
  /** Every graph that can be opened, with the counts its metadata gives for its head. */
  graphs(): Promise<Array<{ id: string; counts: LiveCounts }>>;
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
  /** The newest version when it was checked, and its date. */
  version: number;
  timestamp: string;
  head: LiveCounts;
  neo4j: LiveCounts;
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
      const live = await this.deps.liveCounts(this.limits.queryMs);
      for (const { id, counts } of graphs) {
        if (this.stopped) return [];
        if (same(counts, live.get(id) ?? NONE)) continue;
        if (Date.now() >= deadline) {
          this.unchecked++;
          continue;
        }
        await this.lookAgain(id, deadline).catch((error: unknown) => {
          this.unchecked++;
          if (!this.stopped)
            this.logger.warn(`Could not compare graph ${id} in Neo4j with its newest version`, { error });
        });
      }
      this.state = 'done';
    } catch (error) {
      this.state = 'failed';
      if (!this.stopped) this.logger.warn('Could not compare the graphs in Neo4j with their versions', { error });
    }
    if (!this.stopped) this.report();
    return [...this.differences.values()];
  }

  /** Whether a graph whose counts differ really does, read while nothing writes to it. */
  private async lookAgain(graphId: string, deadline: number): Promise<void> {
    for (let attempt = 0; attempt <= this.limits.retries && !this.stopped; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, this.limits.retryMs).unref());
      if (Date.now() >= deadline) break;
      if (this.deps.isWriting(graphId)) continue;
      const head = await this.deps.headVersion(graphId);
      if (!head) return;
      const neo4j = (await this.deps.liveCounts(this.limits.queryMs, graphId)).get(graphId) ?? NONE;
      const expected = await this.deps.headCounts(graphId);
      // A write since then: neither count says anything of the other.
      const now = await this.deps.headVersion(graphId);
      if (this.deps.isWriting(graphId) || now?.version !== head.version) continue;
      if (!same(expected, neo4j)) this.differences.set(graphId, { graphId, ...head, head: expected, neo4j });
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
    for (const { graphId, version, timestamp, head, neo4j } of found.slice(0, LOGGED_GRAPHS)) {
      this.logger.warn(
        `Graph ${graphId}: its newest version, ${version} of ${timestamp}, holds ${said(head)}; Neo4j holds ${said(neo4j)}. ` +
          `If the version is the newer: althistory graph rollback ${graphId} ${version}`
      );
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
