/**
 * Tests for batch operation routes
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import express, { Request, Response, NextFunction } from 'express';
import { batchRoutes } from './batch';
import { errorHandler } from '@/api/middleware';
import { Event } from '@/models/Event';
import { Arc } from '@/models/Arc';
import { GraphWriteVersioningService } from '@/services/GraphWriteVersioningService';

// The routes now build a graph-scoped `CausalService` per request from the
// container's live store. Stub the class so these tests assert batch wiring
// without a real Neo4j session or file store behind it.
const { causalServiceMock } = vi.hoisted(() => ({
  causalServiceMock: {
    createCausalLink: vi.fn(),
    deleteCausalLink: vi.fn(),
    getAllRelationships: vi.fn(),
    // Each update_event step's new date is judged as it runs (#59).
    assertRetimingKeepsCausalOrder: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('@/services/CausalService', () => ({
  CausalService: vi.fn().mockImplementation(function () {
    return causalServiceMock;
  }),
}));

// Mock the middleware module before importing routes
vi.mock('@/api/middleware', async () => {
  const actual = await vi.importActual('@/api/middleware');
  return {
    ...actual,
    authenticate: (req: any, res: any, next: any) => {
      const key = req.get('X-API-Key');
      req.isAuthenticated = key === 'valid-write-key' || key === 'small-batch-key';
      if (req.isAuthenticated) {
        req.apiKey = {
          id: 'test-key-id',
          hasPermission: () => true,
          hasAnyPermission: () => true,
          canAccessGraph: () => true,
          rateLimit: {
            requestsPerMinute: 60,
            requestsPerHour: 1000,
            requestsPerDay: 10000,
            batchSizeLimit: key === 'small-batch-key' ? 2 : 1000,
          },
        };
      }
      next();
    },
    requireAuth: (req: any, res: any, next: any) => {
      if (!req.isAuthenticated) {
        return res.status(401).json({ error: { message: 'API key is required' } });
      }
      next();
    },
    authorize: () => (req: any, res: any, next: any) => next(),
    rateLimit: () => (req: any, res: any, next: any) => next(),
    authorizeGraphAccess: () => (req: any, res: any, next: any) => next(),
    // Mirror the real middleware's contract without booting the global
    // container: a request is scoped by X-Graph-Id or rejected (never
    // resolved to the global store). Graph resolution itself is covered by
    // `graph-context.test.ts`.
    resolveGraphContext: () => (req: Request, res: Response, next: NextFunction) => {
      const graphId = req.get('X-Graph-Id');
      if (!graphId) {
        return res.status(404).json({ error: { message: 'No graph context available' } });
      }
      req.graphId = graphId;
      next();
    },
    asyncHandler: (fn: any) => (req: any, res: any, next: any) => {
      Promise.resolve(fn(req, res, next)).catch(next);
    },
  };
});

// Setup Express app
let app: express.Application;
let mockEventRepository: any;
let mockArcRepository: any;
/** Graph ids the routes asked the container to scope to, in call order. */
let scopedGraphIds: string[];
/** What the routes told the live feed. */
let publish: ReturnType<typeof vi.fn>;
/** What the routes committed to the version store. */
let commitChanges: ReturnType<typeof vi.fn>;

