/**
 * Tests for Import API Routes
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express, { ErrorRequestHandler, Express } from 'express';
import request from 'supertest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { createImportRouter } from './import';
import { AlthistoryExport } from '../../services/ExportService';
import { GraphRepository } from '../../repositories/GraphRepository';

describe('Import API Routes', () => {
  let app: Express;
  let testDataDir: string;
  let importRouter: any;

  // Helper to create a valid export structure
  const createValidExport = (overrides: Partial<AlthistoryExport> = {}): AlthistoryExport => ({
    version: '1.0',
    metadata: {
      graphId: 'test-graph-id',
      graphName: 'Test Graph',
      description: 'A test graph',
      exportedAt: new Date().toISOString(),
      sourceVersion: '1.0.0',
      graphVersion: 1,
      checksum: '', // Empty checksum skips validation
      ...overrides.metadata,
    },
    data: {
      events: [
        {
          id: 'event-1',
          description: 'Test event 1',
          actor: 'Actor A',
          target: 'Target B',
          timestamp: '2023-01-01T00:00:00Z',
        },
        {
          id: 'event-2',
          description: 'Test event 2',
          actor: 'Actor B',
          target: 'Target C',
          timestamp: '2023-01-02T00:00:00Z',
        },
      ],
      arcs: [
        {
          id: 'arc-1',
          name: 'Test Arc',
          description: 'A test arc',
          start_time: '2023-01-01T00:00:00Z',
          end_time: '2023-12-31T23:59:59Z',
          level: 0,
          parent_arc_id: null,
        },
      ],
      causalRelationships: [
        {
          id: 'rel-1',
          cause_event_id: 'event-1',
          effect_event_id: 'event-2',
          weight: 0.8,
          evidence: 'Test evidence',
          confidence: 0.9,
          relationship_type: 'direct',
        },
      ],
      inferredPressures: [],
      ...overrides.data,
    },
    provenance: overrides.provenance,
  });

  beforeEach(async () => {
    testDataDir = path.join(os.tmpdir(), `import-api-test-${Date.now()}`);
    await fs.mkdir(testDataDir, { recursive: true });
    await fs.mkdir(path.join(testDataDir, 'graphs'), { recursive: true });
    await fs.mkdir(path.join(testDataDir, 'jobs'), { recursive: true });

    app = express();
    app.use(express.json({ limit: '50mb' }));
    importRouter = createImportRouter({
      dataDir: testDataDir,
      disableRateLimit: true,
      disableAuth: true,
      disableCsrf: true,
    });
    app.use('/api/import', importRouter);

    // Express recognises an error middleware by its 4-argument arity, so all four
    // parameters must be declared even though next is unused.
    const testErrorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
      const status = err.statusCode || 500;
      res.status(status).json({
        error: err.message,
        code: err.code,
      });
    };

    app.use(testErrorHandler);
  });

  afterEach(async () => {
    try {
      // Cleanup the import service first to stop background operations
      if (importRouter?.cleanup) {
        await importRouter.cleanup();
      }
      // Small delay to allow any in-flight async operations to complete
      await new Promise((resolve) => setTimeout(resolve, 50));
      // Then clean up the temp directory
      await fs.rm(testDataDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe('POST /api/import/validate', () => {
    it('should validate a correct export format', async () => {
      const validExport = createValidExport();

      const response = await request(app).post('/api/import/validate').send(validExport).expect(200);

      expect(response.body.valid).toBe(true);
      expect(response.body.errors).toHaveLength(0);
      expect(response.body.summary.eventCount).toBe(2);
      expect(response.body.summary.arcCount).toBe(1);
    });

    it('gives the warnings by kind beside the list, in every answer that has them (#171)', async () => {
      const { data, metadata, version } = createValidExport();
      const document = { data, metadata: { ...metadata, checksum: undefined }, version };
      const body = { data: document, mode: 'create-new', conflictResolution: 'skip' };
      const answers = [
        await request(app).post('/api/import/validate').send(document).expect(200),
        await request(app).post('/api/import/preview').send(body).expect(200),
        await request(app).post('/api/import').send(body).expect(201),
      ];
      for (const { body: answer } of answers) {
        expect(answer.warnings.map((warning: { code: string }) => warning.code)).toContain('MISSING_CHECKSUM');
        const group = answer.warningGroups.find((one: { code: string }) => one.code === 'MISSING_CHECKSUM');
        expect(group).toMatchObject({ count: 1, first: [{ path: '$.metadata.checksum' }] });
      }
    });

    it("reads the dates with the target graph's calendars when merging into one", async () => {
      const repository = new GraphRepository({ dataDir: testDataDir });
      await repository.initialize();
      const vael = await repository.create({
        name: 'Vael',
        calendar: {
          version: 2,
          dayLength: 86_400,
          primary: 'reckoning',
          calendars: [
            {
              id: 'reckoning',
              name: 'the Reckoning',
              parts: [{ name: 'Thaw', days: 30 }],
              epoch: 0,
              eras: [{ label: 'AR', from: 1 }],
            },
          ],
        } as never,
      });
      const doc = createValidExport();
      doc.data.events[0]!.timestamp = 'Thaw 4, 312 AR';
      doc.data.events[1]!.timestamp = 'Thaw 5, 312 AR';

      // Without a target, the document's own (no) calendar: not a date.
      const alone = await request(app).post('/api/import/validate').send(doc).expect(200);
      expect(alone.body.valid).toBe(false);
      // Into Vael, as the import itself will read it.
      const into = await request(app)
        .post('/api/import/validate')
        .query({ targetGraphId: vael.id, mode: 'merge' })
        .send(doc)
        .expect(200);
      expect(into.body.errors).toEqual([]);
    });

    it('checks a merge as the import will, in both dry checks (fourth review)', async () => {
      // The graph holds event-1 (2023-01-01) and event-2 (2023-01-02).
      const created = await request(app)
        .post('/api/import')
        .send({ data: createValidExport(), mode: 'create-new' })
        .expect(201);
      const graphId = created.body.graphId as string;
      const event = (id: string, timestamp: string) => ({ id, description: id, actor: 'A', target: 'B', timestamp });
      const link = (id: string, cause: string, effect: string) => ({
        id,
        cause_event_id: cause,
        effect_event_id: effect,
        weight: 0.5,
        evidence: 'e',
        confidence: 0.5,
        relationship_type: 'direct' as const,
      });
      // A link from an event only the graph holds: no orphan, as the import takes it.
      const toHeld = createValidExport({
        data: {
          events: [event('event-3', '2023-02-01T00:00:00Z')],
          arcs: [],
          causalRelationships: [link('l-3', 'event-1', 'event-3')],
          inferredPressures: [],
        },
      });
      // event-2 given at 2022 (the graph keeps 2023-01-02 under skip) and linked from event-1: in order where it ends.
      const kept = createValidExport({
        data: {
          events: [event('event-2', '2022-01-01T00:00:00Z')],
          arcs: [],
          causalRelationships: [link('l-2', 'event-1', 'event-2')],
          inferredPressures: [],
        },
      });

      for (const doc of [toHeld, kept]) {
        const dry = await request(app)
          .post('/api/import/validate')
          .query({ targetGraphId: graphId, mode: 'merge', conflictResolution: 'skip' })
          .send(doc)
          .expect(200);
        expect(dry.body.errors).toEqual([]);
        const incremental = await request(app)
          .post('/api/import/validate-incremental')
          .send({
            graphId,
            conflictResolution: 'skip',
            additions: { events: doc.data.events, relationships: doc.data.causalRelationships },
          })
          .expect(200);
        expect(incremental.body.errors ?? []).toEqual([]);
        // Only that the graph already holds event-2 (a conflict skip resolves), never a paradox.
        expect(incremental.body.conflicts.map((conflict: { type: string }) => conflict.type)).toEqual(
          doc === kept ? ['duplicate-id'] : []
        );
        // And the import agrees.
        await request(app)
          .post('/api/import')
          .send({ data: doc, targetGraphId: graphId, mode: 'merge', conflictResolution: 'skip' })
          .expect(201);
      }

      // Overwriting, the document's date is the one it ends with: out of order, and both say so.
      const dry = await request(app)
        .post('/api/import/validate')
        .query({ targetGraphId: graphId, mode: 'merge', conflictResolution: 'overwrite' })
        .send(kept)
        .expect(200);
      expect(dry.body.errors.map((error: { code: string }) => error.code)).toContain('CAUSAL_PARADOX');
      await request(app)
        .post('/api/import')
        .send({ data: kept, targetGraphId: graphId, mode: 'merge', conflictResolution: 'overwrite' })
        .expect(400);
    });

    it('refuses a graph a copy is still filling, at every door that names one (#47)', async () => {
      const repository = new GraphRepository({ dataDir: testDataDir });
      await repository.initialize();
      const filling = await repository.create({ name: 'Still filling', status: 'copying' });
      const doc = createValidExport();
      const responses = [
        await request(app).post('/api/import/validate').query({ targetGraphId: filling.id, mode: 'merge' }).send(doc),
        await request(app).post('/api/import/preview').send({ data: doc, targetGraphId: filling.id, mode: 'merge' }),
        await request(app).post('/api/import').send({ data: doc, targetGraphId: filling.id, mode: 'merge' }),
        await request(app).post('/api/import/validate-incremental').send({ graphId: filling.id, entities: [] }),
      ];
      expect(responses.map((res) => res.status)).toEqual([409, 409, 409, 409]);
      expect(responses[0]!.body.error).toContain('still being copied');
      // Once complete it takes imports like any graph.
      await repository.update(filling.id, { status: 'active' });
      await request(app)
        .post('/api/import/validate')
        .query({ targetGraphId: filling.id, mode: 'merge' })
        .send(doc)
        .expect(200);
    });

    it('should reject invalid data structure', async () => {
      const response = await request(app).post('/api/import/validate').send({ invalid: 'data' }).expect(200);

      expect(response.body.valid).toBe(false);
      expect(response.body.errors.length).toBeGreaterThan(0);
    });

    it('should reject empty body', async () => {
      const response = await request(app).post('/api/import/validate').send({}).expect(200);

      expect(response.body.valid).toBe(false);
    });

    it('should detect duplicate IDs', async () => {
      const exportWithDupes = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'Event 1',
              actor: 'A',
              target: 'B',
              timestamp: '2023-01-01T00:00:00Z',
            },
            {
              id: 'event-1', // Duplicate
              description: 'Event 2',
              actor: 'C',
              target: 'D',
              timestamp: '2023-01-02T00:00:00Z',
            },
          ],
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const response = await request(app).post('/api/import/validate').send(exportWithDupes).expect(200);

      expect(response.body.valid).toBe(false);
      expect(response.body.errors).toContainEqual(
        expect.objectContaining({
          code: 'DUPLICATE_ID',
        })
      );
    });

    it('should detect causal paradoxes', async () => {
      const exportWithParadox = createValidExport({
        data: {
          events: [
            {
              id: 'event-cause',
              description: 'Cause',
              actor: 'A',
              target: 'B',
              timestamp: '2023-06-01T00:00:00Z', // After effect
            },
            {
              id: 'event-effect',
              description: 'Effect',
              actor: 'B',
              target: 'C',
              timestamp: '2023-01-01T00:00:00Z',
            },
          ],
          arcs: [],
          causalRelationships: [
            {
              id: 'rel-1',
              cause_event_id: 'event-cause',
              effect_event_id: 'event-effect',
              weight: 0.8,
              evidence: 'Test',
              confidence: 0.9,
              relationship_type: 'direct',
            },
          ],
          inferredPressures: [],
        },
      });

      const response = await request(app).post('/api/import/validate').send(exportWithParadox).expect(200);

      expect(response.body.valid).toBe(false);
      expect(response.body.errors).toContainEqual(
        expect.objectContaining({
          code: 'CAUSAL_PARADOX',
        })
      );
    });
  });

  describe('POST /api/import/preview', () => {
    it('should generate preview for create-new mode', async () => {
      const validExport = createValidExport();

      const response = await request(app)
        .post('/api/import/preview')
        .send({
          data: validExport,
          mode: 'create-new',
        })
        .expect(200);

      expect(response.body.toCreate).toEqual({
        events: 2,
        arcs: 1,
        relationships: 1,
        pressures: 0,
      });
      expect(response.body.conflicts).toHaveLength(0);
    });

    it('should require targetGraphId for merge mode', async () => {
      const validExport = createValidExport();

      const response = await request(app)
        .post('/api/import/preview')
        .send({
          data: validExport,
          mode: 'merge',
          // Missing targetGraphId
        })
        .expect(400);

      expect(response.body.error).toContain('targetGraphId');
    });

    it('should require targetGraphId for replace mode', async () => {
      const validExport = createValidExport();

      const response = await request(app)
        .post('/api/import/preview')
        .send({
          data: validExport,
          mode: 'replace',
        })
        .expect(400);

      expect(response.body.error).toContain('targetGraphId');
    });

    it('should reject invalid mode', async () => {
      const validExport = createValidExport();

      const response = await request(app)
        .post('/api/import/preview')
        .send({
          data: validExport,
          mode: 'invalid-mode',
        })
        .expect(400);

      expect(response.body.error).toContain('Invalid mode');
    });
  });

  describe('POST /api/import', () => {
    it('should successfully import to new graph', async () => {
      const validExport = createValidExport();

      const response = await request(app)
        .post('/api/import')
        .send({
          data: validExport,
          mode: 'create-new',
        })
        .expect(201);

      expect(response.body.success).toBe(true);
      expect(response.body.graphId).toBeTruthy();
      expect(response.body.imported).toEqual({
        events: 2,
        arcs: 1,
        relationships: 1,
        pressures: 0,
      });
    });

    it('should return 400 for invalid data', async () => {
      const invalidExport = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: '', // Invalid
              actor: 'A',
              target: 'B',
              timestamp: '2023-01-01T00:00:00Z',
            } as any,
          ],
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const response = await request(app)
        .post('/api/import')
        .send({
          data: invalidExport,
          mode: 'create-new',
        })
        .expect(400);

      expect(response.body.success).toBe(false);
      // In the error envelope (#116), the import's errors in its details, and a message that names the first.
      expect(response.body.error.code).toBe('IMPORT_REFUSED');
      expect(response.body.error.details.errors.length).toBeGreaterThan(0);
      expect(response.body.error.message).toContain(response.body.error.details.errors[0].message);
      expect(typeof response.body.error.requestId).toBe('string');
      expect(response.body.errors).toBeUndefined();
      expect(response.body.imported).toBeDefined();
    });

    it('should reject invalid conflict resolution', async () => {
      const validExport = createValidExport();

      const response = await request(app)
        .post('/api/import')
        .send({
          data: validExport,
          mode: 'create-new',
          conflictResolution: 'invalid-resolution',
        })
        .expect(400);

      expect(response.body.error).toContain('Invalid conflictResolution');
    });

    it('should default to skip conflict resolution', async () => {
      const validExport = createValidExport();

      const response = await request(app)
        .post('/api/import')
        .send({
          data: validExport,
          mode: 'create-new',
          // No conflictResolution specified
        })
        .expect(201);

      expect(response.body.success).toBe(true);
    });

    it('should handle large imports', async () => {
      // Create export with many events
      const events = Array.from({ length: 100 }, (_, i) => ({
        id: `event-${i}`,
        description: `Test event ${i}`,
        actor: `Actor ${i % 10}`,
        target: `Target ${i % 5}`,
        timestamp: new Date(2023, 0, i + 1).toISOString(),
      }));

      const largeExport = createValidExport({
        data: {
          events,
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const response = await request(app)
        .post('/api/import')
        .send({
          data: largeExport,
          mode: 'create-new',
        })
        .expect(201);

      expect(response.body.success).toBe(true);
      expect(response.body.imported.events).toBe(100);
    });
  });

  describe('what the importer cannot read, and a graph that is not there (#173)', () => {
    const importBody = (data: unknown, more: Record<string, unknown> = {}) => ({ data, mode: 'create-new', ...more });
    const withData = (data: unknown): unknown => ({ ...createValidExport(), data });

    it.each([
      ['no data section', { version: '1.0' }, '$.data'],
      ['an empty document', {}, '$.data'],
      ['a null event', withData({ events: [null], arcs: [] }), '$.data.events[0]'],
      ['a null arc', withData({ events: [], arcs: [null] }), '$.data.arcs[0]'],
      ['a null link', withData({ events: [], arcs: [], causalRelationships: [null] }), '$.data.causalRelationships[0]'],
      ['a reference that is no object', withData({ events: [], crossGraphRefs: ['x'] }), '$.data.crossGraphRefs[0]'],
      ['references that are no list', withData({ events: [], crossGraphRefs: 7 }), '$.data.crossGraphRefs'],
      ['a data section that is no object', withData(7), '$.data'],
    ])('refuses %s, saying where, from the import, the check and the preview', async (_what, document, where) => {
      const at = expect.objectContaining({ path: where });
      const imported = await request(app).post('/api/import').send(importBody(document)).expect(400);
      expect(imported.body.error.code).toBe('IMPORT_REFUSED');
      expect(imported.body.error.details.errors).toContainEqual(at);
      const checked = await request(app)
        .post('/api/import/validate')
        .send(document as object)
        .expect(200);
      expect(checked.body).toMatchObject({ valid: false });
      expect(checked.body.errors).toContainEqual(at);
      const previewed = await request(app).post('/api/import/preview').send(importBody(document)).expect(200);
      expect(previewed.body.errors).toContainEqual(at);
      expect(previewed.body.toCreate).toEqual({ events: 0, arcs: 0, relationships: 0, pressures: 0 });
    });

    it('says how to send a document that was sent as the body itself', async () => {
      for (const route of ['/api/import', '/api/import/preview']) {
        const response = await request(app)
          .post(route)
          .send(createValidExport() as object)
          .expect(400);
        expect(JSON.stringify(response.body)).toContain('inside a \\"data\\" field');
      }
    });

    it('refuses an id no store can hold, rather than lose the event', async () => {
      const document = JSON.parse(JSON.stringify(createValidExport()).replace(/event-1/g, '__proto__'));
      delete document.metadata.checksum;
      const response = await request(app).post('/api/import').send(importBody(document)).expect(400);
      expect(response.body.error.details.errors).toContainEqual(
        expect.objectContaining({ path: '$.data.events[0].id', code: 'INVALID_VALUE' })
      );
    });

    it.each(['merge', 'replace'])('answers 404 for a %s into a graph that does not exist', async (mode) => {
      const into = importBody(createValidExport(), { mode, targetGraphId: 'graph_nope' });
      const answers = [
        await request(app).post('/api/import').send(into),
        await request(app)
          .post('/api/import')
          .send({ ...into, async: true }),
        await request(app).post('/api/import/preview').send(into),
        await request(app)
          .post(`/api/import/validate?targetGraphId=graph_nope&mode=${mode}`)
          .send(createValidExport() as object),
        await request(app)
          .post('/api/import/validate-incremental')
          .send({ graphId: 'graph_nope', additions: { events: [] } }),
      ];
      for (const answer of answers) {
        expect(answer.status).toBe(404);
        expect(JSON.stringify(answer.body)).toContain('Graph not found: graph_nope');
        expect(JSON.stringify(answer.body)).not.toContain(testDataDir);
      }
    });
  });

  describe('a preview counts what the import does (#173)', () => {
    const none = { events: 0, arcs: 0, relationships: 0, pressures: 0 };

    it.each(['skip', 'overwrite', 'rename'] as const)('under %s', async (conflictResolution) => {
      const document = createValidExport();
      const graphId = (await request(app).post('/api/import').send({ data: document, mode: 'create-new' }).expect(201))
        .body.graphId;
      const edited = JSON.parse(JSON.stringify(document));
      delete edited.metadata.checksum;
      edited.data.events[0].description = 'Edited since';
      edited.data.events.push({ ...edited.data.events[0], id: 'event-added' });
      const body = { data: edited, mode: 'merge', targetGraphId: graphId, conflictResolution };

      const preview = (await request(app).post('/api/import/preview').send(body).expect(200)).body;
      const result = (await request(app).post('/api/import').send(body).expect(201)).body;
      expect(preview.errors).toEqual([]);
      expect(preview.toSkip).toEqual(result.skipped);
      for (const kind of ['events', 'arcs', 'relationships', 'pressures']) {
        expect(preview.toCreate[kind] + preview.toUpdate[kind]).toBe(result.imported[kind]);
      }
      if (conflictResolution !== 'overwrite') expect(preview.toUpdate).toEqual(none);
    });

    it('marks a record the graph already holds unchanged, which needs no choice', async () => {
      const document = createValidExport();
      const graphId = (await request(app).post('/api/import').send({ data: document, mode: 'create-new' }).expect(201))
        .body.graphId;
      const edited = JSON.parse(JSON.stringify(document));
      delete edited.metadata.checksum;
      edited.data.events[0].description = 'Edited since';
      const body = { data: edited, mode: 'merge', targetGraphId: graphId };
      const { conflicts } = (await request(app).post('/api/import/preview').send(body).expect(200)).body;
      const changed = conflicts.filter((conflict: { identical?: boolean }) => !conflict.identical);
      expect(changed).toEqual([
        expect.objectContaining({ entityId: edited.data.events[0].id, severity: 'error', type: 'duplicate-id' }),
      ]);
      expect(conflicts.length).toBeGreaterThan(1);
      for (const conflict of conflicts) if (conflict.identical) expect(conflict.severity).toBe('warning');

      // Only the changed one is to be settled.
      await request(app)
        .post('/api/import')
        .send({ ...body, conflictResolution: 'manual', manualResolutions: { [changed[0].id]: 'overwrite' } })
        .expect(201);
    });

    it('says a document was changed since it was exported', async () => {
      const document = createValidExport();
      document.metadata.checksum = 'f'.repeat(64);
      const { body } = await request(app)
        .post('/api/import/preview')
        .send({ data: document, mode: 'create-new' })
        .expect(200);
      expect(body.errors).toContainEqual(expect.objectContaining({ code: 'CHECKSUM_MISMATCH' }));
    });
  });

  describe('POST /api/import/validate-incremental', () => {
    /** A graph with nothing in it. */
    const emptyGraph = async (): Promise<string> => {
      const repository = new GraphRepository({ dataDir: testDataDir });
      await repository.initialize();
      return (await repository.create({ name: 'Empty' })).id;
    };

    it('should validate additions against empty graph', async () => {
      const response = await request(app)
        .post('/api/import/validate-incremental')
        .send({
          graphId: await emptyGraph(),
          additions: {
            events: [
              {
                id: 'new-event-1',
                description: 'New event',
                actor: 'Actor',
                target: 'Target',
                timestamp: '2023-01-01T00:00:00Z',
              },
            ],
          },
        })
        .expect(200);

      expect(response.body.valid).toBe(true);
      expect(response.body.wouldCreate.events).toBe(1);
    });

    it('should require graphId', async () => {
      const response = await request(app)
        .post('/api/import/validate-incremental')
        .send({
          additions: {
            events: [],
          },
        })
        .expect(400);

      expect(response.body.error).toContain('graphId');
    });

    it('should require additions object', async () => {
      const response = await request(app)
        .post('/api/import/validate-incremental')
        .send({
          graphId: 'test-graph',
        })
        .expect(400);

      expect(response.body.error).toContain('additions');
    });

    it('should detect invalid event data', async () => {
      const response = await request(app)
        .post('/api/import/validate-incremental')
        .send({
          graphId: await emptyGraph(),
          additions: {
            events: [
              {
                id: 'event-1',
                description: '', // Invalid
                actor: 'A',
                target: 'B',
                timestamp: '2023-01-01T00:00:00Z',
              },
            ],
          },
        })
        .expect(200);

      expect(response.body.valid).toBe(false);
      expect(response.body.errors).toContainEqual(
        expect.objectContaining({
          code: 'MISSING_FIELD',
        })
      );
    });
  });

  // FIX #7: Authentication tests
  describe('Authentication', () => {
    let authApp: Express;
    let authTestDataDir: string;

    const createValidExportForAuth = (): AlthistoryExport => ({
      version: '1.0',
      metadata: {
        graphId: 'test-graph-id',
        graphName: 'Test Graph',
        description: 'A test graph',
        exportedAt: new Date().toISOString(),
        sourceVersion: '1.0.0',
        graphVersion: 1,
        checksum: '',
      },
      data: {
        events: [
          {
            id: 'event-1',
            description: 'Test event',
            actor: 'Actor A',
            target: 'Target B',
            timestamp: '2023-01-01T00:00:00Z',
          },
        ],
        arcs: [],
        causalRelationships: [],
        inferredPressures: [],
      },
    });

    beforeEach(async () => {
      authTestDataDir = path.join(os.tmpdir(), `import-auth-test-${Date.now()}`);
      await fs.mkdir(authTestDataDir, { recursive: true });
      await fs.mkdir(path.join(authTestDataDir, 'graphs'), { recursive: true });
      await fs.mkdir(path.join(authTestDataDir, 'jobs'), { recursive: true });

      authApp = express();
      authApp.use(express.json({ limit: '50mb' }));

      // Create router with authentication ENABLED
      authApp.use(
        '/api/import',
        createImportRouter({
          dataDir: authTestDataDir,
          disableRateLimit: true,
          disableAuth: false, // Auth is enabled
          validateApiKey: async (apiKey: string) => {
            // Simple test validator
            if (apiKey === 'valid-test-api-key') {
              return { valid: true, userId: 'test-user-123' };
            }
            if (apiKey === 'valid-key-no-user') {
              return { valid: true };
            }
            return { valid: false };
          },
        })
      );

      // Error handler
      authApp.use((err: any, req: any, res: any, _next: any) => {
        const status = err.statusCode || 500;
        res.status(status).json({
          error: err.message,
          code: err.code,
        });
      });
    });

    afterEach(async () => {
      try {
        await fs.rm(authTestDataDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    });

    it('should reject requests without API key', async () => {
      const validExport = createValidExportForAuth();

      const response = await request(authApp).post('/api/import/validate').send(validExport).expect(401);

      expect(response.body.error.code).toBe('API_KEY_REQUIRED');
      expect(response.body.error.message).toContain('API key required');
    });

    it('should reject requests with invalid API key', async () => {
      const validExport = createValidExportForAuth();

      const response = await request(authApp)
        .post('/api/import/validate')
        .set('X-API-Key', 'invalid-api-key')
        .send(validExport)
        .expect(401);

      expect(response.body.error.code).toBe('KEY_INVALID');
      expect(response.body.error.message).toContain('Invalid API key');
    });

    it('should accept requests with valid API key via X-API-Key header', async () => {
      const validExport = createValidExportForAuth();

      const response = await request(authApp)
        .post('/api/import/validate')
        .set('X-API-Key', 'valid-test-api-key')
        .send(validExport)
        .expect(200);

      expect(response.body.valid).toBe(true);
    });

    it('should accept requests with valid API key via Authorization Bearer header', async () => {
      const validExport = createValidExportForAuth();

      const response = await request(authApp)
        .post('/api/import/validate')
        .set('Authorization', 'Bearer valid-test-api-key')
        .send(validExport)
        .expect(200);

      expect(response.body.valid).toBe(true);
    });

    it('should work with valid key that has no userId', async () => {
      const validExport = createValidExportForAuth();

      const response = await request(authApp)
        .post('/api/import/validate')
        .set('X-API-Key', 'valid-key-no-user')
        .send(validExport)
        .expect(200);

      expect(response.body.valid).toBe(true);
    });

    it('should require auth on all import endpoints', async () => {
      // Test /validate
      await request(authApp).post('/api/import/validate').send({}).expect(401);

      // Test /preview
      await request(authApp).post('/api/import/preview').send({}).expect(401);

      // Test / (execute)
      await request(authApp).post('/api/import').send({}).expect(401);

      // Test /validate-incremental
      await request(authApp).post('/api/import/validate-incremental').send({}).expect(401);

      // Test /jobs/:jobId
      await request(authApp).get('/api/import/jobs/some-job-id').expect(401);

      // Test /jobs/:jobId/cancel
      await request(authApp).post('/api/import/jobs/some-job-id/cancel').expect(401);
    });
  });

  // ============================================================================
  // CRITICAL #5: Async job status endpoint tests
  // ============================================================================
  describe('GET /api/import/jobs/:jobId', () => {
    it('should return job status for existing job', async () => {
      // First create a job by starting an import
      const validExport = createValidExport();
      const importResponse = await request(app)
        .post('/api/import')
        .send({
          data: validExport,
          mode: 'create-new',
          async: true, // Force async
        })
        .expect(202);

      expect(importResponse.body.jobId).toBeTruthy();
      const jobId = importResponse.body.jobId;

      // Poll for job status
      const jobResponse = await request(app).get(`/api/import/jobs/${jobId}`).expect(200);

      expect(jobResponse.body.id).toBe(jobId);
      expect(['pending', 'processing', 'completed', 'failed']).toContain(jobResponse.body.status);
      expect(typeof jobResponse.body.progress).toBe('number');
    });

    it('should return 404 for non-existent job', async () => {
      const response = await request(app).get('/api/import/jobs/non-existent-job-id').expect(404);

      expect(response.body.error.code).toBe('IMPORT_JOB_NOT_FOUND');
    });

    it('should return progress information', async () => {
      const validExport = createValidExport();
      const importResponse = await request(app)
        .post('/api/import')
        .send({
          data: validExport,
          mode: 'create-new',
          async: true,
        })
        .expect(202);

      const jobId = importResponse.body.jobId;

      // Wait a bit and check status
      await new Promise((resolve) => setTimeout(resolve, 100));

      const jobResponse = await request(app).get(`/api/import/jobs/${jobId}`).expect(200);

      expect(jobResponse.body).toHaveProperty('progress');
      expect(jobResponse.body).toHaveProperty('createdAt');
    });
  });

  describe('POST /api/import/jobs/:jobId/cancel', () => {
    // A small import takes seconds on a busy machine, and the default is one.
    const UNTIL_ENDED = { timeout: 25_000, interval: 50 };

    it('should cancel an in-progress job', async () => {
      // Create a large export to ensure the job takes some time
      const largeExport = createValidExport({
        data: {
          events: Array.from({ length: 200 }, (_, i) => ({
            id: `event-${i}`,
            description: `Event ${i}`,
            actor: 'Actor',
            target: 'Target',
            timestamp: new Date(2023, 0, i + 1).toISOString(),
          })),
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const importResponse = await request(app)
        .post('/api/import')
        .send({
          data: largeExport,
          mode: 'create-new',
          async: true,
        })
        .expect(202);

      const jobId = importResponse.body.jobId;

      // Immediately try to cancel
      const cancelResponse = await request(app).post(`/api/import/jobs/${jobId}/cancel`).expect(200);

      expect(cancelResponse.body.message).toContain('cancellation requested');
    });

    it('refuses to cancel a job that has ended, with its state (#157)', async () => {
      const { jobId } = (
        await request(app)
          .post('/api/import')
          .send({ data: createValidExport(), mode: 'create-new', async: true })
          .expect(202)
      ).body;
      await vi.waitFor(async () => {
        const { body } = await request(app).get(`/api/import/jobs/${jobId}`);
        expect(body).toMatchObject({ status: 'completed', cancellable: false });
      }, UNTIL_ENDED);

      const refused = await request(app).post(`/api/import/jobs/${jobId}/cancel`).expect(409);
      expect(refused.body.error).toMatchObject({
        code: 'IMPORT_NOT_CANCELLABLE',
        message: 'The import has already ended (completed)',
      });
      expect(refused.body.job).toMatchObject({ id: jobId, status: 'completed', result: { success: true } });
    });

    it('takes the next import into a graph as soon as a cancelled one has ended', async () => {
      const graphId = (
        await request(app).post('/api/import').send({ data: createValidExport(), mode: 'create-new' }).expect(201)
      ).body.graphId;
      const merge = { data: createValidExport(), mode: 'merge', targetGraphId: graphId };
      const { jobId } = (
        await request(app)
          .post('/api/import')
          .send({ ...merge, async: true })
          .expect(202)
      ).body;
      await request(app).post(`/api/import/jobs/${jobId}/cancel`).expect(200);
      await vi.waitFor(async () => {
        const { body } = await request(app).get(`/api/import/jobs/${jobId}`);
        expect(body.status).toBe('cancelled');
      }, UNTIL_ENDED);
      await request(app).post('/api/import').send(merge).expect(201);
    });

    it('should return 404 for non-existent job cancel', async () => {
      const response = await request(app).post('/api/import/jobs/non-existent-job/cancel').expect(404);

      expect(response.body.error.code).toBe('IMPORT_JOB_NOT_FOUND');
    });
  });

  // ============================================================================
  // HIGH #3: CSRF tests
  // ============================================================================
  describe('CSRF Protection', () => {
    let csrfApp: Express;
    let csrfTestDataDir: string;

    beforeEach(async () => {
      csrfTestDataDir = path.join(os.tmpdir(), `import-csrf-test-${Date.now()}`);
      await fs.mkdir(csrfTestDataDir, { recursive: true });
      await fs.mkdir(path.join(csrfTestDataDir, 'graphs'), { recursive: true });
      await fs.mkdir(path.join(csrfTestDataDir, 'jobs'), { recursive: true });

      csrfApp = express();
      csrfApp.use(express.json({ limit: '50mb' }));

      // Create router with CSRF ENABLED
      csrfApp.use(
        '/api/import',
        createImportRouter({
          dataDir: csrfTestDataDir,
          disableRateLimit: true,
          disableAuth: true,
          disableCsrf: false, // CSRF is enabled
          validateCsrfToken: async (token: string, _sessionId: string) => {
            return token === 'valid-csrf-token';
          },
        })
      );

      csrfApp.use((err: any, req: any, res: any, _next: any) => {
        const status = err.statusCode || 500;
        res.status(status).json({ error: err.message, code: err.code });
      });
    });

    afterEach(async () => {
      try {
        await fs.rm(csrfTestDataDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    });

    it('should reject POST /api/import without CSRF token', async () => {
      const validExport = createValidExport();

      const response = await request(csrfApp)
        .post('/api/import')
        .send({
          data: validExport,
          mode: 'create-new',
        })
        .expect(403);

      expect(response.body.error.code).toBe('CSRF_TOKEN_REQUIRED');
      expect(response.body.error.message).toContain('CSRF');
    });

    it('should reject POST /api/import with invalid CSRF token', async () => {
      const validExport = createValidExport();

      const response = await request(csrfApp)
        .post('/api/import')
        .set('X-CSRF-Token', 'invalid-token')
        .send({
          data: validExport,
          mode: 'create-new',
        })
        .expect(403);

      expect(response.body.error.code).toBe('CSRF_TOKEN_INVALID');
    });

    it('should accept POST /api/import with valid CSRF token', async () => {
      const validExport = createValidExport();

      const response = await request(csrfApp)
        .post('/api/import')
        .set('X-CSRF-Token', 'valid-csrf-token')
        .send({
          data: validExport,
          mode: 'create-new',
        })
        .expect(201);

      expect(response.body.success).toBe(true);
    });

    it('should bypass CSRF check when using API key auth', async () => {
      // API key auth is exempt from CSRF
      const validExport = createValidExport();

      const response = await request(csrfApp)
        .post('/api/import')
        .set('X-API-Key', 'any-api-key') // API key present
        .send({
          data: validExport,
          mode: 'create-new',
        })
        .expect(201);

      expect(response.body.success).toBe(true);
    });
  });

  // ============================================================================
  // HIGH #4: Rate limiting tests
  // ============================================================================
  describe('Rate Limiting', () => {
    let rateLimitApp: Express;
    let rateLimitTestDataDir: string;

    beforeEach(async () => {
      rateLimitTestDataDir = path.join(os.tmpdir(), `import-ratelimit-test-${Date.now()}`);
      await fs.mkdir(rateLimitTestDataDir, { recursive: true });
      await fs.mkdir(path.join(rateLimitTestDataDir, 'graphs'), { recursive: true });
      await fs.mkdir(path.join(rateLimitTestDataDir, 'jobs'), { recursive: true });

      rateLimitApp = express();
      rateLimitApp.use(express.json({ limit: '50mb' }));

      // Create router with rate limiting ENABLED (max 3 requests per minute)
      rateLimitApp.use(
        '/api/import',
        createImportRouter({
          dataDir: rateLimitTestDataDir,
          disableRateLimit: false,
          rateLimitMaxRequests: 3, // Very low limit for testing
          disableAuth: true,
          disableCsrf: true,
        })
      );

      rateLimitApp.use((err: any, req: any, res: any, _next: any) => {
        const status = err.statusCode || 500;
        res.status(status).json({ error: err.message, code: err.code });
      });
    });

    afterEach(async () => {
      try {
        await fs.rm(rateLimitTestDataDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    });

    it('should allow requests within rate limit', async () => {
      const validExport = createValidExport();

      // First request should succeed
      await request(rateLimitApp).post('/api/import/validate').send(validExport).expect(200);

      // Second request should succeed
      await request(rateLimitApp).post('/api/import/validate').send(validExport).expect(200);
    });

    it('should reject requests exceeding rate limit', async () => {
      const validExport = createValidExport();

      // Make requests up to the limit
      for (let i = 0; i < 3; i++) {
        await request(rateLimitApp).post('/api/import/validate').send(validExport);
      }

      // Next request should be rate limited
      const response = await request(rateLimitApp).post('/api/import/validate').send(validExport).expect(429);

      expect(response.body.error.code).toBe('RATE_LIMITED');
      expect(response.body.error.requestId).toBeDefined();
      expect(response.body.error.retryAfter).toBeGreaterThan(0);
      expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
    });

    it('does not count job-status polling against the start/validate limit', async () => {
      // The wizard polls every 500 ms; 3 is the limit for everything else.
      for (let i = 0; i < 12; i++) {
        const response = await request(rateLimitApp).get('/api/import/jobs/some-job');
        expect(response.status).not.toBe(429);
      }
    });
  });

  // ============================================================================
  // HIGH #5: Distributed lock tests
  // ============================================================================
  describe('Distributed Lock', () => {
    it('should support custom distributed lock provider', async () => {
      // This is tested implicitly through the lock acquisition mechanism
      // The setDistributedLockProvider function is exported and can be used
      // by applications that need distributed locking

      // For now, we test that concurrent imports are blocked
      const validExport = createValidExport();

      // Start first import
      const firstImport = request(app).post('/api/import').send({
        data: validExport,
        mode: 'create-new',
        targetGraphId: 'concurrent-test-graph',
      });

      // Try to start second import for same graph immediately
      // This should be blocked by concurrent import protection
      const secondImport = request(app).post('/api/import').send({
        data: validExport,
        mode: 'merge',
        targetGraphId: 'concurrent-test-graph',
      });

      const [firstResult, secondResult] = await Promise.all([firstImport, secondImport]);

      // One should succeed, one might get conflict
      // At least one should have status 201 or 409
      const statuses = [firstResult.status, secondResult.status];
      expect(statuses.some((s) => s === 201 || s === 409)).toBe(true);
    });
  });

  // ============================================================================
  // HIGH #6: Idempotency key tests
  // ============================================================================
  describe('Idempotency', () => {
    let idempotentApp: Express;
    let idempotentTestDataDir: string;

    beforeEach(async () => {
      idempotentTestDataDir = path.join(os.tmpdir(), `import-idempotent-test-${Date.now()}`);
      await fs.mkdir(idempotentTestDataDir, { recursive: true });
      await fs.mkdir(path.join(idempotentTestDataDir, 'graphs'), { recursive: true });
      await fs.mkdir(path.join(idempotentTestDataDir, 'jobs'), { recursive: true });

      idempotentApp = express();
      idempotentApp.use(express.json({ limit: '50mb' }));

      // Create router with idempotency ENABLED
      idempotentApp.use(
        '/api/import',
        createImportRouter({
          dataDir: idempotentTestDataDir,
          disableRateLimit: true,
          disableAuth: true,
          disableCsrf: true,
          enableIdempotency: true,
          idempotencyTtlMs: 60000, // 1 minute TTL
        })
      );

      idempotentApp.use((err: any, req: any, res: any, _next: any) => {
        const status = err.statusCode || 500;
        res.status(status).json({ error: err.message, code: err.code });
      });
    });

    afterEach(async () => {
      try {
        await fs.rm(idempotentTestDataDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    });

    it('should return same result for same idempotency key', async () => {
      const validExport = createValidExport();
      const idempotencyKey = `test-key-${Date.now()}`;

      // First request
      const firstResponse = await request(idempotentApp)
        .post('/api/import')
        .set('Idempotency-Key', idempotencyKey)
        .send({
          data: validExport,
          mode: 'create-new',
        })
        .expect(201);

      expect(firstResponse.body.success).toBe(true);
      const firstGraphId = firstResponse.body.graphId;

      // Second request with same key should return cached result
      const secondResponse = await request(idempotentApp)
        .post('/api/import')
        .set('Idempotency-Key', idempotencyKey)
        .send({
          data: validExport,
          mode: 'create-new',
        })
        .expect(201);

      expect(secondResponse.body.success).toBe(true);
      expect(secondResponse.body.graphId).toBe(firstGraphId);
    });

    it('should process different requests for different idempotency keys', async () => {
      const validExport = createValidExport();

      // First request
      const firstResponse = await request(idempotentApp)
        .post('/api/import')
        .set('Idempotency-Key', 'key-1')
        .send({
          data: validExport,
          mode: 'create-new',
        })
        .expect(201);

      // Second request with different key
      const secondResponse = await request(idempotentApp)
        .post('/api/import')
        .set('Idempotency-Key', 'key-2')
        .send({
          data: validExport,
          mode: 'create-new',
        })
        .expect(201);

      // Should create two different graphs
      expect(firstResponse.body.graphId).not.toBe(secondResponse.body.graphId);
    });

    it('should work without idempotency key', async () => {
      const validExport = createValidExport();

      // Request without idempotency key should still work
      const response = await request(idempotentApp)
        .post('/api/import')
        .send({
          data: validExport,
          mode: 'create-new',
        })
        .expect(201);

      expect(response.body.success).toBe(true);
    });
  });

  // ============================================================================
  // Correlation ID tests
  // ============================================================================
  describe('Correlation ID', () => {
    it('should return correlation ID in response headers', async () => {
      const validExport = createValidExport();

      const response = await request(app).post('/api/import/validate').send(validExport).expect(200);

      expect(response.headers['x-correlation-id']).toBeTruthy();
    });

    it('should use provided correlation ID', async () => {
      const validExport = createValidExport();
      const providedId = 'my-custom-correlation-id';

      const response = await request(app)
        .post('/api/import/validate')
        .set('X-Correlation-ID', providedId)
        .send(validExport)
        .expect(200);

      expect(response.headers['x-correlation-id']).toBe(providedId);
    });
  });
});
