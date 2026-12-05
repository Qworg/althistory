/**
 * Unit proof that the cloud repositories name their graph on every query.
 *
 * The cross-graph behaviour itself is proven against a real Neo4j in
 * `src/tests/integration/graph-scoped-storage.test.ts`; this suite is the cheap
 * half. It records the Cypher a scoped repository emits and fails if a query
 * loses its graph predicate, which is the exact regression #59 was: the
 * repositories were built for one graph and their Cypher named none.
 *
 * The two invariants pinned here:
 *
 * - a repository constructed with a `graphId` filters every read, count, update
 *   and delete by `graphId`, and stamps it on every create;
 * - a repository constructed without one (the process-wide singleton, and every
 *   local-mode repository) emits no graph filter at all, because local nodes have
 *   no such property and a filter would match nothing.
 */

import { describe, it, expect } from 'vitest';
import { Session } from 'neo4j-driver';
import { EventRepository, AdvancedEventRepository } from './EventRepository';
import { ArcRepository, AdvancedArcRepository } from './ArcRepository';
import { DatabaseManager, LocalDatabaseManager, LocalSession } from '../utils/database';

interface RecordedQuery {
  readonly query: string;
  readonly parameters: Record<string, unknown>;
}

const GRAPH_ID = 'graph-a';

/**
 * Properties returned for a node projection (`RETURN e` and friends).
 *
 * Field names cover both `:Event` and `:Arc`, so one fake session can stand in
 * for either repository; the map is read only by the mapper under test.
 */
const NODE_PROPERTIES: Record<string, unknown> = {
  id: 'node-1',
  description: 'description',
  actor: 'actor',
  target: 'target',
  timestamp: '2020-01-01T00:00:00.000Z',
  metadata: '{}',
  name: 'arc name',
  start_time: '2019-01-01T00:00:00.000Z',
  end_time: '2021-01-01T00:00:00.000Z',
  level: 1,
};

const NODE_KEYS = new Set(['e', 'a', 'child', 'parent']);

/**
 * A session that records what it was asked and answers just enough for the
 * repositories' mappers to run.
 */
function recordingSession(recorded: RecordedQuery[]): Session {
  const session = {
    run: async (query: string, parameters?: Record<string, unknown>) => {
      recorded.push({ query, parameters: parameters ?? {} });
      // The arc boundary check reads a conflict projection; answering it with a
      // row would make it throw, so it gets an empty result set.
      if (query.includes('conflictId')) {
        return { records: [] };
      }
      return {
        records: [
          {
            get: (key: string) => (NODE_KEYS.has(key) ? { properties: NODE_PROPERTIES } : 1),
            has: (key: string) => NODE_KEYS.has(key) || key === 'total',
          },
        ],
      };
    },
    close: async () => undefined,
  };
  return session as unknown as Session;
}

/** A manager that is not a `LocalDatabaseManager`, so `graphId` applies. */
function cloudManager(recorded: RecordedQuery[]): DatabaseManager {
  const manager = {
    getNeo4jSession: () => recordingSession(recorded),
  };
  return manager as unknown as DatabaseManager;
}

/**
 * A real `LocalDatabaseManager` (the `instanceof` guard is what is under test)
 * with no store behind it: the repositories only ever ask it for a session.
 */
function localManager(recorded: RecordedQuery[]): LocalDatabaseManager {
  const manager = Object.create(LocalDatabaseManager.prototype) as LocalDatabaseManager;
  // The repositories only call `run` and `close` on the session, which the
  // recording double provides; `LocalSession` additionally exposes its store.
  manager.getNeo4jSession = () => recordingSession(recorded) as unknown as LocalSession;
  return manager;
}

/** Every recorded query, for the "no graph filter anywhere" assertions. */
function allQueries(recorded: readonly RecordedQuery[]): string {
  return recorded.map((entry) => entry.query).join('\n---\n');
}

