/**
 * A record, on disk, of each cloud live-store rebuild that has begun and not
 * finished (#87).
 *
 * Rebuilding a graph's live data from its version head (after a rollback, a
 * merge, an import, a branch) first deletes the graph's live entities and then
 * writes the head's back one by one. The version commit has already landed by
 * then, so if the process dies -- or Neo4j refuses a transaction -- between
 * the two, the graph's live data stays half empty, and nothing would ever
 * finish it. A marker is written before the delete and removed once the head
 * is back; at startup every graph that still has one is rebuilt again.
 *
 * Local mode does not need this: each local store records the version it
 * holds, and the startup repair (`liveStoreRepair.ts`) rebuilds any that fell
 * behind its head.
 *
 * Markers live beside the rest of the cloud deployment's file state (graph
 * metadata, versions, jobs), which is one replica on a persistent volume.
 */

import * as fs from 'fs';
import * as path from 'path';
import { writeFileAtomically } from '@/utils/atomicWrite';
import type { ReplacedReason } from './ChangeFeedService';

/** One unfinished rebuild. */
export interface LiveRebuildMarker {
  graphId: string;
  reason: ReplacedReason;
  startedAt: string;
}

/** What `LiveStoreSyncService` needs of the marker store. */
export interface LiveRebuildMarkerStore {
  begin(graphId: string, reason: ReplacedReason): Promise<void>;
  end(graphId: string): Promise<void>;
  list(): Promise<LiveRebuildMarker[]>;
}

const REASONS: ReadonlySet<string> = new Set<ReplacedReason>([
  'rollback',
  'branch',
  'merge',
  'import',
  'commit',
  'sync',
]);

export class FileLiveRebuildMarkers implements LiveRebuildMarkerStore {
  constructor(private readonly directory: string) {}

  private fileOf(graphId: string): string {
    // A graph id is a file name here; encoding keeps any id inside the directory.
    return path.join(this.directory, `${encodeURIComponent(graphId)}.json`);
  }

  /** Written, and flushed, before the live data is touched: a crash after this finds it. */
  async begin(graphId: string, reason: ReplacedReason): Promise<void> {
    await fs.promises.mkdir(this.directory, { recursive: true });
    const marker: LiveRebuildMarker = { graphId, reason, startedAt: new Date().toISOString() };
    await writeFileAtomically(this.fileOf(graphId), JSON.stringify(marker));
  }

  async end(graphId: string): Promise<void> {
    try {
      await fs.promises.unlink(this.fileOf(graphId));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  /** Every unfinished rebuild. A marker that cannot be read still names its graph by its file name. */
  async list(): Promise<LiveRebuildMarker[]> {
    let names: string[];
    try {
      names = await fs.promises.readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const markers: LiveRebuildMarker[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      let graphId: string;
      try {
        graphId = decodeURIComponent(name.slice(0, -'.json'.length));
      } catch {
        continue;
      }
      let reason: ReplacedReason = 'sync';
      let startedAt = '';
      try {
        const stored = JSON.parse(
          await fs.promises.readFile(path.join(this.directory, name), 'utf-8')
        ) as Partial<LiveRebuildMarker>;
        if (typeof stored.reason === 'string' && REASONS.has(stored.reason)) reason = stored.reason;
        if (typeof stored.startedAt === 'string') startedAt = stored.startedAt;
      } catch {
        // The name is enough to finish the rebuild.
      }
      markers.push({ graphId, reason, startedAt });
    }
    return markers;
  }
}
