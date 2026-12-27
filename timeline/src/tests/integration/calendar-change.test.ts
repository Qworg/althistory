/**
 * Changing the calendar of a graph that has dates (#177;
 * docs/specs/world-calendars.md, Req 19): what a dry run says, what needs a
 * confirmation, keeping the moments or the dates as written, and undoing
 * either by restoring the version before.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express, { Express } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  type WorldCalendarSet,
  calendarStamp,
  formatHistoricalEnd,
  formatHistoricalTimestamp,
} from '@althistory/calendar';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { apiRouter } from '@/api/routes';
import { TimelineGenerator } from '@/cli/generator/TimelineGenerator';
import type { GenerationProgress } from '@/cli/generator/GenerationHooks';
import type { AlthistoryExport } from '@/services/ExportService';
import { ExportService } from '@/services/ExportService';
import { runningCopies } from '@/services/graphCopyJobs';
import { ImportService } from '@/services/ImportService';
import { EventRepository } from '@/repositories/EventRepository';
import { withGraphWrite } from '@/utils/graphWriteLock';
import { createIngestRouter } from '@/api/routes/ingest';
import type { VersionRepository } from '@/repositories/VersionRepository';
import { type HeadReplacedHook, LiveStoreSyncService } from '@/services/LiveStoreSyncService';
import { errorHandler, injectContainer, requestTimeout } from '@/api/middleware';

const world = (months: string[], change: object = {}, dayLength = 108_000): WorldCalendarSet => ({
  version: 2,
  dayLength,
  primary: 'vael',
  calendars: [
    {
      id: 'vael',
      name: 'the Reckoning of the Rising',
      parts: months.map((name) => ({ name, days: 30 })),
      epoch: 0,
      eras: [{ label: 'AR', from: 1 }],
      time: { hoursPerDay: 20, minutesPerHour: 100, secondsPerMinute: 100 },
      ...change,
    },
  ],
});
/** `commit`'s user, merge parent and expected version: none is said. */
const NONE = [undefined, undefined, undefined] as const;
const MONTHS = ['Lowtide', 'Greywater', 'Thaw', 'Seedtide'];
const VAEL = world(MONTHS);
/** The same months in days of 24 hours, not 30: every written date exists, at another moment. */
const SHORT_DAYS = world(MONTHS, {}, 86_400);

