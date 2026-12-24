/**
 * One set of rules for every write, for the validation routes and for the
 * importer (#159), time ranges that mean the whole period they name (#169),
 * and the smaller API answers of #172.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import express, { Express } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { WorldCalendarSet } from '@althistory/calendar';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { errorHandler, injectContainer } from '@/api/middleware';
import { DirectEngine } from '@/cli/engine/DirectEngine';
import { ExitCode } from '@/cli/utils/exitCodes';
import { ExportService } from '@/services/ExportService';
import { ImportService } from '@/services/ImportService';
import { placeInStore } from '@/test/redateInStore';

type Body = Record<string, unknown>;

describe('write integrity', () => {
  let app: Express;
  let container: Container;
  let dir: string;
  let key: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'write-integrity-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = dir;
    process.env.LOCAL_GRAPH_FILE = 'write-integrity-graph.json';
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    process.env.LOCAL_MAX_MEMORY_MB = '64';
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    key = (
      await container.authService.createApiKey({
        name: 'Write integrity',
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
        rateLimit: {
          requestsPerMinute: 100000,
          requestsPerHour: 1000000,
          requestsPerDay: 10000000,
          batchSizeLimit: 1000,
        },
      })
    ).key;
    app = express();
    app.use(express.json());
    app.use(injectContainer);
    // The import routes take the data directory when the module loads.
    const { apiRouter } = await import('@/api/routes');
    app.use('/api', apiRouter);
    app.use(errorHandler);
  });

  afterAll(async () => {
    await cleanupContainer();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  const newGraph = async (name = 'Graph', calendar?: WorldCalendarSet): Promise<string> =>
    (await container.graphService.createGraph({ name, ...(calendar ? { calendar } : {}) })).id;
  const send = (method: 'get' | 'post' | 'put' | 'delete', url: string, graphId: string, body?: unknown) => {
    const req = request(app)[method](url).set('X-API-Key', key).set('X-Graph-Id', graphId);
    return body === undefined ? req : req.send(body as object);
  };
  const event = (id: string, timestamp: string, metadata?: unknown): Body => ({
    id,
    description: `Event ${id}`,
    actor: 'A',
    target: 'B',
    timestamp,
    ...(metadata === undefined ? {} : { metadata }),
  });
  const victorian = { id: 'v', name: 'Victorian', start_time: '1850', end_time: '1900', level: 0 };
  const link = (cause_event_id: string, effect_event_id: string, extra: Body = {}): Body => ({
    causeEventId: cause_event_id,
    effectEventId: effect_event_id,
    relationship: { type: 'direct', strength: 0.5, confidence: 0.5, evidence: 'because', ...extra },
  });
  const constraints = async (graphId: string): Promise<Array<{ rule: string; entityId: string; message: string }>> =>
    (await send('get', '/api/temporal/constraints', graphId).expect(200)).body.data.violations;
  const versionOf = async (graphId: string): Promise<number> =>
    (await container.graphRepository.getLatestVersion(graphId))?.version ?? -1;
  const exportOf = async (graphId: string) =>
    (await container.exportService.exportGraph({ graphId, scope: 'full', includeProvenance: false })).export;
  /** The graph's own export, imported into a new graph by the importer the route runs: the backup restores. */
  const restore = async (graphId: string): Promise<string> => {
    const document = JSON.parse(JSON.stringify(await exportOf(graphId)));
    const importer = new ImportService({
      dataDir: dir,
      onHeadReplaced: async (id, reason) => void (await container.liveStoreSyncService.materialize(id, reason)),
    });
    const restored = await importer.executeImport(document, { mode: 'create-new', conflictResolution: 'skip' });
    expect(restored.errors).toEqual([]);
    expect(restored.success).toBe(true);
    return restored.graphId;
  };
  const ids = (entities: Array<{ id: string }>): string[] => entities.map((entity) => entity.id).sort();

  // ── #159 ────────────────────────────────────────────────────────────────
  describe('an event lies within its arc (#159)', () => {
    it('is held to it on create, update, batch and transaction, and the arc cannot shrink away from it', async () => {
      const g = await newGraph();
      await send('post', '/api/arcs', g, victorian).expect(201);

      const early = await send('post', '/api/events', g, event('early', '1200-01-01', { arcId: 'v' })).expect(400);
      expect(early.body.error.code).toBe('TEMPORAL_CONSTRAINT');
      expect(early.body.error.message).toMatch(/Event "Event early" \(1200-01-01.*falls outside arc "Victorian"/);
      const nowhere = await send('post', '/api/events', g, event('x', '1860', { arcId: 'arc_nope' })).expect(400);
      expect(nowhere.body.error.message).toMatch(/"arc_nope", which is not an arc of this graph/);

      // The first and the last moment of the arc are within it.
      await send('post', '/api/events', g, event('first', '1850-01-01', { arcId: 'v' })).expect(201);
      await send('post', '/api/events', g, event('last', '1900-12-31T23:59:59.999Z', { arcId: 'v' })).expect(201);
      await send('put', '/api/events/first', g, { timestamp: '2000-01-01' }).expect(400);
      expect((await send('get', '/api/events/first', g)).body.data.timestamp).toBe('1850-01-01T00:00:00.000Z');

      const shrunk = await send('put', '/api/arcs/v', g, { start_time: '1890' }).expect(400);
      expect(shrunk.body.error.message).toMatch(/Arc "Victorian" cannot run from .*1 event.*"Event first"/);
      expect((await send('get', '/api/arcs/v', g)).body.data.start_time).toBe('1850-01-01T00:00:00.000Z');

      const strict = await send('post', '/api/batch/events', g, {
        events: [event('b1', '1200', { arcId: 'v' })],
        validation: 'strict',
      });
      expect(strict.status).toBeGreaterThanOrEqual(400);
      const transaction = await send('post', '/api/batch/transaction', g, {
        operations: [{ type: 'update_event', data: { id: 'first', timestamp: '1700-01-01' } }],
      });
      expect(transaction.status).toBe(400);
      expect((await send('get', '/api/events', g)).body.pagination.total).toBe(2);
      await restore(g);
    });

    it('lets one transaction move an arc and its events together, whatever their order', async () => {
      const g = await newGraph();
      await send('post', '/api/arcs', g, victorian).expect(201);
      await send('post', '/api/events', g, event('e', '1860', { arcId: 'v' })).expect(201);
      await send('post', '/api/batch/transaction', g, {
        operations: [
          { type: 'update_event', data: { id: 'e', timestamp: '1760-01-01' } },
          { type: 'update_arc', data: { id: 'v', start_time: '1750', end_time: '1800' } },
        ],
      }).expect(200);
      expect(await constraints(g)).toEqual([]);
      await restore(g);
    });

    it('names up to five of the events an arc would leave, and counts the rest', async () => {
      const g = await newGraph();
      await send('post', '/api/arcs', g, victorian).expect(201);
      for (let i = 0; i < 7; i++) {
        await send('post', '/api/events', g, event(`n${i}`, `186${i}`, { arcId: 'v' })).expect(201);
      }
      const refused = await send('put', '/api/arcs/v', g, { start_time: '1890' }).expect(400);
      expect(refused.body.error.message).toMatch(/7 events in it would fall outside/);
      expect(refused.body.error.message.match(/"Event n\d"/g)).toHaveLength(5);
      expect(refused.body.error.message).toMatch(/and 2 more/);
    });
  });

  describe('a graph that already holds an event outside its arc (#159)', () => {
    const oldGraph = async (): Promise<string> => {
      const g = await newGraph('Old');
      await send('post', '/api/arcs', g, victorian).expect(201);
      await send('post', '/api/events', g, event('out', '1200-01-01', { note: 'n' })).expect(201);
      await send('post', '/api/events', g, event('in', '1860-01-01', { arcId: 'v' })).expect(201);
      await placeInStore(g, 'out', 'v');
      return g;
    };

    it('can still be edited, as long as nothing gets worse', async () => {
      const g = await oldGraph();
      await send('put', '/api/events/out', g, { description: 'Renamed' }).expect(200);
      await send('put', '/api/events/out', g, { timestamp: '1300-01-01' }).expect(200);
      await send('put', '/api/events/out', g, { timestamp: '1250-01-01' }).expect(400);
      await send('put', '/api/arcs/v', g, { description: 'Still an arc' }).expect(200);
      await send('put', '/api/arcs/v', g, { start_time: '1840' }).expect(200);
      await send('put', '/api/arcs/v', g, { start_time: '1845' }).expect(400);
      await send('put', '/api/events/out', g, { metadata: { note: 'n' } }).expect(200);
      expect(await constraints(g)).toEqual([]);
    });

    it('is reported, and its export restores without that arc, the arc kept in the adjustments', async () => {
      const g = await oldGraph();
      expect(await constraints(g)).toEqual([
        expect.objectContaining({
          rule: 'event_within_arc',
          entityId: 'out',
          message: expect.stringMatching(/falls outside arc "Victorian"/),
        }),
      ]);
      const document = await exportOf(g);
      expect(document.metadata.adjustments).toEqual({
        counts: { eventsUnplaced: 1 },
        changed: [
          {
            type: 'event',
            id: 'out',
            reasons: [expect.stringMatching(/falls outside arc "Victorian"/)],
            original: { metadata: { note: 'n', arcId: 'v' } },
          },
        ],
        leftOut: [],
      });
      expect(document.data.events.find((e) => e.id === 'out')!.metadata).toEqual({ note: 'n' });
      expect(document.data.events.find((e) => e.id === 'in')!.metadata).toEqual({ arcId: 'v' });
      // The streamed file is the same document, with the same checksum.
      const file = await container.exportService.exportToFile({ graphId: g, scope: 'full', includeProvenance: false });
      const streamed = JSON.parse(await fs.readFile(file, 'utf8'));
      expect(streamed.metadata.checksum).toBe(document.metadata.checksum);
      expect(streamed.metadata.adjustments).toEqual(document.metadata.adjustments);
      const copy = await restore(g);
      expect(await constraints(copy)).toEqual([]);
      // The graph itself is as it was.
      expect((await send('get', '/api/events/out', g)).body.data.metadata.arcId).toBe('v');
    });
  });

  describe('two writes at one moment (#159)', () => {
    it('leaves no link to an event deleted while the link was made', async () => {
      const g = await newGraph();
      for (let i = 0; i < 8; i++) {
        await send('post', '/api/events', g, event(`a${i}`, '1800-01-01')).expect(201);
        await send('post', '/api/events', g, event(`b${i}`, '1801-01-01')).expect(201);
        const [linked, deleted] = await Promise.all([
          send('post', '/api/causal/link', g, link(`a${i}`, `b${i}`)),
          send('delete', `/api/events/a${i}`, g),
        ]);
        expect(deleted.status).toBe(200);
        expect([201, 404]).toContain(linked.status);
      }
      expect((await exportOf(g)).data.causalRelationships).toEqual([]);
      expect((await container.graphRepository.findById(g))!.metadata.relationshipCount).toBe(0);
      expect(await constraints(g)).toEqual([]);
      await restore(g);
    });

    it('leaves no arc under a parent deleted while it was made', async () => {
      const g = await newGraph();
      for (let i = 0; i < 5; i++) {
        await send('post', '/api/arcs', g, { ...victorian, id: `p${i}` }).expect(201);
        await Promise.all([
          send('post', '/api/arcs', g, {
            id: `c${i}`,
            name: 'Child',
            start_time: '1860',
            end_time: '1870',
            parent_arc_id: `p${i}`,
          }),
          send('delete', `/api/arcs/p${i}`, g),
        ]);
      }
      expect(await constraints(g)).toEqual([]);
      await restore(g);
    });

    it('lets a link an older version left without its event be reported and removed, and leaves it out of an export', async () => {
      const g = await newGraph();
      await send('post', '/api/events', g, event('a', '1800-01-01')).expect(201);
      await container.graphRepository.commitChanges(
        g,
        {
          added: [
            {
              type: 'relationship',
              id: 'dangling',
              data: {
                id: 'dangling',
                cause_event_id: 'a',
                effect_event_id: 'gone',
                weight: 0.5,
                confidence: 0.5,
                evidence: 'e',
                relationship_type: 'direct',
              },
            },
          ],
          modified: [],
          deleted: [],
        },
        'update',
        'A race of an older version'
      );
      expect(await constraints(g)).toEqual([
        expect.objectContaining({ rule: 'link_event_missing', entityId: 'dangling' }),
      ]);
      const document = await exportOf(g);
      expect(document.data.causalRelationships).toEqual([]);
      expect(document.metadata.adjustments).toMatchObject({
        counts: { linksLeftOut: 1 },
        leftOut: [{ id: 'dangling', record: { evidence: 'e' } }],
      });
      await restore(g);
      await send('delete', '/api/causal/link', g, { causeEventId: 'a', effectEventId: 'gone' }).expect(200);
      expect(await constraints(g)).toEqual([]);
    });
  });

  describe("a link's scores (#159)", () => {
    it('are numbers from 0 to 1 on an update too, by either name', async () => {
      const g = await newGraph();
      await send('post', '/api/events', g, event('a', '1800-01-01')).expect(201);
      await send('post', '/api/events', g, event('b', '1801-01-01')).expect(201);
      await send('post', '/api/causal/link', g, link('a', 'b')).expect(201);
      for (const bad of ['banana', '0.9', true, [1], 2, -1]) {
        for (const field of ['weight', 'strength', 'confidence']) {
          const body = { causeEventId: 'a', effectEventId: 'b', relationship: { [field]: bad } };
          expect((await send('put', '/api/causal/link', g, body)).status, `${field} ${JSON.stringify(bad)}`).toBe(400);
        }
      }
      expect((await exportOf(g)).data.causalRelationships[0]).toMatchObject({ weight: 0.5, confidence: 0.5 });
      await restore(g);
    });

    it('that an older version stored as text are reported, and exported as the app shows them', async () => {
      const g = await newGraph();
      for (const id of ['a', 'b']) await send('post', '/api/events', g, event(id, '1800-01-01')).expect(201);
      await send('post', '/api/causal/link', g, link('a', 'b')).expect(201);
      const head = await container.graphRepository.checkout(g);
      const [[id, stored]] = Object.entries(head.relationships);
      await container.graphRepository.commitChanges(
        g,
        {
          added: [],
          modified: [{ type: 'relationship', id, data: { ...stored, weight: 'banana', confidence: null } }],
          deleted: [],
        } as never,
        'update',
        'An older version'
      );
      expect((await constraints(g)).map(({ rule }) => rule)).toEqual(['link_score', 'link_score']);
      const document = await exportOf(g);
      expect(document.data.causalRelationships[0]).toMatchObject({ weight: 0.5, confidence: 0.7 });
      expect(document.metadata.adjustments).toMatchObject({
        counts: { scoresReset: 1 },
        changed: [{ original: { weight: 'banana', confidence: null } }],
      });
      await restore(g);
    });
  });

  describe('an id a client gives (#159)', () => {
    it('is text that a URL can name, or a 400, at every door', async () => {
      const g = await newGraph();
      for (const id of [5, true, ['x'], { a: 1 }, '', '   ', ' a', 'a/b', '..', 'x'.repeat(201)]) {
        const label = JSON.stringify(id);
        expect((await send('post', '/api/events', g, { ...event('e', '1900'), id })).status, label).toBe(400);
        expect((await send('post', '/api/arcs', g, { ...victorian, id })).status, label).toBe(400);
        const batch = await send('post', '/api/batch/events', g, { events: [{ ...event('e', '1900'), id }] });
        expect(batch.body.created ?? batch.body.data?.created ?? [], label).toEqual([]);
        await send('post', '/api/batch/transaction', g, {
          operations: [{ type: 'create_event', data: { ...event('e', '1900'), id } }],
        }).expect(400);
      }
      expect((await send('get', '/api/events', g)).body.pagination.total).toBe(0);
      expect((await send('get', '/api/arcs', g)).body.pagination.total).toBe(0);
    });
  });

  describe('the checks before a write (#159)', () => {
    it('POST /causal/validate and /validate/incremental refuse a self-link and a loop', async () => {
      const g = await newGraph();
      for (const id of ['a', 'b', 'c']) await send('post', '/api/events', g, event(id, '1800-01-01')).expect(201);
      await send('post', '/api/causal/link', g, link('a', 'b')).expect(201);
      for (const [cause, effect] of [
        ['b', 'a'],
        ['a', 'a'],
      ]) {
        const checked = await send('post', '/api/causal/validate', g, link(cause, effect)).expect(200);
        expect(checked.body.data.validation.isValid, `${cause}->${effect}`).toBe(false);
        const incremental = await send('post', '/api/validate/incremental', g, {
          additions: { relationships: [{ cause_event_id: cause, effect_event_id: effect, evidence: 'e' }] },
        }).expect(200);
        expect(incremental.body.valid, `${cause}->${effect}`).toBe(false);
      }
      // A loop closed only by the additions together.
      const together = await send('post', '/api/validate/incremental', g, {
        additions: {
          relationships: [
            { cause_event_id: 'b', effect_event_id: 'c', evidence: 'e' },
            { cause_event_id: 'c', effect_event_id: 'a', evidence: 'e' },
          ],
        },
      }).expect(200);
      expect(together.body.conflicts.map((c: { type: string }) => c.type)).toEqual(['causal_cycle']);
      const fine = await send('post', '/api/causal/validate', g, link('b', 'c')).expect(200);
      expect(fine.body.data.validation.isValid).toBe(true);
    });

    it('answers 400 for an item that is no object, not 500', async () => {
      const g = await newGraph();
      for (const kind of ['events', 'arcs', 'relationships']) {
        await send('post', '/api/validate/incremental', g, { additions: { [kind]: [null] } }).expect(400);
        await send('post', '/api/validate/graph', g, { [kind]: [null] }).expect(400);
        await send('post', '/api/validate/graph', g, { [kind]: 'x' }).expect(400);
      }
    });

    it('POST /validate/incremental checks an event and an arc against the arcs they name, added or stored', async () => {
      const g = await newGraph();
      await send('post', '/api/arcs', g, victorian).expect(201);
      const added = { id: 'n', name: 'New', start_time: '1950', end_time: '1960', level: 0 };
      const check = async (additions: unknown) =>
        (await send('post', '/api/validate/incremental', g, { additions }).expect(200)).body.conflicts.map(
          (c: { type: string }) => c.type
        );
      expect(await check({ arcs: [added], events: [event('e', '1900', { arcId: 'n' })] })).toEqual([
        'temporal_containment',
      ]);
      expect(await check({ events: [event('e', '1200', { arcId: 'v' })] })).toEqual(['temporal_containment']);
      expect(await check({ events: [event('e', '1860', { arcId: 'nope' })] })).toEqual(['missing_reference']);
      const child = { name: 'C', start_time: '1840', end_time: '1860', level: 1, metadata: { parentArcId: 'v' } };
      expect(await check({ arcs: [child] })).toEqual(['temporal_containment']);
      expect(await check({ arcs: [added], events: [event('e', '1960-12-31', { arcId: 'n' })] })).toEqual([]);
    });

    it('POST /validate/graph reports each thing a write or an import refuses', async () => {
      const g = await newGraph();
      const report = (body: Body) => send('post', '/api/validate/graph', g, body).expect(200);
      const decade = { id: 'd', name: 'Fifties', start_time: '1950', end_time: '1960', level: 0 };

      const bare = await report({ events: [{ id: 'e', timestamp: '1900' }] });
      expect(bare.body.valid).toBe(false);
      expect(bare.body.errors.data[0].message).toMatch(/Missing required fields: description, actor, target/);

      const outside = await report({ arcs: [decade], events: [event('e', '1900', { arcId: 'd' })] });
      expect(outside.body.errors.temporal).toHaveLength(1);
      const nowhere = await report({ events: [event('e', '1900', { arcId: 'nope' })] });
      // An import takes it without the arc, so it is said and not refused.
      expect(nowhere.body.valid).toBe(true);
      expect(nowhere.body.warnings.map((w: { message: string }) => w.message).join()).toMatch(/nope/);

      const scores = await report({
        events: [event('a', '1900'), event('b', '1901')],
        relationships: [{ cause_event_id: 'a', effect_event_id: 'b', weight: 9, confidence: -3 }],
      });
      expect(scores.body.errors.causal.map((e: { message: string }) => e.message)).toEqual([
        'weight must be a number between 0 and 1',
        'confidence must be a number between 0 and 1',
      ]);

      const child = {
        id: 'c',
        name: 'C',
        start_time: '1900',
        end_time: '1970',
        level: 1,
        metadata: { parentArcId: 'd' },
      };
      expect((await report({ arcs: [decade, child] })).body.errors.temporal).toHaveLength(1);
      expect((await report({ arcs: [child] })).body.errors.referential).toHaveLength(1);
      expect((await report({ events: [event('e', '1900'), event('e', '1901')] })).body.errors.data).toHaveLength(1);
      expect((await report({ events: [{ ...event('e', '1900'), id: 5 }] })).body.valid).toBe(false);

      const good = await report({
        arcs: [decade],
        events: [event('a', '1955', { arcId: 'd' }), event('b', '1960-12-31', { arcId: 'd' })],
        relationships: [{ cause_event_id: 'a', effect_event_id: 'b', weight: 0, confidence: 1 }],
      });
      expect(good.body.valid, JSON.stringify(good.body.errors)).toBe(true);
    });
  });

  describe('the direct CLI engine (#159)', () => {
    it('and the API count a deleted graph as not found', async () => {
      const gone = await newGraph('Gone');
      await container.graphService.deleteGraph(gone);
      for (const id of ['graph_nope', gone, '../x']) {
        await expect(container.existingGraphRepositories(id), id).rejects.toMatchObject({ statusCode: 404 });
      }
      const g = await newGraph();
      await send('get', `/api/graphs/${gone}`, g).expect(404);
      await send('put', `/api/graphs/${gone}`, g, { name: 'Back' }).expect(404);
      await send('post', '/api/events', gone, event('e', '1900')).expect(404);
    });

    it('refuses a graph that does not exist or was deleted, for a read and a write', async () => {
      const engine = new DirectEngine();
      const gone = await newGraph('Gone');
      await engine.deleteGraph(gone);
      const g = await newGraph();
      const newEvent = { description: 'x', timestamp: '1800', actor: 'a', target: 'b' };
      for (const id of ['graph_nope', gone]) {
        const refused: Array<[string, () => Promise<unknown>]> = [
          ['createEvent', () => engine.createEvent(id, newEvent)],
          ['listEvents', () => engine.listEvents(id)],
          ['createArc', () => engine.createArc(id, { name: 'x', startTime: '1800', endTime: '1900' })],
          ['listArcs', () => engine.listArcs(id)],
          ['createCausalLink', () => engine.createCausalLink(id, { causeId: 'a', effectId: 'b', reasoning: 'r' })],
          ['validateGraph', () => engine.validateGraph(id)],
          ['diffGraph', () => engine.diffGraph(g, id)],
          ['exportGraph', () => engine.exportGraph(id, 'json')],
          [
            'ingestText',
            () => engine.ingestText(id, 'On 4 July 1776, independence was declared.', { mode: 'pattern' } as never),
          ],
        ];
        for (const [name, run] of refused) {
          await expect(run(), `${name} ${id}`).rejects.toMatchObject({ exitCode: ExitCode.NOT_FOUND });
        }
        const { eventRepository } = await container.graphScopedRepositories(id);
        expect(await eventRepository.findAll()).toEqual([]);
      }
    });

    it('holds an event to its arc, and a score to a number, as the routes do', async () => {
      const engine = new DirectEngine();
      const g = await newGraph();
      const arc = await engine.createArc(g, { name: 'Victorian', startTime: '1850', endTime: '1900' });
      const place = { actor: 'a', target: 'b', metadata: { arcId: arc.id } };
      await expect(engine.createEvent(g, { description: 'x', timestamp: '1200', ...place })).rejects.toMatchObject({
        exitCode: ExitCode.VALIDATION_FAILED,
      });
      const inside = await engine.createEvent(g, { description: 'x', timestamp: '1860', ...place });
      const later = await engine.createEvent(g, { description: 'y', timestamp: '1870', actor: 'a', target: 'b' });
      await expect(engine.updateEvent(g, inside.id, { timestamp: '1200' })).rejects.toThrow(/falls outside arc/);
      await expect(
        engine.createCausalLink(g, { causeId: inside.id, effectId: later.id, reasoning: 'r', weight: NaN })
      ).rejects.toMatchObject({ exitCode: ExitCode.VALIDATION_FAILED });
      await restore(g);
    });
  });

  // ── #169 ────────────────────────────────────────────────────────────────
  describe('a day, a month or a year alone is the whole of it (#169)', () => {
    let g: string;
    beforeAll(async () => {
      g = await newGraph('Bounds');
      for (const [id, at] of [
        ['morning', '1843-11-20T09:30:00Z'],
        ['midnight', '1843-11-20T23:59:59.999Z'],
        ['next', '1843-11-21T00:00:00Z'],
        ['december', '1843-12-31T12:00:00Z'],
        ['after', '1844-01-01T00:00:00Z'],
      ]) {
        await send('post', '/api/events', g, event(id, at)).expect(201);
      }
      await send('post', '/api/arcs', g, {
        id: 'late',
        name: 'Late',
        start_time: '1843-11-20T12:00:00Z',
        end_time: '1845',
        level: 0,
      }).expect(201);
    });

    const inDay = ['midnight', 'morning'];
    const inYear = ['december', 'midnight', 'morning', 'next'];
    const ranges: Array<[string, string, string[]]> = [
      ['1843-11-20', '1843-11-20', inDay],
      ['1843-01-01', '1843-11-20', inDay],
      ['1843-11', '1843-11', [...inDay, 'next']],
      ['1843', '1843', inYear],
      ['1843-11-20', '1843-11-20T10:00:00Z', ['morning']],
    ];

    it('in the event list, its count, the timeline and the density', async () => {
      for (const [startTime, endTime, expected] of ranges) {
        const query = `?startTime=${startTime}&endTime=${endTime}`;
        const list = await send('get', `/api/events${query}`, g).expect(200);
        expect(ids(list.body.data), query).toEqual(expected);
        const count = await send('get', `/api/events/stats/count${query}`, g).expect(200);
        expect(count.body.data.count, query).toBe(expected.length);
        const timeline = await send('get', `/api/temporal/timeline${query}`, g).expect(200);
        expect(ids(timeline.body.data.events), query).toEqual(expected);
        const density = await send('get', `/api/temporal/density${query}`, g).expect(200);
        expect(density.body.data.eventCount, query).toBe(expected.length);
      }
      // A day is 24 hours long, to the last of them.
      const day = await send('get', '/api/temporal/density?startTime=1843-11-20&endTime=1843-11-20', g).expect(200);
      expect(day.body.data.eventDensity).toBe(2);
      const lone = await send('get', '/api/events?endTime=1843-11-20', g).expect(200);
      expect(ids(lone.body.data)).toEqual(inDay);
      await send('get', '/api/events?startTime=1843-11-21&endTime=1843-11-20', g).expect(400);
    });

    it('in the arcs and the overlaps', async () => {
      for (const url of ['/api/arcs', '/api/temporal/overlaps']) {
        const found = await send('get', `${url}?startTime=1843-11-20&endTime=1843-11-20`, g).expect(200);
        expect(ids(found.body.data), url).toEqual(['late']);
      }
    });

    it('in the inference routes, in a query and in a body', async () => {
      const related = await send(
        'get',
        '/api/inference/actor-relationships?actors=A&actors=B&startTime=1843-11-20&endTime=1843-11-20&minInteractions=1',
        g
      ).expect(200);
      expect(related.body.data.interactions).toBe(2);
      for (const timeRange of [
        { startTime: '1843-11-20', endTime: '1843-11-20' },
        { start: '1843-11-20', end: '1843-11-20' },
      ]) {
        const clusters = await send('post', '/api/inference/analyze-clusters', g, { timeRange }).expect(200);
        expect(clusters.body.data.eventCount).toBe(2);
      }
    });

    it('in an export, asked for in a body or a query, in memory or as a file', async () => {
      const filters = { timeRange: { start: '1843-11-20', end: '1843-11-20' } };
      const sync = await send('post', '/api/export/sync', g, { scope: 'filtered', filters }).expect(200);
      const document = sync.body.data?.export ?? sync.body.data ?? sync.body;
      expect(ids(document.data.events)).toEqual(inDay);
      const query = encodeURIComponent(JSON.stringify(filters));
      const got = await send('get', `/api/export?scope=filtered&filters=${query}`, g).expect(200);
      expect(ids((typeof got.body.data === 'object' ? got.body : JSON.parse(got.text)).data.events)).toEqual(inDay);
      const service = new ExportService({ dataDir: dir });
      const file = await service.exportToFile({ graphId: g, scope: 'filtered', filters, includeProvenance: false });
      expect(ids(JSON.parse(await fs.readFile(file, 'utf8')).data.events)).toEqual(inDay);
      await send('post', '/api/export/sync', g, {
        scope: 'filtered',
        filters: { timeRange: { start: 'soon', end: '1843' } },
      }).expect(400);
    });

    it("in a world's own calendar", async () => {
      const world = await newGraph('Vael', {
        version: 2,
        dayLength: 30 * 3600,
        primary: 'reckoning',
        calendars: [
          {
            id: 'reckoning',
            name: 'the Reckoning',
            parts: [
              { name: 'Lowtide', days: 30 },
              { name: 'Thaw', days: 30 },
            ],
            epoch: 0,
            eras: [{ label: 'AR', from: 1 }],
            time: { hoursPerDay: 20, minutesPerHour: 100, secondsPerMinute: 100 },
          },
        ],
      });
      for (const [id, at] of [
        ['early', 'Thaw 1, 312 AR'],
        ['late', 'Thaw 30, 312 AR, 19:99'],
        ['next', 'Lowtide 1, 313 AR'],
      ]) {
        await send('post', '/api/events', world, event(id, at)).expect(201);
      }
      const list = (startTime: string, endTime: string) =>
        send('get', `/api/events?${new URLSearchParams({ startTime, endTime })}`, world);
      expect(ids((await list('Thaw 312 AR', 'Thaw 312 AR').expect(200)).body.data)).toEqual(['early', 'late']);
      expect(ids((await list('312 AR', '312 AR').expect(200)).body.data)).toEqual(['early', 'late']);
      expect(ids((await list('Thaw 30, 312 AR', 'Thaw 30, 312 AR').expect(200)).body.data)).toEqual(['late']);
      const refused = await list('1871', '1871').expect(400);
      expect(refused.body.error.message).toMatch(/Gregorian year, which is no year of this world/);
      const filters = { timeRange: { start: 'Thaw 312 AR', end: 'Thaw 312 AR' } };
      const sync = await send('post', '/api/export/sync', world, { scope: 'filtered', filters }).expect(200);
      const document = sync.body.data?.export ?? sync.body.data ?? sync.body;
      expect(ids(document.data.events)).toEqual(['early', 'late']);
    });
  });

  // ── #172 ────────────────────────────────────────────────────────────────
  describe('smaller answers (#172)', () => {
    it('stores a batch link’s weight and confidence of 0 as 0', async () => {
      const g = await newGraph();
      for (const id of ['a', 'b', 'c']) await send('post', '/api/events', g, event(id, '1800-01-01')).expect(201);
      const zero = { weight: 0, confidence: 0, evidence: 'e' };
      await send('post', '/api/batch/relationships', g, {
        relationships: [{ cause_event_id: 'a', effect_event_id: 'b', ...zero }],
      }).expect(201);
      await send('post', '/api/batch/transaction', g, {
        operations: [{ type: 'create_relationship', data: { cause_event_id: 'b', effect_event_id: 'c', ...zero } }],
      }).expect(200);
      const links = (await exportOf(g)).data.causalRelationships;
      expect(links.map(({ weight, confidence }) => [weight, confidence])).toEqual([
        [0, 0],
        [0, 0],
      ]);
    });

    it('PUT /causal/link takes `strength`, and refuses an update of nothing', async () => {
      const g = await newGraph();
      for (const id of ['a', 'b']) await send('post', '/api/events', g, event(id, '1800-01-01')).expect(201);
      await send('post', '/api/causal/link', g, link('a', 'b')).expect(201);
      const put = (relationship: unknown) =>
        send('put', '/api/causal/link', g, { causeEventId: 'a', effectEventId: 'b', relationship });
      expect((await put({ strength: 0.9 }).expect(200)).body.data.relationship.weight).toBe(0.9);
      const before = await versionOf(g);
      await put({}).expect(400);
      await put({ power: 1 }).expect(400);
      expect(await versionOf(g)).toBe(before);
    });

    it('GET /arcs applies every filter together, with a total of what they match', async () => {
      const g = await newGraph();
      for (let i = 0; i < 9; i++) {
        await send('post', '/api/arcs', g, {
          id: `r${i}`,
          name: `R${i}`,
          start_time: `18${i}0`,
          end_time: `18${i}5`,
          level: 0,
        }).expect(201);
      }
      await send('post', '/api/arcs', g, {
        id: 'child',
        name: 'Child',
        start_time: '1811',
        end_time: '1812',
        parent_arc_id: 'r1',
      }).expect(201);
      const list = async (query: string) => (await send('get', `/api/arcs?${query}`, g).expect(200)).body;
      const range = await list('startTime=1810&endTime=1820&limit=1');
      expect(range.pagination).toMatchObject({ total: 3, hasMore: true });
      expect(ids((await list('startTime=1810&endTime=1820&level=0')).data)).toEqual(['r1', 'r2']);
      expect((await list('startTime=1810&endTime=1820&level=1')).pagination).toMatchObject({
        total: 1,
        hasMore: false,
      });
      expect(ids((await list('startTime=1880')).data)).toEqual(['r8']);
      expect(ids((await list('endTime=1809')).data)).toEqual(['r0']);
      expect((await list('startTime=1880')).filters.timeRange).toEqual({ startTime: '1880', endTime: null });
      for (const bad of ['startTime=garbage', 'endTime=garbage', 'startTime=1820&endTime=1810']) {
        await send('get', `/api/arcs?${bad}`, g).expect(400);
      }
    });

    it('GET /temporal/overlaps pages the arcs of the level asked for', async () => {
      const g = await newGraph();
      for (let i = 0; i < 6; i++) {
        await send('post', '/api/arcs', g, {
          id: `r${i}`,
          name: `R${i}`,
          start_time: `18${i}0`,
          end_time: `18${i}9`,
          level: 0,
        }).expect(201);
      }
      await send('post', '/api/arcs', g, {
        id: 'child',
        name: 'Child',
        start_time: '1855',
        end_time: '1856',
        parent_arc_id: 'r5',
      }).expect(201);
      const page = await send('get', '/api/temporal/overlaps?startTime=1700&endTime=2000&level=1&limit=1', g).expect(
        200
      );
      expect(ids(page.body.data)).toEqual(['child']);
      expect(page.body.pagination).toMatchObject({ total: 1, hasMore: false });
      const roots = await send('get', '/api/temporal/overlaps?startTime=1700&endTime=2000&level=0&limit=4', g).expect(
        200
      );
      expect(roots.body.pagination).toMatchObject({ total: 6, hasMore: true });
    });

    it('refuses metadata that is no object, and an operation that is none, with a 400', async () => {
      const g = await newGraph();
      for (const metadata of ['x', 5, [1]]) {
        const label = JSON.stringify(metadata);
        expect((await send('post', '/api/events', g, event('e', '1900', metadata))).status, label).toBe(400);
        expect((await send('post', '/api/arcs', g, { ...victorian, metadata })).status, label).toBe(400);
      }
      for (const operations of [[null], ['x'], [5]]) {
        await send('post', '/api/batch/transaction', g, { operations }).expect(400);
      }
      await send('post', '/api/batch/events', g, { events: [null] }).then((r) => expect(r.status).toBeLessThan(500));
      expect((await send('get', '/api/events', g)).body.pagination.total).toBe(0);
    });

    it('records no version for a PUT that changes nothing, and refuses one that names no field', async () => {
      const g = await newGraph();
      await send('post', '/api/events', g, event('e', '1900-01-01', { b: 1, a: 2 })).expect(201);
      await send('post', '/api/arcs', g, victorian).expect(201);
      const before = await versionOf(g);
      const read = (await send('get', '/api/events/e', g)).body.data;
      for (const body of [{}, { actor: null }, { actor: 'A' }, read, { metadata: { a: 2, b: 1 } }]) {
        await send('put', '/api/events/e', g, body).expect(200);
      }
      for (const body of [{}, { name: 'Victorian' }, (await send('get', '/api/arcs/v', g)).body.data]) {
        await send('put', '/api/arcs/v', g, body).expect(200);
      }
      for (const body of [[1, 2], { foo: 1 }]) {
        await send('put', '/api/events/e', g, body).expect(400);
        await send('put', '/api/arcs/v', g, body).expect(400);
      }
      await send('put', '/api/arcs/v', g, { parentArcId: 'v' }).expect(400);
      await send('post', '/api/arcs', g, { ...victorian, id: 'w', parent_arc_id: 5 }).expect(400);
      expect(await versionOf(g)).toBe(before);
      await send('put', '/api/events/e', g, { actor: 'C' }).expect(200);
      expect(await versionOf(g)).toBe(before + 1);
    });

    it('GET /temporal/gaps answers the stretches with nothing in them', async () => {
      const g = await newGraph();
      await send('post', '/api/events', g, event('one', '1810-01-01')).expect(201);
      // Known to the year: the rest of 1820 is no gap.
      await send('post', '/api/events', g, event('two', '1820')).expect(201);
      await send('post', '/api/arcs', g, {
        id: 'x',
        name: 'X',
        start_time: '1805',
        end_time: '1815',
        level: 0,
      }).expect(201);
      const gaps = async (query: string) =>
        (await send('get', `/api/temporal/gaps?startTime=1800&endTime=1829&${query}`, g).expect(200)).body;
      const day = 86_400_000;
      const found = await gaps('');
      expect(found.data.note).toBeUndefined();
      expect(found.data.gaps).toEqual([
        {
          start: '1800-01-01T00:00:00.000Z',
          end: '1810-01-01T00:00:00.000Z',
          durationMs: 3652 * day,
          previous: null,
          next: { id: 'one', name: 'Event one' },
        },
        {
          start: '1810-01-01T00:00:00.000Z',
          end: '1820-01-01T00:00:00.000Z',
          durationMs: 3652 * day,
          previous: { id: 'one', name: 'Event one' },
          next: { id: 'two', name: 'Event two' },
        },
        {
          start: '1821-01-01T00:00:00.000Z',
          end: '1830-01-01T00:00:00.000Z',
          durationMs: 3287 * day,
          previous: { id: 'two', name: 'Event two' },
          next: null,
        },
      ]);
      expect(found.pagination).toMatchObject({ total: 3, hasMore: false });
      expect((await gaps(`minGapDuration=${3500 * day}`)).data.gaps).toHaveLength(2);
      const page = await gaps('limit=1&offset=1');
      expect(page.data.gaps[0].next.id).toBe('two');
      expect(page.pagination).toMatchObject({ total: 3, hasMore: true });
      expect(
        (await gaps('type=arcs')).data.gaps.map((gap: { start: string; end: string }) => [gap.start, gap.end])
      ).toEqual([
        ['1800-01-01T00:00:00.000Z', '1805-01-01T00:00:00.000Z'],
        ['1815-12-31T23:59:59.999Z', '1830-01-01T00:00:00.000Z'],
      ]);
    });

    it('GET /temporal/timeline no longer claims a granularity', async () => {
      const g = await newGraph();
      const answer = await send('get', '/api/temporal/timeline?startTime=1800&endTime=1900', g).expect(200);
      expect(answer.body.data).not.toHaveProperty('granularity');
      expect(answer.body.filters).not.toHaveProperty('granularity');
    });

    it('the two temporal checks answer isValid false, with ISO dates', async () => {
      const g = await newGraph();
      await send('post', '/api/arcs', g, victorian).expect(201);
      await send('post', '/api/arcs', g, { ...victorian, id: 'big', start_time: '1000' }).expect(201);
      await send('post', '/api/events', g, event('e', '1200-01-01')).expect(201);
      const placed = await send('post', '/api/temporal/validate-event', g, {
        eventId: 'e',
        arcIds: ['v', 'big'],
      }).expect(200);
      expect(placed.body.data.overallValid).toBe(false);
      expect(placed.body.data.validations.map((v: { isValid: boolean }) => v.isValid)).toEqual([false, true]);
      expect(placed.body.data.validations[0].message).toMatch(/1200-01-01/);
      expect(placed.body.data.validations[0].message).not.toMatch(/GMT/);
      const nested = await send('post', '/api/temporal/validate-arc-nesting', g, {
        parentArcId: 'v',
        childArcId: 'big',
      }).expect(200);
      expect(nested.body.data.isValid).toBe(false);
      expect(nested.body.data.message).toMatch(/does not lie within/);
    });

    it('POST /graphs/{id}/merge needs only the source', async () => {
      const g = await newGraph();
      await send('post', '/api/events', g, event('e', '1900')).expect(201);
      const branch = await container.graphService.branchGraph(g, { name: 'Branch' } as never);
      const branchId =
        (branch as { id?: string; graph?: { id: string } }).id ??
        (branch as never as { graph: { id: string } }).graph.id;
      await send('post', '/api/events', branchId, event('f', '1901')).expect(201);
      await send('post', `/api/graphs/${g}/merge`, g, { sourceGraphId: branchId }).expect(200);
      expect((await send('get', '/api/events', g)).body.pagination.total).toBe(2);
      // With a conflict, it is refused and named, as under `manual`.
      await send('put', '/api/events/e', g, { actor: 'X' }).expect(200);
      await send('put', '/api/events/e', branchId, { actor: 'Y' }).expect(200);
      const refused = await send('post', `/api/graphs/${g}/merge`, g, { sourceGraphId: branchId }).expect(409);
      expect(refused.body.conflicts).toHaveLength(1);
    });

    it('POST /import goes into the graph it names when it gives no mode', async () => {
      const source = await newGraph('Source');
      await send('post', '/api/events', source, event('e', '1900')).expect(201);
      const data = JSON.parse(JSON.stringify(await exportOf(source)));
      const target = await newGraph('Target');
      const preview = await send('post', '/api/import/preview', source, { data, targetGraphId: source }).expect(200);
      expect(preview.body.conflicts).toHaveLength(1);
      const countGraphs = async () => (await container.graphRepository.findAll()).total;
      const before = await countGraphs();
      const done = await send('post', '/api/import', target, { data, targetGraphId: target }).expect(201);
      expect(done.body.graphId).toBe(target);
      expect((await send('get', '/api/events', target)).body.pagination.total).toBe(1);
      expect(await countGraphs()).toBe(before);
      const nowhere = await send('post', '/api/import', target, { data, targetGraphId: 'graph_nope' });
      expect(nowhere.status).toBe(404);
      expect(await countGraphs()).toBe(before);
    });
  });
});
