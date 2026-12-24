/**
 * API keys and job webhooks through the real routes, repositories and files
 * (#178): what an expiry may be, that a revoked key stays revoked, what a list
 * shows, and that a webhook is signed and its outcome told, with no secret in
 * any answer but the one that hands it over, nor in the log.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { createHmac } from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import express from 'express';
import request from 'supertest';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { errorHandler, injectContainer } from '@/api/middleware';
import { apiRouter } from '@/api/routes';
import { JobRepository } from '@/repositories/JobRepository';
import { JobService } from '@/services/JobService';
import type { Permission } from '@/models/ApiKey';

const HOOK = 'https://93.184.216.34/hook?token=in-the-url';

describe('API keys and webhooks, end to end (#178)', () => {
  let container: Container;
  let app: express.Application;
  let dir: string;
  let admin: { id: string; key: string };
  let graphId: string;

  const make = (permissions: Permission[], more: Record<string, unknown> = {}) =>
    request(app)
      .post('/api/keys')
      .set('X-API-Key', admin.key)
      .send({ name: 'k', permissions, ...more });
  const put = (id: string, body: Record<string, unknown>) =>
    request(app).put(`/api/keys/${id}`).set('X-API-Key', admin.key).send(body);

  beforeAll(async () => {
    dir = path.join(os.tmpdir(), `key-lifecycle-${process.pid}-${Date.now()}`);
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = dir;
    process.env.LOCAL_GRAPH_FILE = 'key-lifecycle.json';
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    process.env.LOCAL_MAX_MEMORY_MB = '64';
    await fs.mkdir(dir, { recursive: true });
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    app = express();
    app.use(express.json());
    app.use(injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);
    container.jobService.start();
    admin = await container.authService.createApiKey({
      name: 'admin',
      permissions: ['admin'],
      rateLimit: { requestsPerMinute: 10_000, requestsPerHour: 10_000 },
    });
    graphId = (await container.graphService.createGraph({ name: 'Keys' })).id;
  });

  afterEach(() => vi.unstubAllGlobals());

  afterAll(async () => {
    await cleanupContainer();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  describe('an expiry', () => {
    const refused: Array<[unknown, RegExp]> = [
      ['2999-02-31T00:00:00Z', /real day/],
      ['next friday', /ISO 8601/],
      ['January 1, 2999', /ISO 8601/],
      ['2999-01-01T00:00:00', /time zone/],
      ['2999', /real day/],
      ['2020-01-01T00:00:00Z', /in the future/],
      ['+290000-01-01T00:00:00Z', /too far/],
      ['', /ISO 8601/],
      [4102444800000, /ISO 8601/],
    ];
    it.each(refused)('%s is refused on create and on update', async (expiresAt, message) => {
      const created = await make(['read:events'], { expiresAt }).expect(400);
      expect(created.body.error.message).toMatch(message);
      const key = (await make(['read:events']).expect(201)).body;
      expect((await put(key.id, { expiresAt }).expect(400)).body.error.message).toMatch(message);
      expect((await container.authService.getApiKey(key.id))?.expiresAt).toBeUndefined();
    });

    it.each([
      ['2999-06-01T14:00:00+02:00', '2999-06-01T12:00:00.000Z'],
      ['2999-06-01T12:00:00Z', '2999-06-01T12:00:00.000Z'],
      ['2999-06-01', '2999-06-01T00:00:00.000Z'],
    ])('%s is kept as %s', async (sent, kept) => {
      expect((await make(['read:events'], { expiresAt: sent }).expect(201)).body.expiresAt).toBe(kept);
      const key = (await make(['read:events']).expect(201)).body;
      expect((await put(key.id, { expiresAt: sent }).expect(200)).body.expiresAt).toBe(kept);
      expect((await put(key.id, { expiresAt: null }).expect(200)).body.expiresAt).toBeUndefined();
    });
  });

  it('refuses a field a key does not have on create too', async () => {
    const answer = await make(['read:events'], { expireAt: '2999-01-01T00:00:00Z' }).expect(400);
    expect(answer.body.error.message).toContain('expireAt');
  });

  it('keeps a revoked key revoked', async () => {
    const key = (await make(['read:graphs']).expect(201)).body;
    await request(app).get('/api/keys/me').set('X-API-Key', key.key).expect(200);
    await put(key.id, { isActive: false }).expect(200);
    const again = await put(key.id, { isActive: true }).expect(409);
    expect(again.body.error.code).toBe('KEY_REVOKED');
    await request(app).get('/api/keys/me').set('X-API-Key', key.key).expect(401);
    // The admin's own key: as POST /revoke refuses it.
    await put(admin.id, { isActive: false }).expect(400);
  });

  it('refuses a graph that does not exist, but keeps one deleted later', async () => {
    const missing = await make(['read:events'], { allowedGraphs: [graphId, 'graph_nope'] }).expect(400);
    expect(missing.body.error.message).toContain('graph_nope');
    expect(missing.body.error.message).not.toContain(graphId);

    const doomed = (await container.graphService.createGraph({ name: 'Doomed' })).id;
    const key = (await make(['read:events'], { allowedGraphs: [doomed] }).expect(201)).body;
    await container.graphService.deleteGraph(doomed);
    await put(key.id, { allowedGraphs: [doomed, graphId] }).expect(200);
    await put(key.id, { allowedGraphs: [doomed, 'graph_nope'] }).expect(400);
  });

  it('lists scope, limits and ownership, and leaves expired keys out of activeOnly', async () => {
    const scoped = (await make(['read:events'], { allowedGraphs: [graphId] }).expect(201)).body;
    const past = (await make(['read:events']).expect(201)).body;
    (await container.authService.getApiKey(past.id))!.expiresAt = '2020-01-01T00:00:00.000Z';

    const list = (query: string) =>
      request(app).get(`/api/keys?pageSize=100${query}`).set('X-API-Key', admin.key).expect(200);
    const all = (await list('')).body.keys as Array<Record<string, unknown>>;
    expect(all.find((key) => key.id === scoped.id)).toMatchObject({
      allowedGraphs: [graphId],
      rateLimit: { requestsPerMinute: expect.any(Number) },
      createdBy: admin.id,
      rateLimitExempt: false,
    });
    expect(all.map((key) => key.id)).toContain(past.id);
    const active = (await list('&activeOnly=true')).body.keys as Array<Record<string, unknown>>;
    expect(active.map((key) => key.id)).toContain(scoped.id);
    expect(active.map((key) => key.id)).not.toContain(past.id);
    expect(JSON.stringify(all)).not.toMatch(/keyHash|\$2[aby]\$/);
  });

  it('tells a key about itself only, and never its secret, its hash or who made it', async () => {
    const reader = (await make(['read:events'], { allowedGraphs: [graphId] }).expect(201)).body;
    const me = await request(app).get('/api/keys/me').set('X-API-Key', reader.key).expect(200);
    expect(me.body).toMatchObject({ id: reader.id, permissions: ['read:events'], allowedGraphs: [graphId] });
    expect(me.body).not.toHaveProperty('createdBy');
    expect(me.body).not.toHaveProperty('keyHash');
    expect(JSON.stringify(me.body)).not.toContain(reader.key);
    await request(app).get(`/api/keys/${reader.id}`).set('X-API-Key', reader.key).expect(403);
    await request(app).get('/api/keys').set('X-API-Key', reader.key).expect(403);
  });

  describe('a job webhook', () => {
    const start = (body: Record<string, unknown>) =>
      request(app)
        .post('/api/export/jobs')
        .set('X-API-Key', admin.key)
        .set('X-Graph-Id', graphId)
        .send({ scope: 'full', ...body });
    const status = (jobId: string) =>
      request(app).get(`/api/export/jobs/${jobId}`).set('X-API-Key', admin.key).expect(200);
    async function settled(jobId: string) {
      await vi.waitFor(
        async () => expect((await status(jobId)).body.data.webhookDeliveryStatus).toMatch(/delivered|failed|abandoned/),
        { timeout: 8000, interval: 50 }
      );
      return (await status(jobId)).body.data as Record<string, unknown>;
    }

    it('is signed with a secret told once, and its outcome is told with neither secret nor URL', async () => {
      const logged: string[] = [];
      for (const level of ['log', 'info', 'warn', 'error'] as const) {
        vi.spyOn(console, level).mockImplementation(
          (...args: unknown[]) => void logged.push(args.map(String).join(' '))
        );
      }
      const sent = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }));
      vi.stubGlobal('fetch', sent);

      const { jobId, webhookSecret } = (await start({ webhook: HOOK }).expect(202)).body.data;
      expect(webhookSecret).toMatch(/^whsec_[\w-]{43}$/);
      const job = await settled(jobId);
      expect(job.webhookDeliveryStatus).toBe('delivered');

      const init = sent.mock.calls[0]![1];
      const headers = init.headers as Record<string, string>;
      const expected = createHmac('sha256', webhookSecret)
        .update(`${headers['X-Althistory-Timestamp']}.${String(init.body)}`)
        .digest('hex');
      expect(headers['X-Althistory-Signature']).toBe(`v1=${expected}`);
      expect(Math.abs(Date.now() / 1000 - Number(headers['X-Althistory-Timestamp']))).toBeLessThan(30);

      const list = await request(app).get('/api/export/jobs').set('X-API-Key', admin.key).expect(200);
      expect(list.body.data.find((one: { id: string }) => one.id === jobId).webhookDeliveryStatus).toBe('delivered');
      const file = await fs.readFile(path.join(dir, 'jobs', `${jobId}.json`), 'utf8');
      for (const text of [JSON.stringify(job), JSON.stringify(list.body), String(init.body), file, logged.join('\n')]) {
        expect(text).not.toContain(webhookSecret);
      }
      expect(JSON.stringify([job, list.body])).not.toContain('in-the-url');
      vi.restoreAllMocks();
    });

    it("uses the caller's secret and does not repeat it; a refusal is told", async () => {
      const sent = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 410 }));
      vi.stubGlobal('fetch', sent);
      const mine = 'my-own-shared-secret';
      const answer = await start({ webhook: HOOK, webhookSecret: mine }).expect(202);
      expect(JSON.stringify(answer.body)).not.toContain(mine);
      const job = await settled(answer.body.data.jobId);
      expect(job).toMatchObject({ status: 'completed', webhookDeliveryStatus: 'failed' });
      expect(job.webhookDeliveryError).toContain('HTTP 410');
      const init = sent.mock.calls[0]![1];
      const headers = init.headers as Record<string, string>;
      expect(headers['X-Althistory-Signature']).toBe(
        `v1=${createHmac('sha256', mine)
          .update(`${headers['X-Althistory-Timestamp']}.${String(init.body)}`)
          .digest('hex')}`
      );
    });

    it.each([
      ['a short one', { webhook: HOOK, webhookSecret: 'short-one' }],
      ['one with spaces', { webhook: HOOK, webhookSecret: 'has spaces in the middle' }],
      ['a number', { webhook: HOOK, webhookSecret: 1234567890123456 }],
      ['one without a webhook', { webhookSecret: 'long-enough-secret-1' }],
    ])('refuses %s without repeating it', async (_label, body) => {
      const answer = await start(body).expect(400);
      expect(answer.body.error.message).toContain('webhookSecret');
      expect(JSON.stringify(answer.body)).not.toContain(String(body.webhookSecret));
    });

    it('has no outcome for a job without one', async () => {
      const { jobId } = (await start({}).expect(202)).body.data;
      expect((await status(jobId)).body.data).not.toHaveProperty('webhookDeliveryStatus');
    });
  });

  it('keeps the secret in a private file for the restart, and settles what a stopped server left', async () => {
    const own = path.join(dir, 'restart');
    const first = new JobRepository({ dataDir: own });
    await first.initialize();
    const parameters = { type: 'export' as const, graphId, scope: 'full' as const, includeProvenance: false };
    const waiting = await first.create({
      type: 'export',
      parameters,
      webhookUrl: HOOK,
      webhookSecret: 'kept-for-later-1',
    });
    const ended = await first.create({
      type: 'export',
      parameters,
      webhookUrl: HOOK,
      webhookSecret: 'kept-for-later-2',
    });
    ended.start();
    ended.complete({});
    await first.update(ended);
    first.stop();
    const file = path.join(own, 'jobs', `${waiting.id}.json`);
    if (process.platform !== 'win32') expect((await fs.stat(file)).mode & 0o077).toBe(0);

    const service = new JobService({ dataDir: own });
    await service.initialize();
    const left = await service.getJob(ended.id);
    expect(left).toMatchObject({ webhookDeliveryStatus: 'abandoned', webhookSecret: undefined });
    expect(await service.getJob(waiting.id)).toMatchObject({ status: 'pending', webhookSecret: 'kept-for-later-1' });
    expect(JSON.stringify(await service.getJob(waiting.id))).not.toContain('kept-for-later-1');
    service.stop();
  });
});
