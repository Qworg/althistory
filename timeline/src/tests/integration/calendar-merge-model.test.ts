/**
 * Random histories of a world and its branches, whose calendars are changed
 * with the dates kept as written, merged into each other in every direction,
 * with restores of older versions and branches of them among the edits
 * (docs/specs/world-calendars.md, Req 19).
 *
 * Whatever the history, a date reads as a person wrote it: a merge is either
 * refused, and then changes nothing, or gives each record a date someone gave
 * it. One nobody edited has the one it was made with, in every graph.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import express, { Express } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { type WorldCalendarSet, formatEventDate } from '@althistory/calendar';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { apiRouter } from '@/api/routes';
import { errorHandler, injectContainer } from '@/api/middleware';

/** Soak: `MERGE_MODEL_SEEDS=200 npm test -- src/tests/integration/calendar-merge-model.test.ts`. */
const SEEDS = Number(process.env.MERGE_MODEL_SEEDS ?? 12);
const STEPS = 24;
const MONTHS = ['Lowtide', 'Greywater', 'Thaw', 'Seedtide'];
/** The same months, in days of three lengths: every written date exists in each, at another moment. */
const WORLDS: WorldCalendarSet[] = [86_400, 108_000, 129_600].map((dayLength) => ({
  version: 2,
  dayLength,
  primary: 'vael',
  calendars: [
    {
      id: 'vael',
      name: 'the Reckoning of the Rising',
      parts: MONTHS.map((name) => ({ name, days: 30 })),
      epoch: 0,
      eras: [{ label: 'AR', from: 1 }],
    },
  ],
}));

