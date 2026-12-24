/**
 * Random histories of a graph and its branches, made through the API and
 * merged into each other in every direction, with restores of older versions,
 * restored events and moved arcs among the edits.
 *
 * What each merge gives, record by record, is checked in `threeWayMerge.test.ts`.
 * These are the promises of the whole, whatever the history:
 *
 * - after a merge there is nothing left to merge;
 * - what only one side changed is never refused, and gives that side's graph;
 * - a deletion is always listed, and nothing the target made itself is
 *   deleted unless someone deleted it (undoing a merge does not).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import express, { Express } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { apiRouter } from '@/api/routes';
import { errorHandler, injectContainer } from '@/api/middleware';
import type { ResolvedGraphData } from '@/repositories/VersionRepository';
import { arcOfEvent, parentOfArc, sameRecord } from '@/services/threeWayMerge';
import type { MergeAnomaly, MergeChange, MergeConflict, MergeResult } from '@/models/Graph';

type Body = Record<string, unknown>;
type Merged = MergeResult & { conflicts: MergeConflict[]; anomalies: MergeAnomaly[]; changes: MergeChange[] };

/** Soak: `MERGE_MODEL_SEEDS=200 npm test -- src/tests/integration/merge-model.test.ts`. */
const SEEDS = Number(process.env.MERGE_MODEL_SEEDS ?? 8);
const STEPS = 60;
/** The edits made while the graphs differ (see `edit`): more of arcs, whose deletions and moves reach furthest. */
const EDITS = [0, 1, 2, 3, 4, 5, 6, 7, 7, 7, 8, 9, 9, 10, 10, 11, 12, 13];
const KINDS = [
  ['event', 'events'],
  ['arc', 'arcs'],
  ['relationship', 'relationships'],
  ['pressure', 'pressures'],
] as const;

