/**
 * @vitest-environment node
 *
 * An import that overwrites events gives them the document's dates, and the
 * graph's own links to them must stay in order (#59). Before, both importers
 * checked only the document's links: a document holding just a cause, moved
 * past its effect, was imported, and the graph's export then failed to import
 * with CAUSAL_PARADOX. The direct engine imports with `GraphImporter`, the
 * remote one through `POST /api/import` (`ImportService`); both are driven here.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { errorHandler, injectContainer } from '@/api/middleware';
import { DirectEngine } from '@/cli/engine/DirectEngine';
import { RemoteEngine } from '@/cli/engine/RemoteEngine';
import { ImportService } from '@/services/ImportService';
import type { AlthistoryExport } from '@/services/ExportService';

const P1_AT = '1600-01-01T00:00:00.000Z';
const P2_AT = '1601-01-01T00:00:00.000Z';

function documentOf(events: Array<{ id: string; timestamp: string }>, links: Array<{ id: string; cause: string; effect: string }> = []): string {
  return JSON.stringify({
    version: '1.0',
    metadata: { graphId: 'doc', graphName: 'doc', description: '', exportedAt: new Date().toISOString(), sourceVersion: '1.0.0', graphVersion: 0, checksum: '' },
    data: {
      events: events.map((event) => ({ ...event, description: `${event.id} moved`, actor: 'A', target: 'B' })),
      arcs: [],
      causalRelationships: links.map((link) => ({
        id: link.id,
        cause_event_id: link.cause,
        effect_event_id: link.effect,
        weight: 0.7,
        evidence: 'x',
        confidence: 0.8,
        relationship_type: 'direct',
      })),
      inferredPressures: [],
    },
  });
}

describe('an overwriting import keeps the graph’s causal links in order (#59)', () => {
  let container: Container;
  let server: Server;
  let direct: DirectEngine;
  let remote: RemoteEngine;
  let importer: ImportService;
  let dir: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'import-redating-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = dir;
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    const key = (
      await container.authService.createApiKey({
        name: 'Import',
        permissions: ['read:graphs', 'write:graphs', 'read:events', 'write:events', 'read:arcs', 'write:arcs', 'read:relationships', 'write:relationships', 'export', 'import'],
      })
    ).key;
    const { apiRouter } = await import('@/api/routes');
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use(injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);
    server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    importer = new ImportService({
      dataDir: dir,
      onHeadReplaced: async (id, reason) => {
        await container.liveStoreSyncService.materialize(id, reason);
      },
    });
    await importer.initialize();
    direct = new DirectEngine();
    remote = new RemoteEngine(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, key);
  });

  afterAll(async () => {
    await importer.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cleanupContainer();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  /** A graph with P1 (1600) causing P2 (1601). */
  async function linkedPair(): Promise<string> {
    const created = await importer.executeImport(JSON.parse(documentOf(
      [{ id: 'P1', timestamp: P1_AT }, { id: 'P2', timestamp: P2_AT }],
      [{ id: 'l1', cause: 'P1', effect: 'P2' }]
    )) as AlthistoryExport, { mode: 'create-new', conflictResolution: 'skip' });
    expect(created.success).toBe(true);
    return created.graphId;
  }

  async function timesIn(graphId: string): Promise<Record<string, string>> {
    const scoped = await container.graphScopedRepositories(graphId);
    const events = await scoped.eventRepository.findAll();
    return Object.fromEntries(events.map((event) => [event.id, event.timestamp.toISOString()]));
  }

  async function exportErrors(graphId: string): Promise<string[]> {
    const exported = (await container.exportService.exportGraph({ graphId, scope: 'full', includeProvenance: false })).export;
    return (await new ImportService({ dataDir: dir }).validateFormat(exported)).errors.map((error) => error.code);
  }

  for (const engineName of ['direct', 'remote'] as const) {
    const engine = () => (engineName === 'direct' ? direct : remote);

    it(`${engineName}: refuses a document that moves the cause past its effect, and writes nothing`, async () => {
      const graphId = await linkedPair();

      await expect(
        engine().importGraph(documentOf([{ id: 'P1', timestamp: '1700-01-01T00:00:00.000Z' }]), { strategy: 'overwrite', graphId })
      ).rejects.toThrow(/Causal paradox: cause event \(P1\) occurs after effect event \(P2\)/);

      expect(await timesIn(graphId)).toEqual({ P1: P1_AT, P2: P2_AT });
      expect(await exportErrors(graphId)).toEqual([]);
    });

    it(`${engineName}: takes a document that moves both, cause and effect, to an order that holds`, async () => {
      const graphId = await linkedPair();

      await engine().importGraph(
        documentOf([{ id: 'P1', timestamp: '1700-01-01T00:00:00.000Z' }, { id: 'P2', timestamp: '1701-01-01T00:00:00.000Z' }]),
        { strategy: 'overwrite', graphId }
      );

      expect(await timesIn(graphId)).toEqual({ P1: '1700-01-01T00:00:00.000Z', P2: '1701-01-01T00:00:00.000Z' });
      expect(await exportErrors(graphId)).toEqual([]);
    });

    it(`${engineName}: under skip, the graph keeps its dates, so nothing is refused`, async () => {
      const graphId = await linkedPair();

      await engine().importGraph(documentOf([{ id: 'P1', timestamp: '1700-01-01T00:00:00.000Z' }]), { strategy: 'skip', graphId });

      expect(await timesIn(graphId)).toEqual({ P1: P1_AT, P2: P2_AT });
    });

    it(`${engineName}: judges the document's own link at the dates the import ends with, as both engines do`, async () => {
      // E (2000) and X (1950), unlinked. The document moves E to 1900 and
      // links E to X: in order at the end, out of order at the stored dates.
      const created = await importer.executeImport(JSON.parse(documentOf(
        [{ id: 'E', timestamp: '2000-01-01T00:00:00.000Z' }, { id: 'X', timestamp: '1950-01-01T00:00:00.000Z' }]
      )) as AlthistoryExport, { mode: 'create-new', conflictResolution: 'skip' });
      const graphId = created.graphId;

      await engine().importGraph(
        documentOf([{ id: 'E', timestamp: '1900-01-01T00:00:00.000Z' }, { id: 'X', timestamp: '1950-01-01T00:00:00.000Z' }], [{ id: 'n1', cause: 'E', effect: 'X' }]),
        { strategy: 'overwrite', graphId }
      );

      expect(await timesIn(graphId)).toEqual({ E: '1900-01-01T00:00:00.000Z', X: '1950-01-01T00:00:00.000Z' });
      expect(await exportErrors(graphId)).toEqual([]);
    });
  }
});