describe("a graph's calendar changed under its dates (#177)", () => {
  let app: Express;
  let container: Container;
  let dataDir: string;
  let key: string;

  beforeAll(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'calendar-change-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = dataDir;
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    process.env.LOCAL_MAX_MEMORY_MB = '64';
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    key = await newKey();
    app = express();
    app.use(express.json());
    app.use(injectContainer);
    // Over this test's own data: the API's was made when its module loaded.
    const onHeadReplaced: HeadReplacedHook = (id, reason, control) =>
      container.liveStoreSyncService.materialize(id, reason, control).then(() => undefined);
    app.use('/api/ingest', createIngestRouter({ dataDir, onHeadReplaced }));
    app.use('/api', apiRouter);
    app.use(errorHandler);
  });

  const newKey = async (): Promise<string> =>
    (
      await container.authService.createApiKey({
        name: 'Calendar change',
        permissions: ['admin'],
        rateLimit: {
          requestsPerMinute: 10_000,
          requestsPerHour: 100_000,
          requestsPerDay: 1_000_000,
          batchSizeLimit: 1000,
        },
      })
    ).key;

  afterAll(async () => {
    await cleanupContainer();
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  const call = (method: 'get' | 'post' | 'put', url: string, graphId: string, body?: object) => {
    const sent = request(app)[method](url).set('X-API-Key', key).set('X-Graph-Id', graphId);
    return body ? sent.send(body) : sent;
  };
  const change = (graphId: string, body: object) => call('put', `/api/graphs/${graphId}`, graphId, body);
  const versions = async (graphId: string) => (await container.graphRepository.getVersionHistory(graphId)).total;

  /** An age holding a rise and the flood it caused, and a year known by its number alone. */
  async function history(calendar: WorldCalendarSet | null = VAEL) {
    const graphId = (await container.graphService.createGraph({ name: 'Vael', calendar: calendar ?? undefined })).id;
    const post = async (url: string, body: object) =>
      (await call('post', url, graphId, body).expect(201)).body.data.id as string;
    const dated = (text: string, iso: string) => (calendar ? text : iso);
    const age = await post('/api/arcs', {
      name: 'The Age of Salt',
      start_time: dated('300 AR', '1300-01-01'),
      end_time: dated('Thaw 10, 312 AR', '1312-03-10'),
      level: 0,
    });
    const event = (description: string, timestamp: string, metadata = {}) =>
      post('/api/events', { description, actor: 'A', target: 'B', timestamp, metadata });
    const rise = await event('The waters rise', dated('Lowtide 4, 312 AR, 13:50', '1312-01-04'), { arcId: age });
    const flood = await event('The low city floods', dated('Thaw 4, 312 AR', '1312-03-04'), { arcId: age });
    const census = await event('A census', dated('320 AR', '1320'));
    await call('post', '/api/causal/link', graphId, {
      causeEventId: rise,
      effectEventId: flood,
      relationship: { type: 'direct', strength: 0.8, confidence: 0.9, evidence: 'It led to it' },
    }).expect(201);
    return { graphId, age, rise, flood, census };
  }

  /** The graph's calendar, and its dates as it writes them: from the live store, which the head must agree with. */
  async function state(graphId: string) {
    const graph = await container.graphService.getGraph(graphId);
    const calendar = graph.calendar ?? null;
    const events = (await call('get', '/api/events?limit=50', graphId).expect(200)).body.data as Array<{
      description: string;
      timestamp: string;
    }>;
    const arcs = (await call('get', '/api/arcs?limit=50', graphId).expect(200)).body.data as Array<{
      end_time: string;
    }>;
    const head = await container.graphRepository.checkout(graphId);
    expect(new Set(Object.values(head.events).map((event) => event.timestamp))).toEqual(
      new Set(events.map((event) => event.timestamp))
    );
    expect(Object.values(head.arcs).map((arc) => arc.end_time)).toEqual(arcs.map((arc) => arc.end_time));
    return {
      calendar,
      moments: Object.fromEntries(events.map((event) => [event.description, event.timestamp])),
      dates: Object.fromEntries(
        events.map((event) => [event.description, formatHistoricalTimestamp(event.timestamp, 'en-US', calendar)])
      ),
      ageEnds: formatHistoricalEnd(arcs[0]!.end_time, 'en-US', calendar),
    };
  }

  it('says in a dry run which dates would read differently, and changes nothing', async () => {
    const { graphId, rise } = await history();
    const before = await state(graphId);
    const total = await versions(graphId);
    const renamed = world(['Lowtide', 'Greywater', 'Melt', 'Seedtide']);
    const { body } = await change(graphId, { calendar: renamed, dryRun: true, name: 'Not yet' }).expect(200);
    expect(body).toMatchObject({ success: true, dryRun: true, data: { id: graphId, name: 'Vael' } });
    // The flood and the age's end are in Thaw; Lowtide, and a year alone, read as before.
    expect(body.calendarChange).toMatchObject({ dates: 5, changed: 2, events: 1, arcs: 1 });
    expect(body.calendarChange.examples).toEqual([
      expect.objectContaining({
        type: 'event',
        name: 'The low city floods',
        field: 'timestamp',
        before: 'Thaw 4, 312 AR',
        after: 'Melt 4, 312 AR',
      }),
      expect.objectContaining({
        type: 'arc',
        name: 'The Age of Salt',
        field: 'end_time',
        before: 'Thaw 10, 312 AR',
        after: 'Melt 10, 312 AR',
      }),
    ]);
    expect(body.calendarChange.writtenDates).toMatchObject({ possible: false, moved: 0, problemCount: 2 });
    expect(body.calendarChange.writtenDates.problems[0].message).toBe(
      '“The low city floods” (Thaw 4, 312 AR): the Reckoning of the Rising has no month "Thaw"'
    );
    expect(await state(graphId)).toEqual(before);
    expect(await versions(graphId)).toBe(total);

    // Days of another length move every date; no more than five are shown.
    const all = await change(graphId, { calendar: SHORT_DAYS, dryRun: true }).expect(200);
    expect(all.body.calendarChange).toMatchObject({ dates: 5, changed: 5, events: 3, arcs: 1 });
    expect(all.body.calendarChange.writtenDates).toMatchObject({ possible: true, moved: 5, problemCount: 0 });
    expect(all.body.calendarChange.examples).toHaveLength(5);
    expect(all.body.calendarChange.examples.map((example: { id: string }) => example.id)).toContain(rise);
  });

  it('refuses a change of dates that was not confirmed, with the same details', async () => {
    const { graphId } = await history();
    const before = await state(graphId);
    const { calendarChange } = (await change(graphId, { calendar: SHORT_DAYS, dryRun: true }).expect(200)).body;
    const { body } = await change(graphId, { calendar: SHORT_DAYS, name: 'Renamed' }).expect(409);
    expect(body.error.code).toBe('CALENDAR_CHANGES_DATES');
    expect(body.error.details).toEqual(calendarChange);
    expect(body.error.message).toContain("5 of the graph's 5 dates");
    expect(await state(graphId)).toEqual(before);
    expect((await container.graphService.getGraph(graphId)).name).toBe('Vael');
  });

  it('keeps the moments when confirmed, as one version that restoring undoes', async () => {
    const { graphId } = await history();
    const before = await state(graphId);
    const total = await versions(graphId);
    const { body } = await change(graphId, { calendar: SHORT_DAYS, confirmDateChanges: true, name: 'Renamed' }).expect(
      200
    );
    expect(body.data.name).toBe('Renamed');
    const after = await state(graphId);
    expect(after.calendar?.dayLength).toBe(86_400);
    expect(after.moments).toEqual(before.moments);
    expect(after.dates['The low city floods']).not.toBe('Thaw 4, 312 AR');
    expect(await versions(graphId)).toBe(total + 1);
    const latest = (await container.graphRepository.getLatestVersion(graphId))!;
    expect(latest.description).toBe('Changed the calendar to “the Reckoning of the Rising”');

    // An edit after it, and then the version before the change.
    await call('post', '/api/events', graphId, { description: 'Later', actor: 'A', target: 'B', timestamp: '330 AR' });
    await call('post', `/api/graphs/${graphId}/rollback/${latest.version - 1}`, graphId, {}).expect(200);
    expect(await state(graphId)).toEqual(before);
    // And back again: the version that restored recorded the change it made.
    await call('post', `/api/graphs/${graphId}/rollback/${latest.version}`, graphId, {}).expect(200);
    expect(await state(graphId)).toEqual(after);
  });

  it('keeps the dates as written, moving the moments, as one version that restoring undoes', async () => {
    const { graphId, census } = await history();
    const before = await state(graphId);
    const total = await versions(graphId);
    await change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
    const after = await state(graphId);
    expect(after.calendar?.dayLength).toBe(86_400);
    expect(after.dates).toEqual(before.dates);
    expect(after.dates).toMatchObject({
      'The waters rise': 'Lowtide 4, 312 AR, 13:50',
      'The low city floods': 'Thaw 4, 312 AR',
    });
    expect(after.ageEnds).toBe('Thaw 10, 312 AR');
    expect(after.moments['The low city floods']).not.toBe(before.moments['The low city floods']);
    expect(await versions(graphId)).toBe(total + 1);
    const latest = (await container.graphRepository.getLatestVersion(graphId))!;
    expect(latest.description).toContain('keeping the dates as written');
    // Still a year, as it was given.
    const head = await container.graphRepository.checkout(graphId);
    expect(head.events[census]!.metadata).toMatchObject({ datePrecision: 'year', dateCalendar: 'vael' });

    await call('post', `/api/graphs/${graphId}/rollback/${latest.version - 1}`, graphId, {}).expect(200);
    expect(await state(graphId)).toEqual(before);
  });

  it('refuses to keep dates the new calendar lacks, or that would break an order or an arc', async () => {
    const { graphId } = await history();
    const before = await state(graphId);
    const refused = async (calendar: WorldCalendarSet | null) => {
      const { body } = await change(graphId, { calendar, keepDates: 'written', confirmDateChanges: true }).expect(409);
      expect(body.error.code).toBe('CALENDAR_DATES_NOT_KEPT');
      return body.error.details.writtenDates.problems.map(
        (problem: { message: string }) => problem.message
      ) as string[];
    };
    expect(
      await refused(world(MONTHS, { time: { hoursPerDay: 10, minutesPerHour: 100, secondsPerMinute: 100 } }))
    ).toEqual(['“The waters rise” (Lowtide 4, 312 AR, 13:50): a day has hours 0 to 9']);
    // Thaw before Lowtide: the flood would come before the rise, and the age would end before it.
    const swapped = await refused(world(['Thaw', 'Greywater', 'Lowtide', 'Seedtide']));
    expect(swapped).toEqual([
      '“The waters rise” (Lowtide 4, 312 AR, 13:50) would come after its effect “The low city floods” (Thaw 4, 312 AR)',
      '“The waters rise” (Lowtide 4, 312 AR, 13:50) would lie outside its arc “The Age of Salt” (Lowtide 1, 300 AR to Thaw 10, 312 AR)',
    ]);
    expect(await refused(null)).toEqual([expect.stringContaining('Without a world calendar dates are Gregorian')]);
    expect(await state(graphId)).toEqual(before);
  });

  it('refuses arcs that would end before they start, or leave their parent', async () => {
    const graphId = (await container.graphService.createGraph({ name: 'Arcs', calendar: VAEL })).id;
    const arc = async (body: object) => (await call('post', '/api/arcs', graphId, body).expect(201)).body.data.id;
    const parent = await arc({ name: 'Spring', start_time: 'Greywater 1, 5 AR', end_time: 'Seedtide 5 AR', level: 0 });
    await arc({ name: 'The thaw', start_time: 'Thaw 1, 5 AR', end_time: 'Thaw 5 AR', parent_arc_id: parent });
    const problems = async (months: string[]) =>
      (
        await change(graphId, { calendar: world(months), dryRun: true }).expect(200)
      ).body.calendarChange.writtenDates.problems.map((problem: { message: string }) => problem.message);
    expect(await problems(['Seedtide', 'Thaw', 'Greywater', 'Lowtide'])).toContain(
      'The arc “Spring” (Greywater 1, 5 AR to Seedtide 30, 5 AR) would end before it starts'
    );
    expect(await problems(['Thaw', 'Greywater', 'Lowtide', 'Seedtide'])).toEqual([
      'The arc “The thaw” (Thaw 1, 5 AR to Thaw 30, 5 AR) would lie outside its parent “Spring” (Greywater 1, 5 AR to Seedtide 30, 5 AR)',
    ]);
  });

  it('asks before a real history is given a calendar, and before a world loses its own', async () => {
    const { graphId } = await history(null);
    const { body } = await change(graphId, { calendar: VAEL }).expect(409);
    expect(body.error.details).toMatchObject({ dates: 5, changed: 5, writtenDates: { possible: false } });
    expect(body.error.details.examples[0]).toMatchObject({ before: 'Jan 4, 1312' });
    await change(graphId, { calendar: VAEL, confirmDateChanges: true }).expect(200);
    await change(graphId, { calendar: null }).expect(409);
    await change(graphId, { calendar: null, confirmDateChanges: true }).expect(200);
    expect((await state(graphId)).calendar).toBeNull();
    const { version } = (await container.graphRepository.getLatestVersion(graphId))!;
    await call('post', `/api/graphs/${graphId}/rollback/${version - 1}`, graphId, {}).expect(200);
    expect((await state(graphId)).calendar?.calendars[0]!.name).toBe('the Reckoning of the Rising');
  });

  it('needs no confirmation where no date changes, and records nothing where there is no date', async () => {
    const empty = (await container.graphService.createGraph({ name: 'Empty' })).id;
    await change(empty, { calendar: VAEL }).expect(200);
    await change(empty, { calendar: SHORT_DAYS }).expect(200);
    expect(await versions(empty)).toBe(0);

    const { graphId } = await history();
    const total = await versions(graphId);
    await change(graphId, { calendar: VAEL }).expect(200);
    expect(await versions(graphId)).toBe(total);
    // Another name, and a month no date is in.
    await change(graphId, {
      calendar: world(['Lowtide', 'Greymere', 'Thaw', 'Seedtide'], { name: 'the Count' }),
    }).expect(200);
    expect(await versions(graphId)).toBe(total + 1);
  });

  it('restores the calendar of a version from before the graph was emptied', async () => {
    const { graphId } = await history();
    const full = await state(graphId);
    const { version } = (await container.graphRepository.getLatestVersion(graphId))!;
    const { events, arcs, relationships } = await container.graphRepository.checkout(graphId);
    const all = (type: 'event' | 'arc' | 'relationship', of: object) => Object.keys(of).map((id) => ({ type, id }));
    await container.graphRepository.commitChanges(
      graphId,
      {
        added: [],
        modified: [],
        deleted: [...all('event', events), ...all('arc', arcs), ...all('relationship', relationships)],
      },
      'delete',
      'Emptied it'
    );
    // No date to ask about, but a history whose dates were written in the calendar it had.
    await change(graphId, { calendar: SHORT_DAYS }).expect(200);
    await call('post', `/api/graphs/${graphId}/rollback/${version}`, graphId, {}).expect(200);
    expect(await state(graphId)).toEqual(full);
  });

  it('restores the calendar when another write follows at once', async () => {
    const { graphId } = await history();
    const { version } = (await container.graphRepository.getLatestVersion(graphId))!;
    await change(graphId, { calendar: SHORT_DAYS, confirmDateChanges: true }).expect(200);
    const repository = container.graphRepository as unknown as {
      refreshMetadata(id: string, ...rest: unknown[]): Promise<void>;
    };
    const refresh = repository.refreshMetadata.bind(repository);
    vi.spyOn(repository, 'refreshMetadata').mockImplementationOnce(async (id, ...rest) => {
      await container.graphRepository.commitChanges(id, { added: [], modified: [], deleted: [] }, 'update', 'Another');
      return refresh(id, ...rest);
    });
    await container.graphRepository.rollback(graphId, version);
    expect((await state(graphId)).calendar?.dayLength).toBe(VAEL.dayLength);
  });

  /** Start `change`, and send the others once it reads the graph, or rebuilds the live store: they wait their turn behind it. */
  async function during<T>(
    change: () => PromiseLike<unknown>,
    others: () => Array<PromiseLike<T>>,
    step: 'reads' | 'rebuilds' = 'reads'
  ): Promise<T[]> {
    const repository =
      step === 'reads'
        ? (container.graphService as unknown as { graphRepository: Container['graphRepository'] }).graphRepository
        : container.graphRepository;
    const checkout = repository.checkout.bind(repository);
    let begin!: () => void;
    const begun = new Promise<void>((resolve) => (begin = resolve));
    const spy = vi.spyOn(repository, 'checkout').mockImplementationOnce(async (...args) => {
      begin();
      await new Promise((resolve) => setTimeout(resolve, 150));
      return checkout(...args);
    });
    try {
      const changing = Promise.resolve(change());
      // Sent from here, not from within the change: what it calls is part of its turn.
      await begun;
      const sent = others().map((other) => Promise.resolve(other));
      await changing;
      return await Promise.all(sent);
    } finally {
      spy.mockRestore();
    }
  }

  it.each(['reads', 'rebuilds'] as const)(
    'refuses an edit whose date was read before a change it waited for, and applies the rest after it (M1, sent while it %s)',
    async (step) => {
      const { graphId, rise, flood, census } = await history();
      const before = await state(graphId);
      const put = (id: string, body: object) => call('put', `/api/events/${id}`, graphId, body);
      const [instant, batch, written, words] = await during(
        () => change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200),
        () => [
          put(rise, { timestamp: '1312-01-05T00:00:00.000Z' }),
          call('post', '/api/batch/transaction', graphId, {
            operations: [{ type: 'update_event', data: { id: rise, timestamp: '1312-01-05T00:00:00.000Z' } }],
          }),
          put(flood, { timestamp: 'Thaw 5, 312 AR' }),
          put(census, { description: 'A long census' }),
        ],
        step
      );
      for (const refused of [instant!, batch!]) {
        expect(refused.status, JSON.stringify(refused.body)).toBe(409);
        expect(refused.body.error).toMatchObject({ code: 'CALENDAR_CHANGED', details: { graphId } });
      }
      expect([written!.status, words!.status]).toEqual([200, 200]);
      // Each date as it was, but the one written anew, which is read in the new calendar.
      expect((await state(graphId)).dates).toEqual({
        'The waters rise': before.dates['The waters rise'],
        'The low city floods': 'Thaw 5, 312 AR',
        'A long census': before.dates['A census'],
      });
      // Read after the change, it is a date like any other.
      const { moments } = await state(graphId);
      await put(rise, { timestamp: moments['The waters rise'] }).expect(200);
    }
  );

  it('refuses a date read with other calendars than the graph has, when the client says so (M1)', async () => {
    const { graphId, rise } = await history();
    const { moments } = await state(graphId);
    const timestamp = moments['The waters rise'];
    const put = (stamp: string, body: object) =>
      call('put', `/api/events/${rise}`, graphId, body).set('X-Graph-Calendar', stamp);
    await put(calendarStamp(VAEL), { timestamp }).expect(200);
    await change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
    const after = await state(graphId);
    expect((await put(calendarStamp(VAEL), { timestamp }).expect(409)).body.error.code).toBe('CALENDAR_CHANGED');
    await put('gregorian', { timestamp }).expect(409);
    // What gives no instant says nothing that the calendars could change.
    await put(calendarStamp(VAEL), { actor: 'C' }).expect(200);
    await put(calendarStamp(VAEL), { timestamp: 'Lowtide 4, 312 AR, 13:50' }).expect(200);
    expect(await state(graphId)).toEqual(after);
  });

  it('leaves the calendar of the last of two writes that follow each other (M2)', async () => {
    const { graphId } = await history();
    const before = await state(graphId);
    const { version } = (await container.graphRepository.getLatestVersion(graphId))!;
    const [back] = await during(
      () => change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200),
      () => [call('post', `/api/graphs/${graphId}/rollback/${version}`, graphId, {})]
    );
    expect(back!.status).toBe(200);
    expect(await state(graphId)).toEqual(before);

    const longer = world(MONTHS, {}, 129_600);
    const [second] = await during(
      () => change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200),
      () => [change(graphId, { calendar: longer, keepDates: 'written' })]
    );
    expect(second!.status).toBe(200);
    const after = await state(graphId);
    expect(after.calendar?.dayLength).toBe(129_600);
    expect(after.dates).toEqual(before.dates);
  });

  it('keeps a new name given while the calendar changes (M2)', async () => {
    const { graphId } = await history();
    await during(
      () => change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200),
      () => [change(graphId, { name: 'Vael renamed' }).expect(200)]
    );
    const graph = await container.graphService.getGraph(graphId);
    expect([graph.name, graph.calendar?.dayLength]).toEqual(['Vael renamed', 86_400]);
  });

  it('reads and exports an old version in the calendars it had (M4)', async () => {
    const { graphId, flood } = await history();
    const { version } = (await container.graphRepository.getLatestVersion(graphId))!;
    await change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
    const reads = ({ calendar, events }: { calendar: WorldCalendarSet; events: Array<Record<string, string>> }) =>
      formatHistoricalTimestamp(events.find((event) => event.id === flood)!.timestamp!, 'en-US', calendar);
    for (const [at, dayLength] of [
      [version, VAEL.dayLength],
      [version + 1, 86_400],
      [undefined, 86_400],
    ] as const) {
      const query = at === undefined ? '' : `?version=${at}`;
      const { data } = (await call('get', `/api/graphs/${graphId}/data${query}`, graphId).expect(200)).body;
      expect(data.calendar.dayLength).toBe(dayLength);
      expect(reads(data)).toBe('Thaw 4, 312 AR');
      const exported = await container.exportService.exportGraph({
        graphId,
        scope: 'full',
        includeProvenance: false,
        embedReferences: false,
        ...(at === undefined ? {} : { version: at }),
      });
      const { metadata, data: contents } = exported.export as unknown as {
        metadata: { calendar: WorldCalendarSet };
        data: { events: Array<Record<string, string>> };
      };
      expect(metadata.calendar.dayLength).toBe(dayLength);
      expect(reads({ calendar: metadata.calendar, events: contents.events })).toBe('Thaw 4, 312 AR');
    }
    const plain = await history(null);
    const { data } = (await call('get', `/api/graphs/${plain.graphId}/data`, plain.graphId).expect(200)).body;
    expect(data.calendar).toBeNull();
  });

  it('writes the document to read, and counts a part of a version, in the calendars that version had (#185)', async () => {
    const { graphId } = await history();
    const { version } = (await container.graphRepository.getLatestVersion(graphId))!;
    // The day of the flood as it lay before the change; it moves to another moment with it.
    const day = { start: 'Thaw 4, 312 AR', end: 'Thaw 4, 312 AR' };
    const sent = { graphId, scope: 'filtered', filters: { timeRange: day } };
    const count = async (more: object) =>
      (await call('post', '/api/export/count', graphId, { ...sent, ...more }).expect(200)).body.data.events as number;
    const held = await count({});
    expect(held).toBeGreaterThan(0);
    await change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
    expect([await count({ version }), await count({})]).toEqual([held, held]);

    await change(graphId, { calendar: null, confirmDateChanges: true }).expect(200);
    for (const format of ['readable', 'html'] as const) {
      const options = { graphId, scope: 'full', format, includeProvenance: false, embedReferences: false } as const;
      const inOneAnswer = async (more: object) =>
        (await call('post', '/api/export/sync', graphId, { graphId, scope: 'full', format, ...more }).expect(200)).body
          .data.content as string;
      const inAFile = async (more: object) =>
        fs.readFile(await container.exportService.exportToFile({ ...options, ...more }), 'utf8');
      for (const written of [inOneAnswer, inAFile]) {
        const old = await written({ version });
        expect(old).toContain('Thaw 4, 312 AR:');
        expect(old).toContain('own calendar, the Reckoning of the Rising.');
        const now = await written({});
        expect(now).not.toMatch(/Thaw|own calendar/);
      }
    }

    const inFile: unknown[] = [];
    await container.exportService.exportToFile(
      { ...sent, scope: 'filtered', version, includeProvenance: false, embedReferences: false },
      undefined,
      { onContents: ({ events }, calendar) => inFile.push(events, calendar?.dayLength) }
    );
    expect(inFile).toEqual([held, VAEL.dayLength]);
  });

  it('counts a record of a version as written only once it is, though many are written at once (#171)', async () => {
    const { graphId } = await history();
    // SAFETY: only the store of the versions is reached into, to see what it has written.
    const { versionRepository } = container.graphRepository as unknown as { versionRepository: VersionRepository };
    let stored = 0;
    const storeObject = versionRepository.storeObject.bind(versionRepository);
    const spy = vi.spyOn(versionRepository, 'storeObject').mockImplementation(async (...args) => {
      const hash = await storeObject(...args);
      stored += 1;
      return hash;
    });
    const added = Array.from({ length: 70 }, (_, index) => ({
      type: 'event' as const,
      id: `tide-${index}`,
      data: { id: `tide-${index}`, description: `Tide ${index}`, timestamp: '1312-01-01T00:00:00.000Z' },
    }));
    const seen: Array<[done: number, stored: number]> = [];
    await versionRepository.commit(graphId, { added, modified: [], deleted: [] }, 'update', 'Tides', ...NONE, {
      onProgress: (done) => void seen.push([done, stored]),
    });
    spy.mockRestore();
    expect(seen.map(([done]) => done)).toEqual(Array.from({ length: 71 }, (_, done) => done));
    expect(seen.filter(([done, written]) => done > written)).toEqual([]);
  });

  it('offers only what would be done in a refusal (L5), and clips long names (L4)', async () => {
    const message = async (graphId: string, calendar: WorldCalendarSet | null) =>
      (await change(graphId, { calendar }).expect(409)).body.error.message as string;
    const { graphId, rise } = await history();
    expect(await message(graphId, SHORT_DAYS)).toContain('or keepDates: "written" to keep their dates.');
    const lacking = await message(graphId, world(['Lowtide', 'Greywater', 'Melt', 'Seedtide']));
    expect(lacking).not.toContain('keepDates');
    expect(lacking).toContain('has no month "Thaw"');
    // The same day written another way: nothing to choose.
    const relabelled = world(MONTHS, { notation: { date: '{day} {month} {year}' } });
    const same = await change(graphId, { calendar: relabelled, dryRun: true }).expect(200);
    expect(same.body.calendarChange.changed).toBeGreaterThan(0);
    expect(same.body.calendarChange.writtenDates).toMatchObject({ possible: true, moved: 0 });
    const only = await message(graphId, relabelled);
    expect(only).toContain('They stay the same dates');
    expect(only).not.toContain('keepDates');
    await call('put', `/api/events/${rise}`, graphId, { description: `The waters ${'rise '.repeat(60)}` }).expect(200);
    const long = await message(graphId, null);
    expect(long).toMatch(/The waters rise [a-z ]+\.\.\.”/);
    expect(long.length).toBeLessThan(500);
  });

  it('names the dates of an ordinary history, and one known by its year, in what it refuses (L2, L6)', async () => {
    const reason = async (sent: PromiseLike<{ status: number; body: unknown }>) => {
      const { status, body } = await sent;
      expect(status).toBeGreaterThanOrEqual(400);
      const text = (body as { error: { message: string } }).error.message;
      // No instant as the machine keeps it, and no id.
      expect(text).not.toMatch(/\dT\d\d:|(event|arc)_\d/);
      return text;
    };
    const plain = await history(null);
    const put = (graphId: string, url: string, body: object) => call('put', url, graphId, body);
    expect(await reason(put(plain.graphId, `/api/events/${plain.rise}`, { timestamp: '1312-03-05' }))).toMatch(
      /The waters rise.* at 1312-03-05 cannot occur after effect event .*The low city floods.* at 1312-03-04/
    );
    expect(await reason(put(plain.graphId, `/api/arcs/${plain.age}`, { end_time: '1312-02-01' }))).toContain(
      '1312-02-01'
    );

    const { graphId, flood, rise } = await history();
    // "300 AR" was refused as its first moment, a day the person did not write.
    const early = await reason(put(graphId, `/api/events/${flood}`, { timestamp: '300 AR' }));
    expect(early).toMatch(/at 300 AR$/);
    await call('put', `/api/events/${rise}`, graphId, { description: `The waters ${'rise '.repeat(60)}` }).expect(200);
    const long = await reason(put(graphId, `/api/events/${flood}`, { timestamp: '300 AR' }));
    expect(long).toContain('...');
    expect(long.length).toBeLessThan(600);
  });

  it('is refused in time, with nothing written, when it takes longer than its own budget (M5)', async () => {
    const { graphId } = await history();
    const slow = express();
    slow.use(express.json(), requestTimeout(100) as never, injectContainer);
    slow.use('/api', apiRouter);
    slow.use(errorHandler);
    const before = [await state(graphId), await versions(graphId)];
    const repository = (container.graphService as unknown as { graphRepository: Container['graphRepository'] })
      .graphRepository;
    const checkout = repository.checkout.bind(repository);
    const spy = vi.spyOn(repository, 'checkout').mockImplementation(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return checkout(...args);
    });
    const send = () =>
      request(slow)
        .put(`/api/graphs/${graphId}`)
        .set('X-API-Key', key)
        .send({ calendar: SHORT_DAYS, keepDates: 'written' });
    try {
      process.env.CALENDAR_TIMEOUT_MS = '200';
      const late = await send();
      expect(late.status).toBe(408);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect([await state(graphId), await versions(graphId)]).toEqual(before);
      // Longer than most requests may take, and within what a change of calendar may.
      process.env.CALENDAR_TIMEOUT_MS = '20000';
      expect((await send()).status).toBe(200);
    } finally {
      delete process.env.CALENDAR_TIMEOUT_MS;
      spy.mockRestore();
    }
    expect((await state(graphId)).calendar?.dayLength).toBe(SHORT_DAYS.dayLength);
  });

  it('takes a date read before a change of names or notation alone (L3)', async () => {
    const { graphId, rise } = await history();
    const { moments } = await state(graphId);
    const put = (body: object) =>
      call('put', `/api/events/${rise}`, graphId, body).set('X-Graph-Calendar', calendarStamp(VAEL));
    const day = { timestamp: moments['The waters rise'] };
    const [waited] = await during(
      () => change(graphId, { calendar: world(['Low', 'Grey', 'Melt', 'Seed']), confirmDateChanges: true }).expect(200),
      () => [call('put', `/api/events/${rise}`, graphId, day)]
    );
    expect(waited!.status).toBe(200);
    const notation = { notation: { date: '{day} {month} {year}' } };
    await change(graphId, { calendar: world(MONTHS, notation), confirmDateChanges: true }).expect(200);
    await put(day).expect(200);
    // Two names changing places is another matter, as are days of another length.
    const swapped = world(['Greywater', 'Lowtide', 'Thaw', 'Seedtide']);
    await change(graphId, { calendar: swapped, confirmDateChanges: true }).expect(200);
    await put(day).expect(409);
  });

  it('gives a branch of an old version the calendar and the dates of that version, and merges it', async () => {
    const { graphId } = await history();
    const before = await state(graphId);
    const { version } = (await container.graphRepository.getLatestVersion(graphId))!;
    await change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
    const branched = async (body: object) =>
      (await call('post', `/api/graphs/${graphId}/branch`, graphId, body).expect(201)).body.data.id as string;
    const old = await branched({ name: 'From before', version });
    expect(await state(old)).toEqual(before);
    expect(await state(await branched({ name: 'From after' }))).toEqual(await state(graphId));

    // The trunk's dates have moved since the branch point, and the branch's have not.
    await call('post', '/api/events', old, {
      description: 'In the branch',
      actor: 'A',
      target: 'B',
      timestamp: 'Thaw 12, 312 AR',
    }).expect(201);
    const merge = () =>
      call('post', `/api/graphs/${graphId}/merge`, graphId, { sourceGraphId: old, conflictResolution: 'keep-source' });
    expect((await merge().expect(409)).body.error.details).toMatchObject({
      moved: ['target'],
      calendarFrom: graphId,
      giveCalendarTo: old,
    });
    await change(old, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
    await merge().expect(200);
    expect((await state(graphId)).dates).toEqual({ ...before.dates, 'In the branch': 'Thaw 12, 312 AR' });
  });

  it('makes one branch of an old version for a key sent twice, with the calendar of that version', async () => {
    const { graphId } = await history();
    const before = await state(graphId);
    const { version } = (await container.graphRepository.getLatestVersion(graphId))!;
    await change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
    const ask = async () =>
      (
        await call('post', `/api/graphs/${graphId}/branch`, graphId, { name: 'Once', version })
          .set('Idempotency-Key', 'a-branch-of-the-old-days')
          .expect(201)
      ).body.data.id as string;
    const branch = await ask();
    expect(await state(branch)).toEqual(before);
    // The answer was lost, and the calendar changed again before it was asked for once more.
    await change(graphId, { calendar: VAEL, keepDates: 'written' }).expect(200);
    expect(await ask()).toBe(branch);
    expect(await state(branch)).toEqual(before);
  });

  it('comes back from a deletion with the calendar it had, and refuses dates read with another', async () => {
    const { graphId, rise } = await history();
    const timestamp = (await state(graphId)).moments['The waters rise'];
    await change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
    const before = await state(graphId);
    await request(app).delete(`/api/graphs/${graphId}`).set('X-API-Key', key).expect(200);
    const late = () =>
      call('put', `/api/events/${rise}`, graphId, { timestamp }).set('X-Graph-Calendar', calendarStamp(VAEL));
    // That it is deleted is said first: what waits offline then waits for its restore.
    await late().expect(404);
    await change(graphId, { calendar: VAEL, keepDates: 'written' }).expect(404);
    await call('post', `/api/graphs/${graphId}/restore`, graphId, {}).expect(200);
    expect(await state(graphId)).toEqual(before);
    expect((await late().expect(409)).body.error.code).toBe('CALENDAR_CHANGED');
    expect(await state(graphId)).toEqual(before);
  });

  describe('undoing a deletion from before the change (M1)', () => {
    const remove = (graphId: string, id: string, kind = 'events') =>
      request(app).delete(`/api/${kind}/${id}`).set('X-API-Key', key).set('X-Graph-Id', graphId).expect(200);
    const restore = (graphId: string, id: string) => call('post', `/api/events/${id}/restore`, graphId, {});

    it('puts the event back at the date it had, in its arc, when the dates were kept as written', async () => {
      const { graphId, flood, census } = await history();
      const before = await state(graphId);
      await remove(graphId, flood);
      await remove(graphId, census);
      await change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
      const { body } = await restore(graphId, flood).expect(201);
      expect(body.releasedFromArc).toBeUndefined();
      await restore(graphId, census).expect(201);
      expect((await state(graphId)).dates).toEqual(before.dates);
      expect((await container.graphRepository.checkout(graphId)).events[census]!.metadata).toMatchObject({
        datePrecision: 'year',
        dateCalendar: 'vael',
      });
    });

    it('puts an arc back at the dates it had, with its events', async () => {
      const { graphId, age, rise, flood } = await history();
      const before = await state(graphId);
      await remove(graphId, age, 'arcs');
      await change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
      const { body } = await call('post', `/api/arcs/${age}/restore`, graphId, {}).expect(201);
      expect([...body.data.events].sort()).toEqual([rise, flood].sort());
      const after = await state(graphId);
      expect([after.dates, after.ageEnds]).toEqual([before.dates, before.ageEnds]);
    });

    it('leaves the moment where the moments were kept, or the change was taken back', async () => {
      const { graphId, flood } = await history();
      const before = await state(graphId);
      await remove(graphId, flood);
      const { version } = (await container.graphRepository.getLatestVersion(graphId))!;
      await change(graphId, { calendar: SHORT_DAYS, confirmDateChanges: true }).expect(200);
      await restore(graphId, flood).expect(201);
      expect((await state(graphId)).moments).toEqual(before.moments);

      await call('post', `/api/graphs/${graphId}/rollback/${version}`, graphId, {}).expect(200);
      await change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
      await call('post', `/api/graphs/${graphId}/rollback/${version}`, graphId, {}).expect(200);
      await restore(graphId, flood).expect(201);
      expect(await state(graphId)).toEqual(before);
    });

    it('refuses, changing nothing, when the calendar no longer has the date', async () => {
      const { graphId, flood } = await history();
      await remove(graphId, flood);
      // Only the deleted event and the age's end were in Thaw.
      const { body } = await call('get', '/api/arcs?limit=5', graphId).expect(200);
      await call('put', `/api/arcs/${body.data[0].id}`, graphId, { end_time: 'Lowtide 10, 313 AR' }).expect(200);
      const renamed = world(['Lowtide', 'Greywater', 'Melt', 'Seedtide'], {}, 86_400);
      await change(graphId, { calendar: renamed, keepDates: 'written' }).expect(200);
      const total = await versions(graphId);
      const refused = await restore(graphId, flood).expect(409);
      expect(refused.body.error.code).toBe('CALENDAR_DATES_NOT_KEPT');
      expect(refused.body.error.message).toContain('“The low city floods” (Thaw 4, 312 AR)');
      expect(await versions(graphId)).toBe(total);
    });
  });

  describe('merging after a change that moved the dates (H1)', () => {
    // A key may merge ten times a minute.
    beforeEach(async () => {
      key = await newKey();
    });
    const merge = (target: string, sourceGraphId: string, more: object = {}) =>
      call('post', `/api/graphs/${target}/merge`, target, {
        sourceGraphId,
        conflictResolution: 'keep-source',
        ...more,
      });
    const written = (graphId: string, calendar: WorldCalendarSet = SHORT_DAYS) =>
      change(graphId, { calendar, keepDates: 'written' }).expect(200);
    /** A graph and its branch, each with an event of its own, and one redated in the branch. */
    async function branched() {
      const made = await history();
      const { graphId } = made;
      const branch = (await call('post', `/api/graphs/${graphId}/branch`, graphId, { name: 'Twig' }).expect(201)).body
        .data.id as string;
      const add = (to: string, description: string, timestamp: string) =>
        call('post', '/api/events', to, { description, actor: 'A', target: 'B', timestamp }).expect(201);
      await add(graphId, 'In the trunk', 'Thaw 20, 312 AR');
      await add(branch, 'In the branch', 'Thaw 12, 312 AR');
      await call('put', `/api/events/${made.flood}`, branch, { timestamp: 'Thaw 6, 312 AR' }).expect(200);
      return { ...made, branch };
    }
    const MERGED = {
      'The waters rise': 'Lowtide 4, 312 AR, 13:50',
      'The low city floods': 'Thaw 6, 312 AR',
      'In the trunk': 'Thaw 20, 312 AR',
      'In the branch': 'Thaw 12, 312 AR',
    };

    it.each(['target', 'source'] as const)(
      'refuses when the %s moved its dates, then takes the way it names',
      async (side) => {
        const { graphId, branch } = await branched();
        const moved = side === 'target' ? graphId : branch;
        const other = side === 'target' ? branch : graphId;
        await written(moved);
        const before = [await state(graphId), await state(branch)];
        const total = await versions(graphId);
        for (const more of [
          { dryRun: true, conflictResolution: 'manual' },
          {},
          { conflictResolution: 'keep-target' },
        ]) {
          const { body } = await merge(graphId, branch, more).expect(409);
          expect(body.error).toMatchObject({
            code: 'MERGE_CALENDARS_DIFFER',
            details: { moved: [side], calendarFrom: moved, giveCalendarTo: other },
          });
          expect(body.error.message).toContain('keeping its dates as they are written');
        }
        expect([await state(graphId), await state(branch)]).toEqual(before);
        expect(await versions(graphId)).toBe(total);

        await written(other);
        const { body } = await merge(graphId, branch, { dryRun: true, conflictResolution: 'manual' }).expect(200);
        // Only what someone edited: not every date that both moved.
        expect(body.conflicts).toEqual([]);
        const trunk = await state(graphId);
        await merge(graphId, branch).expect(200);
        expect((await state(graphId)).dates).toMatchObject(MERGED);
        // Undoing the merge still works.
        const { version } = (await container.graphRepository.getLatestVersion(graphId))!;
        await call('post', `/api/graphs/${graphId}/rollback/${version - 1}`, graphId, {}).expect(200);
        expect(await state(graphId)).toEqual(trunk);
      }
    );

    it('refuses when both moved theirs, each its own way', async () => {
      const { graphId, branch } = await branched();
      await written(graphId);
      await written(branch, world(MONTHS, {}, 129_600));
      const { body } = await merge(graphId, branch).expect(409);
      expect(body.error.details).toEqual({
        moved: ['target', 'source'],
        calendarFrom: graphId,
        giveCalendarTo: branch,
        keepDates: 'written',
      });
      await written(branch);
      await merge(graphId, branch).expect(200);
      expect((await state(graphId)).dates).toMatchObject(MERGED);
    });

    it('merges with a warning where the moments were kept, and as ever where the change was taken back', async () => {
      const { graphId, branch } = await branched();
      const { version } = (await container.graphRepository.getLatestVersion(graphId))!;
      await written(graphId);
      await call('post', `/api/graphs/${graphId}/rollback/${version}`, graphId, {}).expect(200);
      const plain = await merge(graphId, branch, { dryRun: true }).expect(200);
      expect(plain.body.warnings ?? []).toEqual([]);

      await change(graphId, { calendar: SHORT_DAYS, confirmDateChanges: true }).expect(200);
      const warned = await merge(graphId, branch).expect(200);
      expect(warned.body.warnings.map(({ code }: { code: string }) => code)).toContain('CALENDAR_MISMATCH');
    });

    it('knows the change a branch was made from, and one made there and back', async () => {
      const { graphId, branch } = await branched();
      await written(graphId);
      const later = (await call('post', `/api/graphs/${graphId}/branch`, graphId, { name: 'Later' }).expect(201)).body
        .data.id as string;
      // Both follow the moved dates.
      await merge(graphId, later, { dryRun: true }).expect(200);
      // A branch of the moved graph, and one from before.
      await merge(branch, later).expect(409);
      // The same dates in the same places again, by another change.
      await written(graphId, VAEL);
      await merge(graphId, branch).expect(200);
      expect((await state(graphId)).dates).toMatchObject(MERGED);
    });

    describe('when another branch brought what both have', () => {
      const add = (to: string, description: string, timestamp: string) =>
        call('post', '/api/events', to, { description, actor: 'A', target: 'B', timestamp }).expect(201);
      const branchOf = async (graphId: string, name: string) =>
        (await call('post', `/api/graphs/${graphId}/branch`, graphId, { name }).expect(201)).body.data.id as string;
      /** `early` left the trunk first; `late`, after the trunk got one more event, and gave it to `early`. */
      async function siblings() {
        const { graphId } = await history();
        const early = await branchOf(graphId, 'Early');
        await add(graphId, 'Later in the trunk', 'Thaw 12, 312 AR');
        const late = await branchOf(graphId, 'Late');
        await add(late, 'In the late branch', 'Thaw 15, 312 AR');
        await written(early);
        await merge(early, late).expect(409);
        await written(late);
        await merge(early, late).expect(200);
        return { graphId, early, late };
      }

      it('refuses the merge into the trunk, which would date it all again', async () => {
        const { graphId, early } = await siblings();
        const before = await state(graphId);
        const { body } = await merge(graphId, early).expect(409);
        expect(body.error).toMatchObject({
          code: 'MERGE_CALENDARS_DIFFER',
          details: { moved: ['source'], calendarFrom: early, giveCalendarTo: graphId },
        });
        expect(await state(graphId)).toEqual(before);
        // The other way too: the trunk's dates are not where the branch has them.
        await add(graphId, 'Last in the trunk', 'Thaw 18, 312 AR');
        await merge(early, graphId).expect(409);

        await written(graphId);
        await merge(graphId, early).expect(200);
        const { dates } = await state(graphId);
        expect(dates).toMatchObject({ ...before.dates, 'In the late branch': 'Thaw 15, 312 AR' });
      });

      it('refuses it through a chain of branches, and after one that was undone', async () => {
        const { graphId, early, late } = await siblings();
        const third = await branchOf(graphId, 'Third');
        await written(third);
        const { version } = (await container.graphRepository.getLatestVersion(third))!;
        await merge(third, late).expect(200);
        await call('post', `/api/graphs/${third}/rollback/${version}`, third, {}).expect(200);
        await merge(third, early).expect(200);
        const before = await state(graphId);
        await merge(graphId, third).expect(409);
        expect(await state(graphId)).toEqual(before);
      });

      it('refuses it where the two had the same calendar and had moved the dates otherwise', async () => {
        const { graphId } = await history();
        const early = await branchOf(graphId, 'Early');
        await add(graphId, 'Later in the trunk', 'Thaw 12, 312 AR');
        const late = await branchOf(graphId, 'Late');
        await written(early);
        // Here the moments stay: what `early` gets from it is where the trunk has it, and the rest is not.
        await change(late, { calendar: SHORT_DAYS, confirmDateChanges: true }).expect(200);
        await merge(early, late).expect(200);
        const before = await state(graphId);
        await merge(graphId, early).expect(409);
        expect(await state(graphId)).toEqual(before);
      });

      it('takes an unrelated graph of another calendar again and again, with the warning', async () => {
        const { graphId } = await history();
        await written(graphId);
        const other = (await container.graphService.createGraph({ name: 'Elsewhere', calendar: VAEL })).id;
        for (const [name, date] of [
          ['Far away', 'Thaw 2, 312 AR'],
          ['Farther', 'Thaw 3, 312 AR'],
        ] as const) {
          await add(other, name, date);
          const { body } = await merge(graphId, other).expect(200);
          expect(body.warnings.map(({ code }: { code: string }) => code)).toContain('CALENDAR_MISMATCH');
        }
      });

      it('merges where the dates have come back to where the trunk has them', async () => {
        const { graphId, early } = await siblings();
        const before = await state(graphId);
        await written(early, VAEL);
        const { body } = await merge(graphId, early).expect(200);
        expect(body.warnings ?? []).toEqual([]);
        expect((await state(graphId)).dates).toEqual({ ...before.dates, 'In the late branch': 'Thaw 15, 312 AR' });
      });
    });
  });

  describe('approving a review whose text was read before the change (M2)', () => {
    const TEXT =
      'On Thaw 9, 312 AR, the flood destroyed the lower city. On Seedtide 2, 325 AR, the guild attacked the citadel.';
    interface Preview {
      extraction: { events: Array<{ tempId: string; timestamp: string }> };
      validationIssues: Array<{ entityTempId: string; severity: string; message: string }>;
    }
    async function review() {
      const { graphId } = await history();
      const { body } = await call('post', '/api/ingest/text', graphId, { text: TEXT, targetGraphId: graphId });
      const jobId = body.jobId as string;
      const { events } = (body as Preview).extraction;
      expect(events).toHaveLength(2);
      const preview = async () =>
        (await call('get', `/api/ingest/jobs/${jobId}/preview`, graphId).expect(200)).body as Preview;
      const approve = (edits: Record<string, object> = {}, approvedEventIds = events.map((event) => event.tempId)) =>
        call('post', `/api/ingest/jobs/${jobId}/approve`, graphId, {
          approvedEventIds,
          edits: Object.fromEntries(
            events.map(({ tempId }) => [tempId, { actor: 'x', target: 'y', ...edits[tempId] }])
          ),
        });
      return { graphId, events, preview, approve };
    }
    const shown = (events: Array<{ timestamp: string }>, calendar: WorldCalendarSet) =>
      events.map(({ timestamp }) => formatHistoricalTimestamp(timestamp, 'en-US', calendar));
    const DATES = ['Thaw 9, 312 AR', 'Seedtide 2, 325 AR'];

    it.each([{ keepDates: 'written' }, { confirmDateChanges: true }])(
      'imports the dates the text gives (%o)',
      async (how) => {
        const { graphId, events, preview, approve } = await review();
        await change(graphId, { calendar: SHORT_DAYS, ...how }).expect(200);
        expect(shown((await preview()).extraction.events, SHORT_DAYS)).toEqual(DATES);
        // A client that sends each row's date back as it had it changes nothing by that.
        const { body } = await approve({ [events[0]!.tempId]: { timestamp: events[0]!.timestamp } }).expect(200);
        expect(body.imported.events).toBe(2);
        const { dates } = await state(graphId);
        expect(Object.values(dates)).toEqual(expect.arrayContaining(DATES));
        expect((body.warnings ?? []).map(({ code }: { code: string }) => code)).not.toContain('CALENDAR_MISMATCH');
      }
    );

    it('imports into the world it was read for without a warning of other calendars (L2)', async () => {
      const { approve } = await review();
      const { body } = await approve().expect(200);
      expect((body.warnings ?? []).map(({ code }: { code: string }) => code)).not.toContain('CALENDAR_MISMATCH');
    });

    it('refuses a date the calendar no longer has until it is written again or left out', async () => {
      const { graphId, events, preview, approve } = await review();
      const renamed = world(['Lowtide', 'Greywater', 'Melt', 'Seedtide'], {}, 86_400);
      await change(graphId, { calendar: renamed, confirmDateChanges: true }).expect(200);
      const total = await versions(graphId);
      const [flood, attack] = events.map((event) => event.tempId) as [string, string];
      const seen = await preview();
      expect(seen.extraction.events[0]!.timestamp).toBe('');
      expect(
        seen.validationIssues.filter((issue) => issue.entityTempId === flood && /date/i.test(issue.message))
      ).toEqual([expect.objectContaining({ severity: 'error', message: expect.stringContaining('“Thaw 9, 312 AR”') })]);
      const { body } = await approve().expect(409);
      expect(body.error).toMatchObject({
        code: 'CALENDAR_CHANGED',
        details: { graphId, dates: [{ tempId: flood, written: 'Thaw 9, 312 AR' }] },
      });
      expect(await versions(graphId)).toBe(total);
      await approve({ [flood]: { timestamp: 'Melt 9, 312 AR' } }, [flood, attack]).expect(200);
      expect(Object.values((await state(graphId)).dates)).toEqual(
        expect.arrayContaining(['Melt 9, 312 AR', 'Seedtide 2, 325 AR'])
      );
    });
  });

  describe('with a kept pressure, whose sentence names a time (#174)', () => {
    async function pressed() {
      const { graphId } = await history();
      const events: Array<[string, string]> = [
        ['A new tax', 'Thaw 5, 312 AR'],
        ['The bank closes', 'Thaw 6, 312 AR'],
        ['The debt grows', 'Thaw 7, 312 AR'],
      ];
      for (const [description, timestamp] of events) {
        await call('post', '/api/events', graphId, { description, actor: 'A', target: 'B', timestamp }).expect(201);
      }
      const read = async (status: string) =>
        (await call('get', `/api/inference/pressures?status=${status}`, graphId).expect(200)).body.data as Array<{
          id: string;
          description: string;
        }>;
      const keep = async (more: object = {}) => {
        const [suggested] = (await read('suggested')).filter(({ description }) => description.startsWith('Economic'));
        return (await call('post', '/api/inference/pressures', graphId, { ...suggested, ...more }).expect(201)).body
          .data as { id: string; description: string };
      };
      return { graphId, read, keep };
    }
    const IN_VAEL = 'Economic pressure detected in cluster from Thaw 5, 312 AR to Thaw 7, 312 AR';

    it.each([
      ['none', null, /^Economic pressure detected in cluster from \w{3} \d+, \d+ to \w{3} \d+, \d+$/],
      [
        'one with other months',
        world(['Frost', 'Bloom', 'Blaze', 'Fall']),
        /^Economic pressure detected in cluster from Blaze 5, 312 AR to Blaze 7, 312 AR$/,
      ],
    ] as const)('says it in the calendar the graph is given: %s', async (_, calendar, said) => {
      const { graphId, read, keep } = await pressed();
      const kept = await keep();
      expect(kept.description).toBe(IN_VAEL);
      const branch = (await call('post', `/api/graphs/${graphId}/branch`, graphId, { name: 'Twig' }).expect(201)).body
        .data.id as string;
      const before = await state(graphId);
      await change(graphId, { calendar, confirmDateChanges: true }).expect(200);
      expect((await read('kept'))[0]!.description).toMatch(said);
      // The events stayed where they are: that is no move of the dates, which a merge would refuse.
      expect((await state(graphId)).moments).toEqual(before.moments);
      await call('post', `/api/graphs/${graphId}/merge`, graphId, { sourceGraphId: branch, dryRun: true }).expect(200);
      const { version } = (await container.graphRepository.getLatestVersion(graphId))!;
      await call('post', `/api/graphs/${graphId}/rollback/${version - 1}`, graphId, {}).expect(200);
      expect((await read('kept'))[0]!.description).toBe(IN_VAEL);
    });

    it('keeps its dates with those of the events, and a person’s own words as they are', async () => {
      const { graphId, read, keep } = await pressed();
      const own = `${IN_VAEL}, as the ledgers of the low city say`;
      await keep({ description: own });
      await change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
      expect((await read('kept')).map(({ description }) => description)).toEqual([own]);
      await change(graphId, { calendar: null, confirmDateChanges: true }).expect(200);
      expect((await read('kept')).map(({ description }) => description)).toEqual([own]);
    });

    it('takes a file from before the change for the same, and says it in the calendar of another graph', async () => {
      const { graphId, read, keep } = await pressed();
      const { id } = await keep();
      const file = (await call('post', '/api/export/sync', graphId, { graphId, scope: 'full' }).expect(200)).body
        .data as AlthistoryExport;
      expect(file.data.inferredPressures[0]!.description).toBe(IN_VAEL);
      await change(graphId, { calendar: null, confirmDateChanges: true }).expect(200);
      const { description } = (await read('kept'))[0]!;
      const service = new ImportService({ dataDir });
      const preview = await service.preview(file, { graphId, mode: 'merge', conflictResolution: 'skip' });
      expect(preview.conflicts.filter(({ identical }) => !identical)).toEqual([]);

      const { graphId: plain } = await history(null);
      const imported = await service.executeImport(file, {
        graphId: plain,
        mode: 'merge',
        conflictResolution: 'skip',
      });
      expect(imported.errors).toEqual([]);
      const stored = await container.graphRepository.checkout(plain);
      expect((stored.pressures[id] as { description: string }).description).toBe(description);
    });

    it('is no conflict of a merge when each side says it in its new calendar (L1)', async () => {
      const { graphId, read, keep } = await pressed();
      const { id } = await keep();
      const branch = (await call('post', `/api/graphs/${graphId}/branch`, graphId, { name: 'Twig' }).expect(201)).body
        .data.id as string;
      const said = async (graph: string) =>
        (await container.graphRepository.checkout(graph)).pressures[id] as { description: string };
      const merge = (target: string, source: string, more: object = {}) =>
        call('post', `/api/graphs/${target}/merge`, target, {
          sourceGraphId: source,
          conflictResolution: 'manual',
          ...more,
        });
      const FROST = world(['Frost', 'Bloom', 'Blaze', 'Fall']);
      await change(graphId, { calendar: null, confirmDateChanges: true }).expect(200);
      await change(branch, { calendar: FROST, confirmDateChanges: true }).expect(200);
      const [inGraph, inBranch] = [await said(graphId), await said(branch)];
      expect(inBranch.description).not.toBe(inGraph.description);
      const { body } = await merge(graphId, branch, { dryRun: true }).expect(200);
      expect(body.conflicts).toEqual([]);
      await merge(graphId, branch).expect(200);
      expect(await said(graphId)).toEqual(inGraph);

      // One the target lacks is said in the target's calendar; a person's words are an edit, and win.
      const own = 'The debt was the end of the bank';
      const { graphId: other } = await history(null);
      await merge(other, branch).expect(200);
      expect((await said(other)).description).toMatch(/^Economic pressure detected in cluster from \w{3} \d+, \d+ to /);
      const edit = { type: 'pressure' as const, id, data: { ...(await said(branch)), description: own } };
      await container.graphRepository.commitChanges(
        branch,
        { added: [], modified: [edit], deleted: [] },
        'update',
        'x'
      );
      await merge(graphId, branch).expect(200);
      expect((await read('kept'))[0]!.description).toBe(own);
    });

    it('leaves the sentence alone where the events are only in the graph imported into, or nowhere (L2)', async () => {
      const { graphId, keep } = await pressed();
      const { id } = await keep();
      const file = (await call('post', '/api/export/sync', graphId, { graphId, scope: 'full' }).expect(200)).body
        .data as AlthistoryExport;
      const branch = (await call('post', `/api/graphs/${graphId}/branch`, graphId, { name: 'Twig' }).expect(201)).body
        .data.id as string;
      await change(branch, { calendar: null, confirmDateChanges: true }).expect(200);
      const { description } = (await container.graphRepository.checkout(branch)).pressures[id] as {
        description: string;
      };
      await request(app)
        .delete(`/api/inference/pressures/${id}`)
        .set('X-API-Key', key)
        .set('X-Graph-Id', branch)
        .expect(200);
      file.data = { ...file.data, events: [], arcs: [], causalRelationships: [] };
      delete (file.metadata as { checksum?: string }).checksum;
      const options = { graphId: branch, mode: 'merge', conflictResolution: 'skip' } as const;
      const imported = await new ImportService({ dataDir }).executeImport(file, options);
      expect(imported.errors).toEqual([]);
      const stored = (await container.graphRepository.checkout(branch)).pressures[id] as { description: string };
      expect(stored.description).toBe(description);
    });

    it('says it so when one removed before the change is brought back after it', async () => {
      const { graphId, keep } = await pressed();
      const { id } = await keep();
      await request(app)
        .delete(`/api/inference/pressures/${id}`)
        .set('X-API-Key', key)
        .set('X-Graph-Id', graphId)
        .expect(200);
      await change(graphId, { calendar: null, confirmDateChanges: true }).expect(200);
      const { body } = await call('post', `/api/inference/pressures/${id}/restore`, graphId, {}).expect(201);
      expect(body.data.pressure.description).toMatch(/^Economic pressure detected in cluster from \w{3} \d+, \d+ to /);
    });
  });

  it('makes no generated branch when the calendar changed while its events were written', async () => {
    const { graphId, flood } = await history();
    const generator = new TimelineGenerator();
    const passes = generator as unknown as { generateEventsPass: (...args: unknown[]) => Promise<unknown> };
    const draft = passes.generateEventsPass.bind(generator);
    const options = {
      sourceGraphId: graphId,
      divergeAtEventId: flood,
      counterfactualPrompt: 'The dam holds',
      branchName: 'The dam holds',
      eventCount: 3,
    };
    const drafted = vi.spyOn(passes, 'generateEventsPass').mockImplementationOnce(async (...args) => {
      await change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
      return draft(...args);
    });
    const count = async () => (await container.graphRepository.findAll()).graphs.length;
    const before = await count();
    await expect(generator.generateBranch(options, container)).rejects.toMatchObject({ code: 'CALENDAR_CHANGED' });
    expect(drafted).toHaveBeenCalled();
    expect(await count()).toBe(before);

    const { graphId: branch } = await generator.generateBranch(options, container);
    const { calendar, dates } = await state(branch);
    expect(calendar).toEqual(SHORT_DAYS);
    expect(dates['The low city floods']).toBe('Thaw 4, 312 AR');
  });

  it('makes no generated branch from a change that was still under way when the branch was made (M2)', async () => {
    const { graphId, flood } = await history();
    const generator = new TimelineGenerator();
    const passes = generator as unknown as { generateEventsPass: (...args: unknown[]) => Promise<unknown> };
    const draft = passes.generateEventsPass.bind(generator);
    const sync = vi.spyOn(container.liveStoreSyncService, 'materialize');
    const rebuild = sync.getMockImplementation() ?? LiveStoreSyncService.prototype.materialize;
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    let changed: Promise<unknown> | undefined;
    vi.spyOn(passes, 'generateEventsPass').mockImplementationOnce(async (...args) => {
      // The new calendar and the moved dates are recorded, and the live store is still to be rebuilt.
      const recorded = new Promise<void>((resolve) => {
        sync.mockImplementationOnce(async function (this: LiveStoreSyncService, ...rest) {
          resolve();
          await held;
          return rebuild.apply(container.liveStoreSyncService, rest);
        });
      });
      changed = Promise.resolve(change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200));
      await recorded;
      return draft(...args);
    });
    const count = async () => (await container.graphRepository.findAll()).graphs.length;
    const before = await count();
    try {
      await expect(
        generator.generateBranch(
          {
            sourceGraphId: graphId,
            divergeAtEventId: flood,
            counterfactualPrompt: 'The dam holds',
            branchName: 'The dam holds',
            eventCount: 3,
          },
          container
        )
      ).rejects.toMatchObject({ code: 'CALENDAR_CHANGED', message: expect.stringContaining('No branch was made') });
      expect(await count()).toBe(before);
    } finally {
      finish();
      await changed;
      sync.mockRestore();
    }
  });

  it('writes a generated history whole before its calendar can be changed (M2)', async () => {
    let writing!: (graphId: string) => void;
    // Asked for from outside the run's own turn, while it writes.
    const changed = new Promise<string>((resolve) => (writing = resolve)).then((made) =>
      change(made, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200)
    );
    const onProgress = ({ phase, graphId: made }: GenerationProgress): void => {
      if (phase === 'events' && made) writing(made);
    };
    const options = {
      world: 'A town on a tidal island',
      eventCount: 6,
      calendar: VAEL,
    };
    const { graphId } = await new TimelineGenerator().generateTimeline(options, container, { onProgress });
    await changed;
    // One change, after everything the run wrote.
    const { versions: made } = await container.graphRepository.getVersionHistory(graphId);
    expect(made[0]).toMatchObject({ calendarChange: expect.anything() });
    expect((await state(graphId)).calendar).toEqual(SHORT_DAYS);
  });

  it('makes no copy whose source got another calendar meanwhile (M2)', async () => {
    const { graphId } = await history();
    const checkout = container.graphCopyService.copyFullGraph.bind(container.graphCopyService);
    const copying = vi.spyOn(container.graphCopyService, 'copyFullGraph').mockImplementationOnce(async (...args) => {
      await change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
      return checkout(...args);
    });
    const copy = async () => {
      const body = { sourceGraphId: graphId, targetName: 'The copy', copyType: 'full' };
      const { id } = (await call('post', '/api/graphs/copy', graphId, body).expect(202)).body.data as { id: string };
      await Promise.all(runningCopies());
      return { id, ...(await call('get', `/api/graphs/copy/${id}`, graphId)).body.data } as Record<string, string>;
    };
    expect(await copy()).toMatchObject({
      status: 'failed',
      error_message: expect.stringContaining('The calendar of “Vael” changed while it was copied. Copy it again.'),
    });
    copying.mockRestore();
    const { id } = await copy();
    expect(await state(id!)).toEqual(await state(graphId));
  });

  it('refuses an import that waited while the calendar changed (M2)', async () => {
    const { graphId } = await history();
    const file = (await call('post', '/api/export/sync', graphId, { graphId, scope: 'full' }).expect(200)).body
      .data as AlthistoryExport;
    const event = Object.values(file.data.events)[0]!;
    file.data = { events: [{ ...event, id: 'late', description: 'Late' }], arcs: [], causalRelationships: [] } as never;
    delete (file.metadata as { checksum?: string }).checksum;
    const service = new ImportService({ dataDir });
    let locked!: () => void;
    let go!: () => void;
    const turn = new Promise<void>((resolve) => (locked = resolve));
    const asked = new Promise<void>((resolve) => (go = resolve));
    const changed = withGraphWrite(graphId, async () => {
      locked();
      await asked;
      await container.graphService.updateGraph(graphId, { calendar: SHORT_DAYS, keepDates: 'written' });
    });
    await turn;
    const { jobId, done } = await service.executeImportAsync(file, {
      graphId,
      mode: 'merge',
      conflictResolution: 'skip',
    });
    go();
    await changed;
    await done;
    const job = await service.getImportJob(jobId);
    expect(job).toMatchObject({ status: 'failed', error: expect.stringMatching(/calendar/) });
    expect((await state(graphId)).moments).not.toHaveProperty('Late');
  });

  describe('what an answer says of its dates (M1, L3)', () => {
    const stampOf = async (graphId: string) =>
      (await call('get', '/api/events', graphId).expect(200)).headers['x-graph-calendar'];

    it('names the calendars they are of', async () => {
      const { graphId } = await history();
      expect(await stampOf(graphId)).toBe(calendarStamp(VAEL));
      await change(graphId, { calendar: null, confirmDateChanges: true }).expect(200);
      expect(await stampOf(graphId)).toBe('gregorian');
    });

    it('is of the counts of its periods and of the first view too, whose moments are the new ones (#206)', async () => {
      const { graphId } = await history();
      const seen = async () => {
        const [periods, spread, found] = await Promise.all([
          call('get', '/api/events/stats/periods?periods=2', graphId).expect(200),
          call('get', '/api/events?spread=true&limit=3', graphId).expect(200),
          call('get', '/api/events?q=floods&limit=8', graphId).expect(200),
        ]);
        return {
          stamps: [periods, spread, found].map(({ headers }) => headers['x-graph-calendar']),
          ends: [periods.body.data.first, periods.body.data.last, periods.body.data.periods[0].start],
          moments: spread.body.data.map(({ timestamp }: { timestamp: string }) => timestamp),
          found: found.body.data.map(({ timestamp }: { timestamp: string }) => timestamp),
        };
      };
      const check = async (calendar: WorldCalendarSet) => {
        const { moments } = await state(graphId);
        const [rise, flood, census] = ['The waters rise', 'The low city floods', 'A census'].map(
          (name) => moments[name]
        );
        expect(await seen()).toEqual({
          stamps: Array(3).fill(calendarStamp(calendar)),
          ends: [rise, census, rise],
          moments: [rise, flood, census],
          found: [flood],
        });
        return rise;
      };
      const before = await check(VAEL);
      await change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
      expect(await check(SHORT_DAYS)).not.toBe(before);
    });

    it('waits until the dates have followed a change, and says so when one began meanwhile', async () => {
      const { graphId, flood } = await history();
      const old = (await state(graphId)).moments['The low city floods'];
      const answers: Array<{ stamp: string; at: string }> = [];
      const read = async () => {
        const { body, headers } = await call('get', `/api/events/${flood}`, graphId).expect(200);
        answers.push({ stamp: headers['x-graph-calendar'] as string, at: body.data.timestamp as string });
      };
      const sync = vi.spyOn(container.liveStoreSyncService, 'materialize');
      let began!: () => void;
      // Asked for from outside the change's own turn.
      const reading = new Promise<void>((resolve) => (began = resolve)).then(read);
      sync.mockImplementationOnce(async (...args) => {
        began();
        // Long enough for it to be answered, did it not wait.
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(answers).toEqual([]);
        return LiveStoreSyncService.prototype.materialize.apply(container.liveStoreSyncService, args);
      });
      await change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
      sync.mockRestore();
      await reading;
      const now = (await state(graphId)).moments['The low city floods'];
      expect(now).not.toBe(old);
      expect(answers).toEqual([{ stamp: calendarStamp(SHORT_DAYS), at: now }]);

      const find = vi.spyOn(EventRepository.prototype, 'findById').mockImplementationOnce(async function (
        this: EventRepository,
        id
      ) {
        const found = await this.findById(id);
        await change(graphId, { calendar: VAEL, keepDates: 'written' }).expect(200);
        return found;
      });
      await read();
      find.mockRestore();
      expect(answers[1]!.stamp).toBe('changing');
    });
  });

  describe('where a branch departs from its parent (#206)', () => {
    async function branched(edited: boolean) {
      const made = await history();
      const branch = (
        await call('post', `/api/graphs/${made.graphId}/branch`, made.graphId, { name: 'Twig' }).expect(201)
      ).body.data.id as string;
      if (edited) await call('put', `/api/events/${made.flood}`, branch, { timestamp: 'Thaw 6, 312 AR' }).expect(200);
      return { ...made, branch };
    }
    const written = (graphId: string, calendar = SHORT_DAYS) =>
      change(graphId, { calendar, keepDates: 'written' }).expect(200);
    /** The first change, its two dates as the graph asked for writes them. */
    async function departs(branch: string, dates: 'branch' | 'parent', calendar: WorldCalendarSet) {
      const { body, headers } = await call('get', `/api/graphs/${branch}/divergence?dates=${dates}`, branch).expect(
        200
      );
      expect(headers['x-graph-calendar']).toBe(calendarStamp(calendar));
      const { first } = body.data as { first: Record<'from' | 'to', { timestamp: string } | null> | null };
      const say = (event: { timestamp: string } | null) =>
        event && formatHistoricalTimestamp(event.timestamp, 'en-US', calendar);
      return first && [say(first.from), say(first.to)];
    }

    it.each(['branch', 'parent', 'both'] as const)(
      'is no event whose dates were only kept as written, and each is in the calendar named (%s changed)',
      async (which) => {
        for (const edited of [false, true]) {
          const { graphId, branch } = await branched(edited);
          const first = edited ? ['Thaw 4, 312 AR', 'Thaw 6, 312 AR'] : null;
          const [own, others] = [which === 'parent' ? VAEL : SHORT_DAYS, which === 'branch' ? VAEL : SHORT_DAYS];
          expect(await departs(branch, 'branch', VAEL)).toEqual(first);
          if (which !== 'parent') await written(branch);
          if (which !== 'branch') await written(graphId);
          expect(await departs(branch, 'branch', own)).toEqual(first);
          expect(await departs(branch, 'parent', others)).toEqual(first);
        }
      }
    );

    it('stays where the moments were kept, and is where the branch began for an event it removed', async () => {
      const kept = await branched(false);
      await change(kept.branch, { calendar: SHORT_DAYS, confirmDateChanges: true }).expect(200);
      expect(await departs(kept.branch, 'branch', SHORT_DAYS)).toBeNull();

      const { branch, rise } = await branched(true);
      await written(branch);
      await request(app).delete(`/api/events/${rise}`).set('X-API-Key', key).set('X-Graph-Id', branch).expect(200);
      expect(await departs(branch, 'branch', SHORT_DAYS)).toEqual(['Lowtide 4, 312 AR, 13:50', null]);
      expect(await departs(branch, 'parent', VAEL)).toEqual(['Lowtide 4, 312 AR, 13:50', null]);
    });

    it('takes no other answer to whose dates', async () => {
      const { branch } = await branched(false);
      await call('get', `/api/graphs/${branch}/divergence?dates=both`, branch).expect(400);
    });
  });

  it('fails an export of a range that waited while the calendar changed (L4)', async () => {
    const { graphId } = await history();
    const { moments } = await state(graphId);
    const at = moments['The low city floods']!;
    const job = async (timeRange: object, more: object = {}, stamp?: string) => {
      const sent = call('post', '/api/export/jobs', graphId, { scope: 'filtered', filters: { timeRange }, ...more });
      return stamp ? sent.set('X-Graph-Calendar', stamp) : sent;
    };
    const parameters = { type: 'export', graphId, scope: 'filtered', includeProvenance: false } as const;
    const service = new ExportService({ dataDir });
    await service.initialize();
    const range = { timeRange: { start: at, end: at } };
    const run = (rangeReadIn: WorldCalendarSet | null) =>
      service.exportToFile({ ...parameters, filters: range, rangeReadIn } as never);
    await expect(run(VAEL)).resolves.toBeDefined();

    const { jobId } = await container.jobService.createExportJob({ graphId, scope: 'filtered', filters: range });
    expect((await container.jobService.getJob(jobId))!.parameters).toMatchObject({ rangeReadIn: VAEL });
    await change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
    await expect(run(VAEL)).rejects.toMatchObject({
      code: 'CALENDAR_CHANGED',
      message: expect.stringContaining('calendar has changed'),
    });
    await expect(run(SHORT_DAYS)).resolves.toBeDefined();
    // The same said of the request itself, when the client names the calendars its range is of.
    expect((await job({ start: at, end: at }, {}, calendarStamp(VAEL))).status).toBe(409);
    expect((await job({ start: 'Thaw 1, 312 AR', end: 'Thaw 9, 312 AR' }, {}, calendarStamp(VAEL))).status).toBe(202);
  });

  it('expands a stretch only when its dates were read with the calendars the graph has', async () => {
    const { graphId } = await history();
    const expand = (calendar: WorldCalendarSet, timeWindow = '1312-01-01..1312-03-01') =>
      call('post', '/api/generate/expand', graphId, { timeWindow, dryRun: true }).set(
        'X-Graph-Calendar',
        calendarStamp(calendar)
      );
    await expand(VAEL).expect(202);
    await change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
    expect((await expand(VAEL).expect(409)).body.error.code).toBe('CALENDAR_CHANGED');
    await expand(SHORT_DAYS).expect(202);
    // In the world's notation it is read in the calendar of now, whoever wrote it.
    await expand(VAEL, 'Lowtide 1, 312 AR..Thaw 1, 312 AR').expect(202);
  });

  it('refuses options that are not what they should be', async () => {
    const { graphId } = await history();
    await change(graphId, { calendar: VAEL, keepDates: 'both' }).expect(400);
    await change(graphId, { calendar: VAEL, confirmDateChanges: 'yes' }).expect(400);
    await change(graphId, { calendar: VAEL, dryRun: 'yes' }).expect(400);
    await change(graphId, { dryRun: true }).expect(400);
    await change(graphId, { keepDates: 'written' }).expect(400);
  });

  it('finishes a change that a killed process cut short', async () => {
    const { graphId } = await history();
    await change(graphId, { calendar: SHORT_DAYS, keepDates: 'written' }).expect(200);
    const after = await state(graphId);
    // The version was recorded, and the graph's record was not.
    await container.graphRepository.update(graphId, { calendar: VAEL });
    expect(await container.graphRepository.repairMetadata(graphId)).toBe(true);
    expect(await state(graphId)).toEqual(after);
    expect(await container.graphRepository.repairMetadata(graphId)).toBe(false);
  });
});
