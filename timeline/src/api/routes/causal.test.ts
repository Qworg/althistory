import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import express, { Express } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { causalRoutes } from './causal';
import { errorHandler } from '@/api/middleware';
import { Container, getContainer } from '@/container';
import { LocalDatabaseManager } from '@/utils/database';
import { LocalGraphStore } from '@/utils/LocalGraphStore';
import { AppConfig } from '@/utils/config';
import { Event } from '@/models/Event';
import {
  SUGGESTION_FEEDBACK_DIRECTORY,
  SuggestionFeedbackFullError,
  SuggestionFeedbackRepository,
} from '@/repositories/SuggestionFeedbackRepository';
import { SUGGESTION_PAIR_BUDGET } from '@/services/InferenceService';
import { findCopyJob, resumeCopies, runningCopies, startCopyJob } from '@/services/graphCopyJobs';

/**
 * Partial mock: `getContainer` is replaced so `resolveGraphContext` (which the
 * causal router mounts) resolves the real `Container` this suite owns, while
 * the `Container` class itself stays real. No `as any`: the real class keeps
 * the mock's return type honest.
 */
vi.mock('@/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/container')>();
  return {
    ...actual,
    getContainer: vi.fn(),
  };
});

/**
 * Request-level acceptance for graph-scoped causal isolation.
 *
 * The suite boots the real causal router over a real `Container` bound to a
 * temp data directory, so it exercises the whole path: header resolution ->
 * per-graph live store -> causal service -> response. A test that asserts graph
 * B sees an empty set while graph A has a link is the negative case that a
 * forgotten scope would fail.
 */
function createConfig(dataDirectory: string): AppConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    nodeEnv: 'test',
    database: {
      neo4j: {
        uri: 'bolt://localhost:7687',
        username: 'neo4j',
        password: 'password',
      },
      redis: {
        host: 'localhost',
        port: 6379,
      },
    },
    performance: {
      queryTimeoutMs: 2000,
      maxQueryResults: 10000,
      cacheExpirationMs: 300000,
    },
    cloudState: {
      singleReplicaAcknowledged: true,
    },
    // Required by `AppConfig`; the entity guard reads the environment (`api/entityAuth.ts`).
    apiAuth: { required: false },
    localExecution: {
      enabled: true,
      dataDirectory,
      graphFile: 'unscoped-graph.json',
      cacheSize: 1000,
      persistenceInterval: 30000,
      backupEnabled: false,
      backupInterval: 300000,
      maxMemoryUsage: 512,
    },
  };
}

const RELATIONSHIP = {
  type: 'direct' as const,
  strength: 0.8,
  confidence: 0.9,
  evidence: 'Documented in the archive',
};

