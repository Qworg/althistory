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

function documentOf(
  events: Array<{ id: string; timestamp: string }>,
  links: Array<{ id: string; cause: string; effect: string }> = []
): string {
  return JSON.stringify({
    version: '1.0',
    metadata: {
      graphId: 'doc',
      graphName: 'doc',
      description: '',
      exportedAt: new Date().toISOString(),
      sourceVersion: '1.0.0',
      graphVersion: 0,
      checksum: '',
    },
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
    const key = await newKey();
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

  /** A key of its own: `POST /api/import` takes ten requests a minute from each. */
  async function newKey(): Promise<string> {
    return (
      await container.authService.createApiKey({
        name: 'Import',
        permissions: [
          'read:graphs',
          'write:graphs',
          'read:events',
          'write:events',
          'read:arcs',
          'write:arcs',
          'read:relationships',
          'write:relationships',
          'export',
          'import',
        ],
      })
    ).key;
  }

  afterAll(async () => {
    await importer.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cleanupContainer();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  /** A graph with P1 (1600) causing P2 (1601). */
  async function linkedPair(): Promise<string> {
    const created = await importer.executeImport(
      JSON.parse(
        documentOf(
          [
            { id: 'P1', timestamp: P1_AT },
            { id: 'P2', timestamp: P2_AT },
          ],
          [{ id: 'l1', cause: 'P1', effect: 'P2' }]
        )
      ) as AlthistoryExport,
      { mode: 'create-new', conflictResolution: 'skip' }
    );
    expect(created.success).toBe(true);
    return created.graphId;
  }

  async function timesIn(graphId: string): Promise<Record<string, string>> {
    const scoped = await container.graphScopedRepositories(graphId);
    const events = await scoped.eventRepository.findAll();
    return Object.fromEntries(events.map((event) => [event.id, event.timestamp.toISOString()]));
  }

  async function exportErrors(graphId: string): Promise<string[]> {
    const exported = (await container.exportService.exportGraph({ graphId, scope: 'full', includeProvenance: false }))
      .export;
    return (await new ImportService({ dataDir: dir }).validateFormat(exported)).errors.map((error) => error.code);
  }

  for (const engineName of ['direct', 'remote'] as const) {
    const engine = () => (engineName === 'direct' ? direct : remote);

    it(`${engineName}: refuses a document that moves the cause past its effect, and writes nothing`, async () => {
      const graphId = await linkedPair();

      await expect(
        engine().importGraph(documentOf([{ id: 'P1', timestamp: '1700-01-01T00:00:00.000Z' }]), {
          strategy: 'overwrite',
          graphId,
        })
      ).rejects.toThrow(
        /Causal paradox: cause event "P1 moved" \(1700-01-01\) occurs after effect event "P2 moved" \(1601-01-01\)/
      );

      expect(await timesIn(graphId)).toEqual({ P1: P1_AT, P2: P2_AT });
      expect(await exportErrors(graphId)).toEqual([]);
    });

    it(`${engineName}: takes a document that moves both, cause and effect, to an order that holds`, async () => {
      const graphId = await linkedPair();

      await engine().importGraph(
        documentOf([
          { id: 'P1', timestamp: '1700-01-01T00:00:00.000Z' },
          { id: 'P2', timestamp: '1701-01-01T00:00:00.000Z' },
        ]),
        { strategy: 'overwrite', graphId }
      );

      expect(await timesIn(graphId)).toEqual({ P1: '1700-01-01T00:00:00.000Z', P2: '1701-01-01T00:00:00.000Z' });
      expect(await exportErrors(graphId)).toEqual([]);
    });

    it(`${engineName}: under skip, the graph keeps its dates, so nothing is refused`, async () => {
      const graphId = await linkedPair();

      await engine().importGraph(documentOf([{ id: 'P1', timestamp: '1700-01-01T00:00:00.000Z' }]), {
        strategy: 'skip',
        graphId,
      });

      expect(await timesIn(graphId)).toEqual({ P1: P1_AT, P2: P2_AT });
    });

    it(`${engineName}: judges the document's own link at the dates the import ends with, as both engines do`, async () => {
      // E (2000) and X (1950), unlinked. The document moves E to 1900 and
      // links E to X: in order at the end, out of order at the stored dates.
      const created = await importer.executeImport(
        JSON.parse(
          documentOf([
            { id: 'E', timestamp: '2000-01-01T00:00:00.000Z' },
            { id: 'X', timestamp: '1950-01-01T00:00:00.000Z' },
          ])
        ) as AlthistoryExport,
        { mode: 'create-new', conflictResolution: 'skip' }
      );
      const graphId = created.graphId;

      await engine().importGraph(
        documentOf(
          [
            { id: 'E', timestamp: '1900-01-01T00:00:00.000Z' },
            { id: 'X', timestamp: '1950-01-01T00:00:00.000Z' },
          ],
          [{ id: 'n1', cause: 'E', effect: 'X' }]
        ),
        { strategy: 'overwrite', graphId }
      );

      expect(await timesIn(graphId)).toEqual({ E: '1900-01-01T00:00:00.000Z', X: '1950-01-01T00:00:00.000Z' });
      expect(await exportErrors(graphId)).toEqual([]);
    });

    it(`${engineName}: under skip, judges the document's link at the date of the event it keeps, and refuses it (third review, I5)`, async () => {
      // The graph holds E (2000). The document gives E at 1900 (skipped: the
      // graph keeps 2000), a new N at 1950, and E -> N: in order at the
      // document's dates, out of order at the dates the import ends with.
      const created = await importer.executeImport(
        JSON.parse(documentOf([{ id: 'E', timestamp: '2000-01-01T00:00:00.000Z' }])) as AlthistoryExport,
        {
          mode: 'create-new',
          conflictResolution: 'skip',
        }
      );
      const graphId = created.graphId;

      await expect(
        engine().importGraph(
          documentOf(
            [
              { id: 'E', timestamp: '1900-01-01T00:00:00.000Z' },
              { id: 'N', timestamp: '1950-01-01T00:00:00.000Z' },
            ],
            [{ id: 'n1', cause: 'E', effect: 'N' }]
          ),
          { strategy: 'skip', graphId }
        )
      ).rejects.toThrow(/Causal paradox/);
      expect(await timesIn(graphId)).toEqual({ E: '2000-01-01T00:00:00.000Z' });
    });

    it(`${engineName}: under skip, takes a document's link that is in order at the kept date, though not at the document's (third review)`, async () => {
      const created = await importer.executeImport(
        JSON.parse(documentOf([{ id: 'E', timestamp: '1900-01-01T00:00:00.000Z' }])) as AlthistoryExport,
        {
          mode: 'create-new',
          conflictResolution: 'skip',
        }
      );
      const graphId = created.graphId;

      await engine().importGraph(
        documentOf(
          [
            { id: 'E', timestamp: '2000-01-01T00:00:00.000Z' },
            { id: 'N', timestamp: '1950-01-01T00:00:00.000Z' },
          ],
          [{ id: 'n1', cause: 'E', effect: 'N' }]
        ),
        { strategy: 'skip', graphId }
      );
      expect(await timesIn(graphId)).toEqual({ E: '1900-01-01T00:00:00.000Z', N: '1950-01-01T00:00:00.000Z' });
      expect(await exportErrors(graphId)).toEqual([]);
    });

    it(`${engineName}: takes a document's link to an event only the graph holds, and judges it at that event's date (third review, I7)`, async () => {
      // The graph holds C (1650), A (1700) and B (1710). The document adds D
      // and links C -> D; C is not in the document.
      const created = await importer.executeImport(
        JSON.parse(
          documentOf([
            { id: 'C', timestamp: '1650-01-01T00:00:00.000Z' },
            { id: 'A', timestamp: '1700-01-01T00:00:00.000Z' },
          ])
        ) as AlthistoryExport,
        { mode: 'create-new', conflictResolution: 'skip' }
      );
      const graphId = created.graphId;

      await engine().importGraph(
        documentOf([{ id: 'D', timestamp: '1660-01-01T00:00:00.000Z' }], [{ id: 'cd', cause: 'C', effect: 'D' }]),
        { strategy: 'overwrite', graphId }
      );
      expect((await timesIn(graphId)).D).toBe('1660-01-01T00:00:00.000Z');
      const links = await (await container.graphScopedRepositories(graphId)).causalService.getAllRelationships();
      expect(links.map((link) => `${link.cause_event_id}>${link.effect_event_id}`)).toEqual(['C>D']);

      // Out of order at C's date: the same refusal from either engine.
      await expect(
        engine().importGraph(
          documentOf([{ id: 'F', timestamp: '1600-01-01T00:00:00.000Z' }], [{ id: 'cf', cause: 'C', effect: 'F' }]),
          { strategy: 'overwrite', graphId }
        )
      ).rejects.toThrow(/Causal paradox/);
    });

    it(`${engineName}: under rename, judges a link to an event only the graph holds at that event's date (fourth review, J2)`, async () => {
      // A key of its own for the remote engine: the import route takes ten requests a minute from each.
      const importing =
        engineName === 'direct'
          ? direct
          : new RemoteEngine(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, await newKey());
      const graphWith = async (events: Array<{ id: string; timestamp: string }>) =>
        (
          await importer.executeImport(JSON.parse(documentOf(events)) as AlthistoryExport, {
            mode: 'create-new',
            conflictResolution: 'skip',
          })
        ).graphId;
      const linksIn = async (graphId: string) =>
        (await (await container.graphScopedRepositories(graphId)).causalService.getAllRelationships()).map(
          (link) => `${link.cause_event_id}>${link.effect_event_id}`
        );

      // J2: the graph holds E (2000); the document adds N (1950) and links E -> N.
      const j2 = await graphWith([{ id: 'E', timestamp: '2000-01-01T00:00:00.000Z' }]);
      await expect(
        importing.importGraph(
          documentOf([{ id: 'N', timestamp: '1950-01-01T00:00:00.000Z' }], [{ id: 'n1', cause: 'E', effect: 'N' }]),
          { strategy: 'rename', graphId: j2 }
        )
      ).rejects.toThrow(/Causal paradox/);
      expect(await timesIn(j2)).toEqual({ E: '2000-01-01T00:00:00.000Z' });
      expect(await linksIn(j2)).toEqual([]);

      // One end renamed (R: a new copy at the document's 2100), the other only the graph's (E, 2000): out of order.
      const late = await graphWith([
        { id: 'R', timestamp: '1900-01-01T00:00:00.000Z' },
        { id: 'E', timestamp: '2000-01-01T00:00:00.000Z' },
      ]);
      await expect(
        importing.importGraph(
          documentOf([{ id: 'R', timestamp: '2100-01-01T00:00:00.000Z' }], [{ id: 'r1', cause: 'R', effect: 'E' }]),
          { strategy: 'rename', graphId: late }
        )
      ).rejects.toThrow(/Causal paradox/);
      expect(await linksIn(late)).toEqual([]);

      // The renamed copy at 1950 before E (2000), though the graph's own R is at 2100: in order, and taken.
      const early = await graphWith([
        { id: 'R', timestamp: '2100-01-01T00:00:00.000Z' },
        { id: 'E', timestamp: '2000-01-01T00:00:00.000Z' },
      ]);
      await importing.importGraph(
        documentOf([{ id: 'R', timestamp: '1950-01-01T00:00:00.000Z' }], [{ id: 'r1', cause: 'R', effect: 'E' }]),
        { strategy: 'rename', graphId: early }
      );
      const [made] = await linksIn(early);
      expect(made).toMatch(/^.+>E$/);
      expect(made!.startsWith('R>')).toBe(false);
      expect(await exportErrors(early)).toEqual([]);
    });

    it(`${engineName}: refuses what the models refuse: a blank description or name, and an arc that does not last (third review)`, async () => {
      const importing =
        engineName === 'direct'
          ? direct
          : new RemoteEngine(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, await newKey());
      const document = (data: { events?: unknown[]; arcs?: unknown[] }) =>
        JSON.stringify({
          version: '1.0',
          metadata: {
            graphId: 'doc',
            graphName: 'doc',
            description: '',
            exportedAt: new Date().toISOString(),
            sourceVersion: '1.0.0',
            graphVersion: 0,
            checksum: '',
          },
          data: { events: [], arcs: [], causalRelationships: [], inferredPressures: [], ...data },
        });
      const event = { id: 'W', description: 'W', actor: 'A', target: 'B', timestamp: '1700-01-01T00:00:00.000Z' };
      const arc = {
        id: 'R',
        name: 'R',
        start_time: '1700-01-01T00:00:00.000Z',
        end_time: '1701-01-01T00:00:00.000Z',
        level: 0,
      };
      const before = (await container.graphRepository.findAll()).total;

      await expect(
        importing.importGraph(document({ events: [{ ...event, description: '   ' }] }), { strategy: 'skip' })
      ).rejects.toThrow(/description is required/);
      await expect(
        importing.importGraph(document({ events: [{ ...event, actor: ' ' }] }), { strategy: 'skip' })
      ).rejects.toThrow(/actor is required/);
      await expect(
        importing.importGraph(document({ arcs: [{ ...arc, name: '  ' }] }), { strategy: 'skip' })
      ).rejects.toThrow(/name is required/);
      await expect(
        importing.importGraph(document({ arcs: [{ ...arc, end_time: arc.start_time }] }), { strategy: 'skip' })
      ).rejects.toThrow(/same instant/);
      // Nothing was made.
      expect((await container.graphRepository.findAll()).total).toBe(before);
    });
  }
});
