/**
 * Taking back the deletion of an arc and of a causal link in cloud mode: the
 * version history is in files and the entities are in Neo4j, so what returns
 * must return to both, once, and to its own graph only.
 *
 * It runs only under `vitest.cloud.config.ts` (`./scripts/run-cloud-tests.sh`);
 * `restore-deletions.test.ts` has the rules themselves, in local mode.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import express, { type Express } from 'express';
import request from 'supertest';
import { errorHandler, injectContainer } from '@/api/middleware';
import { type Container, cleanupContainer, initializeContainer } from '@/container';
import { type AppConfig, loadConfig } from '@/utils/config';
import { getDatabaseManager, initializeDatabaseManager } from '@/utils/database';
import { initializeSchema } from '@/utils/schema';

type Body = Record<string, any>;

describe('taking back a deletion in cloud mode', () => {
  let container: Container;
  let app: Express;
  let key: string;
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
    dataDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'cloud-restores-'));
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
    // Not the local store: the suite would prove nothing there.
    expect(container.config.localExecution.enabled).toBe(false);
    key = (
      await container.authService.createApiKey({
        name: 'Cloud restores',
        permissions: [
          'read:events',
          'write:events',
          'read:arcs',
          'write:arcs',
          'read:relationships',
          'write:relationships',
        ],
        rateLimit: { requestsPerMinute: 1000, requestsPerHour: 10000, requestsPerDay: 100000 },
      })
    ).key;
    const { apiRouter } = await import('@/api/routes');
    app = express();
    app.use(express.json(), injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);
  });

  afterAll(async () => {
    // Two graphs here share ids: the suites after this one migrate constraints that a shared id would break.
    await cypher('MATCH (n) WHERE n:Event OR n:Arc DETACH DELETE n');
    await cleanupContainer();
    await fs.rm(dataDirectory, { recursive: true, force: true });
  });

  const ask = async (method: 'get' | 'post' | 'delete', url: string, graph: string, body?: Body) => {
    const call = request(app)[method](`/api${url}`).set('X-API-Key', key).set('X-Graph-Id', graph);
    const { status, body: answer } = await (body ? call.send(body) : call);
    return { status, data: (answer as Body).data as Body, text: JSON.stringify(answer) };
  };
  const done = async (...asked: Parameters<typeof ask>): Promise<Body> => {
    const { status, data, text } = await ask(...asked);
    expect(status, text).toBeLessThan(300);
    return data;
  };
  const versionOf = async (graph: string): Promise<number> =>
    (await container.graphRepository.getLatestVersion(graph))!.version;

  /** A graph of an era over an arc over a child, with two events of the arc and a link between them. */
  async function made(): Promise<{ graph: string; link: string; ends: Body }> {
    const graph = (await container.graphService.createGraph({ name: 'Cloud restores' })).id;
    const arc = (id: string, from: number, to: number, parent?: string) =>
      done('post', '/arcs', graph, {
        id,
        name: id,
        start_time: `${from}-01-01T00:00:00Z`,
        end_time: `${to}-01-01T00:00:00Z`,
        ...(parent ? { parent_arc_id: parent } : {}),
      });
    await arc('era', 1700, 1950);
    await arc('arc', 1800, 1900, 'era');
    await arc('child', 1810, 1890, 'arc');
    for (const [id, year] of [
      ['cause', 1840],
      ['effect', 1850],
    ] as const)
      await done('post', '/events', graph, {
        id,
        description: id,
        actor: 'A',
        target: 'B',
        timestamp: `${year}-01-01T00:00:00Z`,
        metadata: { arcId: 'arc', note: 'kept' },
      });
    const ends = { causeEventId: 'cause', effectEventId: 'effect' };
    const relationship = { weight: 0.3, confidence: 0.8, evidence: 'because', type: 'contributory' };
    const link = (await done('post', '/causal/link', graph, { ...ends, relationship })).relationship.id as string;
    return { graph, link, ends };
  }

  /** What Neo4j and the version head each hold of a graph's arcs, events' arcs and links: the same. */
  async function state(graph: string): Promise<Body> {
    const { arcRepository, eventRepository, causalService } = await container.graphScopedRepositories(graph);
    const head = await container.graphRepository.checkout(graph);
    const parentIn = (arc: Body): unknown => arc.metadata?.parentArcId ?? arc.parent_arc_id ?? null;
    const read = (arcs: Body[], events: Body[], links: Body[]) => ({
      arcs: arcs.map((arc) => [arc.id, arc.name, arc.level, parentIn(arc)]).sort(),
      events: events.map((event) => [event.id, event.metadata?.arcId ?? null, event.metadata?.note]).sort(),
      links: links.map((l) => [l.id, l.cause_event_id, l.effect_event_id, l.weight, l.confidence, l.evidence]).sort(),
    });
    const live = read(
      await arcRepository.findAll(),
      await eventRepository.findAll(),
      await causalService.getAllRelationships()
    );
    expect(live).toEqual(read(Object.values(head.arcs), Object.values(head.events), Object.values(head.relationships)));
    return live;
  }

  it('gives an arc back with its events, its child and its place, once, and to its own graph', async () => {
    const { graph } = await made();
    const other = await made();
    const [before, others] = [await state(graph), await state(other.graph)];
    await done('delete', '/arcs/arc', graph);
    expect(await state(graph)).not.toEqual(before);

    const version = await versionOf(graph);
    const answers = await Promise.all([1, 2, 3].map(() => ask('post', '/arcs/arc/restore', graph)));
    expect(answers.map(({ status }) => status).sort()).toEqual([201, 409, 409]);
    expect(await versionOf(graph)).toBe(version + 1);
    const { data } = answers.find(({ status }) => status === 201)!;
    expect(data).toMatchObject({ arc: { id: 'arc', level: 1 }, childArcs: ['child'], leftEvents: [] });
    expect([...data.events].sort()).toEqual(['cause', 'effect']);
    expect(await state(graph)).toEqual(before);
    expect(await cypher('MATCH (a:Arc {id: "arc", graphId: $graph}) RETURN a.name', { graph })).toEqual([['arc']]);

    // The other graph has an arc of that id, never deleted there, and is as it was.
    expect((await ask('post', '/arcs/arc/restore', other.graph)).status).toBe(409);
    expect(await state(other.graph)).toEqual(others);
  });

  it('gives a link back under its own id, as it was, once', async () => {
    const { graph, link, ends } = await made();
    const before = await state(graph);
    await done('delete', '/causal/link', graph, { ...ends, id: link });
    expect((await state(graph)).links).toEqual([]);

    const version = await versionOf(graph);
    const answers = await Promise.all([1, 2, 3].map(() => ask('post', `/causal/link/${link}/restore`, graph)));
    expect(answers.map(({ status }) => status).sort()).toEqual([201, 409, 409]);
    expect(await versionOf(graph)).toBe(version + 1);
    expect(await state(graph)).toEqual(before);
    const edges = 'MATCH (:Event {graphId: $graph})-[r]->(:Event) WHERE r.id = $link RETURN r.evidence';
    expect(await cypher(edges, { graph, link })).toEqual([['because']]);
  });

  it('keeps neither in Neo4j when the restore cannot be versioned', async () => {
    const { graph, link, ends } = await made();
    await done('delete', '/causal/link', graph, { ...ends, id: link });
    await done('delete', '/arcs/arc', graph);
    const before = await state(graph);
    for (const url of ['/arcs/arc/restore', `/causal/link/${link}/restore`]) {
      const versioning = vi
        .spyOn(container.graphWriteVersioningService, 'recordBatch')
        .mockRejectedValueOnce(new Error('disk full'));
      try {
        expect((await ask('post', url, graph)).status).toBe(500);
      } finally {
        versioning.mockRestore();
      }
      expect(await state(graph)).toEqual(before);
    }
    for (const url of ['/arcs/arc/restore', `/causal/link/${link}/restore`])
      expect((await ask('post', url, graph)).status).toBe(201);
  });
});
