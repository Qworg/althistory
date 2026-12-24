/**
 * A new date for an event must not put a cause after its effect (#59).
 *
 * `POST /api/causal/link` refuses such a link, but every path that changes an
 * event's date wrote one with no check, and the graph's own export then
 * failed to import with `CAUSAL_PARADOX`. The PUT route and the batch
 * `update_event` now ask `CausalService.assertRetimingKeepsCausalOrder` first
 * (the CLI's direct engine is covered in `cli/crud.test.ts`).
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
import { ImportService } from '@/services/ImportService';

describe('re-dating an event keeps its causal links in order (#59)', () => {
  let app: Express;
  let container: Container;
  let testDataDir: string;
  let key: string;

  beforeAll(async () => {
    testDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'event-retiming-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = testDataDir;
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    process.env.LOCAL_MAX_MEMORY_MB = '64';

    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    key = (
      await container.authService.createApiKey({
        name: 'Retiming',
        permissions: [
          'read:events',
          'write:events',
          'read:arcs',
          'write:arcs',
          'read:relationships',
          'write:relationships',
          'read:graphs',
          'write:graphs',
        ],
        // The suite makes more requests in a minute than the default allows.
        rateLimit: {
          requestsPerMinute: 10_000,
          requestsPerHour: 100_000,
          requestsPerDay: 1_000_000,
          batchSizeLimit: 1000,
        },
      })
    ).key;

    app = express();
    app.use(express.json());
    app.use(injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);
  });

  afterAll(async () => {
    await cleanupContainer();
    await fs.rm(testDataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  async function linkedPair(name: string): Promise<{ graphId: string; p1: string; p2: string }> {
    const graphId = (await container.graphService.createGraph({ name })).id;
    const event = async (description: string, timestamp: string) =>
      (
        await request(app)
          .post('/api/events')
          .set('X-API-Key', key)
          .set('X-Graph-Id', graphId)
          .send({ description, actor: 'A', target: 'B', timestamp })
          .expect(201)
      ).body.data.id as string;
    const p1 = await event('P1', '1600-01-01T00:00:00.000Z');
    const p2 = await event('P2', '1601-01-01T00:00:00.000Z');
    await request(app)
      .post('/api/causal/link')
      .set('X-API-Key', key)
      .set('X-Graph-Id', graphId)
      .send({
        causeEventId: p1,
        effectEventId: p2,
        relationship: { type: 'direct', strength: 0.8, confidence: 0.9, evidence: 'P1 led to P2' },
      })
      .expect(201);
    return { graphId, p1, p2 };
  }

  const put = (graphId: string, id: string, body: Record<string, unknown>) =>
    request(app).put(`/api/events/${id}`).set('X-API-Key', key).set('X-Graph-Id', graphId).send(body);

  it('refuses a PUT that moves a cause after its effect, or an effect before its cause', async () => {
    const { graphId, p1, p2 } = await linkedPair('PUT');
    const versionsBefore = (await container.graphRepository.getVersionHistory(graphId)).total;

    const late = await put(graphId, p1, { timestamp: '1700-01-01' }).expect(400);
    expect(late.body.error.message).toMatch(
      /^Causal paradox detected: cause event "[^"]+" at 1700-01-01T00:00:00\.000Z cannot occur after effect event/
    );
    expect(late.body.error.details).toMatchObject({ causeId: p1, effectId: p2 });
    await put(graphId, p2, { timestamp: '1599-06-01' }).expect(400);

    // Nothing was written: not to the live store, not as a version.
    const scoped = await container.graphScopedRepositories(graphId);
    expect((await scoped.eventRepository.findById(p1))!.timestamp.toISOString()).toBe('1600-01-01T00:00:00.000Z');
    expect((await scoped.eventRepository.findById(p2))!.timestamp.toISOString()).toBe('1601-01-01T00:00:00.000Z');
    expect((await container.graphRepository.getVersionHistory(graphId)).total).toBe(versionsBefore);

    // A date that keeps the order is accepted, as is the effect's own moment,
    // and a change that leaves the date alone is never checked.
    await put(graphId, p1, { timestamp: '1550-01-01' }).expect(200);
    await put(graphId, p1, { timestamp: '1601-01-01' }).expect(200);
    await put(graphId, p2, { description: 'P2, renamed' }).expect(200);
  });

  it('lets an event in a link that was already inverted move, and refuses only what the move inverts', async () => {
    const { graphId, p1, p2 } = await linkedPair('Inverted before');
    // A link back from P2 (1601) to P1 (1600): inverted, as an import or a
    // rollback could restore it.
    const { causalService } = await container.graphScopedRepositories(graphId);
    await causalService.restoreCausalLink({
      id: 'link_back',
      cause_event_id: p2,
      effect_event_id: p1,
      weight: 0.5,
      confidence: 0.5,
      evidence: 'restored',
      relationship_type: 'direct',
    });

    // Moving P1 earlier keeps P1 -> P2 in order; P2 -> P1 was inverted already.
    await put(graphId, p1, { timestamp: '1590-01-01' }).expect(200);
    // Moving P1 past P2 would invert P1 -> P2, which was in order.
    await put(graphId, p1, { timestamp: '1650-01-01' }).expect(400);
  });

  it('refuses the same date in a batch transaction, and the graph still exports and re-imports', async () => {
    const { graphId, p1 } = await linkedPair('Batch');

    const res = await request(app)
      .post('/api/batch/transaction')
      .set('X-API-Key', key)
      .set('X-Graph-Id', graphId)
      .send({
        graphId,
        atomic: true,
        operations: [{ type: 'update_event', data: { id: p1, timestamp: '1700-01-01T00:00:00.000Z' } }],
      });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(res.body)).toMatch(/Causal paradox detected/);

    const scoped = await container.graphScopedRepositories(graphId);
    expect((await scoped.eventRepository.findById(p1))!.timestamp.toISOString()).toBe('1600-01-01T00:00:00.000Z');

    // What the issue saw fail: the graph's own export, checked as an import.
    const exported = await container.exportService.exportGraph({ graphId, scope: 'full', includeProvenance: false });
    const validation = await new ImportService({ dataDir: testDataDir }).validateFormat(exported.export);
    expect(validation.errors).toEqual([]);
    expect(validation.valid).toBe(true);
  });

  it('judges each step of a batch against the graph as it runs: a cause and its effect that both move later go effect first (third review)', async () => {
    const { graphId, p1, p2 } = await linkedPair('Batch both');
    const transaction = (operations: unknown[]) =>
      request(app)
        .post('/api/batch/transaction')
        .set('X-API-Key', key)
        .set('X-Graph-Id', graphId)
        .send({ graphId, atomic: true, operations });
    const scoped = await container.graphScopedRepositories(graphId);
    const timeOf = async (id: string) => (await scoped.eventRepository.findById(id))!.timestamp.toISOString();

    // Cause first: the cause is past its effect after the first step, so that step is refused.
    const causeFirst = await transaction([
      { type: 'update_event', data: { id: p1, timestamp: '1700-01-01T00:00:00.000Z' } },
      { type: 'update_event', data: { id: p2, timestamp: '1701-01-01T00:00:00.000Z' } },
    ]);
    expect(causeFirst.status).toBe(400);
    expect(causeFirst.body.error.details.failedIndex).toBe(0);
    expect(JSON.stringify(causeFirst.body)).toMatch(/Causal paradox detected/);
    expect([await timeOf(p1), await timeOf(p2)]).toEqual(['1600-01-01T00:00:00.000Z', '1601-01-01T00:00:00.000Z']);

    // Effect first: every step keeps the order.
    await transaction([
      { type: 'update_event', data: { id: p2, timestamp: '1701-01-01T00:00:00.000Z' } },
      { type: 'update_event', data: { id: p1, timestamp: '1700-01-01T00:00:00.000Z' } },
    ]).expect(200);
    expect([await timeOf(p1), await timeOf(p2)]).toEqual(['1700-01-01T00:00:00.000Z', '1701-01-01T00:00:00.000Z']);

    // An event the batch deletes takes its links with it, so a step after the delete is free.
    await transaction([
      { type: 'delete_event', data: { id: p2 } },
      { type: 'update_event', data: { id: p1, timestamp: '1800-01-01T00:00:00.000Z' } },
    ]).expect(200);
    expect(await timeOf(p1)).toBe('1800-01-01T00:00:00.000Z');
  });

  it('leaves no inversion when a later step of an atomic batch fails (the rollback keeps updates) (third review)', async () => {
    const { graphId, p1, p2 } = await linkedPair('Batch atomic fails late');
    const scoped = await container.graphScopedRepositories(graphId);
    const timeOf = async (id: string) => (await scoped.eventRepository.findById(id))!.timestamp.toISOString();

    // The dates it would end with are in order, but the second step fails, and
    // the rollback undoes only what the batch created: the first step would stay.
    const res = await request(app)
      .post('/api/batch/transaction')
      .set('X-API-Key', key)
      .set('X-Graph-Id', graphId)
      .send({
        graphId,
        atomic: true,
        operations: [
          { type: 'update_event', data: { id: p1, timestamp: '1720-01-01T00:00:00.000Z' } },
          { type: 'update_event', data: { id: p2, timestamp: '1730-01-01T00:00:00.000Z', description: '' } },
        ],
      });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/Causal paradox detected/);
    expect([await timeOf(p1), await timeOf(p2)]).toEqual(['1600-01-01T00:00:00.000Z', '1601-01-01T00:00:00.000Z']);
  });
  /** Two events of a new graph, P1 (1600) and P2 (1601), not linked. */
  async function unlinkedPair(name: string): Promise<{ graphId: string; p1: string; p2: string }> {
    const graphId = (await container.graphService.createGraph({ name })).id;
    const event = async (description: string, timestamp: string) =>
      (
        await request(app)
          .post('/api/events')
          .set('X-API-Key', key)
          .set('X-Graph-Id', graphId)
          .send({ description, actor: 'A', target: 'B', timestamp })
          .expect(201)
      ).body.data.id as string;
    return {
      graphId,
      p1: await event('P1', '1600-01-01T00:00:00.000Z'),
      p2: await event('P2', '1601-01-01T00:00:00.000Z'),
    };
  }

  const linksOf = async (graphId: string) =>
    (await (await container.graphScopedRepositories(graphId)).causalService.getAllRelationships()).map(
      (link) => `${link.cause_event_id}>${link.effect_event_id}`
    );

  it('holds a link a batch makes to the order of the steps after it (second review)', async () => {
    const { graphId, p1, p2 } = await unlinkedPair('Batch new link');
    const scoped = await container.graphScopedRepositories(graphId);
    const timeOf = async (id: string) => (await scoped.eventRepository.findById(id))!.timestamp.toISOString();

    // In order when it is made; the next step moves its cause past its effect.
    const refused = await request(app)
      .post('/api/batch/transaction')
      .set('X-API-Key', key)
      .set('X-Graph-Id', graphId)
      .send({
        graphId,
        operations: [
          { type: 'create_relationship', data: { cause_event_id: p1, effect_event_id: p2, evidence: 'P1 led to P2' } },
          { type: 'update_event', data: { id: p1, timestamp: '1800-01-01T00:00:00.000Z' } },
        ],
      });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toMatch(/Causal paradox detected/);
    expect(await timeOf(p1)).toBe('1600-01-01T00:00:00.000Z');
    expect(await linksOf(graphId)).toEqual([]);
  });

  it('does not hold a batch to a link it deletes (second review)', async () => {
    const { graphId, p1, p2 } = await linkedPair('Batch drop link');
    const scoped = await container.graphScopedRepositories(graphId);

    await request(app)
      .post('/api/batch/transaction')
      .set('X-API-Key', key)
      .set('X-Graph-Id', graphId)
      .send({
        graphId,
        operations: [
          { type: 'delete_relationship', data: { cause_event_id: p1, effect_event_id: p2 } },
          { type: 'update_event', data: { id: p1, timestamp: '1800-01-01T00:00:00.000Z' } },
        ],
      })
      .expect(200);
    expect((await scoped.eventRepository.findById(p1))!.timestamp.toISOString()).toBe('1800-01-01T00:00:00.000Z');
    expect(await linksOf(graphId)).toEqual([]);
  });

  it('holds each step of a non-atomic batch to the order, so one cut short leaves no inversion (second review)', async () => {
    const { graphId, p1, p2 } = await linkedPair('Batch not atomic');
    const scoped = await container.graphScopedRepositories(graphId);
    const timeOf = async (id: string) => (await scoped.eventRepository.findById(id))!.timestamp.toISOString();

    // The end state holds, but the second step fails, so it never comes.
    const partial = await request(app)
      .post('/api/batch/transaction')
      .set('X-API-Key', key)
      .set('X-Graph-Id', graphId)
      .send({
        graphId,
        atomic: false,
        operations: [
          { type: 'update_event', data: { id: p1, timestamp: '1720-01-01T00:00:00.000Z' } },
          { type: 'update_event', data: { id: p2, timestamp: '1730-01-01T00:00:00.000Z', description: '' } },
        ],
      });
    expect(partial.status).toBe(207);
    expect(partial.body.results.map((step: { success: boolean }) => step.success)).toEqual([false, false]);
    expect(JSON.stringify(partial.body.results[0])).toMatch(/Causal paradox detected/);
    expect([await timeOf(p1), await timeOf(p2)]).toEqual(['1600-01-01T00:00:00.000Z', '1601-01-01T00:00:00.000Z']);

    // Steps that keep the order as they run still land one by one.
    await request(app)
      .post('/api/batch/transaction')
      .set('X-API-Key', key)
      .set('X-Graph-Id', graphId)
      .send({
        graphId,
        atomic: false,
        operations: [
          { type: 'update_event', data: { id: p2, timestamp: '1730-01-01T00:00:00.000Z' } },
          { type: 'update_event', data: { id: p1, timestamp: '1720-01-01T00:00:00.000Z' } },
        ],
      })
      .expect(200);
    expect([await timeOf(p1), await timeOf(p2)]).toEqual(['1720-01-01T00:00:00.000Z', '1730-01-01T00:00:00.000Z']);
  });

  /** Whether every stored link of a graph has its cause no later than its effect. */
  const linksInOrder = async (graphId: string): Promise<boolean> => {
    const scoped = await container.graphScopedRepositories(graphId);
    for (const link of await scoped.causalService.getAllRelationships()) {
      const cause = await scoped.eventRepository.findById(link.cause_event_id);
      const effect = await scoped.eventRepository.findById(link.effect_event_id);
      if (cause && effect && cause.timestamp.toISOString() > effect.timestamp.toISOString()) return false;
    }
    return true;
  };

  const transactionOn = (graphId: string, operations: unknown[], atomic = true) =>
    request(app)
      .post('/api/batch/transaction')
      .set('X-API-Key', key)
      .set('X-Graph-Id', graphId)
      .send({ graphId, atomic, operations });

  it('refuses a re-date after an event is deleted and made again with its id and a new link (third review, N4)', async () => {
    const { graphId, p1, p2 } = await unlinkedPair('Batch recreate');
    const res = await transactionOn(graphId, [
      { type: 'delete_event', data: { id: p2 } },
      {
        type: 'create_event',
        data: { id: p2, description: 'P2 again', actor: 'A', target: 'B', timestamp: '1720-01-01T00:00:00.000Z' },
      },
      { type: 'create_relationship', data: { cause_event_id: p1, effect_event_id: p2, evidence: 'P1 led to P2' } },
      { type: 'update_event', data: { id: p1, timestamp: '1800-01-01T00:00:00.000Z' } },
    ]);
    expect(res.status).toBe(400);
    expect(res.body.error.details.failedIndex).toBe(3);
    expect(JSON.stringify(res.body)).toMatch(/Causal paradox detected/);
    const scoped = await container.graphScopedRepositories(graphId);
    expect((await scoped.eventRepository.findById(p1))!.timestamp.toISOString()).toBe('1600-01-01T00:00:00.000Z');
    expect(await linksInOrder(graphId)).toBe(true);
  });

  it('refuses a re-date while a second link on the pair remains, after a batch makes one and deletes one (third review, N5)', async () => {
    const { graphId, p1, p2 } = await linkedPair('Batch two links made');
    const res = await transactionOn(graphId, [
      { type: 'create_relationship', data: { cause_event_id: p1, effect_event_id: p2, evidence: 'again' } },
      // Deletes the older of the two; the one just made remains.
      { type: 'delete_relationship', data: { cause_event_id: p1, effect_event_id: p2 } },
      { type: 'update_event', data: { id: p1, timestamp: '1800-01-01T00:00:00.000Z' } },
    ]);
    expect(res.status).toBe(400);
    expect(res.body.error.details.failedIndex).toBe(2);
    expect(JSON.stringify(res.body)).toMatch(/Causal paradox detected/);
    const scoped = await container.graphScopedRepositories(graphId);
    expect((await scoped.eventRepository.findById(p1))!.timestamp.toISOString()).toBe('1600-01-01T00:00:00.000Z');
    expect(await linksInOrder(graphId)).toBe(true);
  });

  for (const atomic of [true, false]) {
    it(`refuses a re-date while a pair that held two links keeps one (atomic: ${atomic}) (third review, N6)`, async () => {
      const { graphId, p1, p2 } = await linkedPair(`Batch two links held ${atomic}`);
      await request(app)
        .post('/api/causal/link')
        .set('X-API-Key', key)
        .set('X-Graph-Id', graphId)
        .send({
          causeEventId: p1,
          effectEventId: p2,
          relationship: { type: 'direct', strength: 0.5, confidence: 0.5, evidence: 'Again' },
        })
        .expect(201);
      expect(await linksOf(graphId)).toHaveLength(2);

      const res = await transactionOn(
        graphId,
        [
          { type: 'delete_relationship', data: { cause_event_id: p1, effect_event_id: p2 } },
          { type: 'update_event', data: { id: p1, timestamp: '1800-01-01T00:00:00.000Z' } },
        ],
        atomic
      );
      expect(res.status).toBe(atomic ? 400 : 207);
      expect(JSON.stringify(res.body)).toMatch(/Causal paradox detected/);
      const scoped = await container.graphScopedRepositories(graphId);
      expect((await scoped.eventRepository.findById(p1))!.timestamp.toISOString()).toBe('1600-01-01T00:00:00.000Z');
      // An atomic transaction that failed puts the link it deleted back.
      expect(await linksOf(graphId)).toEqual(Array(atomic ? 2 : 1).fill(`${p1}>${p2}`));
      expect(await linksInOrder(graphId)).toBe(true);
    });
  }
});
