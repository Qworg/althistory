/**
 * The entity routes where keys are OPTIONAL (`API_AUTH_REQUIRED=false`, the
 * local-execution default): a request with no key is anonymous, but a request
 * that presents a key is held to it (#71).
 *
 * The guard used to mount nothing at all in this mode, so a presented key was
 * never looked at: a read-only key could write, a key limited to one graph
 * could read every other, and a revoked or made-up key worked like no key.
 *
 * The companion of `entity-auth.test.ts`, which runs with the switch ON. They
 * are separate files because the mount decision is taken once per process
 * (`api/entityAuth.ts`); see that file for why the imports are dynamic.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import express from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadConfig } from '@/utils/config';
import { initializeDatabaseManager } from '@/utils/database';
import { initializeContainer, cleanupContainer } from '@/container';
import type { Container } from '@/container';
import {
  asRequestHandler,
  authenticate,
  errorHandler,
  injectContainer,
  refuseUntrustedKeylessWrites,
} from '@/api/middleware';

const ADMIN_KEY = 'ak_entity_auth_optional_admin_key';

const EVENT = {
  description: 'An event',
  actor: 'actor',
  target: 'target',
  timestamp: '2020-01-01T00:00:00.000Z',
};

let container: Container;
let app: express.Express;
let testDataDir: string;
let graphA: string;
let graphB: string;

async function createGraph(name: string): Promise<string> {
  const response = await request(app).post('/api/graphs').set('X-API-Key', ADMIN_KEY).send({ name }).expect(201);
  return response.body.data.id as string;
}

describe('the entity routes with API_AUTH_REQUIRED=false', () => {
  beforeAll(async () => {
    testDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'entity-auth-optional-'));
    process.env.API_AUTH_REQUIRED = 'false';
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = testDataDir;
    process.env.LOCAL_GRAPH_FILE = 'entity-auth-optional-graph.json';
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    process.env.LOCAL_MAX_MEMORY_MB = '64';
    process.env.ADMIN_API_KEY = ADMIN_KEY;

    const routesModule = await import('@/api/routes');

    const config = loadConfig();
    expect(config.apiAuth.required).toBe(false);

    const dbManager = initializeDatabaseManager(config.database);
    container = initializeContainer(dbManager, config);
    await container.initialize();

    app = express();
    app.use(express.json());
    app.use(injectContainer);
    // As the application mounts it: globally, and again by the entity guard.
    app.use(asRequestHandler(authenticate));
    app.use(refuseUntrustedKeylessWrites);
    app.use('/api', routesModule.apiRouter);
    app.use(errorHandler);

    graphA = await createGraph('Optional auth: A');
    graphB = await createGraph('Optional auth: B');
  });

  afterAll(async () => {
    await cleanupContainer();
    await fs.rm(testDataDir, { recursive: true, force: true });
    delete process.env.ADMIN_API_KEY;
    delete process.env.API_AUTH_REQUIRED;
  });

  it('still serves a request with no key, reads and writes', async () => {
    await request(app).get('/api/events').set('X-Graph-Id', graphA).expect(200);
    await request(app).post('/api/events').set('X-Graph-Id', graphA).send(EVENT).expect(201);
  });

  it('documents the entity operations as needing no key', async () => {
    const response = await request(app).get('/api/openapi.json').expect(200);
    const operation = response.body.paths['/api/events'].get as { security?: unknown[] };
    expect(operation.security ?? []).toEqual([]);
  });

  it('refuses a made-up key, rather than treating it as no key', async () => {
    const refused = await request(app)
      .get('/api/events')
      .set('X-Graph-Id', graphA)
      .set('X-API-Key', 'ak_bogus')
      .expect(401);
    expect(refused.body.error.message).toMatch(/invalid or expired/i);

    await request(app)
      .get('/api/events')
      .set('X-Graph-Id', graphA)
      .set('Authorization', 'Bearer ak_bogus_bearer_key')
      .expect(401);
  });

  it('treats an Authorization header of another scheme as no key', async () => {
    // An authenticating proxy may forward `Basic ...`; that is not an API key.
    await request(app)
      .get('/api/events')
      .set('X-Graph-Id', graphA)
      .set('Authorization', 'Basic dXNlcjpwYXNz')
      .expect(200);
  });

  it.each([
    ['bearer', (key: string) => `bearer ${key}`],
    ['BEARER', (key: string) => `BEARER ${key}`],
    ['apikey', (key: string) => `apikey ${key}`],
    ['Token', (key: string) => `Token ${key}`],
    ['Bearer<TAB>', (key: string) => `Bearer\t${key}`],
  ])('holds a key sent as Authorization: %s to it, rather than reading it as no key (#71)', async (_label, header) => {
    const scoped = await container.authService.createApiKey({
      name: `optional-scheme-${_label}`,
      permissions: ['read:events'],
      allowedGraphs: [graphA],
    });

    await request(app)
      .get('/api/events')
      .set('X-Graph-Id', graphA)
      .set('Authorization', header(scoped.key))
      .expect(200);
    await request(app)
      .post('/api/events')
      .set('X-Graph-Id', graphA)
      .set('Authorization', header(scoped.key))
      .send(EVENT)
      .expect(403);
    await request(app)
      .get('/api/events')
      .set('X-Graph-Id', graphB)
      .set('Authorization', header(scoped.key))
      .expect(403);
    await request(app)
      .get('/api/events')
      .set('X-Graph-Id', graphA)
      .set('Authorization', header('ak_bogus_scheme_key'))
      .expect(401);
  });

  describe('a keyless request a page on another origin may have made (#70)', () => {
    async function eventCount(): Promise<number> {
      const response = await request(app)
        .get('/api/events')
        .set('X-Graph-Id', graphA)
        .query({ limit: 1000 })
        .expect(200);
      return (response.body.data as unknown[]).length;
    }

    it('refuses a bodiless no-cors POST to simulate from another site, and writes nothing', async () => {
      const before = await eventCount();
      const response = await request(app)
        .post('/api/inference/simulate')
        .set('X-Graph-Id', graphA)
        .set('Origin', 'https://evil.example')
        .set('Sec-Fetch-Site', 'cross-site')
        .set('Sec-Fetch-Mode', 'no-cors')
        .expect(403);
      expect(response.body.error.code).toBe('UNTRUSTED_ORIGIN');
      expect(response.body.error.message).toMatch(/valid API key/);
      expect(await eventCount()).toBe(before);
    });

    it('refuses one from another port on the same host (same-site), read or write', async () => {
      await request(app).get('/api/events').set('X-Graph-Id', graphA).set('Sec-Fetch-Site', 'same-site').expect(403);
      await request(app)
        .post('/api/events')
        .set('X-Graph-Id', graphA)
        .set('Sec-Fetch-Site', 'same-site')
        .set('Origin', 'http://localhost:8080')
        .send(EVENT)
        .expect(403);
    });

    it('refuses a write from a foreign Origin when the browser sends no Fetch Metadata (a plain-http LAN address)', async () => {
      await request(app)
        .post('/api/events')
        .set('X-Graph-Id', graphA)
        .set('Origin', 'http://evil.example')
        .send(EVENT)
        .expect(403);
    });

    it('serves the app itself: same-origin, and through the Vite proxy', async () => {
      await request(app)
        .post('/api/events')
        .set('X-Graph-Id', graphA)
        .set('Sec-Fetch-Site', 'same-origin')
        .send(EVENT)
        .expect(201);
      // What start-local --tailscale looks like here: Host rewritten by the
      // proxy, the page's own host forwarded.
      await request(app)
        .post('/api/events')
        .set('X-Graph-Id', graphA)
        .set('Host', 'localhost:3000')
        .set('Origin', 'http://100.64.0.1:5173')
        .set('X-Forwarded-Host', '100.64.0.1:5173')
        .send(EVENT)
        .expect(201);
    });

    it('serves the same request with a key: the key answers for it', async () => {
      await request(app)
        .post('/api/events')
        .set('X-Graph-Id', graphA)
        .set('X-API-Key', ADMIN_KEY)
        .set('Origin', 'https://agent.example')
        .set('Sec-Fetch-Site', 'cross-site')
        .send(EVENT)
        .expect(201);
    });

    it('is not let through by an Authorization header the browser or a proxy attached, nor a key that failed', async () => {
      for (const authorization of [
        'NTLM TlRMTVNTUAABAAAA',
        'Negotiate YIIBhgYGKwYBBQUC',
        'Basic',
        'Bearer ak_not_a_real_key_x',
      ]) {
        await request(app)
          .post('/api/feedback')
          .set('Origin', 'https://evil.example')
          .set('Sec-Fetch-Site', 'cross-site')
          .set('Authorization', authorization)
          .expect(403);
      }
    });

    it('refuses a keyless cross-site write outside the entity routes too', async () => {
      const response = await request(app)
        .post('/api/feedback')
        .set('Origin', 'https://evil.example')
        .set('Sec-Fetch-Site', 'cross-site')
        .expect(403);
      expect(response.body.error.code).toBe('UNTRUSTED_ORIGIN');
    });
  });

  it('refuses a revoked key', async () => {
    const minted = await container.authService.createApiKey({
      name: 'optional-revoked',
      permissions: ['read:events'],
    });
    await request(app).get('/api/events').set('X-Graph-Id', graphA).set('X-API-Key', minted.key).expect(200);

    await request(app).post(`/api/keys/${minted.id}/revoke`).set('X-API-Key', ADMIN_KEY).expect(200);

    await request(app).get('/api/events').set('X-Graph-Id', graphA).set('X-API-Key', minted.key).expect(401);
  });

  it('holds a read-only key to reading', async () => {
    const readOnly = await container.authService.createApiKey({
      name: 'optional-read-only',
      permissions: ['read:events', 'read:arcs', 'read:relationships', 'read:graphs'],
    });

    await request(app).get('/api/events').set('X-Graph-Id', graphA).set('X-API-Key', readOnly.key).expect(200);

    const refused = await request(app)
      .post('/api/events')
      .set('X-Graph-Id', graphA)
      .set('X-API-Key', readOnly.key)
      .send(EVENT)
      .expect(403);
    expect(refused.body.error.message).toContain('write:events');
  });

  it('holds a write-only key to writing', async () => {
    const writeOnly = await container.authService.createApiKey({
      name: 'optional-write-only',
      permissions: ['write:events'],
    });

    await request(app)
      .post('/api/events')
      .set('X-Graph-Id', graphA)
      .set('X-API-Key', writeOnly.key)
      .send(EVENT)
      .expect(201);

    const refused = await request(app)
      .get('/api/events')
      .set('X-Graph-Id', graphA)
      .set('X-API-Key', writeOnly.key)
      .expect(403);
    expect(refused.body.error.message).toContain('read:events');
  });

  it('holds a key to its graphs', async () => {
    const scoped = await container.authService.createApiKey({
      name: 'optional-graph-scoped',
      permissions: ['read:events'],
      allowedGraphs: [graphA],
    });

    await request(app).get('/api/events').set('X-Graph-Id', graphA).set('X-API-Key', scoped.key).expect(200);

    const refused = await request(app)
      .get('/api/events')
      .set('X-Graph-Id', graphB)
      .set('X-API-Key', scoped.key)
      .expect(403);
    expect(refused.body.error.message).toMatch(/graph/i);

    // The same graph with no key at all is anonymous access, which this mode allows.
    await request(app).get('/api/events').set('X-Graph-Id', graphB).expect(200);
  });

  it('holds a route that reads two kinds of entity to both permissions', async () => {
    const eventsOnly = await container.authService.createApiKey({
      name: 'optional-events-only',
      permissions: ['read:events'],
    });

    await request(app)
      .get('/api/temporal/timeline')
      .query({ startTime: '2000-01-01T00:00:00.000Z', endTime: '2030-01-01T00:00:00.000Z' })
      .set('X-Graph-Id', graphA)
      .set('X-API-Key', eventsOnly.key)
      .expect(403);
  });

  it('charges a keyed request to the key rate limit', async () => {
    const minted = await container.authService.createApiKey({
      name: 'optional-rate-limited',
      permissions: ['read:events'],
      rateLimit: { requestsPerMinute: 1 },
    });

    const first = await request(app)
      .get('/api/events')
      .set('X-Graph-Id', graphA)
      .set('X-API-Key', minted.key)
      .expect(200);
    expect(first.headers['x-ratelimit-limit']).toBeDefined();

    await request(app).get('/api/events').set('X-Graph-Id', graphA).set('X-API-Key', minted.key).expect(429);
  });

  it('lets an admin key do anything a route allows', async () => {
    await request(app)
      .post('/api/events')
      .set('X-Graph-Id', graphB)
      .set('X-API-Key', ADMIN_KEY)
      .send(EVENT)
      .expect(201);
  });

  // Last, because it uses up this client's allowance of failed attempts.
  it('turns away a client that keeps sending forged keys, but not one with a key it knows (#72)', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 25; i++) {
      const response = await request(app)
        .get('/api/events')
        .set('X-Graph-Id', graphA)
        .set('X-API-Key', `ak_forged_${i}_${'x'.repeat(32)}`);
      statuses.push(response.status);
      if (response.status === 429) {
        expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
      }
    }
    // 20 failures a minute are allowed (earlier tests here spent a few), then
    // every attempt is turned away before its key is checked.
    const firstThrottled = statuses.indexOf(429);
    expect(firstThrottled).toBeGreaterThan(0);
    expect(firstThrottled).toBeLessThanOrEqual(20);
    expect(statuses.slice(0, firstThrottled).every((status) => status === 401)).toBe(true);
    expect(statuses.slice(firstThrottled).every((status) => status === 429)).toBe(true);

    // The admin key was verified earlier, so it is recognised without bcrypt.
    await request(app).get('/api/events').set('X-Graph-Id', graphA).set('X-API-Key', ADMIN_KEY).expect(200);
    // And a request with no key is not an attempt at all.
    await request(app).get('/api/events').set('X-Graph-Id', graphA).expect(200);
  });
});
