/**
 * The server-side views of a graph past the list route's thousand (#106), at
 * scale, in local mode: 5,000 events, where the first page of the list ends at
 * the thousandth. Search, the filters, an actor's own events, and the causal
 * graph's neighbourhoods and overview each reach events beyond it.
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
import { deferLiveStoreSaves } from '@/utils/LocalGraphStore';

const EVENTS = 5000;
/** The event the search looks for: far past the first thousand. */
const NEEDLE = 4321;
/** An actor whose events all come after the first thousand. */
const LATE_ACTOR = 'Late Comer';
const LATE = [4500, 4501, 4502, 4503, 4504, 4505];
/** A chain of links, all past the first thousand: 4000 -> 4001 -> ... -> 4100. */
const CHAIN = { from: 4000, to: 4100 };
/** An event with links to 300 later ones (3000 to 3299). */
const HUB = 10;
const HUB_EFFECTS = { from: 3000, count: 300 };

const idOf = (index: number) => `big-${String(index).padStart(4, '0')}`;
/** One event a day from 1 January 1800, so the order by time is the order by index. */
const timeOf = (index: number) => new Date(Date.UTC(1800, 0, 1 + index)).toISOString();

describe('a 5,000-event graph seen through the server (#106)', () => {
  let app: Express;
  let container: Container;
  let testDataDir: string;
  let graphId: string;

  const get = (url: string) => request(app).get(url).set('X-Graph-Id', graphId);

  beforeAll(async () => {
    testDataDir = path.join(os.tmpdir(), `large-graph-views-${process.pid}-${Date.now()}`);
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = testDataDir;
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    process.env.LOCAL_MAX_MEMORY_MB = '256';
    await fs.mkdir(testDataDir, { recursive: true });

    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();

    app = express();
    app.use(express.json());
    app.use(injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);

    graphId = (await container.graphService.createGraph({ name: 'Five thousand' })).id;
    const { eventRepository, causalService } = await container.graphScopedRepositories(graphId);
    // Saved once at the end, as a batch is: saving the store after each write costs its square.
    await deferLiveStoreSaves(async () => {
      const events = [];
      for (let i = 0; i < EVENTS; i++) {
        events.push(
          await eventRepository.create({
            id: idOf(i),
            description: i === NEEDLE ? 'The Needle Treaty is signed' : `Event number ${i}`,
            actor: LATE.includes(i) ? LATE_ACTOR : `Actor ${i % 40}`,
            target: `Target ${i % 70}`,
            timestamp: new Date(timeOf(i)),
          })
        );
      }
      const relationship = { weight: 0.5, confidence: 0.9, evidence: 'Observed', relationship_type: 'direct' as const };
      for (let i = CHAIN.from; i < CHAIN.to; i++) {
        await causalService.createCausalLink(events[i]!, events[i + 1]!, relationship);
      }
      for (let k = 0; k < HUB_EFFECTS.count; k++) {
        // Stronger to the earlier effects, so which a capped hop takes is known.
        const weight = 0.9 - k / 1000;
        await causalService.createCausalLink(events[HUB]!, events[HUB_EFFECTS.from + k]!, { ...relationship, weight });
      }
    });
  }, 600_000);

  afterAll(async () => {
    await cleanupContainer();
    await fs.rm(testDataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('holds more than a page: the unfiltered first page ends at the thousandth event', async () => {
    const response = await get('/api/events?limit=1000').expect(200);
    expect(response.body.pagination).toMatchObject({ total: EVENTS, hasMore: true });
    expect(response.body.data.at(-1).id).toBe(idOf(999));
  });

  it('finds by search an event outside the first thousand, in any case', async () => {
    const response = await get('/api/events?q=nEEDLE&limit=1000').expect(200);
    expect(response.body.data.map((e: { id: string }) => e.id)).toEqual([idOf(NEEDLE)]);
    expect(response.body.pagination).toMatchObject({ total: 1, hasMore: false });
  });

  it('pages a filter over the whole graph, oldest first', async () => {
    // Actor 7 and Actor 8: two in every forty events, the late actor's excepted.
    const first = await get('/api/events?actor=Actor%207&actor=Actor%208&limit=100').expect(200);
    const total = first.body.pagination.total;
    expect(total).toBe(250);
    const last = await get(`/api/events?actor=Actor%207&actor=Actor%208&limit=100&offset=200`).expect(200);
    expect(last.body.data).toHaveLength(50);
    expect(last.body.data.at(-1).id).toBe(idOf(4968));
    expect(last.body.pagination.hasMore).toBe(false);
  });

  it('counts every stretch of the history, and samples every one of them', async () => {
    const { body } = await get('/api/events/stats/periods?periods=50').expect(200);
    expect(body.data.total).toBe(EVENTS);
    expect(body.data.periods).toHaveLength(50);
    expect(body.data.periods.map((p: { count: number }) => p.count).every((n: number) => n >= 99 && n <= 101)).toBe(
      true
    );
    const sample = await get('/api/events?spread=true&limit=500').expect(200);
    const at = sample.body.data.map((e: { id: string }) => Number(e.id.slice(4)));
    expect([at.length, at[0], at.at(-1)]).toEqual([500, 0, EVENTS - 1]);
    expect(at.slice(1).every((n: number, i: number) => n - at[i] === 10 || n - at[i] === 11)).toBe(true);
    const late = await get(`/api/events/stats/periods?periods=10&involving=${encodeURIComponent(LATE_ACTOR)}`);
    expect(late.body.data).toMatchObject({ total: LATE.length, first: timeOf(LATE[0]!), last: timeOf(LATE.at(-1)!) });
  });

  it('lists an actor that only acts past the first thousand, and its own events', async () => {
    const actors = await get('/api/events/stats/actors?q=late').expect(200);
    expect(actors.body.data).toEqual([
      expect.objectContaining({ name: LATE_ACTOR, events: LATE.length, asActor: LATE.length, asTarget: 0 }),
    ]);
    const all = await get('/api/events/stats/actors?limit=1000').expect(200);
    expect(all.body.pagination.total).toBe(40 + 70 + 1);

    const own = await get(`/api/events?involving=${encodeURIComponent(LATE_ACTOR)}&limit=1000`).expect(200);
    expect(own.body.data.map((e: { id: string }) => e.id)).toEqual(LATE.map(idOf));
  });

  it('draws the neighbourhood of an event past the thousandth', async () => {
    const response = await get(`/api/causal/neighbourhood?eventId=${idOf(4050)}&depth=2`).expect(200);
    const data = response.body.data;
    expect(data.events.map((e: { id: string }) => e.id)).toEqual([4048, 4049, 4050, 4051, 4052].map(idOf));
    expect(data.relationships).toHaveLength(4);
    expect(data.complete).toBe(true);
    // The chain goes on either side.
    expect(data.linksOut).toEqual({ [idOf(4048)]: 1, [idOf(4052)]: 1 });
    expect(data.totals).toEqual({ events: EVENTS, relationships: CHAIN.to - CHAIN.from + HUB_EFFECTS.count });
  });

  it('caps a neighbourhood, strongest links first, and says it is cut short', async () => {
    const response = await get(`/api/causal/neighbourhood?eventId=${idOf(HUB)}&depth=1&limit=101`).expect(200);
    const data = response.body.data;
    expect(data.events).toHaveLength(101);
    expect(data.complete).toBe(false);
    const ids = new Set(data.events.map((e: { id: string }) => e.id));
    expect(ids.has(idOf(HUB_EFFECTS.from))).toBe(true);
    expect(ids.has(idOf(HUB_EFFECTS.from + 99))).toBe(true);
    expect(ids.has(idOf(HUB_EFFECTS.from + 100))).toBe(false);
    expect(data.linksOut[idOf(HUB)]).toBe(HUB_EFFECTS.count - 100);
  });

  it('expands from several focus events, and names an id it does not hold', async () => {
    const response = await get(
      `/api/causal/neighbourhood?eventId=${idOf(CHAIN.to)}&eventId=${idOf(HUB_EFFECTS.from + 250)}&eventId=nope&depth=1`
    ).expect(200);
    const data = response.body.data;
    expect(data.focus).toEqual([idOf(CHAIN.to), idOf(HUB_EFFECTS.from + 250)]);
    expect(data.missing).toEqual(['nope']);
    expect(data.events.map((e: { id: string }) => e.id)).toEqual(
      [HUB, HUB_EFFECTS.from + 250, CHAIN.to - 1, CHAIN.to].map(idOf)
    );

    await get('/api/causal/neighbourhood?eventId=nope').expect(404);
    await get('/api/causal/neighbourhood').expect(400);
    await get(`/api/causal/neighbourhood?eventId=${idOf(1)}&depth=9`).expect(400);
  });

  it('opens on an overview of the most linked events, wherever they are in time', async () => {
    const response = await get('/api/causal/overview?limit=50').expect(200);
    const data = response.body.data;
    expect(data.events).toHaveLength(50);
    expect(data.complete).toBe(false);
    const ids = data.events.map((e: { id: string }) => e.id);
    // The hub first by links; the rest (two links each) are the chain's, past the thousandth.
    expect(ids).toContain(idOf(HUB));
    expect(ids.filter((id: string) => id >= idOf(CHAIN.from) && id <= idOf(CHAIN.to))).toHaveLength(49);
    expect(data.linksOut[idOf(HUB)]).toBe(HUB_EFFECTS.count);
    expect(data.totals.events).toBe(EVENTS);
  });
});
