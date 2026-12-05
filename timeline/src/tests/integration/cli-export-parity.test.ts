/**
 * @vitest-environment node
 *
 * The CLI's two engines export the same document (#90): the direct engine
 * builds it with the server's own ExportService, so a graph exported in
 * process and through the app differs only in when it was exported. And each
 * export goes back in through the server's importer.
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

describe('the CLI export, direct and remote (#90)', () => {
  let container: Container;
  let server: Server;
  let direct: DirectEngine;
  let remote: RemoteEngine;
  let graphId: string;
  let testDataDir: string;
  let importer: ImportService;

  beforeAll(async () => {
    testDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-export-parity-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = testDataDir;
    process.env.LOCAL_GRAPH_FILE = 'cli-export-parity-graph.json';
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    const key = (
      await container.authService.createApiKey({
        name: 'Parity',
        permissions: [
          'read:graphs',
          'write:graphs',
          'read:events',
          'read:arcs',
          'read:relationships',
          'export',
          'import',
        ],
        rateLimit: {
          requestsPerMinute: 100000,
          requestsPerHour: 1000000,
          requestsPerDay: 10000000,
          batchSizeLimit: 1000,
        },
      })
    ).key;
    // Loaded now, not with the imports: `routes.ts` reads its data directory
    // when it loads, and the daemon's importer must see this test's graphs.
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
      dataDir: testDataDir,
      onHeadReplaced: async (id, reason) => {
        await container.liveStoreSyncService.materialize(id, reason);
      },
    });
    await importer.initialize();
    // The direct engine opens the container this process already holds.
    direct = new DirectEngine();
    remote = new RemoteEngine(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, key);

    // A graph with what the old direct export dropped: sources, a pressure,
    // a link with an id of its own and a link into another graph. And a
    // nested arc with metadata, and a moment past a Date's range: reading a
    // remote export once set the arc's parent on the document itself, which
    // was then written out under a checksum that no longer matched.
    const other = await container.graphService.createGraph({ name: 'Elsewhere' });
    const created = await importer.executeImport(
      {
        version: '1.0',
        metadata: {
          graphId: 'source',
          graphName: 'Parity',
          description: 'Both engines',
          exportedAt: new Date().toISOString(),
          sourceVersion: '1.0.0',
          graphVersion: 0,
          checksum: '',
        },
        data: {
          events: [
            {
              id: 'e1',
              description: 'Cause | with a pipe',
              actor: 'A',
              target: 'B',
              timestamp: '1900-01-01T00:00:00.000Z',
              metadata: { arcId: 'a1' },
              sourceRef: 'https://example.com/e1',
            },
            {
              id: 'e2',
              description: 'Effect',
              actor: 'B',
              target: 'C',
              timestamp: '1901-01-01T00:00:00.000Z',
              metadata: { arcId: 'a1' },
            },
            {
              id: 'e3',
              description: 'A reef forms',
              actor: 'Coral',
              target: 'Sea',
              timestamp: '-200000000-01-01T00:00:00.001Z',
            },
          ],
          arcs: [
            {
              id: 'a1',
              name: 'An arc',
              description: 'Span',
              start_time: '1899-01-01T00:00:00.000Z',
              end_time: '1902-01-01T00:00:00.000Z',
              level: 0,
              parent_arc_id: null,
              sourceRef: 'https://example.com/a1',
            },
            {
              id: 'a2',
              name: 'A nested arc',
              description: 'Inside',
              start_time: '1900-01-01T00:00:00.000Z',
              end_time: '1901-06-01T00:00:00.000Z',
              level: 1,
              parent_arc_id: 'a1',
              metadata: { theme: 'nested' },
            },
          ],
          causalRelationships: [
            {
              id: 'rel-1',
              cause_event_id: 'e1',
              effect_event_id: 'e2',
              weight: 0.7,
              evidence: 'Seen',
              confidence: 0.8,
              relationship_type: 'direct',
              sourceRef: 'https://example.com/rel',
            },
            {
              id: 'rel-x',
              cause_event_id: 'far',
              effect_event_id: 'e2',
              weight: 0.5,
              evidence: 'Afar',
              confidence: 0.5,
              relationship_type: 'indirect',
              causeGraphId: other.id,
            },
          ],
          inferredPressures: [
            {
              id: 'p1',
              description: 'Pressure',
              confidence_score: 0.6,
              pressure_type: 'social',
              evidence_event_ids: ['e1'],
              affected_arc_ids: ['a1'],
            },
          ],
        },
      } as AlthistoryExport,
      { mode: 'create-new', conflictResolution: 'skip' }
    );
    expect(created.success).toBe(true);
    graphId = created.graphId;
  });

  afterAll(async () => {
    await importer.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cleanupContainer();
    await fs.rm(testDataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  /** The document without the moment it was exported. */
  const withoutTime = (content: string): unknown => {
    const document = JSON.parse(content) as AlthistoryExport;
    return { ...document, metadata: { ...document.metadata, exportedAt: undefined } };
  };

  it('is the same document from either engine, apart from when it was made', async () => {
    const fromDirect = (await direct.exportGraph(graphId, 'json')).content!;
    const fromRemote = (await remote.exportGraph(graphId, 'json')).content!;
    expect(withoutTime(fromDirect)).toEqual(withoutTime(fromRemote));

    const document = JSON.parse(fromDirect) as AlthistoryExport;
    expect(document.metadata.graphVersion).toBe((await container.graphRepository.getLatestVersion(graphId))!.version);
    expect(Object.keys(document.metadata)).not.toContain('stats');
    expect(document.data.events.find((event) => event.id === 'e1')?.sourceRef).toBe('https://example.com/e1');
    expect(document.data.arcs[0]!.sourceRef).toBe('https://example.com/a1');
    expect(document.data.causalRelationships.map((link) => link.id).sort()).toEqual(['rel-1', 'rel-x']);
    expect(document.data.causalRelationships.find((link) => link.id === 'rel-x')?.causeGraphId).toBeDefined();
    expect(document.data.inferredPressures.map((pressure) => pressure.id)).toEqual(['p1']);
  });

  it('renders the other formats the same from either engine', async () => {
    for (const format of ['markdown', 'dot', 'graphml'] as const) {
      const strip = (text: string): string => text.replace(/\*\*Exported:\*\* [^|]*\|/, '');
      expect(strip((await direct.exportGraph(graphId, format)).content!)).toBe(
        strip((await remote.exportGraph(graphId, format)).content!)
      );
    }
  });

  it("goes back in through the server's importer, whichever engine made it", async () => {
    for (const engine of [direct, remote]) {
      const document = JSON.parse((await engine.exportGraph(graphId, 'json')).content!) as AlthistoryExport;
      const checked = await importer.validateFormat(document);
      expect(checked.errors).toEqual([]);
      expect(checked.warnings.map((warning) => warning.code)).not.toContain('MISSING_CHECKSUM');
      const imported = await importer.executeImport(document, { mode: 'create-new', conflictResolution: 'skip' });
      expect(imported.success).toBe(true);
      expect(imported.imported).toMatchObject({ events: 3, arcs: 2, relationships: 2, pressures: 1 });
    }
  });

  it('writes a document whose checksum verifies, whatever the format was rendered from it first', async () => {
    const exported = JSON.parse((await remote.exportGraph(graphId, 'json')).content!) as AlthistoryExport;
    expect(exported.data.arcs.find((arc) => arc.id === 'a2')?.parent_arc_id).toBeDefined();
    for (const engine of [direct, remote]) {
      // Rendered first and then written: neither may change the document.
      await engine.exportGraph(graphId, 'markdown');
      const document = JSON.parse((await engine.exportGraph(graphId, 'json')).content!) as AlthistoryExport;
      const checked = await importer.validateFormat(document);
      expect(checked.errors.map((error) => error.code)).not.toContain('CHECKSUM_MISMATCH');
      expect(checked.errors).toEqual([]);
    }
  });

  it("shows the server check's warnings in either engine, a missing checksum among them", async () => {
    const document = JSON.parse((await direct.exportGraph(graphId, 'json')).content!) as AlthistoryExport;
    const unchecked = JSON.stringify({ ...document, metadata: { ...document.metadata, checksum: '' } });
    const missing =
      'The document carries no checksum, so its data could not be verified against the export it came from';
    const fromDirect = await direct.importGraph(unchecked);
    const fromRemote = await remote.importGraph(unchecked);
    expect(fromRemote.warnings).toContain(missing);
    expect(fromDirect.warnings).toContain(missing);
    // One that carries its checksum is not warned about.
    expect((await direct.importGraph(JSON.stringify(document))).warnings ?? []).not.toContain(missing);
  });

  it('refuses a graph that does not exist, in either engine', async () => {
    await expect(direct.exportGraph('no-such-graph', 'json')).rejects.toMatchObject({ exitCode: 4 });
    await expect(remote.exportGraph('no-such-graph', 'json')).rejects.toMatchObject({ exitCode: 4 });
  });
});
