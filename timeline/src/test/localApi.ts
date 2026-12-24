/**
 * The API on a local data directory of its own, for an integration test: an
 * app with the real routes, a key that may do everything, and the few calls
 * such a test makes over and over.
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import express, { type Express, type RequestHandler } from 'express';
import request, { type Test } from 'supertest';
import type { WorldCalendarSet } from '@althistory/calendar';
import { errorHandler, injectContainer } from '@/api/middleware';
import { type Container, cleanupContainer, initializeContainer } from '@/container';
import type { AlthistoryExport } from '@/services/ExportService';
import { type ImportResult, ImportService } from '@/services/ImportService';
import { initializeDatabaseManager, loadConfig } from '@/utils';

export type Body = Record<string, unknown>;

export interface LocalApi {
  readonly dir: string;
  readonly container: Container;
  readonly app: Express;
  readonly key: string;
  send(
    method: 'get' | 'post' | 'put' | 'delete',
    url: string,
    graphId: string | null,
    body?: unknown,
    app?: Express
  ): Test;
  newGraph(name?: string, calendar?: WorldCalendarSet): Promise<string>;
  /** The graph's export, as its JSON reads back. */
  exportOf(graphId: string): Promise<AlthistoryExport>;
  /** A document imported into a new graph, by the importer the route runs (which has a rate limit this has not). */
  importNew(document: AlthistoryExport): Promise<ImportResult>;
  /** Another app on the same container, with middleware of its own before the routes. */
  appWith(...before: RequestHandler[]): Promise<Express>;
  close(): Promise<void>;
}

export async function localApi(env: Record<string, string> = {}): Promise<LocalApi> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'althistory-api-'));
  Object.assign(process.env, {
    LOCAL_EXECUTION_ENABLED: 'true',
    LOCAL_DATA_DIR: dir,
    LOCAL_BACKUP_ENABLED: 'false',
    ...env,
  });
  const config = loadConfig();
  const container = initializeContainer(initializeDatabaseManager(config.database), config);
  await container.initialize();
  const { key } = await container.authService.createApiKey({
    name: 'Test',
    permissions: [
      'read:events',
      'write:events',
      'read:arcs',
      'write:arcs',
      'read:relationships',
      'write:relationships',
      'read:graphs',
      'write:graphs',
      'export',
      'import',
    ],
    rateLimit: { requestsPerMinute: 1e6, requestsPerHour: 1e7, requestsPerDay: 1e8, batchSizeLimit: 1000 },
  });
  const appWith = async (...before: RequestHandler[]): Promise<Express> => {
    // The import routes take the data directory when the module loads.
    const { apiRouter } = await import('@/api/routes');
    const app = express();
    app.use(express.json({ limit: '10mb' }), injectContainer, ...before);
    app.use('/api', apiRouter);
    app.use(errorHandler);
    return app;
  };
  const app = await appWith();
  return {
    dir,
    container,
    app,
    key,
    appWith,
    send(method, url, graphId, body, on = app) {
      const call = request(on)[method](url).set('X-API-Key', key);
      if (graphId !== null) void call.set('X-Graph-Id', graphId);
      return body === undefined ? call : call.send(body as object);
    },
    newGraph: async (name = 'Graph', calendar) =>
      (await container.graphService.createGraph({ name, ...(calendar ? { calendar } : {}) })).id,
    exportOf: async (graphId) =>
      JSON.parse(
        JSON.stringify(
          (await container.exportService.exportGraph({ graphId, scope: 'full', includeProvenance: false })).export
        )
      ) as AlthistoryExport,
    importNew: async (document) =>
      new ImportService({
        dataDir: dir,
        onHeadReplaced: async (id, reason) => void (await container.liveStoreSyncService.materialize(id, reason)),
      }).executeImport(document, { mode: 'create-new', conflictResolution: 'skip' }),
    close: async () => {
      await cleanupContainer();
      for (const name of Object.keys(env)) delete process.env[name];
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}