describe('causal route graph scoping', () => {
  let testDir: string;
  let container: Container;
  let app: Express;
  const originalLocalExecution = process.env.LOCAL_EXECUTION_ENABLED;
  const originalBackupSetting = process.env.LOCAL_BACKUP_ENABLED;

  beforeEach(async () => {
    // The causal service branches on `loadConfig().localExecution.enabled`; the
    // local store branch is what these routes must use. Backups install a
    // per-store timer, so disable them for determinism.
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'causal-routes-'));

    const unscopedStore = new LocalGraphStore({
      dataFile: path.join(testDir, 'unscoped.json'),
    });
    container = new Container(new LocalDatabaseManager(unscopedStore), createConfig(testDir));
    await container.graphRepository.initialize();
    vi.mocked(getContainer).mockReturnValue(container);

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.container = container;
      req.requestId = 'test-request-id';
      req.startTime = Date.now();
      next();
    });
    app.use('/api/causal', causalRoutes);
    app.use(errorHandler);
  });

  afterEach(async () => {
    await container.cleanup();
    await fs.rm(testDir, { recursive: true, force: true });
    vi.clearAllMocks();
    if (originalLocalExecution === undefined) {
      delete process.env.LOCAL_EXECUTION_ENABLED;
    } else {
      process.env.LOCAL_EXECUTION_ENABLED = originalLocalExecution;
    }
    if (originalBackupSetting === undefined) {
      delete process.env.LOCAL_BACKUP_ENABLED;
    } else {
      process.env.LOCAL_BACKUP_ENABLED = originalBackupSetting;
    }
  });

  async function seedEvent(graphId: string, description: string, actor: string, timestamp: Date): Promise<Event> {
    const { eventRepository } = await container.graphScopedRepositories(graphId);
    return eventRepository.create({ description, actor, target: 'target', timestamp });
  }

  async function createLink(graphId: string, causeEventId: string, effectEventId: string): Promise<void> {
    const response = await request(app)
      .post('/api/causal/link')
      .set('X-Graph-Id', graphId)
      .send({ causeEventId, effectEventId, relationship: RELATIONSHIP });
    expect(response.status).toBe(201);
  }

  it('returns 404 and never falls back to global data when no graph resolves', async () => {
    const response = await request(app).get('/api/causal/relationships').expect(404);

    expect(response.body.error.message).toMatch(/No graph context available/);
  });

  it('creates and reads a causal link only inside the header graph', async () => {
    const graphA = await container.graphRepository.create({ name: 'Graph A' });
    const graphB = await container.graphRepository.create({ name: 'Graph B' });

    const causeA = await seedEvent(graphA.id, 'A cause', 'actor-a', new Date('2020-01-01T00:00:00Z'));
    const effectA = await seedEvent(graphA.id, 'A effect', 'actor-a', new Date('2020-01-02T00:00:00Z'));
    const causeB = await seedEvent(graphB.id, 'B cause', 'actor-b', new Date('2020-02-01T00:00:00Z'));
    const effectB = await seedEvent(graphB.id, 'B effect', 'actor-b', new Date('2020-02-02T00:00:00Z'));

    await createLink(graphA.id, causeA.id, effectA.id);

    const linksA = await request(app).get('/api/causal/relationships').set('X-Graph-Id', graphA.id).expect(200);
    expect(linksA.body.data).toHaveLength(1);
    expect(linksA.body.data[0].cause_event_id).toBe(causeA.id);

    // The same request in graph B's context must not see graph A's link.
    const linksB = await request(app).get('/api/causal/relationships').set('X-Graph-Id', graphB.id).expect(200);
    expect(linksB.body.data).toHaveLength(0);

    // Graph B's event ids do not resolve while scoped to graph A, so a link
    // naming them cannot be created: the boundary holds on the write path too.
    const crossGraph = await request(app)
      .post('/api/causal/link')
      .set('X-Graph-Id', graphA.id)
      .send({ causeEventId: causeB.id, effectEventId: effectB.id, relationship: RELATIONSHIP })
      .expect(404);
    expect(crossGraph.body.error.message).toMatch(/Cause event with ID/);
  });

  it('reads the resolved active graph when no header is sent, and header overrides it', async () => {
    const graphA = await container.graphRepository.create({ name: 'Graph A' });
    const graphB = await container.graphRepository.create({ name: 'Graph B' });

    const causeA = await seedEvent(graphA.id, 'A cause', 'actor-a', new Date('2020-01-01T00:00:00Z'));
    const effectA = await seedEvent(graphA.id, 'A effect', 'actor-a', new Date('2020-01-02T00:00:00Z'));
    await createLink(graphA.id, causeA.id, effectA.id);

    // Graph A is active (first graph created), so no header reads A's link.
    const activeA = await request(app).get('/api/causal/relationships').expect(200);
    expect(activeA.body.data).toHaveLength(1);

    // An explicit header wins over the active pointer.
    const headerB = await request(app).get('/api/causal/relationships').set('X-Graph-Id', graphB.id).expect(200);
    expect(headerB.body.data).toHaveLength(0);
  });

  it('changes the data read when the active graph changes', async () => {
    const graphA = await container.graphRepository.create({ name: 'Graph A' });
    const graphB = await container.graphRepository.create({ name: 'Graph B' });

    const causeA = await seedEvent(graphA.id, 'A cause', 'actor-a', new Date('2020-01-01T00:00:00Z'));
    const effectA = await seedEvent(graphA.id, 'A effect', 'actor-a', new Date('2020-01-02T00:00:00Z'));
    await createLink(graphA.id, causeA.id, effectA.id);

    expect(await container.graphRepository.setActiveGraph(graphB.id)).toBe(true);
    const whileBActive = await request(app).get('/api/causal/relationships').expect(200);
    expect(whileBActive.body.data).toHaveLength(0);

    expect(await container.graphRepository.setActiveGraph(graphA.id)).toBe(true);
    const whileAActive = await request(app).get('/api/causal/relationships').expect(200);
    expect(whileAActive.body.data).toHaveLength(1);
  });

  it('accepts the stored field names the OpenAPI document describes (relationship_type, weight)', async () => {
    const graph = await container.graphRepository.create({ name: 'Graph' });
    const cause = await seedEvent(graph.id, 'Cause', 'actor', new Date('2020-01-01T00:00:00Z'));
    const effect = await seedEvent(graph.id, 'Effect', 'actor', new Date('2020-01-02T00:00:00Z'));

    await request(app)
      .post('/api/causal/link')
      .set('X-Graph-Id', graph.id)
      .send({
        causeEventId: cause.id,
        effectEventId: effect.id,
        relationship: { relationship_type: 'contributory', weight: 0.4, confidence: 0.7, evidence: 'A letter' },
      })
      .expect(201);

    const listed = await request(app).get('/api/causal/relationships').set('X-Graph-Id', graph.id).expect(200);
    expect(listed.body.data).toHaveLength(1);
    expect(listed.body.data[0]).toMatchObject({ relationship_type: 'contributory', weight: 0.4 });
  });

  it('still refuses a relationship with neither spelling of the type', async () => {
    const graph = await container.graphRepository.create({ name: 'Graph' });
    const cause = await seedEvent(graph.id, 'Cause', 'actor', new Date('2020-01-01T00:00:00Z'));
    const effect = await seedEvent(graph.id, 'Effect', 'actor', new Date('2020-01-02T00:00:00Z'));

    const response = await request(app)
      .post('/api/causal/link')
      .set('X-Graph-Id', graph.id)
      .send({
        causeEventId: cause.id,
        effectEventId: effect.id,
        relationship: { weight: 0.4, confidence: 0.7, evidence: 'x' },
      })
      .expect(400);
    expect(response.body.error.message).toMatch(/type \(or relationship_type\)/);
  });
  describe('evidence is required (#31)', () => {
    async function pair(): Promise<{ graphId: string; cause: Event; effect: Event }> {
      const graph = await container.graphRepository.create({ name: 'Graph' });
      const cause = await seedEvent(graph.id, 'Cause', 'actor', new Date('2020-01-01T00:00:00Z'));
      const effect = await seedEvent(graph.id, 'Effect', 'actor', new Date('2020-01-02T00:00:00Z'));
      return { graphId: graph.id, cause, effect };
    }

    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['whitespace', '   \n\t'],
      ['not a string', 7],
    ])('refuses a new link whose evidence is %s, with a clear 400', async (_name, evidence) => {
      const { graphId, cause, effect } = await pair();
      const relationship: Record<string, unknown> = { type: 'direct', strength: 0.8, confidence: 0.9 };
      if (evidence !== undefined) relationship.evidence = evidence;

      const response = await request(app)
        .post('/api/causal/link')
        .set('X-Graph-Id', graphId)
        .send({ causeEventId: cause.id, effectEventId: effect.id, relationship })
        .expect(400);
      expect(response.body.error.message).toMatch(/evidence is required/);

      const listed = await request(app).get('/api/causal/relationships').set('X-Graph-Id', graphId).expect(200);
      expect(listed.body.data).toEqual([]);
    });

    it('returns the id the link goes by', async () => {
      const { graphId, cause, effect } = await pair();
      const created = await request(app)
        .post('/api/causal/link')
        .set('X-Graph-Id', graphId)
        .send({ causeEventId: cause.id, effectEventId: effect.id, relationship: RELATIONSHIP })
        .expect(201);
      const listed = await request(app).get('/api/causal/relationships').set('X-Graph-Id', graphId).expect(200);
      expect(created.body.data.relationship.id).toBe(listed.body.data[0].id);
    });

    it('refuses an update that blanks the evidence, and keeps a change that does not', async () => {
      const { graphId, cause, effect } = await pair();
      await request(app)
        .post('/api/causal/link')
        .set('X-Graph-Id', graphId)
        .send({
          causeEventId: cause.id,
          effectEventId: effect.id,
          relationship: { ...RELATIONSHIP, evidence: 'A letter' },
        })
        .expect(201);

      for (const evidence of ['', '  ', null]) {
        const refused = await request(app)
          .put('/api/causal/link')
          .set('X-Graph-Id', graphId)
          .send({ causeEventId: cause.id, effectEventId: effect.id, relationship: { evidence } })
          .expect(400);
        expect(refused.body.error.message).toMatch(/evidence is required/);
      }
      await request(app)
        .put('/api/causal/link')
        .set('X-Graph-Id', graphId)
        .send({ causeEventId: cause.id, effectEventId: effect.id, relationship: { weight: 0.3 } })
        .expect(200);
      const listed = await request(app).get('/api/causal/relationships').set('X-Graph-Id', graphId).expect(200);
      expect(listed.body.data[0]).toMatchObject({ evidence: 'A letter', weight: 0.3 });
    });
  });
  describe('naming a link by id on PUT and DELETE (#30)', () => {
    async function twoLinks() {
      const graph = await container.graphRepository.create({ name: 'Graph' });
      const cause = await seedEvent(graph.id, 'Cause', 'actor', new Date('2020-01-01T00:00:00Z'));
      const effect = await seedEvent(graph.id, 'Effect', 'actor', new Date('2020-01-02T00:00:00Z'));
      for (const evidence of ['first', 'second']) {
        await request(app)
          .post('/api/causal/link')
          .set('X-Graph-Id', graph.id)
          .send({ causeEventId: cause.id, effectEventId: effect.id, relationship: { ...RELATIONSHIP, evidence } })
          .expect(201);
      }
      const listed = await request(app).get('/api/causal/relationships').set('X-Graph-Id', graph.id).expect(200);
      const byEvidence = Object.fromEntries(
        listed.body.data.map((l: { id: string; evidence: string }) => [l.evidence, l.id])
      );
      return {
        graphId: graph.id,
        cause,
        effect,
        first: byEvidence.first as string,
        second: byEvidence.second as string,
      };
    }
    const evidences = async (graphId: string): Promise<string[]> =>
      (await request(app).get('/api/causal/relationships').set('X-Graph-Id', graphId).expect(200)).body.data
        .map((l: { evidence: string }) => l.evidence)
        .sort();

    it('updates exactly the named link, not the oldest', async () => {
      const { graphId, cause, effect, first, second } = await twoLinks();
      expect(first).not.toBe(second);
      const res = await request(app)
        .put('/api/causal/link')
        .set('X-Graph-Id', graphId)
        .send({
          causeEventId: cause.id,
          effectEventId: effect.id,
          id: second,
          relationship: { evidence: 'second, revised' },
        })
        .expect(200);
      expect(res.body.data.relationship.id).toBe(second);
      expect(await evidences(graphId)).toEqual(['first', 'second, revised']);
    });

    it('deletes exactly the named link, and says which', async () => {
      const { graphId, cause, effect, first, second } = await twoLinks();
      const res = await request(app)
        .delete('/api/causal/link')
        .set('X-Graph-Id', graphId)
        .send({ causeEventId: cause.id, effectEventId: effect.id, id: second })
        .expect(200);
      expect(res.body.data.id).toBe(second);
      expect(await evidences(graphId)).toEqual(['first']);
      const head = await container.graphRepository.checkout(graphId);
      expect(Object.keys(head.relationships)).toEqual(expect.not.arrayContaining([second]));
      expect(first).toBeTruthy();
    });

    it('is a 404 for an id that is not a link between those events in this graph', async () => {
      const { graphId, cause, effect } = await twoLinks();
      for (const method of ['put', 'delete'] as const) {
        const agent = request(app);
        await agent[method]('/api/causal/link')
          .set('X-Graph-Id', graphId)
          .send({ causeEventId: cause.id, effectEventId: effect.id, id: 'no-such-link', relationship: { weight: 0.1 } })
          .expect(404);
      }
      expect(await evidences(graphId)).toEqual(['first', 'second']);
    });

    it('is a 400 for an id that is not a string', async () => {
      const { graphId, cause, effect } = await twoLinks();
      await request(app)
        .delete('/api/causal/link')
        .set('X-Graph-Id', graphId)
        .send({ causeEventId: cause.id, effectEventId: effect.id, id: 7 })
        .expect(400);
    });
  });

  describe('suggestions (#65)', () => {
    /** A graph of `count` events a day apart, all by one actor: each pair is a candidate. */
    async function graphOf(count: number): Promise<{ graphId: string; events: Event[] }> {
      const graph = await container.graphRepository.create({ name: 'Suggestions' });
      const events: Event[] = [];
      for (let i = 0; i < count; i++) {
        events.push(
          await seedEvent(graph.id, `Reform ${i} of the council`, 'council', new Date(Date.UTC(2020, 0, 1 + i)))
        );
      }
      return { graphId: graph.id, events };
    }

    const suggestionsOf = (graphId: string, query: Record<string, string | number>) =>
      request(app)
        .get('/api/causal/suggestions')
        .set('X-Graph-Id', graphId)
        .query({ minConfidence: 0, limit: 100, ...query });

    const pairs = (data: Array<{ cause_event_id: string; effect_event_id: string }>) =>
      data.map((s) => `${s.cause_event_id}>${s.effect_event_id}`);

    it('answers for the event named, as cause or effect', async () => {
      const { graphId, events } = await graphOf(8);
      const focus = events[4]!;
      const res = await suggestionsOf(graphId, { eventId: focus.id }).expect(200);
      expect(res.body.data.length).toBe(7);
      for (const s of res.body.data) {
        expect([s.cause_event_id, s.effect_event_id]).toContain(focus.id);
      }
      expect(res.body.filters.eventId).toBe(focus.id);
      // The client's older spelling is read too.
      const older = await suggestionsOf(graphId, { event_id: focus.id }).expect(200);
      expect(pairs(older.body.data)).toEqual(pairs(res.body.data));
    });

    it('is a 404 for an event not in the graph', async () => {
      const { graphId } = await graphOf(2);
      await suggestionsOf(graphId, { eventId: 'no-such-event' }).expect(404);
    });

    it('considers every event, and counts them all before the page is cut', async () => {
      // More than the hundred the route used to sample, and more than ten suggestions.
      const { graphId, events } = await graphOf(105);
      const last = events[104]!;
      const res = await suggestionsOf(graphId, { eventId: last.id }).expect(200);
      expect(res.body.data.length).toBeGreaterThan(10);
      expect(res.body.pagination.total).toBe(res.body.data.length);

      const page = await suggestionsOf(graphId, { limit: 5 }).expect(200);
      expect(page.body.data).toHaveLength(5);
      expect(page.body.pagination.total).toBeGreaterThan(100);
      expect(page.body.pagination.hasMore).toBe(true);
    });

    it('leaves out a pair the graph already links', async () => {
      const { graphId, events } = await graphOf(3);
      await createLink(graphId, events[0]!.id, events[1]!.id);
      const res = await suggestionsOf(graphId, {}).expect(200);
      expect(pairs(res.body.data).sort()).toEqual(
        [`${events[0]!.id}>${events[2]!.id}`, `${events[1]!.id}>${events[2]!.id}`].sort()
      );
    });

    it('leaves out a pair once it is rejected, and keeps a rating without doing so', async () => {
      const { graphId, events } = await graphOf(3);
      const [a, b, c] = events as [Event, Event, Event];

      const rated = await request(app)
        .post('/api/causal/suggestions/feedback')
        .set('X-Graph-Id', graphId)
        .send({ causeEventId: a.id, effectEventId: c.id, rating: 'helpful', comment: '  close  ' })
        .expect(201);
      expect(rated.body.data).toMatchObject({ rejected: false, rating: 'helpful', comment: 'close' });

      const rejected = await request(app)
        .post('/api/causal/suggestions/feedback')
        .set('X-Graph-Id', graphId)
        .send({ causeEventId: a.id, effectEventId: b.id, rejected: true, comment: 'Unrelated' })
        .expect(201);
      expect(rejected.body.data).toMatchObject({
        causeEventId: a.id,
        effectEventId: b.id,
        rejected: true,
        comment: 'Unrelated',
      });

      const res = await suggestionsOf(graphId, {}).expect(200);
      expect(pairs(res.body.data).sort()).toEqual([`${a.id}>${c.id}`, `${b.id}>${c.id}`].sort());

      // Another graph's suggestions are untouched by this one's feedback.
      const other = await graphOf(2);
      const otherRes = await suggestionsOf(other.graphId, {}).expect(200);
      expect(otherRes.body.data).toHaveLength(1);

      // Kept on disk: a new repository reads it back.
      const reread = await new SuggestionFeedbackRepository({ dataDir: testDir }).rejectedPairs(graphId);
      expect(reread(a.id, b.id)).toBe(true);
      expect(reread(a.id, c.id)).toBe(false);
    });

    it('refuses feedback that says nothing, names no events, or events outside the graph', async () => {
      const { graphId, events } = await graphOf(2);
      const [a, b] = events as [Event, Event];
      const post = (body: Record<string, unknown>) =>
        request(app).post('/api/causal/suggestions/feedback').set('X-Graph-Id', graphId).send(body);
      await post({ causeEventId: a.id, effectEventId: b.id }).expect(400);
      await post({ causeEventId: a.id, effectEventId: b.id, rejected: 'yes' }).expect(400);
      await post({ causeEventId: a.id, effectEventId: b.id, rating: 'great' }).expect(400);
      await post({ causeEventId: a.id, effectEventId: b.id, rejected: true, comment: 'x'.repeat(2001) }).expect(400);
      await post({ effectEventId: b.id, rejected: true }).expect(400);
      await post({ causeEventId: a.id, effectEventId: 'elsewhere', rejected: true }).expect(404);
    });

    const feedbackOf = (graphId: string) => ({
      post: (body: Record<string, unknown>) =>
        request(app).post('/api/causal/suggestions/feedback').set('X-Graph-Id', graphId).send(body),
      list: (query: Record<string, string | number> = {}) =>
        request(app).get('/api/causal/suggestions/feedback').set('X-Graph-Id', graphId).query(query),
      remove: (query: Record<string, string>) =>
        request(app).delete('/api/causal/suggestions/feedback').set('X-Graph-Id', graphId).query(query),
    });
    const feedbackFile = (graphId: string) => path.join(testDir, SUGGESTION_FEEDBACK_DIRECTORY, `${graphId}.json`);

    it('leaves out a rejected pair either way round, as it does a linked one', async () => {
      const { graphId, events } = await graphOf(2);
      const [a, b] = events as [Event, Event];
      expect(pairs((await suggestionsOf(graphId, {}).expect(200)).body.data)).toEqual([`${a.id}>${b.id}`]);
      // Rejected the other way round from the way it was suggested.
      await feedbackOf(graphId).post({ causeEventId: b.id, effectEventId: a.id, rejected: true }).expect(201);
      expect((await suggestionsOf(graphId, {}).expect(200)).body.data).toEqual([]);
      expect((await suggestionsOf(graphId, { eventId: a.id }).expect(200)).body.data).toEqual([]);
    });

    it('lists the feedback, and forgets a pair on DELETE so it is suggested again', async () => {
      const { graphId, events } = await graphOf(3);
      const [a, b, c] = events as [Event, Event, Event];
      const feedback = feedbackOf(graphId);
      await feedback.post({ causeEventId: a.id, effectEventId: b.id, rejected: true }).expect(201);
      await feedback.post({ causeEventId: a.id, effectEventId: c.id, rating: 'helpful' }).expect(201);

      const listed = await feedback.list().expect(200);
      expect(listed.body.pagination).toMatchObject({ total: 2, hasMore: false });
      expect(listed.body.data.map((r: { effectEventId: string }) => r.effectEventId).sort()).toEqual(
        [b.id, c.id].sort()
      );
      expect((await feedback.list({ limit: 1 }).expect(200)).body.pagination).toMatchObject({
        total: 2,
        hasMore: true,
      });
      await feedback.list({ limit: 0 }).expect(400);

      // Either way round, like the rejection itself.
      const removed = await feedback.remove({ causeEventId: b.id, effectEventId: a.id }).expect(200);
      expect(removed.body.data).toEqual({ causeEventId: b.id, effectEventId: a.id, remaining: [] });
      expect(pairs((await suggestionsOf(graphId, {}).expect(200)).body.data)).toContain(`${a.id}>${b.id}`);
      expect((await feedback.list().expect(200)).body.data).toHaveLength(1);

      await feedback.remove({ causeEventId: a.id, effectEventId: b.id }).expect(404);
      await feedback.remove({ causeEventId: a.id }).expect(400);
    });

    it('is a 409 when the graph keeps as much feedback as it can', async () => {
      const { graphId, events } = await graphOf(2);
      const [a, b] = events as [Event, Event];
      vi.spyOn(container.suggestionFeedbackRepository, 'record').mockRejectedValueOnce(
        new SuggestionFeedbackFullError()
      );
      const res = await feedbackOf(graphId)
        .post({ causeEventId: a.id, effectEventId: b.id, rejected: true })
        .expect(409);
      expect(res.body.error.message).toMatch(/the most it keeps/);
    });

    it('reads a corrupt feedback file as none, and keeps it aside at the next write', async () => {
      const { graphId, events } = await graphOf(2);
      const [a, b] = events as [Event, Event];
      await fs.mkdir(path.dirname(feedbackFile(graphId)), { recursive: true });
      await fs.writeFile(feedbackFile(graphId), '{"version":1,"records":[{"cause');

      expect(pairs((await suggestionsOf(graphId, {}).expect(200)).body.data)).toEqual([`${a.id}>${b.id}`]);
      expect((await feedbackOf(graphId).list().expect(200)).body.data).toEqual([]);

      await feedbackOf(graphId).post({ causeEventId: a.id, effectEventId: b.id, rejected: true }).expect(201);
      expect((await suggestionsOf(graphId, {}).expect(200)).body.data).toEqual([]);
      const kept = (await fs.readdir(path.dirname(feedbackFile(graphId)))).filter((name) =>
        name.startsWith(`${graphId}.json.corrupt-`)
      );
      expect(kept).toHaveLength(1);
      expect(await fs.readFile(path.join(path.dirname(feedbackFile(graphId)), kept[0]!), 'utf-8')).toBe(
        '{"version":1,"records":[{"cause'
      );
    });

    it('bounds the scan of the whole graph, holds only the page, and says when it stopped', async () => {
      const { graphId, events } = await graphOf(4);
      const rank = vi.spyOn(container.inferenceService, 'rankCausalLinks');

      const whole = await suggestionsOf(graphId, { limit: 2, offset: 1 }).expect(200);
      expect(whole.body.truncated).toBe(false);
      expect(rank).toHaveBeenLastCalledWith(
        expect.any(Array),
        undefined,
        expect.objectContaining({ maxPairs: SUGGESTION_PAIR_BUDGET, limit: 3 })
      );

      // One event's pairs are as many as the events at most: no budget.
      await suggestionsOf(graphId, { eventId: events[0]!.id }).expect(200);
      expect(rank.mock.lastCall?.[2]).not.toHaveProperty('maxPairs');

      rank.mockReturnValueOnce({ suggestions: [], total: 0, truncated: true, pairsEvaluated: SUGGESTION_PAIR_BUDGET });
      expect((await suggestionsOf(graphId, {}).expect(200)).body.truncated).toBe(true);
    });

    it('takes its feedback to a branch and a full copy, and removes it with the graph', async () => {
      const { graphId, events } = await graphOf(2);
      const [a, b] = events as [Event, Event];
      await feedbackOf(graphId).post({ causeEventId: a.id, effectEventId: b.id, rejected: true }).expect(201);

      const branch = await container.graphService.branchGraph(graphId, { name: 'Branch' });
      expect((await container.suggestionFeedbackRepository.rejectedPairs(branch.id))(a.id, b.id)).toBe(true);

      // The copy of the nodes needs Neo4j; what is under test is what follows it.
      vi.spyOn(container.graphCopyService, 'copyFullGraph').mockResolvedValue({
        sourceGraphId: graphId,
        targetGraphId: 'copy',
        copiedNodes: 0,
        copiedRelationships: 0,
        duration: 1,
        success: true,
        errors: [],
      });
      await container.jobRepository.initialize();
      const target = await container.graphService.createGraph({ name: 'Copy' }, { copying: true });
      await startCopyJob(container, { sourceGraphId: graphId, sourceName: 'Suggestions', target, copyType: 'full' });
      await Promise.all(runningCopies());
      expect((await container.suggestionFeedbackRepository.rejectedPairs(target.id))(a.id, b.id)).toBe(true);

      expect(await container.graphRepository.hardDelete(graphId)).toBe(true);
      await expect(fs.access(feedbackFile(graphId))).rejects.toThrow();
      // The branch's copy is its own.
      expect((await container.suggestionFeedbackRepository.rejectedPairs(branch.id))(a.id, b.id)).toBe(true);
    });

    it('takes back only the rejection on DELETE, keeping the rating; what=all forgets the pair', async () => {
      const { graphId, events } = await graphOf(2);
      const [a, b] = events as [Event, Event];
      const feedback = feedbackOf(graphId);
      await feedback
        .post({ causeEventId: a.id, effectEventId: b.id, rating: 'needs_improvement', comment: 'Close' })
        .expect(201);
      await feedback.post({ causeEventId: a.id, effectEventId: b.id, rejected: true }).expect(201);
      expect((await suggestionsOf(graphId, {}).expect(200)).body.data).toEqual([]);

      const undone = await feedback.remove({ causeEventId: a.id, effectEventId: b.id }).expect(200);
      expect(undone.body.data.remaining).toEqual([
        expect.objectContaining({ rejected: false, rating: 'needs_improvement', comment: 'Close' }),
      ]);
      expect(pairs((await suggestionsOf(graphId, {}).expect(200)).body.data)).toEqual([`${a.id}>${b.id}`]);
      // Nothing rejected now; the rating is still kept.
      await feedback.remove({ causeEventId: a.id, effectEventId: b.id }).expect(404);
      await feedback.remove({ causeEventId: a.id, effectEventId: b.id, what: 'everything' }).expect(400);

      const forgotten = await feedback.remove({ causeEventId: b.id, effectEventId: a.id, what: 'all' }).expect(200);
      expect(forgotten.body.data.remaining).toEqual([]);
      expect((await feedback.list().expect(200)).body.data).toEqual([]);
    });

    it('refuses a page deeper than it holds, saying how to narrow it', async () => {
      const { graphId } = await graphOf(3);
      await suggestionsOf(graphId, { offset: 900, limit: 100 }).expect(200);
      const deep = await suggestionsOf(graphId, { offset: 901, limit: 100 }).expect(400);
      expect(deep.body.error.message).toMatch(/offset \+ limit must be at most 1000/);
      await suggestionsOf(graphId, { minConfidence: 0, offset: 1_000_000, limit: 1 }).expect(400);
    });

    it('makes a branch and a full copy even when their feedback cannot be copied', async () => {
      const { graphId } = await graphOf(2);
      // A feedback "file" that cannot be read.
      await fs.mkdir(feedbackFile(graphId), { recursive: true });

      const branch = await container.graphService.branchGraph(graphId, { name: 'Branch' });
      expect(await container.graphRepository.findById(branch.id)).not.toBeNull();

      vi.spyOn(container.graphCopyService, 'copyFullGraph').mockResolvedValue({
        sourceGraphId: graphId,
        targetGraphId: 'copy',
        copiedNodes: 0,
        copiedRelationships: 0,
        duration: 1,
        success: true,
        errors: [],
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      // An earlier test's container stopped the copies; this one runs them.
      resumeCopies();
      await container.jobRepository.initialize();
      const target = await container.graphService.createGraph({ name: 'Copy' }, { copying: true });
      await startCopyJob(container, { sourceGraphId: graphId, sourceName: 'Suggestions', target, copyType: 'full' });
      await Promise.all(runningCopies());
      expect((await findCopyJob(container, target.id))?.status).toBe('completed');
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/without the suggestion feedback/), expect.anything());
    });
  });
});
