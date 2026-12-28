/**
 * The id-constraint migration as the process runs it at startup (issue 35).
 *
 * `cloud-graph-id-constraint-migration.test.ts` runs the migration function. This boots the real
 * `Application` on a database an older release created (`event_id` / `arc_id` unique on `id`), so
 * a startup that stopped calling the migration would fail here: the composite constraints must be
 * there afterwards, the old ones gone, and a branch must hold its parent's ids.
 *
 * And what a start says of a Neo4j that is behind, empty or ahead beside a complete version list (a
 * restore of only one of the two); `liveStoreCheck.test.ts` has the rules themselves.
 *
 * Runs only under `vitest.cloud.config.ts`.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { toInstant } from '@althistory/calendar';
import { Application } from '@/index';
import { cleanupContainer, getContainer, initializeContainer, type Container } from '@/container';
import { initializeSchema } from '@/utils/schema';
import { getDatabaseManager, initializeDatabaseManager } from '@/utils/database';
import { type AppConfig, loadConfig } from '@/utils/config';

describe('the startup migration of the id constraints (#35)', () => {
  let dataDir: string;
  let container: Container;
  const graphs: string[] = [];
  const saved: Record<string, string | undefined> = {};

  const setEnv = (name: string, value: string | undefined): void => {
    if (!(name in saved)) saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };

  const neo = async <T = Record<string, unknown>>(
    query: string,
    parameters: Record<string, unknown> = {}
  ): Promise<T[]> => {
    const session = getDatabaseManager().getNeo4jSession();
    try {
      return (await session.run(query, parameters)).records.map((record) => record.toObject() as T);
    } finally {
      await session.close();
    }
  };

  const idConstraints = async (): Promise<string[]> =>
    (
      await neo<{ label: string; properties: string[] }>(
        `SHOW CONSTRAINTS YIELD type, labelsOrTypes, properties
         WHERE type = 'UNIQUENESS' AND labelsOrTypes IN [['Event'], ['Arc']]
         RETURN labelsOrTypes[0] AS label, properties`
      )
    )
      .map((row) => `${row.label}(${row.properties.join(',')})`)
      .sort();

  beforeAll(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cloud-startup-migration-'));
    setEnv('LOCAL_EXECUTION_ENABLED', 'false');
    setEnv('CLOUD_SINGLE_REPLICA_STATE', 'true');
    setEnv('LOCAL_DATA_DIR', dataDir);

    // The database as an older release left it.
    initializeDatabaseManager(loadConfig().database);
    await getDatabaseManager().initializeNeo4j();
    await initializeSchema();
    for (const row of await neo<{ name: string }>(
      `SHOW CONSTRAINTS YIELD name, type, labelsOrTypes WHERE type = 'UNIQUENESS' AND labelsOrTypes IN [['Event'], ['Arc']] RETURN name`
    )) {
      await neo(`DROP CONSTRAINT \`${row.name}\` IF EXISTS`);
    }
    await neo('CREATE CONSTRAINT event_id IF NOT EXISTS FOR (e:Event) REQUIRE e.id IS UNIQUE');
    await neo('CREATE CONSTRAINT arc_id IF NOT EXISTS FOR (a:Arc) REQUIRE a.id IS UNIQUE');
    expect(await idConstraints()).toEqual(['Arc(id)', 'Event(id)']);

    await new Application({ exit: () => undefined }).initialize();
    container = getContainer();
  });

  afterAll(async () => {
    await neo('MATCH (n) WHERE n.graphId IN $ids DETACH DELETE n', { ids: graphs });
    await cleanupContainer();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('leaves the composite constraints and no old ones', async () => {
    expect(await idConstraints()).toEqual(['Arc(graphId,id)', 'Event(graphId,id)']);
  });

  it('lets a branch hold its parent’s ids', async () => {
    const parent = (await container.graphService.createGraph({ name: 'Startup parent' })).id;
    graphs.push(parent);
    const parentRepos = await container.graphScopedRepositories(parent);
    const arc = await parentRepos.arcRepository.create({
      name: 'Era',
      start_time: new Date(Date.UTC(1900, 0, 1)),
      end_time: new Date(Date.UTC(1999, 0, 1)),
      level: 1,
    });
    await container.graphWriteVersioningService.recordArc(parent, arc, 'create');
    const event = await parentRepos.eventRepository.create({
      description: 'Something',
      actor: 'A',
      target: 'B',
      timestamp: new Date(Date.UTC(1950, 0, 1)),
    });
    await container.graphWriteVersioningService.recordEvent(parent, event, 'create');

    const branch = (await container.graphService.branchGraph(parent, { name: 'Startup branch' } as never)).id;
    graphs.push(branch);

    const branchRepos = await container.graphScopedRepositories(branch);
    expect((await branchRepos.eventRepository.findAll()).map((e) => e.id)).toEqual([event.id]);
    expect((await branchRepos.arcRepository.findAll()).map((a) => a.id)).toEqual([arc.id]);
  });
});

describe('Neo4j and the versions of different days', () => {
  let container: Container;
  let dataDirectory: string;

  const cypher = async (query: string, parameters: Record<string, unknown> = {}): Promise<unknown[][]> => {
    const session = getDatabaseManager().getNeo4jSession();
    try {
      return (await session.run(query, parameters)).records.map((record) => [...record.values()]);
    } finally {
      await session.close();
    }
  };

  beforeAll(async () => {
    dataDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'cloud-live-store-check-'));
    const base = loadConfig();
    const config: AppConfig = {
      ...base,
      localExecution: { ...base.localExecution, dataDirectory, backupEnabled: false },
    };
    const databaseManager = initializeDatabaseManager(config.database);
    await databaseManager.initializeNeo4j();
    await databaseManager.initializeRedis();
    await initializeSchema();
    container = initializeContainer(databaseManager, config);
    await container.initialize();
    expect(container.config.localExecution.enabled).toBe(false);
  });

  afterEach(() => void vi.restoreAllMocks());

  afterAll(async () => {
    await cypher('MATCH (n) WHERE n:Event OR n:Arc DETACH DELETE n');
    await cleanupContainer();
    await fs.rm(dataDirectory, { recursive: true, force: true });
  });

  /** A graph of two events, an arc, a link between the events and one to another graph's event, in the versions and Neo4j. */
  async function made(name: string): Promise<string> {
    const graph = (await container.graphService.createGraph({ name })).id;
    const { eventRepository, arcRepository, causalService } = await container.graphScopedRepositories(graph);
    const versioning = container.graphWriteVersioningService;
    const event = async (id: string, year: string) => {
      const request = { id, description: id, actor: 'a', target: 'b', timestamp: toInstant(`${year}-01-01`) };
      const created = await eventRepository.create(request);
      await versioning.recordEvent(graph, created, 'create');
      return created;
    };
    const [cause, effect] = [await event('cause', '1841'), await event('effect', '1842')];
    const span = { start_time: toInstant('1830-01-01'), end_time: toInstant('1850-01-01') };
    await versioning.recordArc(graph, await arcRepository.create({ name: 'Arc', level: 0, ...span }), 'create');
    const scores = { weight: 0.5, confidence: 0.5, evidence: 'x', relationship_type: 'direct' as const };
    await versioning.recordRelationship(graph, await causalService.createCausalLink(cause, effect, scores), 'create');
    const abroad = { ...scores, cause_event_id: 'cause', effect_event_id: 'far', effectGraphId: 'another' };
    const added = [{ type: 'relationship' as const, id: 'abroad', data: { id: 'abroad', ...abroad } }];
    await container.graphRepository.commitChanges(graph, { added, modified: [], deleted: [] }, 'import', 'A far link');
    return graph;
  }

  const held = async (graph: string) =>
    (await cypher('MATCH (e:Event {graphId: $graph}) RETURN e.id ORDER BY e.id', { graph })).flat();

  it('is said in the log and in /health, which stays healthy, until a rollback mends it', async () => {
    const [fine, behind, empty, deleted] = [
      await made('Fine'),
      await made('Behind'),
      await made('Empty'),
      await made('Gone'),
    ];
    await container.graphService.deleteGraph(deleted);

    // As it should be: the link to another graph's event, which Neo4j never holds, is no difference.
    await container.startLiveStoreCheck();
    expect((await container.getHealthStatus()).liveStore).toEqual({ state: 'matches' });

    await cypher('MATCH (e:Event {graphId: $behind, id: "effect"}) DETACH DELETE e', { behind });
    await cypher('MATCH (n) WHERE n.graphId IN $graphs DETACH DELETE n', { graphs: [empty, deleted] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await container.startLiveStoreCheck();
    const logged = warn.mock.calls.flat().map(String).join('\n');
    warn.mockRestore();
    const versionOf = async (graph: string) => (await container.graphRepository.getLatestVersion(graph))!.version;
    expect(logged).toContain('holds 2 events, 1 arc and 1 link; Neo4j holds 1 event, 1 arc and 0 links');
    expect(logged).toContain('Neo4j holds 0 events, 0 arcs and 0 links');
    for (const graph of [behind, empty])
      expect(logged).toContain(`althistory graph rollback ${graph} ${await versionOf(graph)}`);
    expect(logged).not.toContain(fine);
    expect(logged).not.toContain(deleted);

    const health = await container.getHealthStatus();
    expect(health.status).toBe('healthy');
    expect(health.liveStore).toMatchObject({ state: 'differs', graphs: 2 });
    expect(health.liveStore!.message).toContain('althistory graph rollback <id> <newest version>');
    // Nothing was repaired.
    expect([await held(behind), await held(empty)]).toEqual([['cause'], []]);

    await container.graphService.rollbackGraph(behind, await versionOf(behind));
    expect(await held(behind)).toEqual(['cause', 'effect']);
    expect((await container.getHealthStatus()).liveStore).toMatchObject({ state: 'differs', graphs: 1 });
    await container.graphService.rollbackGraph(empty, await versionOf(empty));
    expect(await held(empty)).toEqual(['cause', 'effect']);
    expect((await container.getHealthStatus()).liveStore).toEqual({ state: 'matches' });
  });

  it('is said when Neo4j holds more than the version, whose rollback would lose it', async () => {
    const graph = await made('Newer in Neo4j');
    const { eventRepository } = await container.graphScopedRepositories(graph);
    // As if the files were restored from the day before.
    await eventRepository.create({ description: 'later', actor: 'a', target: 'b', timestamp: toInstant('1845-01-01') });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await container.startLiveStoreCheck();
    const logged = warn.mock.calls.flat().map(String).join('\n');
    expect(logged).toContain('holds 2 events, 1 arc and 1 link; Neo4j holds 3 events, 1 arc and 1 link');
    expect(logged).toMatch(/Neo4j holds more than the version, do not roll back/);
  });

  it('tells a graph only Neo4j has from a copy still filling and from one whose record is damaged', async () => {
    const [copy, damaged] = [await made('Filling'), await made('Damaged')];
    const record = (graph: string) => path.join(dataDirectory, 'graphs', graph, 'graph.json');
    const stored = JSON.parse(await fs.readFile(record(copy), 'utf-8')) as Record<string, unknown>;
    await fs.writeFile(record(copy), JSON.stringify({ ...stored, status: 'copying' }));
    await fs.writeFile(record(damaged), '{"id":');
    await cypher('CREATE (:Event {id: "stray", graphId: "graph_only_in_neo4j"})');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await container.startLiveStoreCheck();
    const lines = warn.mock.calls.flat().map(String).join('\n').split('\n');

    expect(lines.filter((line) => line.includes('no graph of that id'))).toEqual([
      expect.stringContaining('Graph graph_only_in_neo4j: Neo4j holds 1 event, 0 arcs and 0 links'),
    ]);
    expect(lines.filter((line) => line.includes(damaged))).toEqual([
      expect.stringMatching(/cannot be read, so it was not compared.*do not remove them/),
    ]);
    expect(lines.filter((line) => line.includes(copy))).toEqual([]);
    expect((await container.getHealthStatus()).liveStore).toMatchObject({ state: 'differs', unchecked: 1 });
    expect(await held(damaged)).toEqual(['cause', 'effect']);
  });
});