describe('graph-scoped cloud repositories (#59)', () => {
  it('counts the rows that findAll lists: one predicate for both (third review)', async () => {
    const recorded: RecordedQuery[] = [];
    const events = new EventRepository(cloudManager(recorded), undefined, undefined, { graphId: GRAPH_ID });
    const arcs = new ArcRepository(cloudManager(recorded), undefined, undefined, undefined, { graphId: GRAPH_ID });
    const filterOf = (query: string): string | undefined =>
      /MATCH \((?:e:Event|a:Arc) \{graphId: \$graphId\}\)( WHERE \w+\.\w+ IS NOT NULL)?/.exec(query)?.[1];

    await events.findAll();
    await events.count();
    await arcs.findAll();
    await arcs.count();

    const [eventList, eventCount, arcList, arcCount] = recorded.map((entry) => filterOf(entry.query));
    expect(eventList).toBe(' WHERE e.timestamp IS NOT NULL');
    expect(eventCount).toBe(eventList);
    expect(arcList).toBe(' WHERE a.level IS NOT NULL');
    expect(arcCount).toBe(arcList);
  });

  describe('EventRepository', () => {
    it('filters every read, count, update and delete by graph', async () => {
      const recorded: RecordedQuery[] = [];
      const repository = new EventRepository(cloudManager(recorded), undefined, undefined, {
        graphId: GRAPH_ID,
      });

      await repository.findById('event-1');
      await repository.findAll();
      await repository.findAll(10, 5);
      await repository.findByTimeRange({
        start: new Date('2020-01-01T00:00:00.000Z'),
        end: new Date('2020-01-02T00:00:00.000Z'),
      });
      await repository.findByActor('actor');
      await repository.findByTarget('target');
      await repository.findByActorAndTimeRange('actor', {
        start: new Date('2020-01-01T00:00:00.000Z'),
        end: new Date('2020-01-02T00:00:00.000Z'),
      });
      await repository.update('event-1', { description: 'changed' });
      await repository.count();
      await repository.countByActor('actor');
      await repository.countByTimeRange({
        start: new Date('2020-01-01T00:00:00.000Z'),
        end: new Date('2020-01-02T00:00:00.000Z'),
      });
      await repository.exists('event-1');
      await repository.delete('event-1');

      expect(recorded.length).toBeGreaterThanOrEqual(13);
      for (const entry of recorded) {
        expect(entry.query).toContain('graphId: $graphId');
        expect(entry.parameters.graphId).toBe(GRAPH_ID);
      }
    });

    it('stamps the graph on a created event', async () => {
      const recorded: RecordedQuery[] = [];
      const repository = new EventRepository(cloudManager(recorded), undefined, undefined, {
        graphId: GRAPH_ID,
      });

      await repository.create({
        description: 'created',
        actor: 'actor',
        target: 'target',
        timestamp: new Date('2020-01-01T00:00:00.000Z'),
      });

      // The check that no arc of the graph has the id (#58), then the create: both in the graph.
      expect(recorded).toHaveLength(2);
      expect(recorded[0]!.query).toContain('MATCH (other:Arc {id: $id, graphId: $graphId})');
      for (const entry of recorded) {
        expect(entry.query).toContain('graphId: $graphId');
        expect(entry.parameters.graphId).toBe(GRAPH_ID);
      }
    });

    it('refuses an event the id of an arc of the same graph, which the per-label constraint allows (#58)', async () => {
      const recorded: RecordedQuery[] = [];
      const manager = {
        getNeo4jSession: () => ({
          run: async (query: string, parameters?: Record<string, unknown>) => {
            recorded.push({ query, parameters: parameters ?? {} });
            // An arc of this graph holds the id.
            return { records: query.includes('other:Arc') ? [{ get: () => 'taken' }] : [] };
          },
          close: async () => undefined,
        }),
      } as unknown as DatabaseManager;
      const repository = new EventRepository(manager, undefined, undefined, { graphId: GRAPH_ID });
      const created = repository.create({
        id: 'taken',
        description: 'clash',
        actor: 'a',
        target: 'b',
        timestamp: new Date('2020-01-01T00:00:00.000Z'),
      });
      await expect(created).rejects.toMatchObject({
        statusCode: 400,
        field: 'id',
        message: expect.stringContaining('An arc with the id "taken"'),
      });
      expect(recorded.some((entry) => entry.query.includes('CREATE'))).toBe(false);
    });

    it('refuses an arc the id of an event of the same graph (#58)', async () => {
      const recorded: RecordedQuery[] = [];
      const manager = {
        getNeo4jSession: () => ({
          run: async (query: string, parameters?: Record<string, unknown>) => {
            recorded.push({ query, parameters: parameters ?? {} });
            return { records: query.includes('other:Event') ? [{ get: () => 'taken' }] : [] };
          },
          close: async () => undefined,
        }),
      } as unknown as DatabaseManager;
      const repository = new ArcRepository(manager, undefined, undefined, undefined, { graphId: GRAPH_ID });
      const created = repository.create(
        {
          id: 'taken',
          name: 'clash',
          start_time: new Date('2020-01-01T00:00:00.000Z'),
          end_time: new Date('2020-01-02T00:00:00.000Z'),
          level: 0,
        },
        { validated: true }
      );
      await expect(created).rejects.toMatchObject({
        statusCode: 400,
        field: 'id',
        message: expect.stringContaining('An event with the id "taken"'),
      });
      expect(recorded.some((entry) => entry.query.includes('CREATE'))).toBe(false);
    });

    it('filters the advanced search by graph too', async () => {
      const recorded: RecordedQuery[] = [];
      const repository = new AdvancedEventRepository(cloudManager(recorded), undefined, undefined, {
        graphId: GRAPH_ID,
      });

      await repository.search({ actor: 'actor', target: 'target' });

      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.query).toContain('MATCH (e:Event {graphId: $graphId})');
      expect(recorded[0]!.parameters.graphId).toBe(GRAPH_ID);
    });

    it('emits no graph filter for the unscoped repository', async () => {
      const recorded: RecordedQuery[] = [];
      const repository = new EventRepository(cloudManager(recorded));

      await repository.create({
        description: 'created',
        actor: 'actor',
        target: 'target',
        timestamp: new Date('2020-01-01T00:00:00.000Z'),
      });
      await repository.findAll();
      await repository.findById('event-1');
      await repository.count();
      await repository.update('event-1', { description: 'changed' });
      await repository.delete('event-1');

      expect(allQueries(recorded)).not.toContain('graphId');
    });

    it('emits no graph filter when the store, not the id, is the scope', async () => {
      const recorded: RecordedQuery[] = [];
      const repository = new EventRepository(localManager(recorded), undefined, undefined, {
        graphId: GRAPH_ID,
      });

      await repository.findAll();
      await repository.count();

      expect(recorded).toHaveLength(2);
      expect(allQueries(recorded)).not.toContain('graphId');
    });
  });

  describe('ArcRepository', () => {
    it('filters every read, count, update, delete and boundary check by graph', async () => {
      const recorded: RecordedQuery[] = [];
      const repository = new ArcRepository(cloudManager(recorded), undefined, undefined, undefined, {
        graphId: GRAPH_ID,
      });

      await repository.findById('arc-1');
      await repository.findAll();
      await repository.findByLevel(1);
      await repository.findOverlappingArcs({
        start: new Date('2020-01-01T00:00:00.000Z'),
        end: new Date('2020-01-02T00:00:00.000Z'),
      });
      await repository.findContainingArcs({
        start: new Date('2020-01-01T00:00:00.000Z'),
        end: new Date('2020-01-02T00:00:00.000Z'),
      });
      await repository.findNestedArcs('arc-1');
      await repository.findDirectChildren('arc-1');
      await repository.findParentArcs('arc-1');
      await repository.count();
      await repository.countByLevel(1);
      await repository.exists('arc-1');
      await repository.update('arc-1', { name: 'changed' });
      await repository.delete('arc-1');

      // Every query of the repository is confined to the graph. (The temporal
      // rule is parent-based and reads the parent through `findById`, so it is
      // confined with the rest: a parent in another graph is not found.)
      expect(recorded.length).toBeGreaterThanOrEqual(13);
      for (const entry of recorded) {
        expect(entry.query).toContain('graphId: $graphId');
        expect(entry.parameters.graphId).toBe(GRAPH_ID);
      }
    });

    it("turns the store's uniqueness violation on create into a 400 that names the id", async () => {
      // One arc per id within a graph: an arc of this graph with the id makes the store refuse the create.
      const refusing = {
        getNeo4jSession: () => ({
          run: async () => {
            throw Object.assign(new Error("Node(65) already exists with label `Arc` and property `id` = 'dup'"), {
              code: 'Neo.ClientError.Schema.ConstraintValidationFailed',
            });
          },
          close: async () => undefined,
        }),
      } as unknown as DatabaseManager;
      const repository = new ArcRepository(refusing, undefined, undefined, undefined, { graphId: GRAPH_ID });
      const created = repository.create({
        id: 'dup',
        name: 'again',
        start_time: new Date('2020-01-01T00:00:00.000Z'),
        end_time: new Date('2020-01-02T00:00:00.000Z'),
        level: 0,
      });
      await expect(created).rejects.toMatchObject({
        statusCode: 400,
        field: 'id',
        message: expect.stringContaining('"dup"'),
      });
      await expect(created).rejects.not.toThrow(/Node\(65\)|Neo4j/);
      // An id is unique within a graph, so the message must not blame another graph (#35).
      await expect(created).rejects.toThrow(/already exists in this graph/);
      await expect(created).rejects.not.toThrow(/or another/);
    });

    it('turns an event the graph already holds into a 400 that names the id (#35)', async () => {
      const refusing = {
        getNeo4jSession: () => ({
          run: async () => {
            throw Object.assign(new Error("Node(65) already exists with label `Event` and property `graphId` = 'g'"), {
              code: 'Neo.ClientError.Schema.ConstraintValidationFailed',
            });
          },
          close: async () => undefined,
        }),
      } as unknown as DatabaseManager;
      const repository = new EventRepository(refusing, undefined, undefined, { graphId: GRAPH_ID });
      const created = repository.create({
        id: 'dup',
        description: 'again',
        actor: 'a',
        target: 'b',
        timestamp: new Date('2020-01-01T00:00:00.000Z'),
      });
      await expect(created).rejects.toMatchObject({
        statusCode: 400,
        field: 'id',
        message: expect.stringContaining('already exists in this graph'),
      });
      await expect(created).rejects.not.toThrow(/Node\(65\)|Neo4j/);
    });

    it('leaves any other failure of the store a failure of the store, not a refusal of the id', async () => {
      const failing = {
        getNeo4jSession: () => ({
          run: async () => {
            throw Object.assign(new Error('the database is down'), {
              code: 'Neo.TransientError.General.DatabaseUnavailable',
            });
          },
          close: async () => undefined,
        }),
      } as unknown as DatabaseManager;
      const repository = new ArcRepository(failing, undefined, undefined, undefined, { graphId: GRAPH_ID });
      const created = repository.create({
        id: 'fine',
        name: 'fine',
        start_time: new Date('2020-01-01T00:00:00.000Z'),
        end_time: new Date('2020-01-02T00:00:00.000Z'),
        level: 0,
      });
      await expect(created).rejects.toThrow(/Failed to create arc.*database is down/);
      await expect(created).rejects.not.toMatchObject({ statusCode: 400 });
    });

    it('stamps the graph on a created arc', async () => {
      const recorded: RecordedQuery[] = [];
      const repository = new ArcRepository(cloudManager(recorded), undefined, undefined, undefined, {
        graphId: GRAPH_ID,
      });

      await repository.create({
        name: 'created',
        start_time: new Date('2020-01-01T00:00:00.000Z'),
        end_time: new Date('2020-01-02T00:00:00.000Z'),
        level: 1,
      });

      const createQuery = recorded.find((entry) => entry.query.includes('CREATE (a:Arc'));
      expect(createQuery).toBeDefined();
      expect(createQuery!.query).toContain('graphId: $graphId');
      expect(createQuery!.parameters.graphId).toBe(GRAPH_ID);
    });

    it('filters the advanced search by graph too', async () => {
      const recorded: RecordedQuery[] = [];
      const repository = new AdvancedArcRepository(cloudManager(recorded), undefined, undefined, undefined, {
        graphId: GRAPH_ID,
      });

      await repository.search({ name: 'arc' });

      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.query).toContain('MATCH (a:Arc {graphId: $graphId})');
      expect(recorded[0]!.parameters.graphId).toBe(GRAPH_ID);
    });

    it('emits no graph filter for the unscoped repository', async () => {
      const recorded: RecordedQuery[] = [];
      const repository = new ArcRepository(cloudManager(recorded));

      await repository.findAll();
      await repository.count();
      await repository.findNestedArcs('arc-1');
      await repository.findById('arc-1');

      expect(allQueries(recorded)).not.toContain('graphId');
    });
  });
});
