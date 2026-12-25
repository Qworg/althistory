/**
 * Merging a branch, through the API (issue 155).
 *
 * Every graph here is made and edited through the same routes the app uses, so
 * what a delete takes with it (an event's links, an arc's members and
 * children) is what the merge has to tell from an edit.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import express, { Express } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { apiRouter } from '@/api/routes';
import { errorHandler, injectContainer } from '@/api/middleware';
import { ImportService } from '@/services/ImportService';
import type { ResolvedGraphData } from '@/repositories/VersionRepository';

type Body = Record<string, unknown>;

describe('merging a branch', () => {
  let app: Express;
  let container: Container;
  let importer: ImportService;
  let dir: string;
  // The app's own key: no limit on how often it merges.
  const key = `ak_merges_${'x'.repeat(32)}`;
  let count = 0;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'three-way-merge-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.ADMIN_API_KEY = key;
    process.env.LOCAL_DATA_DIR = dir;
    process.env.LOCAL_GRAPH_FILE = 'three-way-merge.json';
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    importer = new ImportService({ dataDir: dir });
    await importer.initialize();
    app = express();
    app.use(express.json({ limit: '20mb' }));
    app.use(injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);
  });

  afterAll(async () => {
    await importer.destroy();
    await cleanupContainer();
    delete process.env.ADMIN_API_KEY;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  async function send(method: 'get' | 'post' | 'put' | 'delete', url: string, graph: string, body?: Body, ok = true) {
    const call = request(app)[method](`/api${url}`).set('X-API-Key', key).set('X-Graph-Id', graph);
    const response = await (body ? call.send(body) : call);
    if (ok && response.status >= 300) throw new Error(`${method} ${url}: ${response.status} ${response.text}`);
    return response;
  }
  const newGraph = async (body: Body = {}): Promise<string> =>
    (await container.graphService.createGraph({ name: `Graph ${(count += 1)}`, ...body } as never)).id;
  const addEvent = async (graph: string, description: string, year = 1850, extra: Body = {}): Promise<string> =>
    (
      await send('post', '/events', graph, {
        description,
        actor: 'Actor',
        target: 'Target',
        timestamp: `${year}-01-01T00:00:00.000Z`,
        ...extra,
      })
    ).body.data.id;
  const editEvent = (graph: string, id: string, body: Body) => send('put', `/events/${id}`, graph, body);
  const addArc = async (graph: string, name: string, from: number, to: number, extra: Body = {}): Promise<string> =>
    (
      await send('post', '/arcs', graph, {
        name,
        description: name,
        start_time: `${from}-01-01T00:00:00.000Z`,
        end_time: `${to}-01-01T00:00:00.000Z`,
        level: 0,
        ...extra,
      })
    ).body.data.id;
  const addLink = async (graph: string, causeEventId: string, effectEventId: string): Promise<void> => {
    await send('post', '/causal/link', graph, {
      causeEventId,
      effectEventId,
      relationship: { weight: 0.5, confidence: 0.5, evidence: 'because', type: 'direct' },
    });
  };
  const branchOf = async (graph: string): Promise<string> =>
    (await send('post', `/graphs/${graph}/branch`, graph, { name: `Branch ${(count += 1)}` })).body.data.id;
  const merge = (target: string, sourceGraphId: string, body: Body = {}) =>
    send('post', `/graphs/${target}/merge`, target, { sourceGraphId, conflictResolution: 'manual', ...body }, false);
  const head = (graph: string): Promise<ResolvedGraphData> => container.graphRepository.checkout(graph);
  const live = async (graph: string): Promise<string[]> =>
    ((await send('get', '/events?limit=500', graph)).body.data as Array<{ description: string }>)
      .map((event) => event.description)
      .sort();
  const said = async (graph: string): Promise<string[]> =>
    Object.values((await head(graph)).events)
      .map((event) => String(event.description))
      .sort();
  /** The graph's export needs no changes and imports into a new graph, and its live store says what its head does. */
  async function expectWhole(graph: string): Promise<void> {
    const { export: document } = await container.exportService.exportGraph({
      graphId: graph,
      scope: 'full',
      includeProvenance: false,
    });
    expect(document.metadata.adjustments).toBeUndefined();
    // The importer itself: its route takes ten a minute.
    const imported = await importer.executeImport(document, { mode: 'create-new', conflictResolution: 'skip' });
    expect(imported.success, JSON.stringify(imported.errors)).toBe(true);
    expect(await live(graph)).toEqual(await said(graph));
  }

  it('takes each side’s own edits, additions and deletions with nothing to choose', async () => {
    const target = await newGraph();
    const [design, peel, race, moltke] = [
      await addEvent(target, 'design', 1840),
      await addEvent(target, 'peel', 1841),
      await addEvent(target, 'race', 1842),
      await addEvent(target, 'moltke', 1843),
    ];
    const branch = await branchOf(target);
    await editEvent(branch, design, { description: 'design, by the branch' });
    await addEvent(branch, 'new on the branch');
    await send('delete', `/events/${race}`, branch);
    await editEvent(target, peel, { description: 'peel, by the baseline' });
    await addEvent(target, 'new on the baseline');
    await send('delete', `/events/${moltke}`, target);

    const preview = await merge(target, branch, { dryRun: true });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      mode: 'three-way',
      conflicts: [],
      warnings: [],
      summary: { added: { event: 1 }, modified: { event: 1 }, deleted: { event: 1 } },
    });
    expect(preview.body.changes).toContainEqual({
      entityType: 'event',
      entityId: race,
      change: 'deleted',
      label: 'race',
    });

    const result = await merge(target, branch, {
      expectedTargetVersion: preview.body.targetVersion,
      expectedSourceVersion: preview.body.sourceVersion,
    });
    expect(result.status).toBe(200);
    const after = ['design, by the branch', 'new on the baseline', 'new on the branch', 'peel, by the baseline'];
    expect(await said(target)).toEqual(after);
    await expectWhole(target);
  });

  it('says what each conflict is: both edited, or one deleted what the other edited', async () => {
    const target = await newGraph();
    const both = await addEvent(target, 'both');
    const kept = await addEvent(target, 'deleted on the branch');
    const lost = await addEvent(target, 'deleted on the baseline');
    const branch = await branchOf(target);
    await editEvent(target, both, { description: 'baseline’s' });
    await editEvent(branch, both, { description: 'branch’s' });
    await editEvent(target, kept, { actor: 'Edited' });
    await send('delete', `/events/${kept}`, branch);
    await editEvent(branch, lost, { actor: 'Edited' });
    await send('delete', `/events/${lost}`, target);

    const preview = await merge(target, branch, { dryRun: true });
    expect(preview.status).toBe(409);
    const found = Object.fromEntries(preview.body.conflicts.map((each: Body) => [each.entityId, each]));
    expect(found[both]).toMatchObject({ reason: 'both-changed', baseVersion: { description: 'both' } });
    expect(found[kept]).toMatchObject({ reason: 'source-deleted', sourceVersion: null });
    expect(found[lost]).toMatchObject({ reason: 'target-deleted', targetVersion: null });

    // Nothing is merged while one is open.
    const partial = await merge(target, branch, { manualResolutions: { [`event:${both}`]: 'keep-source' } });
    expect(partial.status).toBe(409);
    expect(partial.body.code ?? partial.body.error?.code).toBe('MERGE_CONFLICTS');

    const result = await merge(target, branch, {
      manualResolutions: {
        [`event:${both}`]: 'keep-target',
        [`event:${kept}`]: 'keep-source',
        [`event:${lost}`]: 'keep-source',
      },
    });
    expect(result.status).toBe(200);
    expect(await said(target)).toEqual(['baseline’s', 'deleted on the baseline']);
    await expectWhole(target);
  });

  it('starts a second merge from what the first one took in', async () => {
    const target = await newGraph();
    const event = await addEvent(target, 'first');
    const branch = await branchOf(target);
    await editEvent(branch, event, { description: 'second' });
    expect((await merge(target, branch)).status).toBe(200);
    // Changed back on the baseline, which the next merge must not undo.
    await editEvent(target, event, { description: 'third' });
    await addEvent(branch, 'later');

    const again = await merge(target, branch);
    expect(again.status).toBe(200);
    expect(again.body.conflicts).toEqual([]);
    expect(await said(target)).toEqual(['later', 'third']);

    // Everything is in: nothing to merge, and no version for saying so.
    const versions = (await container.graphRepository.getVersionHistory(target)).total;
    const idle = await merge(target, branch);
    expect(idle.status).toBe(200);
    expect(idle.body).toMatchObject({ upToDate: true });
    expect(idle.body.newVersion).toBeUndefined();
    expect((await container.graphRepository.getVersionHistory(target)).total).toBe(versions);

    // And the other way, to bring the branch up to date.
    expect((await merge(branch, target)).body.conflicts).toEqual([]);
    expect(await said(branch)).toEqual(['later', 'third']);
  });

  it('keeps the choice of an earlier merge, rather than asking again', async () => {
    const target = await newGraph();
    const event = await addEvent(target, 'first');
    const branch = await branchOf(target);
    await editEvent(target, event, { description: 'baseline’s' });
    await editEvent(branch, event, { description: 'branch’s' });
    expect((await merge(target, branch, { conflictResolution: 'keep-target' })).status).toBe(200);
    await addEvent(branch, 'later');
    const again = await merge(target, branch);
    expect(again.status).toBe(200);
    expect(await said(target)).toEqual(['baseline’s', 'later']);
  });

  it('brings a branch again after its merge was undone', async () => {
    const target = await newGraph();
    const event = await addEvent(target, 'first');
    const gone = await addEvent(target, 'gone');
    const branch = await branchOf(target);
    await editEvent(branch, event, { description: 'second' });
    await addEvent(branch, 'added');
    await send('delete', `/events/${gone}`, branch);
    const before = (await merge(target, branch, { dryRun: true })).body.targetVersion;
    await merge(target, branch);
    await send('post', `/graphs/${target}/rollback/${before}`, target);
    expect(await said(target)).toEqual(['first', 'gone']);

    const again = await merge(target, branch);
    expect(again.status).toBe(200);
    expect(await said(target)).toEqual(['added', 'second']);
  });

  it('merges a branch of a branch, and two branches of one graph', async () => {
    const root = await newGraph();
    const [one, two] = [await addEvent(root, 'one'), await addEvent(root, 'two')];
    const child = await branchOf(root);
    await editEvent(child, one, { description: 'one, by the child' });
    const grandchild = await branchOf(child);
    await editEvent(grandchild, two, { description: 'two, by the grandchild' });
    await editEvent(root, one, { actor: 'Root' });

    // Straight to the root: what the child changed comes along, and conflicts there.
    const preview = await merge(root, grandchild, { dryRun: true });
    expect(preview.body).toMatchObject({ mode: 'three-way' });
    expect(preview.body.conflicts.map((each: Body) => each.entityId)).toEqual([one]);

    const sibling = await branchOf(root);
    await send('delete', `/events/${two}`, sibling);
    const across = await merge(sibling, child, { conflictResolution: 'keep-source' });
    expect(across.body.mode).toBe('three-way');
    expect(await said(sibling)).toEqual(['one, by the child']);
  });

  describe('links', () => {
    it('go with a deleted event, and are not conflicts of their own', async () => {
      const target = await newGraph();
      const [cause, effect] = [await addEvent(target, 'cause', 1840), await addEvent(target, 'effect', 1850)];
      await addLink(target, cause, effect);
      const branch = await branchOf(target);
      await send('delete', `/events/${effect}`, branch);
      const result = await merge(target, branch);
      expect(result.status).toBe(200);
      expect(Object.keys((await head(target)).relationships)).toHaveLength(0);
      await expectWhole(target);
    });

    it('stay with an event the merge keeps', async () => {
      const target = await newGraph();
      const [cause, effect] = [await addEvent(target, 'cause', 1840), await addEvent(target, 'effect', 1850)];
      await addLink(target, cause, effect);
      const branch = await branchOf(target);
      await editEvent(branch, effect, { description: 'effect, edited' });
      await send('delete', `/events/${effect}`, target);
      const preview = await merge(target, branch, { dryRun: true });
      expect(preview.body.conflicts.map((each: Body) => each.entityType)).toEqual(['event']);
      const result = await merge(target, branch, { manualResolutions: { [`event:${effect}`]: 'keep-source' } });
      expect(result.status).toBe(200);
      expect(Object.keys((await head(target)).relationships)).toHaveLength(1);
      await expectWhole(target);
    });

    it('make a deletion a conflict when the other side linked the event since', async () => {
      const target = await newGraph();
      const [cause, effect] = [await addEvent(target, 'cause', 1840), await addEvent(target, 'effect', 1850)];
      const branch = await branchOf(target);
      await addLink(branch, cause, effect);
      await send('delete', `/events/${effect}`, target);
      const preview = await merge(target, branch, { dryRun: true });
      expect(preview.status).toBe(409);
      expect(preview.body.conflicts).toHaveLength(1);
      expect(preview.body.conflicts[0]).toMatchObject({
        entityId: effect,
        reason: 'target-deleted',
        dependents: [{ entityType: 'relationship' }],
      });
      // Deleted after all: the new link goes with it, rather than dangling.
      const result = await merge(target, branch, { conflictResolution: 'keep-target' });
      expect(result.status).toBe(200);
      expect((await head(target)).relationships).toEqual({});
      await expectWhole(target);
    });
  });

  describe('arcs', () => {
    it('let go of their events and lift their children when one side deletes them', async () => {
      const target = await newGraph();
      const outer = await addArc(target, 'outer', 1800, 1900);
      const inner = await addArc(target, 'inner', 1810, 1890, { level: 1, metadata: { parentArcId: outer } });
      const event = await addEvent(target, 'member', 1850, { metadata: { arcId: outer } });
      const branch = await branchOf(target);
      await send('delete', `/arcs/${outer}`, branch);
      // An edit to a member on the other side is still only an edit.
      await editEvent(target, event, { description: 'member, edited' });
      await addEvent(branch, 'unrelated');

      const result = await merge(target, branch);
      expect(result.status, result.text).toBe(200);
      const after = await head(target);
      expect(Object.keys(after.arcs)).toEqual([inner]);
      expect(after.arcs[inner].level).toBe(0);
      expect(after.events[event]).toMatchObject({ description: 'member, edited' });
      expect((after.events[event].metadata as Body | undefined)?.arcId).toBeUndefined();
      await expectWhole(target);
    });

    it('keep their events and children when the merge keeps them', async () => {
      const target = await newGraph();
      const outer = await addArc(target, 'outer', 1800, 1900);
      const inner = await addArc(target, 'inner', 1810, 1890, { level: 1, metadata: { parentArcId: outer } });
      const event = await addEvent(target, 'member', 1850, { metadata: { arcId: outer } });
      const branch = await branchOf(target);
      await send('delete', `/arcs/${outer}`, target);
      await send('put', `/arcs/${outer}`, branch, { name: 'outer, renamed' });

      const preview = await merge(target, branch, { dryRun: true });
      expect(preview.body.conflicts.map((each: Body) => [each.entityId, each.reason])).toEqual([
        [outer, 'target-deleted'],
      ]);
      const result = await merge(target, branch, { manualResolutions: { [`arc:${outer}`]: 'keep-source' } });
      expect(result.status, result.text).toBe(200);
      const after = await head(target);
      expect(after.arcs[inner].level).toBe(1);
      expect((after.events[event].metadata as Body).arcId).toBe(outer);
      await expectWhole(target);
    });

    it('are a conflict when the other side placed an event in one since it was deleted', async () => {
      const target = await newGraph();
      const arc = await addArc(target, 'arc', 1800, 1900);
      const branch = await branchOf(target);
      await addEvent(branch, 'placed', 1850, { metadata: { arcId: arc } });
      await send('delete', `/arcs/${arc}`, target);
      const preview = await merge(target, branch, { dryRun: true });
      expect(preview.body.conflicts[0]).toMatchObject({ entityId: arc, dependents: [{ entityType: 'event' }] });
      expect((await merge(target, branch, { conflictResolution: 'keep-target' })).status).toBe(200);
      expect(await said(target)).toEqual(['placed']);
      await expectWhole(target);
    });

    it('say a date as the world’s calendar does when a merge is refused', async () => {
      const target = await newGraph({ calendar: { epochYear: 1000, eraLabel: 'AR', name: 'the Reckoning' } });
      const arc = await addArc(target, 'arc', 1800, 1900);
      const branch = await branchOf(target);
      await addEvent(branch, 'late', 1890, { metadata: { arcId: arc } });
      await send('put', `/arcs/${arc}`, target, { end_time: '1850-01-01T00:00:00.000Z' });
      const [{ message }] = (await merge(target, branch, { dryRun: true })).body.anomalies;
      expect(message).toContain('AR');
      expect(message).not.toMatch(/T\d\d:|1890/);
    });

    it('take a child added on one side under an arc the other moved or lifted', async () => {
      const target = await newGraph();
      const [outer, top] = [await addArc(target, 'outer', 1800, 1900), await addArc(target, 'top', 1800, 1900)];
      const inner = await addArc(target, 'inner', 1810, 1890, { level: 1, metadata: { parentArcId: outer } });
      const branch = await branchOf(target);
      await send('delete', `/arcs/${outer}`, branch);
      const kid = await addArc(branch, 'kid', 1820, 1880, { level: 1, metadata: { parentArcId: inner } });
      const first = await merge(target, branch);
      expect(first.status, first.text).toBe(200);
      expect((await head(target)).arcs[kid].level).toBe(1);

      await send('put', `/arcs/${inner}`, target, { metadata: { parentArcId: top } });
      await send('put', `/arcs/${kid}`, branch, { name: 'kid, renamed' });
      const second = await merge(target, branch);
      expect(second.status, second.text).toBe(200);
      expect((await head(target)).arcs[kid]).toMatchObject({ name: 'kid, renamed', level: 2 });
      await expectWhole(target);
    });

    it('say once, as a loop, that each side moved one under the other', async () => {
      const target = await newGraph();
      const [one, two] = [await addArc(target, 'one', 1800, 1900), await addArc(target, 'two', 1800, 1900)];
      const under = await addArc(target, 'under two', 1800, 1900, { level: 1, metadata: { parentArcId: two } });
      const branch = await branchOf(target);
      await send('put', `/arcs/${one}`, target, { metadata: { parentArcId: under } });
      await send('put', `/arcs/${two}`, branch, { metadata: { parentArcId: one } });
      const response = await merge(target, branch, { dryRun: true });
      expect(response.status).toBe(409);
      expect(response.body.conflicts).toEqual([]);
      expect(response.body.anomalies).toMatchObject([{ type: 'arc_cycle' }]);
    });

    it('refuse a merge that would leave an event outside its arc', async () => {
      const target = await newGraph();
      const arc = await addArc(target, 'arc', 1800, 1900);
      const branch = await branchOf(target);
      const late = await addEvent(branch, 'late', 1890, { metadata: { arcId: arc } });
      await send('put', `/arcs/${arc}`, target, { end_time: '1850-01-01T00:00:00.000Z' });

      const versions = (await container.graphRepository.getVersionHistory(target)).total;
      for (const dryRun of [true, false]) {
        const response = await merge(target, branch, { dryRun });
        expect(response.status).toBe(409);
        expect(response.body.conflicts).toEqual([]);
        expect(response.body.anomalies).toHaveLength(1);
        expect(response.body.anomalies[0]).toMatchObject({ type: 'invalid_export' });
        expect(response.body.anomalies[0].message).toContain('"late"');
        expect(response.body.anomalies[0].details).toMatchObject({ rule: 'event_within_arc', entityId: late });
        expect(response.body.anomalies[0].message).toContain('Jan 1, 1890');
        expect(response.body.anomalies[0].message).not.toMatch(/T\d\d:/);
      }
      expect((await container.graphRepository.getVersionHistory(target)).total).toBe(versions);
    });
  });

  describe('into a graph that breaks a rule already', () => {
    /** What an older version could leave behind: written to the history without the checks a write makes now. */
    const legacy = (graph: string, changes: Body): Promise<unknown> =>
      container.graphRepository.commitChanges(
        graph,
        { added: [], modified: [], deleted: [], ...changes } as never,
        'update'
      );
    const set = async (graph: string, type: 'event' | 'arc', id: string, change: Body): Promise<unknown> => {
      const data = { ...(await head(graph))[`${type}s`][id], ...change };
      return legacy(graph, { modified: [{ type, id, data }] });
    };
    const already = [{ code: 'TARGET_ALREADY_INVALID' }];

    it('goes on, and says so, when its arcs were a loop before', async () => {
      const target = await newGraph();
      const [one, two] = [await addArc(target, 'one', 1800, 1900), await addArc(target, 'two', 1800, 1900)];
      const other = await addArc(target, 'other', 1800, 1900);
      await set(target, 'arc', one, { parent_arc_id: two, metadata: { parentArcId: two }, level: 1 });
      await set(target, 'arc', two, { parent_arc_id: one, metadata: { parentArcId: one }, level: 1 });
      const branch = await branchOf(target);
      await set(branch, 'arc', one, { name: 'one, renamed' });
      const result = await merge(target, branch);
      expect(result.status, result.text).toBe(200);
      expect(result.body.warnings).toMatchObject(already);
      expect((await head(target)).arcs[one].name).toBe('one, renamed');

      // A loop the merge makes is still refused, beside the one that was there.
      const third = await addArc(target, 'third', 1800, 1900);
      expect((await merge(branch, target)).status).toBe(200);
      await set(target, 'arc', other, { parent_arc_id: third, metadata: { parentArcId: third }, level: 1 });
      await set(branch, 'arc', third, { parent_arc_id: other, metadata: { parentArcId: other }, level: 1 });
      await set(branch, 'arc', two, { name: 'two, renamed' });
      const refused = await merge(target, branch, { dryRun: true });
      expect(refused.status).toBe(409);
      expect(refused.body.anomalies).toMatchObject([{ type: 'arc_cycle' }]);
      expect(refused.body.anomalies[0].details.cycle).toContain(third);
    });

    it('goes on when a record it rewords was wrong before, and refuses one it makes worse', async () => {
      const target = await newGraph();
      const arc = await addArc(target, 'arc', 1800, 1850);
      const outside = await addEvent(target, 'outside', 1840, { metadata: { arcId: arc } });
      const [cause, effect] = [await addEvent(target, 'cause', 1840), await addEvent(target, 'effect', 1845)];
      await addLink(target, cause, effect);
      await set(target, 'event', outside, { timestamp: '1860-01-01T00:00:00.000Z' });
      await set(target, 'event', cause, { timestamp: '1890-01-01T00:00:00.000Z' });
      const branch = await branchOf(target);
      await set(branch, 'event', outside, { description: 'reworded', timestamp: '1855-01-01T00:00:00.000Z' });
      await set(branch, 'event', cause, { description: 'cause, reworded' });
      await set(branch, 'arc', arc, { name: 'renamed' });
      const result = await merge(target, branch);
      expect(result.status, result.text).toBe(200);
      expect(result.body.warnings).toMatchObject(already);

      await set(branch, 'event', outside, { timestamp: '1870-01-01T00:00:00.000Z' });
      const worse = await merge(target, branch);
      expect(worse.status).toBe(409);
      expect(worse.body.anomalies).toMatchObject([
        { type: 'invalid_export', details: { rule: 'event_within_arc', entityId: outside } },
      ]);
    });

    it('goes on when the causes were a loop before', async () => {
      const target = await newGraph();
      const [one, two] = [await addEvent(target, 'one'), await addEvent(target, 'two')];
      await addLink(target, one, two);
      const back = {
        id: 'back',
        cause_event_id: two,
        effect_event_id: one,
        weight: 0.5,
        confidence: 0.5,
        evidence: 'x',
        relationship_type: 'direct',
      };
      await legacy(target, { added: [{ type: 'relationship', id: 'back', data: back }] });
      const branch = await branchOf(target);
      await set(branch, 'event', one, { description: 'one, reworded' });
      const result = await merge(target, branch);
      expect(result.status, result.text).toBe(200);
      expect(result.body.warnings).toMatchObject(already);
    });

    // What the graph held when it was branched, and what the branch then did.
    type Entry = { type: 'event' | 'arc' | 'relationship' | 'pressure'; id: string; data: Body };
    const day = (year: number): string => `${year}-01-01T00:00:00.000Z`;
    const event = (id: string, year = 1850, extra: Body = {}): Entry => ({
      type: 'event',
      id,
      data: { id, description: id, actor: 'a', target: 't', timestamp: day(year), metadata: {}, ...extra },
    });
    const arc = (id: string, from: number, to: number, level = 0, parent?: string): Entry => ({
      type: 'arc',
      id,
      data: {
        id,
        name: id,
        description: '',
        start_time: day(from),
        end_time: day(to),
        level,
        metadata: parent ? { parentArcId: parent } : {},
      },
    });
    const link = (id: string, cause: string, effect: string): Entry => ({
      type: 'relationship',
      id,
      data: {
        id,
        cause_event_id: cause,
        effect_event_id: effect,
        weight: 0.5,
        confidence: 0.5,
        evidence: 'x',
        relationship_type: 'direct',
      },
    });
    const pressure = (id: string, events: string[]): Entry => ({
      type: 'pressure',
      id,
      data: { id, description: id, pressure_type: 'economic', confidence_score: 0.5, evidence_event_ids: events },
    });
    const inArc = { metadata: { arcId: 'a' } };
    const inverted = [event('x', 1890), event('y', 1850), link('l', 'x', 'y')];
    const loop = [event('x'), event('y'), link('l', 'x', 'y'), link('m', 'y', 'x')];

    type Case = [name: string, held: Entry[], did: Body, refusedFor?: string];
    it.each<Case>([
      ['a cause that follows its effect by less', inverted, { modified: [event('x', 1870)] }],
      ['a cause that follows its effect by more', inverted, { modified: [event('x', 1895)] }, 'temporal_inversion'],
      [
        'one missing event of a pressure dropped',
        [event('x'), pressure('p', ['gone', 'lost'])],
        { modified: [pressure('p', ['lost'])] },
      ],
      [
        'another missing event of a pressure added',
        [event('x'), pressure('p', ['gone'])],
        { modified: [pressure('p', ['gone', 'lost'])] },
        'orphan_reference',
      ],
      [
        'the parent of an arc at a wrong level given another',
        [arc('top', 1800, 1900), arc('p', 1800, 1900, 2, 'top'), arc('c', 1800, 1900, 5, 'p')],
        { modified: [arc('p', 1800, 1900)] },
      ],
      [
        'one of two missing fields filled',
        [event('x', 1850, { actor: '', target: '' })],
        { modified: [event('x', 1850, { actor: '' })] },
      ],
      ['an arc less reversed', [arc('a', 1900, 1800)], { modified: [arc('a', 1860, 1800)] }],
      ['an arc more reversed', [arc('a', 1900, 1800)], { modified: [arc('a', 1950, 1800)] }, 'invalid_export'],
      [
        'a loop of causes that another link closes now',
        [...loop, link('n', 'x', 'y')],
        { deleted: [link('l', 'x', 'y')] },
      ],
      [
        'a loop of causes beside the one that was there',
        [...loop, event('w')],
        { added: [link('n', 'x', 'w'), link('o', 'w', 'y')] },
        'causal_cycle',
      ],
      ['a link beside one out of order, which closes no loop', inverted, { added: [link('m', 'y', 'x')] }],
      [
        'an arc put within its parent, though its level is wrong',
        [arc('p', 1820, 1880), arc('c', 1800, 1900, 3, 'p')],
        { modified: [arc('p', 1800, 1900)] },
      ],
      [
        'an event given its actor, though it lies outside its arc',
        [arc('a', 1800, 1850), event('x', 1870, { ...inArc, actor: '' })],
        { modified: [event('x', 1870, inArc)] },
      ],
      [
        'an arc put the right way round, though an event lies outside it',
        [arc('a', 1900, 1800), event('x', 1950, inArc)],
        { modified: [arc('a', 1800, 1900)] },
      ],
      [
        'an event without an actor moved further out of its arc',
        [arc('a', 1800, 1850), event('x', 1870, { ...inArc, actor: '' })],
        { modified: [event('x', 1890, { ...inArc, actor: '' })] },
        'invalid_export',
      ],
      [
        'an event placed in an arc that is the wrong way round',
        [arc('a', 1900, 1800), event('x')],
        { modified: [event('x', 1850, inArc)] },
        'invalid_export',
      ],
      [
        'an arc put the right way round in a parent that is not',
        [arc('p', 1900, 1800), arc('c', 1830, 1820, 1, 'p')],
        { modified: [arc('c', 1830, 1840, 1, 'p')] },
      ],
    ])('%s', async (_name, held, did, refusedFor) => {
      const target = await newGraph();
      await legacy(target, { added: held });
      const branch = await branchOf(target);
      await legacy(branch, did);
      const result = await merge(target, branch);
      expect(result.status, result.text).toBe(refusedFor ? 409 : 200);
      if (refusedFor) expect(result.body.anomalies).toMatchObject([{ type: refusedFor }]);
      else expect(result.body.warnings).toMatchObject(already);
    });

    it('says each fault once, and which field an event lacks that a link joins', async () => {
      const target = await newGraph();
      await legacy(target, { added: [arc('a', 1800, 1850), event('x', 1870, inArc), event('y')] });
      const branch = await branchOf(target);
      await legacy(branch, { modified: [event('x', 1890, { ...inArc, actor: '' })], added: [link('l', 'y', 'x')] });
      const refused = await merge(target, branch);
      expect(refused.status).toBe(409);
      const { anomalies } = refused.body as { anomalies: Array<{ message: string; details: Body }> };
      expect(anomalies.map(({ details }) => `${details.rule} ${details.entityId}`).sort()).toEqual([
        'event_fields x',
        'event_within_arc x',
        'link_event_missing l',
      ]);
      expect(anomalies.find(({ details }) => details.entityId === 'l')?.message).toMatch(
        /joins an event .*"x" has no usable actor/
      );
    });
  });

  it('brings a link back with its event after a merge that brought it was undone', async () => {
    const target = await newGraph();
    const [one, two] = [await addEvent(target, 'one', 1850), await addEvent(target, 'two', 1860)];
    const branch = await branchOf(target);
    await addLink(branch, one, two);
    const before = (await container.graphRepository.getLatestVersion(target))!.version;
    expect((await merge(target, branch)).status).toBe(200);
    await send('post', `/graphs/${target}/rollback/${before}`, target);
    await send('delete', `/events/${one}`, target);
    await editEvent(branch, one, { description: 'one, reworded' });
    expect((await merge(target, branch, { conflictResolution: 'keep-target' })).status).toBe(200);
    expect(Object.keys((await head(target)).relationships)).toEqual([]);

    // The undoing took the link away, not a person: it went with its event, and returns with it.
    await editEvent(branch, one, { description: 'one, again' });
    expect((await merge(target, branch, { conflictResolution: 'keep-source' })).status).toBe(200);
    expect(await said(target)).toEqual(['one, again', 'two']);
    expect(Object.values((await head(target)).relationships)).toMatchObject([
      { cause_event_id: one, effect_event_id: two },
    ]);
  });

  // A link gone from the target with its event, which a merge then brings back: does the link return with it?
  // It does, unless somebody deleted it on its own. The steps: `mark:x` names the version now, `M` merges
  // another branch, `U:x` restores a version, `D` deletes the link and `E` the event.
  it.each<[string, 'returns' | 'stays deleted', string, boolean?]>([
    ['only the event deleted', 'returns', 'E'],
    ['the link deleted, then the event', 'stays deleted', 'D E'],
    ['the link deleted, a merge undone', 'stays deleted', 'D mark:b M U:b E'],
    ['the deletion undone with the merge before it', 'returns', 'mark:b M D U:b E'],
    ['a merge undone, then the link deleted', 'stays deleted', 'mark:b M U:b D E'],
    ['the deletion undone, then redone with a merge undone', 'stays deleted', 'mark:b D mark:c U:b M U:c E'],
    ['the link deleted by a merge, undone', 'returns', 'mark:b M U:b E', true],
    ['the link deleted by a merge, undone and redone', 'stays deleted', 'mark:b M mark:c U:b U:c E', true],
    ['the link deleted by a merge, a later one undone', 'stays deleted', 'M mark:b M U:b E', true],
    ['the deletion undone with the merge after it', 'returns', 'mark:b D M U:b E'],
    ['the version from before the link restored', 'stays deleted', 'U:start E'],
    ['the version from before the link restored, past a merge', 'stays deleted', 'M U:start E'],
    ['the link deleted, a merge undone and made again', 'stays deleted', 'D mark:b M U:b M E'],
    ['the link deleted, a merge undone and redone', 'stays deleted', 'D mark:b M mark:c U:b U:c E'],
    ['the version from before the link restored after a merge undone', 'stays deleted', 'mark:b M U:b U:start E'],
  ])('a link whose event a merge brings back, with %s, %s', async (_name, expected, steps, otherDeletesIt = false) => {
    const target = await newGraph();
    const [one, two] = [await addEvent(target, 'one', 1850), await addEvent(target, 'two', 1860)];
    const version = async () => (await container.graphRepository.getLatestVersion(target))!.version;
    const marks: Record<string, number> = { start: await version() };
    await addLink(target, one, two);
    const [branch, other] = [await branchOf(target), await branchOf(target)];
    const unlink = (graph: string) => send('delete', '/causal/link', graph, { causeEventId: one, effectEventId: two });
    if (otherDeletesIt) await unlink(other);
    for (const step of steps.split(' ')) {
      const [what, mark] = step.split(':');
      if (what === 'mark') marks[mark] = await version();
      else if (what === 'U') await send('post', `/graphs/${target}/rollback/${marks[mark]}`, target);
      else if (what === 'D') await unlink(target);
      else if (what === 'E') await send('delete', `/events/${one}`, target);
      else {
        await addEvent(other, 'on the other branch', 1845);
        expect((await merge(target, other)).status).toBe(200);
      }
    }
    await editEvent(branch, one, { description: 'one, reworded' });
    expect((await merge(target, branch, { conflictResolution: 'keep-source' })).status).toBe(200);
    expect(await said(target)).toContain('one, reworded');
    expect(Object.keys((await head(target)).relationships)).toHaveLength(expected === 'returns' ? 1 : 0);
  });

  it('refuses choices made on a preview of versions that have moved on', async () => {
    const target = await newGraph();
    const event = await addEvent(target, 'first');
    const branch = await branchOf(target);
    await editEvent(target, event, { description: 'baseline’s' });
    await editEvent(branch, event, { description: 'branch’s' });
    const seen = (await merge(target, branch, { dryRun: true })).body;
    const choice = {
      manualResolutions: { [`event:${event}`]: 'keep-source' },
      expectedTargetVersion: seen.targetVersion,
      expectedSourceVersion: seen.sourceVersion,
    };
    await editEvent(target, event, { description: 'baseline’s, newer' });
    const stale = await merge(target, branch, choice);
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ stale: true, targetVersion: seen.targetVersion + 1 });
    expect(JSON.stringify(stale.body)).toContain('MERGE_STALE');
    expect(stale.body.conflicts[0].targetVersion.description).toBe('baseline’s, newer');
    expect(await said(target)).toEqual(['baseline’s, newer']);

    await editEvent(branch, event, { description: 'branch’s, newer' });
    const branchMoved = await merge(target, branch, { ...choice, expectedTargetVersion: stale.body.targetVersion });
    expect(branchMoved.body).toMatchObject({ stale: true });

    const bad = await merge(target, branch, { expectedTargetVersion: 'latest' });
    expect(bad.status).toBe(400);
  });

  describe('combined values', () => {
    async function conflicted(): Promise<{ target: string; branch: string; event: string }> {
      const target = await newGraph();
      const event = await addEvent(target, 'first');
      const branch = await branchOf(target);
      await editEvent(target, event, { description: 'baseline’s' });
      await editEvent(branch, event, { description: 'branch’s' });
      return { target, branch, event };
    }
    const blend = (event: string, value: Body): Body => ({
      manualResolutions: { [`event:${event}`]: { strategy: 'merged', value } },
    });

    it.each([
      [{ timestamp: 'soon' }, 'timestamp'],
      [{ timestamp: '2019-02-31' }, 'timestamp'],
      [{ timestamp: '1 February 1835' }, 'timestamp'],
      [{ timestamp: '' }, 'timestamp'],
      [{ description: '' }, 'description'],
      [{ actor: '   ' }, 'actor'],
      [{ description: 'x'.repeat(50_001) }, 'description'],
    ])('refuses %j', async (value, field) => {
      const { target, branch, event } = await conflicted();
      const response = await merge(target, branch, blend(event, value));
      expect(response.status).toBe(400);
      expect(response.text).toContain(field);
      expect(await said(target)).toEqual(['baseline’s']);
    });

    it('reads a date as every other door does, and stores ISO', async () => {
      const { target, branch, event } = await conflicted();
      const response = await merge(target, branch, blend(event, { timestamp: '1835-02', description: 'both' }));
      expect(response.status, response.text).toBe(200);
      expect((await head(target)).events[event]).toMatchObject({
        description: 'both',
        timestamp: '1835-02-01T00:00:00.000Z',
        metadata: { datePrecision: 'month' },
      });
      await expectWhole(target);
    });
  });

  it('merges unrelated graphs two ways, says so, and deletes and overwrites nothing by itself', async () => {
    const [target, source] = [await newGraph(), await newGraph()];
    await addEvent(target, 'target only');
    await addEvent(source, 'source only');
    const preview = await merge(target, source, { dryRun: true });
    expect(preview.body).toMatchObject({ mode: 'two-way', base: null, warnings: [{ code: 'UNRELATED_HISTORIES' }] });
    expect((await merge(target, source)).status).toBe(200);
    expect(await said(target)).toEqual(['source only', 'target only']);
  });

  it('warns that a merge does not bring the source’s calendar', async () => {
    const target = await newGraph();
    const source = await newGraph({
      calendar: { epochYear: 1000, eraLabel: 'AR', name: 'the Reckoning' },
    });
    await addEvent(target, 'a');
    expect((await merge(target, source, { dryRun: true })).body.warnings.map((each: Body) => each.code)).toContain(
      'CALENDAR_MISMATCH'
    );
  });

  it('does not take a branch’s own work from it when the baseline undid the merge that brought it', async () => {
    const target = await newGraph();
    await addEvent(target, 'one');
    const branch = await branchOf(target);
    await addEvent(branch, 'branch work');
    expect((await merge(target, branch)).status).toBe(200);
    expect((await merge(branch, target)).status).toBe(200);
    await addEvent(branch, 'more');
    await send('post', `/graphs/${target}/rollback/0`, target);

    const back = await merge(branch, target);
    expect(back.body.changes).toEqual([]);
    expect(await said(branch)).toEqual(['branch work', 'more', 'one']);
    expect((await merge(target, branch)).status).toBe(200);
    expect(await said(target)).toEqual(['branch work', 'more', 'one']);
  });

  it('takes a restore that undid only edits as the baseline’s own change, and lists what it deletes', async () => {
    const target = await newGraph();
    await addEvent(target, 'one');
    const later = await addEvent(target, 'two');
    const branch = await branchOf(target);
    await send('post', `/graphs/${target}/rollback/0`, target);
    const back = await merge(branch, target, { dryRun: true });
    expect(back.body.changes).toEqual([{ entityType: 'event', entityId: later, change: 'deleted', label: 'two' }]);
  });

  it('keeps a link deleted before its event deleted when the event is brought back', async () => {
    const target = await newGraph();
    const [a, b] = [await addEvent(target, 'a', 1840), await addEvent(target, 'b', 1850)];
    await addLink(target, a, b);
    const branch = await branchOf(target);
    await send('delete', '/causal/link', target, { causeEventId: a, effectEventId: b });
    await send('delete', `/events/${b}`, target);
    await editEvent(branch, b, { description: 'b, edited' });
    const result = await merge(target, branch, { conflictResolution: 'keep-source' });
    expect(result.status, result.text).toBe(200);
    expect(await said(target)).toEqual(['a', 'b, edited']);
    expect((await head(target)).relationships).toEqual({});
  });

  it('keeps a link deleted before the graph was branched off deleted when its event is brought back', async () => {
    const target = await newGraph();
    const [a, b] = [await addEvent(target, 'a', 1840), await addEvent(target, 'b', 1850)];
    await addLink(target, a, b);
    const middle = await branchOf(target);
    await send('delete', '/causal/link', middle, { causeEventId: a, effectEventId: b });
    const source = await branchOf(middle);
    await send('delete', `/events/${b}`, source);
    await editEvent(target, b, { description: 'b, edited' });
    const result = await merge(target, source, { conflictResolution: 'keep-target' });
    expect(result.status, result.text).toBe(200);
    expect(await said(target)).toEqual(['a', 'b, edited']);
    expect((await head(target)).relationships).toEqual({});
  });

  it('refuses a deleted graph, as target and as source', async () => {
    const target = await newGraph();
    await addEvent(target, 'one');
    const branch = await branchOf(target);
    await addEvent(branch, 'two');
    await container.graphRepository.update(branch, { status: 'deleted' });
    expect((await merge(target, branch)).status).toBe(404);
    expect((await merge(branch, target)).status).toBe(404);
    expect(await said(target)).toEqual(['one']);
  });

  it('warns when a version of the history it reads is lost', async () => {
    const target = await newGraph();
    for (const each of ['one', 'two', 'three']) await addEvent(target, each);
    const branch = await branchOf(target);
    await addEvent(branch, 'four');
    await fs.rm(path.join(dir, 'graphs', target, 'versions', '1.json'));
    const { body } = await merge(target, branch, { dryRun: true });
    expect(body.warnings).toMatchObject([{ code: 'HISTORY_INCOMPLETE' }]);
    expect(body.warnings[0].message).toMatch(/^A version of “/);
  });

  it('merges a branch made of an empty graph', async () => {
    const target = await newGraph();
    const branch = await branchOf(target);
    await addEvent(branch, 'one');
    await addEvent(target, 'two');
    const result = await merge(target, branch);
    expect(result.body.mode).toBe('three-way');
    expect(await said(target)).toEqual(['one', 'two']);
  });

  it('has nothing to merge from a branch of an empty graph until that has something', async () => {
    const target = await newGraph();
    const branch = await branchOf(target);
    await addEvent(target, 'one');
    const nothing = await merge(target, branch);
    expect(nothing.body).toMatchObject({ success: true, upToDate: true, changes: [] });
    expect(nothing.body.newVersion).toBeUndefined();
    await addEvent(branch, 'two');
    expect((await merge(target, branch)).body.upToDate).toBeFalsy();
    expect(await said(target)).toEqual(['one', 'two']);
  });

  it('refuses to merge a graph into itself', async () => {
    const target = await newGraph();
    expect((await merge(target, target)).status).toBe(400);
  });

  describe('taking back a deletion', () => {
    const restore = (graph: string, id: string) => send('post', `/events/${id}/restore`, graph, undefined, false);

    it('gives the event back whole under its own id, and the version history says so', async () => {
      const graph = await newGraph();
      const arc = await addArc(graph, 'arc', 1800, 1900);
      const cause = await addEvent(graph, 'cause', 1840);
      const event = await addEvent(graph, 'the event', 1850, { metadata: { arcId: arc, confidence: 0.4 } });
      const effect = await addEvent(graph, 'effect', 1860);
      await addLink(graph, cause, event);
      await addLink(graph, event, effect);
      const pressure = {
        id: 'p',
        description: 'Prices',
        confidence_score: 0.6,
        pressure_type: 'economic',
        evidence_event_ids: [cause, event, effect],
        affected_arc_ids: [arc],
      };
      await container.graphRepository.commitChanges(
        graph,
        { added: [{ type: 'pressure', id: 'p', data: pressure }], modified: [], deleted: [] },
        'update'
      );
      const before = await head(graph);

      await send('delete', `/events/${event}`, graph);
      const response = await restore(graph, event);
      expect(response.status, response.text).toBe(201);
      expect(response.body.data).toMatchObject({ event: { id: event }, lostLinks: [] });
      expect(response.body.data.links).toHaveLength(2);
      expect(await head(graph)).toEqual(before);
      const [newest] = (await container.graphRepository.getVersionHistory(graph)).versions;
      expect(newest.description).toBe('Restored event “the event”');
      const links = (await send('get', '/causal/relationships', graph)).body.data;
      expect(JSON.stringify(links).split(event).length - 1).toBeGreaterThanOrEqual(2);
      await expectWhole(graph);

      expect((await restore(graph, event)).status).toBe(409);
      expect((await restore(graph, 'event_never_there')).status).toBe(404);
    });

    it('is no change to a branch: the merge after it finds nothing to ask', async () => {
      const target = await newGraph();
      const event = await addEvent(target, 'first');
      const branch = await branchOf(target);
      await send('delete', `/events/${event}`, branch);
      await restore(branch, event);
      await editEvent(target, event, { description: 'edited' });
      const result = await merge(target, branch);
      expect(result.body.conflicts).toEqual([]);
      expect(await said(target)).toEqual(['edited']);
    });

    it('finds the deletion without reading the history, and says at once that there was none', async () => {
      const graph = await newGraph();
      const event = await addEvent(graph, 'the event');
      const other = await addEvent(graph, 'other');
      await send('delete', `/events/${event}`, graph);
      for (let i = 0; i < 12; i++) await editEvent(graph, other, { description: `edit ${i}` });
      const trees = vi.spyOn(container.graphRepository, 'getTreeAt');
      try {
        expect((await restore(graph, 'event_never_there')).status).toBe(404);
        expect(trees).not.toHaveBeenCalled();
        expect((await restore(graph, event)).body.data.deletedInVersion).toBe(2);
        expect(trees.mock.calls.length).toBeLessThanOrEqual(2);
      } finally {
        trees.mockRestore();
      }
    });

    it('takes back a deletion made by restoring an older version', async () => {
      const graph = await newGraph();
      await addEvent(graph, 'first');
      const event = await addEvent(graph, 'later');
      await send('post', `/graphs/${graph}/rollback/0`, graph);
      expect((await restore(graph, event)).status).toBe(201);
      expect(await said(graph)).toEqual(['first', 'later']);
    });

    it('is refused, not answered with an older state, when the last one cannot be read', async () => {
      const graph = await newGraph();
      const event = await addEvent(graph, 'as made');
      await editEvent(graph, event, { description: 'as edited' });
      await send('delete', `/events/${event}`, graph);
      await fs.writeFile(path.join(dir, 'graphs', graph, 'versions', '1.json'), 'torn');
      const response = await restore(graph, event);
      expect(response.status).toBe(500);
      expect(response.text).toContain('version 1');
      expect(await said(graph)).toEqual([]);
    });

    it('takes it out of every arc that no longer holds it, whatever field names the arc', async () => {
      const graph = await newGraph();
      const [kept, cut] = [await addArc(graph, 'kept', 1800, 1900), await addArc(graph, 'cut', 1800, 1900)];
      const event = await addEvent(graph, 'the event', 1850, { metadata: { arcId: kept, arc_ids: [kept, cut] } });
      await send('delete', `/events/${event}`, graph);
      await send('put', `/arcs/${cut}`, graph, { end_time: '1845-01-01T00:00:00.000Z' });
      expect((await restore(graph, event)).body.data.releasedFromArc).toBe(cut);
      expect((await head(graph)).events[event].metadata).toMatchObject({ arcId: kept, arc_ids: [kept] });
      await expectWhole(graph);
    });

    it('never gives a record an id that another has taken since', async () => {
      const graph = await newGraph();
      const make = async (kind: string, record: Body) => {
        const { body } = await send('post', `/batch/${kind}`, graph, { [kind]: [record] });
        expect(JSON.stringify(body)).toContain(`"${String(record.id)}"`);
      };
      const event = (id: string) =>
        make('events', { id, description: id, actor: 'A', target: 'B', timestamp: '1850-01-01T00:00:00.000Z' });
      // As an import would bring it: no request names a link's id.
      const link = async (id: string, causeId: string, effectId: string): Promise<void> => {
        const { eventRepository, causalService } = await container.graphScopedRepositories(graph);
        const [cause, effect] = [await eventRepository.findById(causeId), await eventRepository.findById(effectId)];
        const said = { weight: 0.5, confidence: 0.5, evidence: 'why', relationship_type: 'direct' as const };
        const made = await causalService.createCausalLink(cause!, effect!, said, { id });
        await container.graphWriteVersioningService.recordRelationship(graph, made, 'create');
      };
      for (const id of ['one', 'two', 'gone']) await event(id);
      await link('link', 'one', 'gone');
      await send('delete', '/events/gone', graph);
      // Its link's id is an event's now, and then its own is a link's.
      await event('link');
      const { body } = await restore(graph, 'gone');
      expect(body.data).toMatchObject({
        links: [],
        lostLinks: [{ id: 'link', reason: 'another record has its id now' }],
      });
      await send('delete', '/events/gone', graph);
      await link('gone', 'one', 'two');
      expect((await restore(graph, 'gone')).status).toBe(400);
      await expectWhole(graph);
    });

    it('says which links, and which arc, could not come back', async () => {
      const graph = await newGraph();
      const arc = await addArc(graph, 'arc', 1800, 1900);
      const [gone, later] = [await addEvent(graph, 'gone', 1840), await addEvent(graph, 'later', 1860)];
      const event = await addEvent(graph, 'the event', 1850, { metadata: { arcId: arc } });
      await addLink(graph, gone, event);
      await addLink(graph, event, later);
      await send('delete', `/events/${event}`, graph);
      await send('delete', `/events/${gone}`, graph);
      await editEvent(graph, later, { timestamp: '1830-01-01T00:00:00.000Z' });
      await send('put', `/arcs/${arc}`, graph, { end_time: '1845-01-01T00:00:00.000Z' });

      const { body } = await restore(graph, event);
      expect(body.data).toMatchObject({ links: [], releasedFromArc: arc });
      expect(body.data.lostLinks.map((each: Body) => [each.causeEventId, each.effectEventId])).toEqual(
        expect.arrayContaining([
          [gone, event],
          [event, later],
        ])
      );
      await expectWhole(graph);
    });
  });
});
