/**
 * Taking back the deletion of an arc or a causal link, through the API: the
 * same id, with what the deletion let go of, and nothing changed since undone.
 * (An event's is in three-way-merge.test.ts.)
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import express, { Express } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { apiRouter } from '@/api/routes';
import { errorHandler, injectContainer } from '@/api/middleware';
import { arcOfEvent, parentOfArc } from '@/services/threeWayMerge';
import { placeInStore } from '@/test/redateInStore';

type Body = Record<string, unknown>;

describe('taking back a deletion', () => {
  let app: Express;
  let container: Container;
  let dir: string;
  const key = `ak_restore_${'x'.repeat(32)}`;
  let count = 0;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'restore-deletions-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.ADMIN_API_KEY = key;
    process.env.LOCAL_DATA_DIR = dir;
    process.env.LOCAL_GRAPH_FILE = 'restore-deletions.json';
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    app = express();
    app.use(express.json());
    app.use(injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);
  });

  afterAll(async () => {
    await cleanupContainer();
    delete process.env.ADMIN_API_KEY;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  async function send(
    method: 'get' | 'post' | 'put' | 'delete',
    url: string,
    graph: string,
    body?: Body,
    { ok = true, as = key }: { ok?: boolean; as?: string } = {}
  ) {
    const call = request(app)[method](`/api${url}`).set('X-API-Key', as).set('X-Graph-Id', graph);
    const response = await (body ? call.send(body) : call);
    if (ok && response.status >= 300) throw new Error(`${method} ${url}: ${response.status} ${response.text}`);
    return response;
  }
  const newGraph = async (): Promise<string> =>
    (await container.graphService.createGraph({ name: `Graph ${(count += 1)}` } as never)).id;
  const day = (year: number): string => `${year}-01-01T00:00:00.000Z`;
  const addEvent = async (graph: string, description: string, year = 1850, arcId?: string): Promise<string> =>
    (
      await send('post', '/events', graph, {
        description,
        actor: 'Actor',
        target: 'Target',
        timestamp: day(year),
        ...(arcId ? { metadata: { arcId, confidence: 0.4 } } : {}),
      })
    ).body.data.id;
  const addArc = async (graph: string, name: string, from: number, to: number, parent?: string): Promise<string> =>
    (
      await send('post', '/arcs', graph, {
        name,
        description: name,
        start_time: day(from),
        end_time: day(to),
        ...(parent ? { parent_arc_id: parent } : {}),
      })
    ).body.data.id;
  const addLink = async (graph: string, causeEventId: string, effectEventId: string): Promise<string> =>
    (
      await send('post', '/causal/link', graph, {
        causeEventId,
        effectEventId,
        relationship: { weight: 0.3, confidence: 0.8, evidence: 'because', type: 'contributory' },
      })
    ).body.data.relationship.id;
  const restoreArc = (graph: string, id: string, as = key) =>
    send('post', `/arcs/${id}/restore`, graph, undefined, { ok: false, as });
  const restoreLink = (graph: string, id: string, as = key) =>
    send('post', `/causal/link/${id}/restore`, graph, undefined, { ok: false, as });

  /** The graph as its head and its live store hold it, each arc's parent and each event's arc spelled one way. */
  async function state(graph: string) {
    const head = await container.graphRepository.checkout(graph);
    const bare = (metadata: unknown): Body => {
      const rest = { ...(metadata as Body | undefined) };
      for (const spelling of ['parentArcId', 'arcId', 'arc_id']) delete rest[spelling];
      return rest;
    };
    const arcs = (all: Body[]) =>
      Object.fromEntries(
        all.map((arc) => [
          arc.id,
          [arc.name, arc.description, String(arc.start_time), arc.level, parentOfArc(arc), bare(arc.metadata)],
        ])
      );
    const events = (all: Body[]) =>
      Object.fromEntries(
        all.map((event) => [event.id, [event.description, event.timestamp, arcOfEvent(event), bare(event.metadata)]])
      );
    const links = (all: Body[]) =>
      Object.fromEntries(
        all.map((l) => [l.id, [l.cause_event_id, l.effect_event_id, l.weight, l.confidence, l.evidence]])
      );
    const live = async (url: string): Promise<Body[]> => (await send('get', url, graph)).body.data as Body[];
    const inHead = {
      arcs: arcs(Object.values(head.arcs)),
      events: events(Object.values(head.events)),
      links: links(Object.values(head.relationships)),
    };
    // The two stores say the same.
    expect(arcs(await live('/arcs?limit=500'))).toEqual(inHead.arcs);
    expect(events(await live('/events?limit=500'))).toEqual(inHead.events);
    expect(links(await live('/causal/relationships'))).toEqual(inHead.links);
    return { ...inHead, pressures: head.pressures };
  }
  const newestVersion = async (graph: string) =>
    (await container.graphRepository.getVersionHistory(graph)).versions[0]!;

  describe('of an arc', () => {
    it('gives it back under its own id with its events, its subtree and its pressures', async () => {
      const graph = await newGraph();
      const era = await addArc(graph, 'era', 1700, 1950);
      const arc = await addArc(graph, 'arc', 1800, 1900, era);
      const child = await addArc(graph, 'child', 1810, 1890, arc);
      await addArc(graph, 'grandchild', 1820, 1880, child);
      await addArc(graph, 'beside it', 1910, 1920, era);
      await addEvent(graph, 'in the arc', 1850, arc);
      await addEvent(graph, 'in the child', 1850, child);
      await addEvent(graph, 'in none', 1850);
      const pressure = {
        id: 'p',
        description: 'Prices',
        confidence_score: 0.6,
        pressure_type: 'economic',
        evidence_event_ids: [],
        affected_arc_ids: [era, arc, child],
      };
      await container.graphRepository.commitChanges(
        graph,
        { added: [{ type: 'pressure', id: 'p', data: pressure }], modified: [], deleted: [] },
        'update'
      );
      const before = await state(graph);

      await send('delete', `/arcs/${arc}`, graph);
      expect((await state(graph)).arcs).not.toEqual(before.arcs);
      const response = await restoreArc(graph, arc);
      expect(response.status, response.text).toBe(201);
      expect(response.body.data).toMatchObject({
        arc: { id: arc, level: 1 },
        childArcs: [child],
        leftEvents: [],
        leftChildArcs: [],
      });
      expect(response.body.data.events).toHaveLength(1);
      expect(response.body.data).not.toHaveProperty('releasedFromParent');
      expect(await state(graph)).toEqual(before);
      expect((await newestVersion(graph)).description).toBe('Restored arc “arc”');

      expect((await restoreArc(graph, arc)).status).toBe(409);
      expect((await restoreArc(graph, 'arc_never_there')).status).toBe(404);
      // Another graph's deletion is not this one's to take back.
      expect((await restoreArc(await newGraph(), arc)).status).toBe(404);
    });

    it('leaves what others changed since as they left it, and says so', async () => {
      const graph = await newGraph();
      const arc = await addArc(graph, 'arc', 1800, 1900);
      const other = await addArc(graph, 'other', 1800, 1900);
      const [stays, moves] = [
        await addArc(graph, 'stays', 1810, 1820, arc),
        await addArc(graph, 'moves', 1830, 1840, arc),
      ];
      const [edited, taken, redated, gone] = [
        await addEvent(graph, 'edited', 1850, arc),
        await addEvent(graph, 'taken', 1850, arc),
        await addEvent(graph, 'redated', 1850, arc),
        await addEvent(graph, 'gone', 1850, arc),
      ];
      await send('delete', `/arcs/${arc}`, graph);
      await send('put', `/events/${edited}`, graph, { description: 'edited since' });
      await send('put', `/events/${taken}`, graph, { metadata: { arcId: other } });
      await send('put', `/events/${redated}`, graph, { timestamp: day(1950) });
      await send('delete', `/events/${gone}`, graph);
      await send('put', `/arcs/${moves}`, graph, { parent_arc_id: other });

      const { body } = await restoreArc(graph, arc);
      expect(body.data).toMatchObject({ events: [edited], childArcs: [stays] });
      const reasons = (left: Array<{ id: string; reason: string }>) =>
        Object.fromEntries(left.map((l) => [l.id, l.reason]));
      expect(reasons(body.data.leftEvents)).toEqual({
        [taken]: 'it is in the arc “other” now',
        [redated]: 'its date does not lie within the arc',
        [gone]: 'it no longer exists',
      });
      expect(reasons(body.data.leftChildArcs)).toEqual({ [moves]: 'it was moved to another place since' });
      const now = await state(graph);
      expect(now.events[edited]).toEqual(['edited since', day(1850), arc, { confidence: 0.4 }]);
      expect(now.events[taken]![2]).toBe(other);
      expect(now.events[redated]![2]).toBeNull();
      expect(now.arcs[moves]![4]).toBe(other);
    });

    it('comes back at the top when its parent is gone, or no longer covers it', async () => {
      const graph = await newGraph();
      const era = await addArc(graph, 'era', 1700, 1950);
      const arc = await addArc(graph, 'arc', 1800, 1900, era);
      const child = await addArc(graph, 'child', 1810, 1890, arc);
      await send('delete', `/arcs/${arc}`, graph);
      await send('put', `/arcs/${era}`, graph, { end_time: day(1895) });
      const first = (await restoreArc(graph, arc)).body.data;
      expect(first).toMatchObject({ arc: { level: 0 }, releasedFromParent: era, childArcs: [child] });
      expect((await state(graph)).arcs[arc]![4]).toBeNull();
      expect((await state(graph)).arcs[child]!.slice(3, 5)).toEqual([1, arc]);

      const second = await newGraph();
      const top = await addArc(second, 'era', 1700, 1950);
      const inner = await addArc(second, 'arc', 1800, 1900, top);
      await send('delete', `/arcs/${inner}`, second);
      await send('delete', `/arcs/${top}`, second);
      expect((await restoreArc(second, inner)).body.data).toMatchObject({ releasedFromParent: top });
      expect((await state(second)).arcs[inner]!.slice(3, 5)).toEqual([0, null]);
    });

    it('is taken back whole when it cannot be versioned', async () => {
      const graph = await newGraph();
      const arc = await addArc(graph, 'arc', 1800, 1900);
      await addArc(graph, 'child', 1810, 1890, arc);
      await addEvent(graph, 'in the arc', 1850, arc);
      await send('delete', `/arcs/${arc}`, graph);
      const before = await state(graph);
      const versioning = vi
        .spyOn(container.graphWriteVersioningService, 'recordBatch')
        .mockRejectedValueOnce(new Error('disk full'));
      try {
        expect((await restoreArc(graph, arc)).status).toBe(500);
      } finally {
        versioning.mockRestore();
      }
      expect(await state(graph)).toEqual(before);
      expect((await restoreArc(graph, arc)).status).toBe(201);
    });
  });

  // As the arc's own dates are held to its events, and a new event to its arc's.
  it('leaves an event outside the arc out of it, in a graph from before that was refused, and says so', async () => {
    const graph = await newGraph();
    const arc = await addArc(graph, 'arc', 1800, 1900);
    const [outside, inside] = [await addEvent(graph, 'outside it', 1950), await addEvent(graph, 'inside', 1850, arc)];
    await placeInStore(graph, outside, arc);
    await send('delete', `/events/${outside}`, graph);
    expect((await send('post', `/events/${outside}/restore`, graph)).body.data).toMatchObject({ releasedFromArc: arc });
    await placeInStore(graph, outside, arc);
    await send('delete', `/arcs/${arc}`, graph);
    expect((await restoreArc(graph, arc)).body.data).toMatchObject({
      events: [inside],
      leftEvents: [{ id: outside, reason: 'its date does not lie within the arc' }],
    });
    expect((await state(graph)).events[outside]![2]).toBeNull();
  });

  it('puts events back in the older list of arcs too, beside the others', async () => {
    const graph = await newGraph();
    const [arc, other] = [await addArc(graph, 'arc', 1800, 1900), await addArc(graph, 'other', 1800, 1900)];
    const event = await addEvent(graph, 'in both', 1850);
    await send('put', `/events/${event}`, graph, { metadata: { arc_ids: [arc, other], note: 'kept' } });
    const before = await state(graph);
    await send('delete', `/arcs/${arc}`, graph);
    expect(await state(graph)).not.toEqual(before);
    expect((await restoreArc(graph, arc)).body.data).toMatchObject({ events: [event], leftEvents: [] });
    expect(await state(graph)).toEqual(before);
  });

  it('refuses an id that another record of the graph has taken since', async () => {
    const graph = await newGraph();
    const arc = await addArc(graph, 'arc', 1800, 1900);
    const [cause, effect] = [await addEvent(graph, 'cause', 1840), await addEvent(graph, 'effect', 1850)];
    const link = await addLink(graph, cause, effect);
    await send('delete', `/arcs/${arc}`, graph);
    await send('delete', '/causal/link', graph, { causeEventId: cause, effectEventId: effect, id: link });
    const relationship = { weight: 0.3, confidence: 0.8, evidence: 'because', relationship_type: 'direct' as const };
    // The API names a new link itself: one with a given id comes by an import, say.
    const { eventRepository, causalService } = await container.graphScopedRepositories(graph);
    const ends = [(await eventRepository.findById(cause))!, (await eventRepository.findById(effect))!] as const;
    const live = await causalService.createCausalLink(...ends, relationship, { id: arc });
    await container.graphWriteVersioningService.recordRelationship(graph, live, 'create');
    await send('post', '/arcs', graph, { id: link, name: 'taker', start_time: day(1800), end_time: day(1900) });
    const before = await state(graph);
    for (const refused of [await restoreArc(graph, arc), await restoreLink(graph, link)]) {
      expect(refused.status).toBe(400);
      expect(refused.text).toContain('already used by');
    }
    expect(await state(graph)).toEqual(before);
  });

  describe('of a causal link', () => {
    it('gives it back under its own id, as it was', async () => {
      const graph = await newGraph();
      const [cause, effect] = [await addEvent(graph, 'cause', 1840), await addEvent(graph, 'effect', 1850)];
      const link = await addLink(graph, cause, effect);
      const before = await state(graph);
      await send('delete', '/causal/link', graph, { causeEventId: cause, effectEventId: effect, id: link });
      const response = await restoreLink(graph, link);
      expect(response.status, response.text).toBe(201);
      expect(response.body.data.relationship).toMatchObject({ id: link, cause_event_id: cause, evidence: 'because' });
      expect(await state(graph)).toEqual(before);
      expect((await newestVersion(graph)).description).toBe('Restored a causal link: “cause” → “effect”');
      expect((await restoreLink(graph, link)).status).toBe(409);
      expect((await restoreLink(graph, 'link_never_there')).status).toBe(404);
      expect((await restoreLink(await newGraph(), link)).status).toBe(404);
    });

    it('is refused while an end is gone or the two run backwards, and leaves nothing', async () => {
      const graph = await newGraph();
      const [cause, effect] = [await addEvent(graph, 'cause', 1840), await addEvent(graph, 'effect', 1850)];
      const link = await addLink(graph, cause, effect);
      await send('delete', '/causal/link', graph, { causeEventId: cause, effectEventId: effect, id: link });
      await send('put', `/events/${effect}`, graph, { timestamp: day(1830) });
      const backwards = await restoreLink(graph, link);
      expect(backwards.status).toBe(400);
      expect(backwards.text).toContain('Causal paradox');
      await send('delete', `/events/${effect}`, graph);
      const gone = await restoreLink(graph, link);
      expect(gone.status).toBe(404);
      expect(gone.text).toContain('no longer in the graph');
      expect((await state(graph)).links).toEqual({});
    });
  });

  it('needs the write permission of what it gives back, and the graph', async () => {
    const graph = await newGraph();
    const arc = await addArc(graph, 'arc', 1800, 1900);
    const [cause, effect] = [await addEvent(graph, 'cause', 1840), await addEvent(graph, 'effect', 1850)];
    const link = await addLink(graph, cause, effect);
    await send('delete', `/arcs/${arc}`, graph);
    await send('delete', '/causal/link', graph, { causeEventId: cause, effectEventId: effect, id: link });
    const keyWith = async (permissions: string[], allowedGraphs?: string[]): Promise<string> => {
      const made = await send('post', '/keys', graph, {
        name: `key ${(count += 1)}`,
        permissions,
        ...(allowedGraphs ? { allowedGraphs } : {}),
      });
      return (made.body.data?.key ?? made.body.key) as string;
    };
    const [events, elsewhere, both] = [
      await keyWith(['write:events']),
      await keyWith(['write:arcs', 'write:relationships'], [await newGraph()]),
      await keyWith(['write:arcs', 'write:relationships']),
    ];
    for (const as of [events, elsewhere]) {
      expect((await restoreArc(graph, arc, as)).status).toBe(403);
      expect((await restoreLink(graph, link, as)).status).toBe(403);
    }
    expect((await restoreArc(graph, arc, both)).status).toBe(201);
    expect((await restoreLink(graph, link, both)).status).toBe(201);
  });

  it('takes an id every object has for an id like any other', async () => {
    const graph = await newGraph();
    for (const id of ['constructor', '__proto__', 'toString']) {
      for (const url of [`/arcs/${id}/restore`, `/causal/link/${id}/restore`, `/events/${id}/restore`]) {
        const response = await send('post', url, graph, undefined, { ok: false });
        expect([url, response.status]).toEqual([url, 404]);
      }
    }
  });

  it('gives back every state of a run of deletions, taken back in turn', async () => {
    let seed = 7;
    const pick = <V>(from: V[]): V => from[(seed = (seed * 48271) % 2147483647) % from.length]!;
    for (let run = 0; run < 6; run += 1) {
      const graph = await newGraph();
      const arcs: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const parent = i > 0 && pick([true, true, false]) ? pick(arcs) : undefined;
        arcs.push(await addArc(graph, `arc ${i}`, 1800, 1900, parent));
      }
      const events: string[] = [];
      for (let i = 0; i < 6; i += 1)
        events.push(await addEvent(graph, `event ${i}`, 1840 + i, pick([undefined, ...arcs])));
      const links: Array<[string, string, string]> = [];
      for (let i = 0; i < 5; i += 1) {
        const at = pick([0, 1, 2, 3, 4]);
        const [cause, effect] = [events[at]!, pick(events.slice(at + 1))];
        links.push([await addLink(graph, cause, effect), cause, effect]);
      }
      const states = [await state(graph)];
      const undo: Array<() => Promise<{ status: number; text: string }>> = [];
      for (let step = 0; step < 6; step += 1) {
        const now = states[states.length - 1]!;
        const [kind, id] = pick([
          ...Object.keys(now.arcs).map((each) => ['arc', each] as const),
          ...Object.keys(now.events).map((each) => ['event', each] as const),
          ...Object.keys(now.links).map((each) => ['link', each] as const),
        ]);
        if (kind === 'link') {
          const [, causeEventId, effectEventId] = links.find(([each]) => each === id)!;
          await send('delete', '/causal/link', graph, { causeEventId, effectEventId, id });
          undo.push(() => restoreLink(graph, id));
        } else {
          await send('delete', `/${kind}s/${id}`, graph);
          undo.push(() => send('post', `/${kind}s/${id}/restore`, graph, undefined, { ok: false }));
        }
        states.push(await state(graph));
      }
      for (const back of undo.reverse()) {
        states.pop();
        const response = await back();
        expect(response.status, response.text).toBe(201);
        expect(await state(graph)).toEqual(states[states.length - 1]);
      }
    }
  });
});
