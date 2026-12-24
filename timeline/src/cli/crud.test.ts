/**
 * Unit and integration tests for Graph, Entity & Causal Manipulation Commands (Phase 4).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DirectEngine } from './engine/DirectEngine';
import { getContainer } from '@/container';
import { TEXT_LIMITS } from '@/utils/inputLimits';

describe('CLI Phase 4: Graph, Event, Arc & Causal CRUD Engine', () => {
  let engine: DirectEngine;
  let graphId: string;

  beforeEach(async () => {
    engine = new DirectEngine();
    const created = await engine.createGraph('CRUD Test History', 'Test graph for entity manipulation');
    graphId = created.id;
  });

  afterEach(async () => {
    try {
      await engine.deleteGraph(graphId);
    } catch {
      // Best effort cleanup
    }
    await engine.shutdown();
  });

  describe('Event CRUD', () => {
    it('creates, retrieves, updates, and deletes an event', async () => {
      // 1. Create
      const event = await engine.createEvent(graphId, {
        description: 'First Continental Congress meets',
        timestamp: '1774-09-05T00:00:00Z',
        actor: 'Colonial Delegates',
        target: 'King George III',
        importance: 0.9,
      });

      expect(event.id).toBeDefined();
      expect(event.description).toBe('First Continental Congress meets');
      expect(event.actor).toBe('Colonial Delegates');

      // 2. Get
      const fetched = await engine.getEvent(graphId, event.id);
      expect(fetched.id).toBe(event.id);
      expect(fetched.description).toBe(event.description);

      // 3. Update
      const updated = await engine.updateEvent(graphId, event.id, {
        description: 'First Continental Congress convenes in Philadelphia',
      });
      expect(updated.description).toBe('First Continental Congress convenes in Philadelphia');

      // 4. List with filter
      // The exact name, as the API matches it (#168): part of a name is --search's job.
      expect(await engine.listEvents(graphId, { actor: 'Delegates' })).toEqual([]);
      const list = await engine.listEvents(graphId, { actor: 'Colonial Delegates' });
      expect(list).toHaveLength(1);
      expect(list[0].id).toBe(event.id);
      // A search reads the description, the actor and the target, in any case (#106).
      expect((await engine.listEvents(graphId, { search: 'PHILADELPHIA' })).map((e) => e.id)).toEqual([event.id]);
      expect((await engine.listEvents(graphId, { search: 'george' })).map((e) => e.id)).toEqual([event.id]);
      expect(await engine.listEvents(graphId, { search: 'Boston' })).toEqual([]);
      // Refused past the length the route refuses, as the remote engine's request would be.
      await expect(engine.listEvents(graphId, { search: 'x'.repeat(1001) })).rejects.toThrow(
        /--search is at most 1000 characters/
      );
      expect(await engine.listEvents(graphId, { search: 'x'.repeat(1000) })).toEqual([]);

      // 5. Delete
      await engine.deleteEvent(graphId, event.id);
      const afterDelete = await engine.listEvents(graphId);
      expect(afterDelete).toHaveLength(0);
    });
  });

  describe('Arc CRUD', () => {
    it('creates, retrieves, and deletes narrative arcs', async () => {
      const arc = await engine.createArc(graphId, {
        name: 'American Revolutionary War',
        startTime: '1775-04-19T00:00:00Z',
        endTime: '1783-09-03T00:00:00Z',
        description: 'Military conflict between Great Britain and thirteen colonies',
      });

      expect(arc.id).toBeDefined();
      expect(arc.name).toBe('American Revolutionary War');

      const fetched = await engine.getArc(graphId, arc.id);
      expect(fetched.id).toBe(arc.id);

      const allArcs = await engine.listArcs(graphId);
      expect(allArcs).toHaveLength(1);

      await engine.deleteArc(graphId, arc.id);
      const remaining = await engine.listArcs(graphId);
      expect(remaining).toHaveLength(0);
    });
  });

  describe('Deleting an event (#81)', () => {
    it('versions the delete: the event, its links and a pressure’s evidence go from the head', async () => {
      const e1 = await engine.createEvent(graphId, {
        description: 'E1',
        timestamp: '1700-01-01T00:00:00Z',
        actor: 'A',
        target: 'B',
      });
      const e2 = await engine.createEvent(graphId, {
        description: 'E2',
        timestamp: '1701-01-01T00:00:00Z',
        actor: 'A',
        target: 'B',
      });
      await engine.createCausalLink(graphId, { causeId: e1.id, effectId: e2.id, reasoning: 'E1 led to E2' });
      const container = getContainer();
      await container.graphRepository.commitChanges(
        graphId,
        {
          added: [
            {
              type: 'pressure',
              id: 'pr1',
              data: {
                id: 'pr1',
                description: 'p',
                confidence_score: 0.5,
                pressure_type: 'economic',
                evidence: [],
                evidence_event_ids: [e1.id, e2.id],
                affected_arc_ids: [],
              },
            },
          ],
          modified: [],
          deleted: [],
        } as never,
        'import',
        'A pressure'
      );

      await engine.deleteEvent(graphId, e1.id);

      const head = await container.graphRepository.checkout(graphId);
      expect(Object.keys(head.events)).toEqual([e2.id]);
      expect(Object.keys(head.relationships)).toEqual([]);
      expect(head.pressures.pr1.evidence_event_ids).toEqual([e2.id]);
    });

    it('versions a link’s delete, so the head and the export lose it too', async () => {
      const e1 = await engine.createEvent(graphId, {
        description: 'E1',
        timestamp: '1700-01-01T00:00:00Z',
        actor: 'A',
        target: 'B',
      });
      const e2 = await engine.createEvent(graphId, {
        description: 'E2',
        timestamp: '1701-01-01T00:00:00Z',
        actor: 'A',
        target: 'B',
      });
      await engine.createCausalLink(graphId, { causeId: e1.id, effectId: e2.id, reasoning: 'E1 led to E2' });
      const container = getContainer();
      expect(Object.keys((await container.graphRepository.checkout(graphId)).relationships)).toHaveLength(1);

      await engine.deleteCausalLink(graphId, e1.id, e2.id);

      expect(Object.keys((await container.graphRepository.checkout(graphId)).relationships)).toEqual([]);
    });
  });

  describe('Re-dating a linked event (#59)', () => {
    it('refuses a new date that puts a cause after its effect, as link creation does', async () => {
      const p1 = await engine.createEvent(graphId, {
        description: 'P1',
        timestamp: '1600-01-01T00:00:00Z',
        actor: 'A',
        target: 'B',
      });
      const p2 = await engine.createEvent(graphId, {
        description: 'P2',
        timestamp: '1601-01-01T00:00:00Z',
        actor: 'A',
        target: 'B',
      });
      await engine.createCausalLink(graphId, { causeId: p1.id, effectId: p2.id, reasoning: 'P1 led to P2' });

      await expect(engine.updateEvent(graphId, p1.id, { timestamp: '1915-01-01T00:00:00Z' })).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        message: expect.stringMatching(/Causal paradox detected/),
      });
      await expect(engine.updateEvent(graphId, p2.id, { timestamp: '1599-01-01T00:00:00Z' })).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
      });
      expect((await engine.getEvent(graphId, p1.id)).timestamp).toBe('1600-01-01T00:00:00.000Z');

      // A date that keeps the order, and the same moment, are fine.
      expect((await engine.updateEvent(graphId, p1.id, { timestamp: '1550-01-01T00:00:00Z' })).timestamp).toBe(
        '1550-01-01T00:00:00.000Z'
      );
      expect((await engine.updateEvent(graphId, p2.id, { timestamp: '1550-01-01T00:00:00Z' })).timestamp).toBe(
        '1550-01-01T00:00:00.000Z'
      );
    });
  });

  describe('Causal Relationship Links & Paths', () => {
    it('creates causal link and traces paths between events', async () => {
      const e1 = await engine.createEvent(graphId, {
        description: 'Lexington and Concord',
        timestamp: '1775-04-19T00:00:00Z',
        actor: 'Minutemen',
        target: 'British Regulars',
      });

      const e2 = await engine.createEvent(graphId, {
        description: 'Declaration of Independence',
        timestamp: '1776-07-04T00:00:00Z',
        actor: 'Continental Congress',
        target: 'Great Britain',
      });

      const e3 = await engine.createEvent(graphId, {
        description: 'Treaty of Paris',
        timestamp: '1783-09-03T00:00:00Z',
        actor: 'Great Britain',
        target: 'United States',
      });

      // Link e1 -> e2
      const link1 = await engine.createCausalLink(graphId, {
        causeId: e1.id,
        effectId: e2.id,
        weight: 0.9,
        reasoning: 'Outbreak of hostilities necessitated legal independence declaration',
      });
      expect(link1.causeId).toBe(e1.id);
      expect(link1.effectId).toBe(e2.id);

      // Link e2 -> e3
      const link2 = await engine.createCausalLink(graphId, {
        causeId: e2.id,
        effectId: e3.id,
        weight: 0.95,
        reasoning: 'Sovereign nation status enabled formal peace negotiation',
      });
      expect(link2.causeId).toBe(e2.id);

      // List links
      const links = await engine.listCausalLinks(graphId);
      expect(links).toHaveLength(2);

      // Find paths e1 -> e3
      const pathRes = await engine.findCausalPaths(graphId, e1.id, e3.id);
      expect(pathRes.count).toBeGreaterThanOrEqual(1);
      expect(pathRes.paths[0]).toEqual([e1.id, e2.id, e3.id]);

      // Unlink
      await engine.deleteCausalLink(graphId, e1.id, e2.id);
      const linksAfter = await engine.listCausalLinks(graphId);
      expect(linksAfter).toHaveLength(1);
    });

    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['whitespace', '  \t'],
    ])('refuses a link whose evidence is %s', async (_name, reasoning) => {
      const e1 = await engine.createEvent(graphId, { description: 'First', timestamp: '1700-01-01T00:00:00Z' });
      const e2 = await engine.createEvent(graphId, { description: 'Second', timestamp: '1701-01-01T00:00:00Z' });
      await expect(engine.createCausalLink(graphId, { causeId: e1.id, effectId: e2.id, reasoning })).rejects.toThrow(
        /evidence is required/
      );
      expect(await engine.listCausalLinks(graphId)).toEqual([]);
    });

    it('applies the text limits the HTTP routes apply, to events, arcs and links (#86)', async () => {
      const e1 = await engine.createEvent(graphId, { description: 'First', timestamp: '1700-01-01T00:00:00Z' });
      const e2 = await engine.createEvent(graphId, { description: 'Second', timestamp: '1701-01-01T00:00:00Z' });
      await expect(
        engine.createEvent(graphId, {
          description: 'd'.repeat(TEXT_LIMITS.description + 1),
          timestamp: '1702-01-01T00:00:00Z',
        })
      ).rejects.toThrow(/description is \d+ characters long/);
      await expect(engine.updateEvent(graphId, e1.id, { actor: 'a'.repeat(TEXT_LIMITS.actor + 1) })).rejects.toThrow(
        /actor is \d+ characters long/
      );
      await expect(
        engine.createArc(graphId, {
          name: 'n'.repeat(TEXT_LIMITS.name + 1),
          startTime: '1700-01-01T00:00:00Z',
          endTime: '1710-01-01T00:00:00Z',
        })
      ).rejects.toThrow(/name is \d+ characters long/);
      // A link's evidence is limited in CausalService, so every door that makes a link applies it.
      await expect(
        engine.createCausalLink(graphId, {
          causeId: e1.id,
          effectId: e2.id,
          reasoning: 'r'.repeat(TEXT_LIMITS.evidence + 1),
        })
      ).rejects.toThrow(/evidence is \d+ characters long/);
      expect(await engine.listCausalLinks(graphId)).toEqual([]);
      expect((await engine.listEvents(graphId)).map((event) => event.description).sort()).toEqual(['First', 'Second']);
    });

    it('applies the text limits to what a direct ingest would write, before writing any of it (#86)', async () => {
      const source = { type: 'text' as const, extractedAt: '2020-01-01T00:00:00Z' };
      const event = (tempId: string, description: string, timestamp: string, confidence = 0.9) => ({
        tempId,
        description,
        actor: 'A',
        target: 'B',
        timestamp,
        confidence,
        source,
        selected: true,
        edited: false,
      });
      const extraction = (description: string, arcName: string) => ({
        events: [event('e1', 'Fine', '1700-01-01T00:00:00Z'), event('e2', description, '1701-01-01T00:00:00Z')],
        arcs: [
          {
            tempId: 'a1',
            name: arcName,
            description: 'An arc',
            start_time: '1700-01-01T00:00:00Z',
            end_time: '1702-01-01T00:00:00Z',
            level: 0,
            eventTempIds: ['e1', 'e2'],
            confidence: 0.9,
            source,
            selected: true,
          },
        ],
        relationships: [],
        sources: [],
        overallConfidence: 0.9,
      });
      type Persist = (target: object, e: unknown, o: object) => Promise<unknown>;
      const persistTo = (target: object, data: unknown, options: object) =>
        (engine as unknown as { persistExtractedEntities: Persist }).persistExtractedEntities(target, data, options);
      const persist = (data: unknown, dryRun = false) => persistTo({ graphId, fallbackName: 'x' }, data, { dryRun });

      for (const dryRun of [true, false]) {
        await expect(persist(extraction('d'.repeat(TEXT_LIMITS.description + 1), 'Arc'), dryRun)).rejects.toThrow(
          /events\[1\]\.description is \d+ characters long/
        );
        await expect(persist(extraction('Fine too', 'n'.repeat(TEXT_LIMITS.name + 1)), dryRun)).rejects.toThrow(
          /arcs\[0\]\.name is \d+ characters long/
        );
      }
      expect(await engine.listEvents(graphId)).toEqual([]);
      expect(await engine.listArcs(graphId)).toEqual([]);
      await persist(extraction('Fine too', 'Arc'));
      expect(await engine.listEvents(graphId)).toHaveLength(2);

      // An event is named by its place in the extraction, not among those --min-confidence kept.
      const filtered = {
        ...extraction('Fine too', 'Arc'),
        events: [
          event('e0', 'Unsure', '1699-01-01T00:00:00Z', 0.1),
          ...extraction('d'.repeat(TEXT_LIMITS.description + 1), 'Arc').events,
        ],
      };
      await expect(persistTo({ graphId, fallbackName: 'x' }, filtered, { minConfidence: 0.5 })).rejects.toThrow(
        /events\[2\]\.description/
      );

      // Without -g, a refusal leaves no empty graph behind: the graph is made only once the text has passed.
      const before = (await engine.listGraphs()).length;
      await expect(
        persistTo({ fallbackName: 'Never made' }, extraction('d'.repeat(TEXT_LIMITS.description + 1), 'Arc'), {})
      ).rejects.toThrow(/description/);
      expect((await engine.listGraphs()).length).toBe(before);
      const made = (await persistTo({ fallbackName: 'Made' }, extraction('Fine', 'Arc'), {})) as { graphId: string };
      expect((await engine.listGraphs()).length).toBe(before + 1);
      await engine.deleteGraph(made.graphId);
    });

    it('makes no graph when the text cannot be read, without -g', async () => {
      const before = (await engine.listGraphs()).length;
      // Model mode with no model configured fails before anything is written.
      await expect(
        engine.ingestText(undefined, 'In 1776 the Congress declared independence.', { mode: 'llm' } as never)
      ).rejects.toThrow();
      expect((await engine.listGraphs()).length).toBe(before);
    });

    it('rejects causal links violating temporal direction (cause >= effect)', async () => {
      const e1 = await engine.createEvent(graphId, {
        description: 'Future event',
        timestamp: '1800-01-01T00:00:00Z',
        actor: 'Actor A',
        target: 'Actor B',
      });

      const e2 = await engine.createEvent(graphId, {
        description: 'Past event',
        timestamp: '1700-01-01T00:00:00Z',
        actor: 'Actor B',
        target: 'Actor A',
      });

      await expect(
        engine.createCausalLink(graphId, {
          reasoning: 'Test evidence',
          causeId: e1.id,
          effectId: e2.id,
        })
      ).rejects.toThrow();
    });
  });

  describe('Arc assignment', () => {
    it('places an event inside an arc', async () => {
      const arc = await engine.createArc(graphId, {
        name: 'The Revolutionary War',
        startTime: '1775-04-19T00:00:00Z',
        endTime: '1783-09-03T00:00:00Z',
      });

      const event = await engine.createEvent(graphId, {
        description: 'The Congress declares independence',
        timestamp: '1776-07-04T00:00:00Z',
        actor: 'Continental Congress',
        target: 'King George III',
      });

      const assigned = await engine.assignEventToArc(graphId, event.id, arc.id);
      expect(assigned.id).toBe(event.id);

      // The dot export groups the events by the arc they name, so the event
      // shows up inside the arc's cluster.
      const exported = await engine.exportGraph(graphId, 'dot');
      expect(exported.content).toContain(`subgraph "cluster_${arc.id}"`);
      const cluster = exported.content?.split(`subgraph "cluster_${arc.id}"`)[1] ?? '';
      expect(cluster).toContain(event.id);
    });

    it('reports an arc that does not exist', async () => {
      const event = await engine.createEvent(graphId, {
        description: 'An event with nowhere to go',
        timestamp: '1776-07-04T00:00:00Z',
        actor: 'Continental Congress',
        target: 'King George III',
      });

      await expect(engine.assignEventToArc(graphId, event.id, 'arc-that-does-not-exist')).rejects.toThrow(
        /Arc not found/
      );
    });
  });

  describe('Graph Management', () => {
    it('creates, inspects, and diffs history graphs', async () => {
      const g2 = await engine.createGraph('Branch Graph for Diff');
      try {
        await engine.createEvent(g2.id, {
          description: 'Unique event in graph 2',
          timestamp: '1900-01-01T00:00:00Z',
          actor: 'Innovator',
          target: 'Public',
        });

        const diff = await engine.diffGraph(graphId, g2.id);
        expect(diff.sourceGraphId).toBe(graphId);
        expect(diff.targetGraphId).toBe(g2.id);
        expect((diff.events as { added: number }).added).toBe(1);
      } finally {
        await engine.deleteGraph(g2.id);
      }
    });
  });
});