describe('merging random histories', () => {
  let app: Express;
  let container: Container;
  let dir: string;
  let key: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'merge-model-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = dir;
    process.env.LOCAL_GRAPH_FILE = 'merge-model.json';
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    // The limit on merges is a server's, not this file's.
    const { rateLimiter } = container.graphService as unknown as { rateLimiter?: { canProceed: () => boolean } };
    if (rateLimiter) rateLimiter.canProceed = () => true;
    key = (
      await container.authService.createApiKey({
        name: 'Model',
        permissions: (['events', 'arcs', 'relationships', 'graphs'] as const).flatMap(
          (kind) => [`read:${kind}`, `write:${kind}`] as const
        ),
        rateLimit: { requestsPerMinute: 1e6, requestsPerHour: 1e7, requestsPerDay: 1e8, batchSizeLimit: 1000 },
      })
    ).key;
    app = express();
    app.use(express.json({ limit: '20mb' }));
    app.use(injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);
  });

  afterAll(async () => {
    await cleanupContainer();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  async function send(method: 'post' | 'put' | 'delete', url: string, graph: string, body?: Body) {
    const call = request(app)[method](`/api${url}`).set('X-API-Key', key).set('X-Graph-Id', graph);
    const response = await (body ? call.send(body) : call);
    expect(response.status, `${method} ${url}: ${response.text}`).toBeLessThan(500);
    return response;
  }

  /** `type:id` of each record two states differ in, and how. */
  function differences(before: ResolvedGraphData, after: ResolvedGraphData): string[] {
    return KINDS.flatMap(([type, section]) =>
      [...new Set([...Object.keys(before[section]), ...Object.keys(after[section])])]
        .filter((id) => !sameRecord(type, before[section][id], after[section][id]))
        .map((id) => {
          const change = !before[section][id] ? 'added' : !after[section][id] ? 'deleted' : 'modified';
          return `${change} ${type}:${id}`;
        })
    ).sort();
  }

  async function play(seed: number, seen: Record<string, number>): Promise<void> {
    let state = Math.imul(seed + 1, 2654435761);
    const random = (): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const below = (n: number): number => Math.floor(random() * n);
    const oneOf = <T>(list: T[]): T => list[below(list.length)];
    const count = (what: string): void => void (seen[what] = (seen[what] ?? 0) + 1);

    const root = (await container.graphService.createGraph({ name: `Model ${seed}` } as never)).id;
    const graphs = [root];
    const head = (graph: string, version?: number): Promise<ResolvedGraphData> =>
      container.graphRepository.checkout(graph, version);
    const versionOf = async (graph: string): Promise<number> =>
      (await container.graphRepository.getLatestVersion(graph))?.version ?? -1;

    /** The graph each record was made in, and the records someone deleted (not by undoing a merge). */
    const madeIn = new Map<string, string>();
    const deleted = new Set<string>();
    let names = 0;
    const name = (): string => `n${(names += 1)}`;

    async function edit(graph: string, kind: number): Promise<void> {
      const now = await head(graph);
      const [events, arcs, links] = [Object.keys(now.events), Object.keys(now.arcs), Object.values(now.relationships)];
      const event = oneOf(events);
      const arc = oneOf(arcs);
      const year = (): string => `${1810 + below(80)}-01-01T00:00:00.000Z`;
      if (kind <= 1) {
        const metadata = arc && random() < 0.6 ? { arcId: arc } : {};
        await send('post', '/events', graph, {
          description: name(),
          actor: 'A',
          target: 'T',
          timestamp: year(),
          metadata,
        });
      } else if (kind <= 3 && event) await send('put', `/events/${event}`, graph, { description: name() });
      else if (kind === 4 && event) await send('put', `/events/${event}`, graph, { timestamp: year() });
      else if (kind === 5 && event && arc) await send('put', `/events/${event}`, graph, { metadata: { arcId: arc } });
      else if (kind === 6 && event) await send('delete', `/events/${event}`, graph);
      else if (kind === 7) {
        const parent = arc && random() < 0.7 ? arc : undefined;
        await send('post', '/arcs', graph, {
          name: name(),
          description: 'An arc',
          start_time: '1800-01-01T00:00:00.000Z',
          end_time: '1900-01-01T00:00:00.000Z',
          level: parent ? Number(now.arcs[parent].level) + 1 : 0,
          ...(parent ? { metadata: { parentArcId: parent } } : {}),
        });
      } else if (kind === 8 && arc) await send('put', `/arcs/${arc}`, graph, { name: name() });
      else if (kind === 9 && arc) {
        const parentArcId = random() < 0.3 ? null : oneOf(arcs);
        await send('put', `/arcs/${arc}`, graph, { metadata: { parentArcId } });
      } else if (kind === 10 && arc) await send('delete', `/arcs/${arc}`, graph);
      else if (kind === 11 && events.length > 1) {
        const [cause, effect] = [event, oneOf(events)].sort((a, b) =>
          String(now.events[a].timestamp).localeCompare(String(now.events[b].timestamp))
        );
        const relationship = { weight: 0.5, confidence: 0.5, evidence: name(), type: 'direct' };
        if (cause !== effect) {
          await send('post', '/causal/link', graph, { causeEventId: cause, effectEventId: effect, relationship });
        }
      } else if (kind === 12 && links.length > 0) {
        const link = oneOf(links);
        await send('delete', '/causal/link', graph, {
          causeEventId: link.cause_event_id,
          effectEventId: link.effect_event_id,
        });
      } else if (kind === 13) {
        const gone = [...deleted].filter((each) => each.startsWith('event:')).map((each) => each.slice(6));
        if (gone.length > 0) await send('post', `/events/${oneOf(gone)}/restore`, graph);
      }
      const after = await head(graph);
      for (const each of differences(now, after)) {
        const [change, record] = each.split(' ');
        if (change === 'added' && !madeIn.has(record)) madeIn.set(record, graph);
        if (change === 'deleted') deleted.add(record);
      }
    }

    async function restore(graph: string): Promise<void> {
      const at = await versionOf(graph);
      if (at < 1) return;
      const { versions } = await container.graphRepository.getVersionHistory(graph, Number.MAX_SAFE_INTEGER, 0);
      // Half the time what a person does with a merge they regret: back to the version before it.
      const merged = versions.find(({ operation }) => operation === 'merge');
      const to = merged && merged.version > 0 && random() < 0.5 ? merged.version - 1 : below(at);
      const undoesMerge = versions.some(({ version, operation }) => version > to && /merge|rollback/.test(operation));
      const before = await head(graph);
      await send('post', `/graphs/${graph}/rollback/${to}`, graph);
      count(undoesMerge ? 'restores past a merge or a restore' : 'restores of edits');
      if (undoesMerge) return;
      for (const each of differences(before, await head(graph))) {
        if (each.startsWith('deleted')) deleted.add(each.split(' ')[1]);
      }
    }

    async function merge(target: string, source: string): Promise<void> {
      const at = `seed ${seed}, ${graphs.indexOf(source)} into ${graphs.indexOf(target)}`;
      const [before, theirs] = [await head(target), await head(source)];
      const ask = async (body: Body): Promise<{ status: number; body: Merged }> =>
        send('post', `/graphs/${target}/merge`, target, {
          sourceGraphId: source,
          conflictResolution: 'manual',
          ...body,
        });
      const preview = await ask({ dryRun: true });
      expect(preview.body.mode, at).toBe('three-way');
      count('merges');

      const bases = await Promise.all((preview.body.base ?? []).map(({ graphId, version }) => head(graphId, version)));
      if (bases.length === 1) {
        const [mine, other] = [differences(bases[0], before), differences(bases[0], theirs)];
        if (mine.length === 0 || other.length === 0) {
          count('one-sided merges');
          expect(preview.body, at).toMatchObject({ conflicts: [], anomalies: [] });
          expect(preview.status, at).toBe(200);
        }
      }

      const manualResolutions = Object.fromEntries(
        preview.body.conflicts.map(({ entityType, entityId }) => [
          `${entityType}:${entityId}`,
          random() < 0.5 ? 'keep-source' : 'keep-target',
        ])
      );
      const result = await ask({
        manualResolutions,
        expectedTargetVersion: preview.body.targetVersion,
        expectedSourceVersion: preview.body.sourceVersion,
      });
      const after = await head(target);
      if (result.status !== 200) {
        // Two changes that are each fine and cannot both be: said, and nothing written.
        expect(result.status, at).toBe(409);
        const said = result.body.anomalies.map((each) => each.type);
        expect(said.length, at).toBeGreaterThan(0);
        expect(
          said.filter((type) => type.startsWith('orphan')),
          at
        ).toEqual([]);
        expect(
          result.body.anomalies.filter((each) => /level/.test(each.message)),
          at
        ).toEqual([]);
        expect(differences(before, after), at).toEqual([]);
        count('refused');
        return;
      }
      count(preview.body.conflicts.length > 0 ? 'merges with choices' : 'merges without');

      const listed = (changes: MergeChange[]): string[] =>
        changes.map((each) => `${each.change} ${each.entityType}:${each.entityId}`).sort();
      const real = differences(before, after);
      expect(listed(result.body.changes), at).toEqual(real);
      if (preview.body.conflicts.length === 0) expect(listed(preview.body.changes), at).toEqual(real);
      if (preview.body.conflicts.length > 0) {
        // A choice can leave a record of either side out, with what hangs on it: someone's deletion from here on.
        for (const each of [...real, ...differences(theirs, after)]) {
          if (each.startsWith('deleted')) deleted.add(each.split(' ')[1]);
        }
      }
      for (const each of real) {
        const [change, record] = each.split(' ');
        if (change === 'deleted' && madeIn.get(record) === target) {
          expect(deleted.has(record), `${at}: ${record} was made in the target and never deleted`).toBe(true);
        }
      }
      for (const event of Object.values(after.events)) {
        const arc = arcOfEvent(event);
        if (arc) expect(after.arcs[arc], at).toBeDefined();
      }
      for (const arc of Object.values(after.arcs)) {
        const parent = parentOfArc(arc);
        expect(arc.level, at).toBe(parent ? Number(after.arcs[parent].level) + 1 : 0);
      }

      const again = await ask({ dryRun: true });
      expect(again.body, at).toMatchObject({
        success: true,
        upToDate: true,
        changes: [],
        conflicts: [],
        anomalies: [],
      });
    }

    for (const kind of [7, 7, 7, 7, 0, 0, 0, 0, 0, 0, 11, 11, 11, 11]) await edit(root, kind);
    const branch = async (): Promise<void> => {
      const from = oneOf(graphs);
      const response = await send('post', `/graphs/${from}/branch`, from, { name: `Model ${seed}.${graphs.length}` });
      graphs.push(response.body.data.id);
    };
    await branch();
    for (let step = 0; step < STEPS; step += 1) {
      const turn = random();
      if (turn < 0.05 && graphs.length < 4) await branch();
      else if (turn < 0.12) await restore(oneOf(graphs));
      else if (turn < 0.3) {
        const target = oneOf(graphs);
        const source = oneOf(graphs.filter((graph) => graph !== target));
        await merge(target, source);
        // And often the other way at once, as a branch is kept up with its baseline.
        if (random() < 0.4) await merge(source, target);
      } else await edit(oneOf(graphs), oneOf(EDITS));
    }
  }

  it(
    'keeps its promises whatever happened before',
    async () => {
      const seen: Record<string, number> = {};
      for (let seed = 0; seed < SEEDS; seed += 1) await play(seed, seen);
      // The histories do reach what they are for.
      expect(seen['merges with choices']).toBeGreaterThan(0);
      expect(seen['one-sided merges']).toBeGreaterThan(0);
      expect(seen['restores past a merge or a restore']).toBeGreaterThan(0);
      expect(seen['restores of edits']).toBeGreaterThan(0);
    },
    Math.max(120_000, SEEDS * 15_000)
  );
});
