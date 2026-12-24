/**
 * A graph's export keeps importing after an event is deleted, and a filtered
 * export is a document the importer accepts (#81).
 *
 * - Deleting an event cascaded to its links in the version store but left a
 *   pressure's `evidence_event_ids` naming it, which the importer refuses as
 *   an `ORPHAN_REFERENCE`.
 * - A filtered export dropped an arc's ancestors, and kept a pressure's
 *   evidence ids for events it had filtered out.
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
import type { AlthistoryExport, ExportOptions } from '@/services/ExportService';

type ExportFilters = NonNullable<ExportOptions['filters']>;

describe('pressures let go of deleted events, and filtered exports import (#81)', () => {
  let app: Express;
  let container: Container;
  let testDataDir: string;
  let key: string;

  beforeAll(async () => {
    testDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pressure-release-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = testDataDir;
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    process.env.LOCAL_MAX_MEMORY_MB = '64';

    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    key = (
      await container.authService.createApiKey({
        name: 'Pressures',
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

  const send = (method: 'post' | 'put' | 'delete', graphId: string, url: string, body?: Record<string, unknown>) =>
    request(app)[method](url).set('X-API-Key', key).set('X-Graph-Id', graphId).send(body);

  /** Events e1..e3, a parent arc with a child, a link e1 -> e2, and a pressure on both arcs resting on all three events. */
  async function graphWithPressure(name: string) {
    const graphId = (await container.graphService.createGraph({ name })).id;
    const event = async (description: string, year: number) =>
      (
        await send('post', graphId, '/api/events', {
          description,
          actor: 'A',
          target: 'B',
          timestamp: `${year}-01-01T00:00:00.000Z`,
        }).expect(201)
      ).body.data.id as string;
    const e1 = await event('E1', 1700);
    const e2 = await event('E2', 1710);
    const e3 = await event('E3', 1720);
    const parent = (
      await send('post', graphId, '/api/arcs', {
        name: 'Parent',
        start_time: '1690-01-01T00:00:00.000Z',
        end_time: '1800-01-01T00:00:00.000Z',
        level: 0,
      }).expect(201)
    ).body.data.id as string;
    const child = (
      await send('post', graphId, '/api/arcs', {
        name: 'Child',
        start_time: '1695-01-01T00:00:00.000Z',
        end_time: '1750-01-01T00:00:00.000Z',
        level: 1,
        metadata: { parentArcId: parent },
      }).expect(201)
    ).body.data.id as string;
    await send('post', graphId, '/api/causal/link', {
      causeEventId: e1,
      effectEventId: e2,
      relationship: { type: 'direct', strength: 0.8, confidence: 0.9, evidence: 'E1 led to E2' },
    }).expect(201);
    await container.graphRepository.commitChanges(
      graphId,
      {
        added: [
          {
            type: 'pressure',
            id: 'pr1',
            data: {
              id: 'pr1',
              description: 'Pressure',
              confidence_score: 0.6,
              pressure_type: 'economic',
              evidence: [],
              evidence_event_ids: [e1, e2, e3],
              affected_arc_ids: [parent, child],
            },
          },
        ],
        modified: [],
        deleted: [],
      } as never,
      'import',
      'A pressure'
    );
    return { graphId, e1, e2, e3, parent, child };
  }

  async function exported(graphId: string, filters?: ExportFilters): Promise<AlthistoryExport> {
    return (
      await container.exportService.exportGraph({
        graphId,
        scope: filters ? 'filtered' : 'full',
        filters,
        includeProvenance: false,
      })
    ).export;
  }

  async function importErrors(document: AlthistoryExport): Promise<string[]> {
    const validation = await new ImportService({ dataDir: testDataDir }).validateFormat(document);
    return validation.errors.map((error) => `${error.code}: ${error.message}`);
  }

  it('releases a deleted event from a pressure, by DELETE and by batch', async () => {
    const { graphId, e1, e2, e3 } = await graphWithPressure('Delete');

    await send('delete', graphId, `/api/events/${e1}`).expect(200);
    let head = await container.graphRepository.checkout(graphId);
    expect(head.pressures.pr1.evidence_event_ids).toEqual([e2, e3]);
    expect(await importErrors(await exported(graphId))).toEqual([]);

    await send('post', graphId, '/api/batch/transaction', {
      graphId,
      operations: [{ type: 'delete_event', data: { id: e3 } }],
    }).expect(200);
    head = await container.graphRepository.checkout(graphId);
    expect(head.pressures.pr1.evidence_event_ids).toEqual([e2]);
    expect(await importErrors(await exported(graphId))).toEqual([]);
  });

  it('releases a deleted event from a pressure the same batch writes, in that pressure’s own entry', async () => {
    const { graphId, e1, e2, e3, parent } = await graphWithPressure('Batch with a pressure');
    await (await container.graphScopedRepositories(graphId)).eventRepository.delete(e1);

    // An importer's batch: it brings a pressure naming e1, and e1 is gone.
    const brought = {
      id: 'pr2',
      description: 'Brought',
      confidence_score: 0.5,
      pressure_type: 'social',
      evidence: [],
      evidence_event_ids: [e1, e2],
      affected_arc_ids: [parent],
    };
    await container.graphWriteVersioningService.recordBatch(
      graphId,
      { events: new Map([[e1, null]]), deletesLinks: true, pressures: new Map([['pr2', brought]]) },
      []
    );

    const head = await container.graphRepository.checkout(graphId);
    expect(head.pressures.pr2).toEqual({ ...brought, evidence_event_ids: [e2] });
    expect(head.pressures.pr1.evidence_event_ids).toEqual([e2, e3]);
    expect(await importErrors(await exported(graphId))).toEqual([]);
  });

  it('exports a child arc with its ancestors', async () => {
    const { graphId, parent, child } = await graphWithPressure('Arc filter');

    const document = await exported(graphId, { arcIds: [child] });

    expect(document.data.arcs.map((arc) => arc.id).sort()).toEqual([child, parent].sort());
    expect(await importErrors(document)).toEqual([]);
  });

  it('names in a pressure only the events and arcs the filtered document holds', async () => {
    const { graphId, e1, child, parent } = await graphWithPressure('Event filter');

    // An event comes with its arc, and the arc with its parent (#166).
    await send('put', graphId, `/api/events/${e1}`, { metadata: { arcId: child } }).expect(200);
    const byEvent = await exported(graphId, { eventIds: [e1] });
    expect(byEvent.data.inferredPressures).toEqual([
      expect.objectContaining({ id: 'pr1', evidence_event_ids: [e1], affected_arc_ids: [parent, child] }),
    ]);
    expect(await importErrors(byEvent)).toEqual([]);

    // The parent alone: the pressure names it, and no longer the child.
    const byArc = await exported(graphId, { arcIds: [parent] });
    expect(byArc.data.inferredPressures).toEqual([expect.objectContaining({ id: 'pr1', affected_arc_ids: [parent] })]);
    expect(await importErrors(byArc)).toEqual([]);
  });
});