describe('Batch Routes', () => {
  beforeEach(() => {
    scopedGraphIds = [];
    publish = vi.fn();
    mockEventRepository = {
      create: vi.fn().mockImplementation((data: any) => {
        return Promise.resolve(new Event({ ...data, id: `evt-${Date.now()}` }));
      }),
      findById: vi.fn().mockImplementation((id: string) => {
        if (id.startsWith('evt-')) {
          return Promise.resolve(
            new Event({
              id,
              description: 'Test Event',
              actor: 'Actor',
              target: 'Target',
              timestamp: new Date('1914-06-28'),
            })
          );
        }
        return Promise.resolve(null);
      }),
      update: vi.fn().mockResolvedValue(null),
      delete: vi.fn().mockResolvedValue(true),
    };

    mockArcRepository = {
      create: vi.fn().mockImplementation((data: any) => {
        return Promise.resolve(new Arc({ ...data, id: `arc-${Date.now()}` }));
      }),
      findById: vi.fn().mockResolvedValue(null),
      update: vi.fn().mockResolvedValue(null),
      delete: vi.fn().mockResolvedValue(true),
    };

    causalServiceMock.createCausalLink.mockReset().mockResolvedValue({});
    causalServiceMock.deleteCausalLink.mockReset().mockResolvedValue('rel-1');
    causalServiceMock.getAllRelationships.mockReset().mockResolvedValue([]);
    commitChanges = vi.fn().mockResolvedValue({ version: 0 });
    // The real bridge over a stub version store: it makes the announcements.
    const graphWriteVersioningService = new GraphWriteVersioningService({
      graphRepository: {
        checkout: vi.fn().mockResolvedValue({ events: {}, arcs: {}, relationships: {}, pressures: {} }),
        commitChanges,
      } as any,
      changeFeed: { publish } as any,
    });

    // Create fresh app for each test
    app = express();
    app.use(express.json());
    app.use((req: Request, res, next) => {
      req.requestId = 'test-request-id';
      req.startTime = Date.now();
      req.container = {
        eventRepository: mockEventRepository,
        arcRepository: mockArcRepository,
        graphContextStore: { getStore: vi.fn().mockResolvedValue({}) },
        changeFeedService: { publish },
        graphWriteVersioningService,
        // The batch asks again, in its turn, whether the graph is still there.
        graphService: { requireGraph: async () => undefined },
        graphScopedRepositories: (graphId: string) => {
          scopedGraphIds.push(graphId);
          return Promise.resolve({
            eventRepository: mockEventRepository,
            arcRepository: mockArcRepository,
          });
        },
      } as any;
      next();
    });
    app.use('/api/batch', batchRoutes);
    app.use(errorHandler);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('POST /api/batch/events', () => {
    it('should return 401 without authentication', async () => {
      const response = await request(app).post('/api/batch/events').send({ graphId: 'test', events: [] }).expect(401);

      expect(response.body.error.message).toBe('API key is required');
    });

    it('takes the graph from X-Graph-Id, without a body graphId, and stamps that graph (#86)', async () => {
      await request(app)
        .post('/api/batch/events')
        .set('X-API-Key', 'valid-write-key')
        .set('X-Graph-Id', 'test-graph')
        .send({
          events: [{ description: 'Event 1', actor: 'Actor', target: 'Target', timestamp: '1914-06-28T00:00:00.000Z' }],
        })
        .expect(201);

      expect(scopedGraphIds).toContain('test-graph');
      expect(mockEventRepository.create.mock.calls[0]![0].metadata.graphId).toBe('test-graph');
    });

    it('refuses a body graphId that is not the graph the request is scoped to, and writes nothing (#86)', async () => {
      const response = await request(app)
        .post('/api/batch/events')
        .set('X-API-Key', 'valid-write-key')
        .set('X-Graph-Id', 'test-graph')
        .send({
          graphId: 'other',
          events: [{ description: 'Event 1', actor: 'Actor', target: 'Target', timestamp: '1914-06-28T00:00:00.000Z' }],
        })
        .expect(400);

      expect(response.body.error.code).toBe('VALIDATION_ERROR');
      expect(response.body.error.message).toMatch(/does not match the graph the request is scoped to/);
      expect(mockEventRepository.create).not.toHaveBeenCalled();

      for (const [path, body] of [
        ['/api/batch/arcs', { graphId: 'other', arcs: [{}] }],
        [
          '/api/batch/relationships',
          {
            graphId: 'other',
            relationships: [{ cause_event_id: 'evt-1', effect_event_id: 'evt-2', evidence: 'Seen' }],
          },
        ],
        ['/api/batch/transaction', { graphId: 'other', operations: [] }],
      ] as const) {
        const refused = await request(app)
          .post(path)
          .set('X-API-Key', 'valid-write-key')
          .set('X-Graph-Id', 'test-graph')
          .send(body)
          .expect(400);
        expect(refused.body.error.message).toMatch(/does not match/);
      }
    });

    it('should require non-empty events array', async () => {
      const response = await request(app)
        .post('/api/batch/events')
        .set('X-API-Key', 'valid-write-key')
        .set('X-Graph-Id', 'test-graph')
        .send({ graphId: 'test-graph', events: [] })
        .expect(400);

      expect(response.body.error.message).toBe('events array cannot be empty');
    });

    it('should batch create events', async () => {
      const response = await request(app)
        .post('/api/batch/events')
        .set('X-API-Key', 'valid-write-key')
        .set('X-Graph-Id', 'test-graph')
        .send({
          graphId: 'test-graph',
          events: [
            { description: 'Event 1', actor: 'Actor', target: 'Target', timestamp: '1914-06-28T00:00:00.000Z' },
            { description: 'Event 2', actor: 'Actor', target: 'Target', timestamp: '1914-07-28T00:00:00.000Z' },
          ],
        })
        .expect(201);

      expect(response.body.success).toBe(true);
      expect(response.body.created.length).toBe(2);
      expect(mockEventRepository.create).toHaveBeenCalledTimes(2);
      // One version for the whole batch.
      expect(commitChanges).toHaveBeenCalledTimes(1);
      expect(commitChanges.mock.calls[0]![1].added).toHaveLength(new Set(response.body.created).size);
    });

    it('undoes the batch and fails when its version cannot be committed, as a single create does', async () => {
      commitChanges.mockRejectedValue(new Error('version store is down'));
      mockEventRepository.create
        .mockImplementationOnce((data: any) => Promise.resolve(new Event({ ...data, id: 'evt-a' })))
        .mockImplementationOnce((data: any) => Promise.resolve(new Event({ ...data, id: 'evt-b' })));

      await request(app)
        .post('/api/batch/events')
        .set('X-API-Key', 'valid-write-key')
        .set('X-Graph-Id', 'test-graph')
        .send({
          graphId: 'test-graph',
          events: [
            { description: 'Event 1', actor: 'Actor', target: 'Target', timestamp: '1914-06-28T00:00:00.000Z' },
            { description: 'Event 2', actor: 'Actor', target: 'Target', timestamp: '1914-07-28T00:00:00.000Z' },
          ],
        })
        .expect(500);

      expect(mockEventRepository.delete.mock.calls.map((call: unknown[]) => call[0])).toEqual(['evt-b', 'evt-a']);
      // Undone, so not announced: a watcher would be told of events that are gone.
      expect(publish).not.toHaveBeenCalled();
    });

    it('should abort on validation error with strict mode and rollback created events', async () => {
      const response = await request(app)
        .post('/api/batch/events')
        .set('X-API-Key', 'valid-write-key')
        .set('X-Graph-Id', 'test-graph')
        .send({
          graphId: 'test-graph',
          validation: 'strict',
          onError: 'abort',
          events: [
            { description: 'Valid', actor: 'Actor', target: 'Target', timestamp: '1914-06-28T00:00:00.000Z' },
            { description: '', actor: 'Actor', target: 'Target', timestamp: '1914-07-28T00:00:00.000Z' }, // Invalid
          ],
        })
        .expect(400);

      expect(response.body.error.message).toContain('Batch aborted');
      expect(mockEventRepository.create).toHaveBeenCalledTimes(1);
      expect(mockEventRepository.delete).toHaveBeenCalledTimes(1);
    });

    it('should leave out invalid entities in lenient validation mode, and say so', async () => {
      const response = await request(app)
        .post('/api/batch/events')
        .set('X-API-Key', 'valid-write-key')
        .set('X-Graph-Id', 'test-graph')
        .send({
          graphId: 'test-graph',
          validation: 'lenient',
          events: [
            { description: 'Valid 1', actor: 'Actor', target: 'Target', timestamp: '1914-06-28T00:00:00.000Z' },
            { description: '', actor: 'Actor', target: 'Target', timestamp: '1914-07-28T00:00:00.000Z' }, // Invalid
            { description: 'Valid 2', actor: 'Actor', target: 'Target', timestamp: '1914-08-28T00:00:00.000Z' },
          ],
        })
        .expect(207);

      expect(response.body.success).toBe(false);
      expect(response.body.created).toHaveLength(2);
      expect(response.body.failed).toEqual([{ index: 1, error: 'Validation failed: description is required' }]);
      expect(response.body.validationWarnings).toEqual([{ index: 1, warning: 'description is required' }]);
      expect(mockEventRepository.create).toHaveBeenCalledTimes(2);
    });

    it('should list a failed item whether onError is skip or collect', async () => {
      const eventsPayload = [
        { description: 'Valid 1', actor: 'Actor', target: 'Target', timestamp: '1914-06-28T00:00:00.000Z' },
        { description: '', actor: 'Actor', target: 'Target', timestamp: '1914-07-28T00:00:00.000Z' }, // Invalid
      ];

      const skipRes = await request(app)
        .post('/api/batch/events')
        .set('X-API-Key', 'valid-write-key')
        .set('X-Graph-Id', 'test-graph')
        .send({
          graphId: 'test-graph',
          validation: 'strict',
          onError: 'skip',
          events: eventsPayload,
        })
        .expect(207);

      expect(skipRes.body.success).toBe(false);
      expect(skipRes.body.created).toHaveLength(1);
      expect(skipRes.body.failed).toEqual([{ index: 1, error: 'Validation failed: description is required' }]);

      const collectRes = await request(app)
        .post('/api/batch/events')
        .set('X-API-Key', 'valid-write-key')
        .set('X-Graph-Id', 'test-graph')
        .send({
          graphId: 'test-graph',
          validation: 'strict',
          onError: 'collect',
          events: eventsPayload,
        })
        .expect(207);

      expect(collectRes.body.success).toBe(false);
      expect(collectRes.body.created).toHaveLength(1);
      expect(collectRes.body.failed).toHaveLength(1);
      expect(collectRes.body.failed[0].index).toBe(1);
    });

    it('should refuse a validation or onError it does not know, on every batch route', async () => {
      const items = { events: 'events', arcs: 'arcs', relationships: 'relationships' };
      for (const [route, field] of Object.entries(items)) {
        for (const wrong of [{ validation: 'loose' }, { onError: 'ignore' }, { onError: 5 }]) {
          const response = await request(app)
            .post(`/api/batch/${route}`)
            .set('X-API-Key', 'valid-write-key')
            .set('X-Graph-Id', 'test-graph')
            .send({ ...wrong, [field]: [{ description: 'x' }] })
            .expect(400);
          expect(response.body.error.message).toMatch(/must be one of .*; got/);
        }
      }
      expect(mockEventRepository.create).not.toHaveBeenCalled();
    });
  });

  describe("the key's batch size limit (#75)", () => {
    const event = (n: number) => ({
      description: `Event ${n}`,
      actor: 'A',
      target: 'B',
      timestamp: '1914-06-28T00:00:00.000Z',
    });

    it('refuses a batch larger than the key allows, writing nothing', async () => {
      const response = await request(app)
        .post('/api/batch/events')
        .set('X-API-Key', 'small-batch-key')
        .set('X-Graph-Id', 'test-graph')
        .send({ graphId: 'test-graph', events: [1, 2, 3, 4, 5].map(event) })
        .expect(400);

      expect(response.body.error.message).toBe('Maximum 2 events per batch');
      expect(mockEventRepository.create).not.toHaveBeenCalled();
    });

    it('accepts a batch within the key limit', async () => {
      await request(app)
        .post('/api/batch/events')
        .set('X-API-Key', 'small-batch-key')
        .set('X-Graph-Id', 'test-graph')
        .send({ graphId: 'test-graph', events: [1, 2].map(event) })
        .expect(201);
    });

    it('applies the limit to arcs and relationships too', async () => {
      const arcs = await request(app)
        .post('/api/batch/arcs')
        .set('X-API-Key', 'small-batch-key')
        .set('X-Graph-Id', 'test-graph')
        .send({ graphId: 'test-graph', arcs: [{}, {}, {}] })
        .expect(400);
      expect(arcs.body.error.message).toBe('Maximum 2 arcs per batch');

      const links = await request(app)
        .post('/api/batch/relationships')
        .set('X-API-Key', 'small-batch-key')
        .set('X-Graph-Id', 'test-graph')
        .send({ graphId: 'test-graph', relationships: [{}, {}, {}] })
        .expect(400);
      expect(links.body.error.message).toBe('Maximum 2 relationships per batch');
    });

    it('applies the limit to the operations of a transaction', async () => {
      const response = await request(app)
        .post('/api/batch/transaction')
        .set('X-API-Key', 'small-batch-key')
        .set('X-Graph-Id', 'test-graph')
        .send({
          graphId: 'test-graph',
          operations: [1, 2, 3].map((n) => ({ type: 'create_event', data: event(n) })),
        })
        .expect(400);

      expect(response.body.error.message).toBe('Maximum 2 operations per transaction');
      expect(mockEventRepository.create).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/batch/arcs', () => {
    it('should batch create arcs', async () => {
      const response = await request(app)
        .post('/api/batch/arcs')
        .set('X-API-Key', 'valid-write-key')
        .set('X-Graph-Id', 'test-graph')
        .send({
          graphId: 'test-graph',
          arcs: [
            { name: 'Arc 1', start_time: '1914-01-01T00:00:00.000Z', end_time: '1914-12-31T00:00:00.000Z', level: 0 },
            { name: 'Arc 2', start_time: '1915-01-01T00:00:00.000Z', end_time: '1915-12-31T00:00:00.000Z', level: 0 },
          ],
        })
        .expect(201);

      expect(response.body.success).toBe(true);
      expect(response.body.created.length).toBe(2);
    });
  });

  describe('POST /api/batch/relationships', () => {
    it('should batch create relationships', async () => {
      // Setup mock to return valid events
      mockEventRepository.findById.mockImplementation((id: string) => {
        return Promise.resolve(
          new Event({
            id,
            description: 'Test Event',
            actor: 'Actor',
            target: 'Target',
            timestamp: new Date('1914-06-28'),
          })
        );
      });

      const response = await request(app)
        .post('/api/batch/relationships')
        .set('X-API-Key', 'valid-write-key')
        .set('X-Graph-Id', 'test-graph')
        .send({
          graphId: 'test-graph',
          relationships: [{ cause_event_id: 'evt-1', effect_event_id: 'evt-2', evidence: 'Seen' }],
        })
        .expect(201);

      expect(response.body.success).toBe(true);
      expect(causalServiceMock.createCausalLink).toHaveBeenCalled();
    });

    it('announces a created link under the id the graph gave it, not the cause_effect key', async () => {
      causalServiceMock.createCausalLink.mockResolvedValue({ id: 'rel-real-1' });

      const response = await request(app)
        .post('/api/batch/relationships')
        .set('X-API-Key', 'valid-write-key')
        .set('X-Graph-Id', 'test-graph')
        .send({
          graphId: 'test-graph',
          relationships: [{ cause_event_id: 'evt-1', effect_event_id: 'evt-2', evidence: 'Seen' }],
        })
        .expect(201);

      // The response keeps its documented key (and rollback reads it)...
      expect(response.body.created).toEqual(['evt-1_evt-2']);
      // ...but a watcher highlights by the link's own id.
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish.mock.calls[0]![1].entities).toEqual([{ type: 'relationship', id: 'rel-real-1' }]);
    });

    it("announces a transaction's created link under the id the graph gave it", async () => {
      causalServiceMock.createCausalLink.mockResolvedValue({ id: 'rel-real-2' });

      await request(app)
        .post('/api/batch/transaction')
        .set('X-API-Key', 'valid-write-key')
        .set('X-Graph-Id', 'test-graph')
        .send({
          graphId: 'test-graph',
          operations: [
            {
              type: 'create_relationship',
              data: { cause_event_id: 'evt-1', effect_event_id: 'evt-2', evidence: 'Seen' },
            },
          ],
        });

      const entities = publish.mock.calls.flatMap((call) => call[1].entities);
      expect(entities).toEqual([{ type: 'relationship', id: 'rel-real-2' }]);
    });

    it.each([
      ['missing', {}],
      ['empty', { evidence: '' }],
      ['whitespace', { evidence: '  \n' }],
    ])('refuses a batch with a link whose evidence is %s, before anything is written', async (_name, extra) => {
      const response = await request(app)
        .post('/api/batch/relationships')
        .set('X-API-Key', 'valid-write-key')
        .set('X-Graph-Id', 'test-graph')
        .send({
          graphId: 'test-graph',
          relationships: [
            { cause_event_id: 'evt-1', effect_event_id: 'evt-2', evidence: 'Seen' },
            { cause_event_id: 'evt-2', effect_event_id: 'evt-3', ...extra },
          ],
        })
        .expect(400);

      expect(response.body.error.code).toBe('VALIDATION_ERROR');
      expect(response.body.error.message).toMatch(/evidence is required/);
      expect(response.body.error.message).toContain('index 1');
      expect(causalServiceMock.createCausalLink).not.toHaveBeenCalled();
    });

    it('does not let validation: skip waive the evidence', async () => {
      await request(app)
        .post('/api/batch/relationships')
        .set('X-API-Key', 'valid-write-key')
        .set('X-Graph-Id', 'test-graph')
        .send({
          graphId: 'test-graph',
          validation: 'skip',
          onError: 'continue',
          relationships: [{ cause_event_id: 'evt-1', effect_event_id: 'evt-2' }],
        })
        .expect(400);
      expect(causalServiceMock.createCausalLink).not.toHaveBeenCalled();
    });

    it('should fail for non-existent events', async () => {
      mockEventRepository.findById.mockResolvedValue(null);

      const response = await request(app)
        .post('/api/batch/relationships')
        .set('X-API-Key', 'valid-write-key')
        .set('X-Graph-Id', 'test-graph')
        .send({
          graphId: 'test-graph',
          relationships: [{ cause_event_id: 'non-existent', effect_event_id: 'also-missing', evidence: 'Seen' }],
        })
        .expect(400);

      expect(response.body.error.message).toContain('not found');
    });
  });

  describe('POST /api/batch/transaction: link evidence (#31)', () => {
    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['whitespace', '   '],
    ])(
      'refuses a transaction whose create_relationship has %s evidence, before any step runs',
      async (_name, evidence) => {
        const data: Record<string, unknown> = { cause_event_id: 'evt-1', effect_event_id: 'evt-2' };
        if (evidence !== undefined) data.evidence = evidence;
        const response = await request(app)
          .post('/api/batch/transaction')
          .set('X-API-Key', 'valid-write-key')
          .set('X-Graph-Id', 'test-graph')
          .send({
            graphId: 'test-graph',
            operations: [
              {
                type: 'create_event',
                data: { description: 'Event', actor: 'A', target: 'B', timestamp: '1914-06-28T00:00:00.000Z' },
              },
              { type: 'create_relationship', data },
            ],
          })
          .expect(400);

        expect(response.body.error.message).toMatch(/evidence is required/);
        expect(response.body.error.message).toContain('index 1');
        expect(causalServiceMock.createCausalLink).not.toHaveBeenCalled();
        expect(mockEventRepository.create).not.toHaveBeenCalled();
      }
    );
  });

  describe('POST /api/batch/transaction', () => {
    it('should execute transaction with multiple operations', async () => {
      const response = await request(app)
        .post('/api/batch/transaction')
        .set('X-API-Key', 'valid-write-key')
        .set('X-Graph-Id', 'test-graph')
        .send({
          graphId: 'test-graph',
          operations: [
            {
              type: 'create_event',
              data: { description: 'Event', actor: 'A', target: 'B', timestamp: '1914-06-28T00:00:00.000Z' },
            },
            {
              type: 'create_arc',
              data: {
                name: 'Arc',
                start_time: '1914-01-01T00:00:00.000Z',
                end_time: '1914-12-31T00:00:00.000Z',
                level: 0,
              },
            },
          ],
        })
        .expect(200);

      expect(response.body.success).toBe(true);
      expect(response.body.results.length).toBe(2);
    });
  });

  describe('graph context', () => {
    it('scopes writes to the resolved graph id rather than the global store', async () => {
      await request(app)
        .post('/api/batch/events')
        .set('X-API-Key', 'valid-write-key')
        .set('X-Graph-Id', 'graph-a')
        .send({
          graphId: 'graph-a',
          events: [{ description: 'Event', actor: 'Actor', target: 'Target', timestamp: '1914-06-28T00:00:00.000Z' }],
        })
        .expect(201);

      expect(scopedGraphIds).toEqual(['graph-a']);
      expect(mockEventRepository.create).toHaveBeenCalledTimes(1);
    });

    it('rejects a request with no graph context instead of falling back to global data', async () => {
      const response = await request(app)
        .post('/api/batch/events')
        .set('X-API-Key', 'valid-write-key')
        .send({
          graphId: 'graph-a',
          events: [{ description: 'Event', actor: 'Actor', target: 'Target', timestamp: '1914-06-28T00:00:00.000Z' }],
        })
        .expect(404);

      expect(response.body.error.message).toBe('No graph context available');
      expect(scopedGraphIds).toEqual([]);
      expect(mockEventRepository.create).not.toHaveBeenCalled();
    });
  });
});
