/**
 * Changing the calendar of a graph that has dates (#177;
 * docs/specs/world-calendars.md, Req 19): what a dry run says, what needs a
 * confirmation, keeping the moments or the dates as written, and undoing
 * either by restoring the version before.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express, { Express } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { type WorldCalendarSet, formatHistoricalEnd, formatHistoricalTimestamp } from '@althistory/calendar';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { apiRouter } from '@/api/routes';
import { errorHandler, injectContainer } from '@/api/middleware';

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
    key = (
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
    app = express();
    app.use(express.json());
    app.use(injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);
  });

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
    const repository = container.graphRepository as unknown as { refreshMetadata(id: string): Promise<void> };
    const refresh = repository.refreshMetadata.bind(repository);
    vi.spyOn(repository, 'refreshMetadata').mockImplementationOnce(async (id) => {
      await container.graphRepository.commitChanges(id, { added: [], modified: [], deleted: [] }, 'update', 'Another');
      return refresh(id);
    });
    await container.graphRepository.rollback(graphId, version);
    expect((await state(graphId)).calendar?.dayLength).toBe(VAEL.dayLength);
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
