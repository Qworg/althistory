/**
 * `GET /health` on a freshly started local server (#84).
 *
 * Readiness used to require every lazily created container singleton, and the
 * routes never create the global repositories (they use graph-scoped ones), so
 * a local server answered 503 for ever however it was used. It now reports on
 * what the routes need: the store, the data directory and the API key store.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type express from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Application } from '@/index';
import { cleanupContainer } from '@/container';

function expressApp(application: Application): express.Application {
  return (application as unknown as { app: express.Application }).app;
}

describe('GET /health readiness in local mode', () => {
  let app: Application;
  let testDataDir: string;
  const saved: Record<string, string | undefined> = {};
  const env = {
    LOCAL_EXECUTION_ENABLED: 'true',
    LOCAL_GRAPH_FILE: 'health-graph.json',
    LOCAL_BACKUP_ENABLED: 'false',
    LOCAL_MAX_MEMORY_MB: '64',
  };

  beforeAll(async () => {
    testDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'health-readiness-'));
    for (const [name, value] of Object.entries({ ...env, LOCAL_DATA_DIR: testDataDir })) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
    app = new Application();
    await app.initialize();
  });

  afterAll(async () => {
    await fs.chmod(testDataDir, 0o700).catch(() => undefined);
    await cleanupContainer();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fs.rm(testDataDir, { recursive: true, force: true });
  });

  it('answers 200 at once, before any singleton is resolved', async () => {
    const response = await request(expressApp(app)).get('/health').expect(200);
    expect(response.body.status).toBe('healthy');
    expect(response.body.checks).toEqual({
      database: true,
      cache: true,
      dataDirectory: true,
      apiKeys: true,
      graphIndex: true,
    });
    // The lazily created global repositories are still not there; they no longer decide readiness.
    expect(response.body.services.eventRepository).toBe(false);
  });

  // A server that lists no graphs while they are on disk is not healthy (#161).
  it('answers 503 when the graph index is damaged', async () => {
    const index = path.join(testDataDir, 'graphs', 'index.json');
    const whole = await fs.readFile(index, 'utf8');
    await fs.writeFile(index, '{"graphs": ["');
    try {
      const response = await request(expressApp(app)).get('/health').expect(503);
      expect(response.body.checks.graphIndex).toBe(false);
    } finally {
      await fs.writeFile(index, whole);
    }
    await request(expressApp(app)).get('/health').expect(200);
  });

  // Root ignores file permissions, so the check cannot be seen failing there.
  it.skipIf(process.getuid?.() === 0)('answers 503 when the data directory cannot be written', async () => {
    await fs.chmod(testDataDir, 0o500);
    try {
      const response = await request(expressApp(app)).get('/health').expect(503);
      expect(response.body.status).toBe('unhealthy');
      expect(response.body.checks.dataDirectory).toBe(false);
    } finally {
      await fs.chmod(testDataDir, 0o700);
    }
  });

  // The key store is loaded once at start-up; the check probes it each time.
  it.skipIf(process.getuid?.() === 0)('answers 503 when the key store becomes unusable after start-up', async () => {
    await request(expressApp(app)).get('/health').expect(200);
    const keysDir = path.join(testDataDir, 'keys');
    await fs.chmod(keysDir, 0o500);
    try {
      const response = await request(expressApp(app)).get('/health').expect(503);
      expect(response.body.checks.apiKeys).toBe(false);
      expect(response.body.checks.dataDirectory).toBe(true);
    } finally {
      await fs.chmod(keysDir, 0o700);
    }
    await request(expressApp(app)).get('/health').expect(200);
  });
});