describe('merging random histories whose calendars changed', () => {
  let app: Express;
  let container: Container;
  let dir: string;
  // The app's own key: no limit on how often it merges.
  const key = `ak_calendars_${'x'.repeat(32)}`;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'calendar-merge-model-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.ADMIN_API_KEY = key;
    process.env.LOCAL_DATA_DIR = dir;
    process.env.LOCAL_GRAPH_FILE = 'calendar-merge-model.json';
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

  async function play(seed: number, seen: Record<string, number>): Promise<void> {
    let state = Math.imul(seed + 1, 2654435761);
    const random = (): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const oneOf = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
    const count = (what: string): void => void (seen[what] = (seen[what] ?? 0) + 1);

    /** What was done, to read a failure by. */
    const log: string[] = [];
    const send = async (method: 'post' | 'put', url: string, graph: string, body: object, status = [200, 201]) => {
      const call = request(app)[method](`/api${url}`).set('X-API-Key', key).set('X-Graph-Id', graph);
      const response = await call.send(body);
      expect(status, `seed ${seed}: ${method} ${url}: ${response.text}\n${log.join('\n')}`).toContain(response.status);
      return response;
    };

    const graphs = [
      (await container.graphService.createGraph({ name: `World ${seed}`, calendar: oneOf(WORLDS) } as never)).id,
    ];
    const calendarOf = async (graph: string): Promise<WorldCalendarSet> =>
      (await container.graphService.getGraph(graph)).calendar!;
    const versionOf = async (graph: string): Promise<number> =>
      (await container.graphRepository.getLatestVersion(graph))?.version ?? -1;
    /** Each event's date as the graph writes it. */
    const datesIn = async (graph: string): Promise<Record<string, string>> => {
      const calendar = await calendarOf(graph);
      const { events } = await container.graphRepository.checkout(graph);
      return Object.fromEntries(
        Object.entries(events).map(([id, event]) => [id, formatEventDate(event as never, 'en-US', calendar)])
      );
    };

    /** The dates a person gave each event, in any graph. */
    const given = new Map<string, Set<string>>();
    const check = async (graph: string): Promise<void> => {
      for (const [id, date] of Object.entries(await datesIn(graph))) {
        expect([...given.get(id)!], `seed ${seed}: ${id} in ${graphs.indexOf(graph)}\n${log.join('\n')}`).toContain(
          date
        );
      }
    };
    const date = (): string =>
      `${oneOf(MONTHS)} ${1 + Math.floor(random() * 30)}, ${300 + Math.floor(random() * 30)} AR`;

    async function add(graph: string): Promise<void> {
      const timestamp = date();
      const { body } = await send('post', '/events', graph, { description: 'E', actor: 'A', target: 'T', timestamp });
      given.set(body.data.id, new Set([timestamp]));
      log.push(`${graphs.indexOf(graph)}: add ${body.data.id} ${timestamp}`);
    }
    async function redate(graph: string): Promise<void> {
      const id = oneOf(Object.keys(await datesIn(graph)));
      if (!id) return;
      const timestamp = date();
      await send('put', `/events/${id}`, graph, { timestamp });
      given.get(id)!.add(timestamp);
      log.push(`${graphs.indexOf(graph)}: ${id} is ${timestamp}`);
    }
    async function give(graph: string, calendar: WorldCalendarSet): Promise<void> {
      const before = await datesIn(graph);
      await send('put', `/graphs/${graph}`, graph, { calendar, keepDates: 'written' });
      log.push(`${graphs.indexOf(graph)}: days of ${calendar.dayLength}`);
      expect(await datesIn(graph), `seed ${seed}\n${log.join('\n')}`).toEqual(before);
    }
    async function merge(target: string, source: string): Promise<void> {
      const ask = () =>
        send(
          'post',
          `/graphs/${target}/merge`,
          target,
          { sourceGraphId: source, conflictResolution: 'keep-source' },
          [200, 409]
        );
      const name = `${graphs.indexOf(source)} into ${graphs.indexOf(target)}`;
      const [before, version] = [await datesIn(target), await versionOf(target)];
      let merged = await ask();
      log.push(`merge ${name}: ${merged.status}`);
      count(merged.status === 200 ? 'merges' : 'refused');
      if (merged.status === 409) {
        const { code, details } = merged.body.error;
        expect(code).toBe('MERGE_CALENDARS_DIFFER');
        expect([await datesIn(target), await versionOf(target)]).toEqual([before, version]);
        // The way it names is a way.
        await give(details.giveCalendarTo, await calendarOf(details.calendarFrom));
        merged = await ask();
        log.push(`merge ${name}: ${merged.status}`);
      }
      expect(merged.status, `seed ${seed}: ${merged.text}\n${log.join('\n')}`).toBe(200);
      await check(target);
    }

    for (let i = 0; i < 2; i += 1) await add(graphs[0]!);
    for (let step = 0; step < STEPS; step += 1) {
      const graph = oneOf(graphs);
      const turn = random();
      if (graphs.length === 1 || (turn < 0.12 && graphs.length < 4)) {
        const latest = await versionOf(graph);
        const version = random() < 0.7 ? latest : Math.floor(random() * (latest + 1));
        const { body } = await send('post', `/graphs/${graph}/branch`, graph, { name: `Branch ${step}`, version });
        graphs.push(body.data.id);
        log.push(`${graphs.length - 1}: branch of ${graphs.indexOf(graph)} at ${version}`);
        await check(body.data.id);
      } else if (turn < 0.27) await add(graph);
      else if (turn < 0.35) await redate(graph);
      else if (turn < 0.55) await give(graph, oneOf(WORLDS));
      else if (turn < 0.63) {
        const version = Math.floor(random() * ((await versionOf(graph)) + 1));
        await send('post', `/graphs/${graph}/rollback/${version}`, graph, {});
        log.push(`${graphs.indexOf(graph)}: back to ${version}`);
        count('restores');
        await check(graph);
      } else await merge(graph, oneOf(graphs.filter((each) => each !== graph)));
    }
  }

  it(
    'changes no date as it is written',
    async () => {
      const seen: Record<string, number> = {};
      for (let seed = 0; seed < SEEDS; seed += 1) await play(seed, seen);
      // The histories do reach what they are for.
      for (const what of ['merges', 'refused', 'restores']) expect(seen[what], what).toBeGreaterThan(SEEDS / 2);
    },
    Math.max(120_000, SEEDS * 15_000)
  );
});
