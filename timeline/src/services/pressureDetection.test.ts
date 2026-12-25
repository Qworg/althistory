/** Pressures are looked for at the graph's own time scale, in a window that slides, over all of its events (#174). */
import { describe, expect, it } from 'vitest';
import { processorMs } from '@/test/processorMs';
import { instantOfAxisTime, toAxisTime, type WorldCalendarSet } from '@althistory/calendar';
import { Event } from '../models/Event';
import { InferenceService } from './InferenceService';
import { detectionWindow } from './pressureDetection';

const DAY = 86_400_000n;
const YEAR = 365n * DAY;
const service = new InferenceService();

const event = (id: string, time: Date, description: string) =>
  new Event({ id, description, actor: 'Someone', target: 'Someone else', timestamp: time });
const day = (n: number) => new Date(Date.UTC(1900, 0, 1 + n));
/** Quiet events, one a day. */
const quiet = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => event(`q${from + i}`, day(from + i), 'A letter is sent'));

describe('the window pressures are looked for in', () => {
  it('follows the usual gap between two events, whatever the scale', () => {
    const every = (gap: bigint, n: number) => Array.from({ length: n }, (_, i) => BigInt(i) * gap);
    const hour = DAY / 24n;
    expect(detectionWindow(every(6n * hour, 40), Number(DAY))).toBe(24n * hour);
    expect(detectionWindow(every(5n * YEAR, 40), Number(DAY))).toBe(20n * YEAR);
    expect(detectionWindow(every(3_000_000n * YEAR, 40), Number(DAY))).toBe(12_000_000n * YEAR);
  });

  it('is not stretched by one far-off event, and is 30 days of the graph where there is no scale', () => {
    const times = Array.from({ length: 40 }, (_, i) => BigInt(i) * DAY);
    expect(detectionWindow([-13_000_000_000n * YEAR, ...times], Number(DAY))).toBe(4n * DAY);
    expect(detectionWindow([0n, 5n * DAY], Number(DAY))).toBe(30n * DAY);
    expect(detectionWindow([0n, 5n * DAY], 30 * 3_600_000)).toBe(30n * 30n * 3_600_000n);
  });
});

describe('detected pressures', () => {
  it('pair two events on either side of what was the end of a window', () => {
    // Thirty quiet days, then a tax and a bank three days apart: the old window ended between them.
    const pressures = service.analyzeEventClusters([
      ...quiet(0, 29),
      event('tax', day(29), 'A new tax'),
      ...quiet(30, 32),
      event('bank', day(32), 'The bank closes'),
      ...quiet(33, 60),
    ]);
    expect(pressures.map(({ pressure_type, evidence_event_ids: ids }) => [pressure_type, ids])).toEqual([
      ['economic', ['tax', 'bank']],
    ]);
  });

  it('tell the phases of a two-week crisis apart', () => {
    const hour = (n: number) => new Date(Date.UTC(1914, 6, 23, n));
    const events = Array.from({ length: 28 }, (_, i) =>
      event(`c${i}`, hour(i * 12), i < 4 ? 'The bank fails' : i >= 24 ? 'The market shuts' : 'A telegram is sent')
    );
    const found = service.analyzeEventClusters(events);
    expect(found.map(({ evidence_event_ids: ids }) => ids).sort()).toEqual([
      ['c0', 'c1', 'c2', 'c3'],
      ['c24', 'c25', 'c26', 'c27'],
    ]);
  });

  it('are found in deep time, where 30 days hold nothing', () => {
    const million = (n: number) => instantOfAxisTime(toAxisTime('0001-01-01')! - BigInt(n) * 1_000_000n * YEAR)!;
    const events = [240, 235, 230, 225, 220, 66].map((n, i) =>
      event(`d${i}`, million(n), i < 3 ? 'The climate turns' : 'Life goes on')
    );
    const [pressure] = service.analyzeEventClusters(events);
    expect(pressure).toMatchObject({ pressure_type: 'environmental', evidence_event_ids: ['d0', 'd1', 'd2'] });
    expect(toAxisTime(pressure!.time_range!.start)).toBe(toAxisTime(events[0]!.timestamp));
  });

  it("are named in the world's calendar", () => {
    const world: WorldCalendarSet = {
      version: 2,
      dayLength: 30 * 3600,
      primary: 'reckoning',
      calendars: [
        {
          id: 'reckoning',
          name: 'the Reckoning',
          parts: ['Lowtide', 'Greywater', 'Thaw', 'Seedtide'].map((name) => ({ name, days: 30 })),
          epoch: 0,
          eras: [{ label: 'AR', from: 1 }],
        },
      ],
    };
    const later = (n: number) => day(n + 365 * 80);
    const [found] = service.analyzeEventClusters(
      [event('a', later(0), 'A tax'), event('b', later(2), 'A debt'), event('c', later(4), 'A bank')],
      world
    );
    expect(found!.description).toMatch(
      /^Economic pressure detected in cluster from \w+ \d+, \d+ AR to \w+ \d+, \d+ AR$/
    );
  });

  it('come the surest first, and under the same id each time', () => {
    const events = [
      event('a', day(0), 'A protest'),
      ...quiet(1, 3),
      event('b', day(3), 'An uprising'),
      ...quiet(4, 20),
      event('x', day(20), 'A tax'),
      event('y', day(21), 'A debt'),
      event('z', day(22), 'A bank'),
      ...quiet(23, 30),
    ];
    const first = service.analyzeEventClusters(events);
    expect(first.map(({ pressure_type }) => pressure_type)).toEqual(['economic', 'social']);
    expect(first[0]!.confidence_score).toBeGreaterThan(first[1]!.confidence_score);
    const again = service.analyzeEventClusters([...events].reverse());
    expect(again.map(({ id }) => id)).toEqual(first.map(({ id }) => id));
    expect(new Set(first.map(({ id }) => id)).size).toBe(2);
  });

  it('count an event for one pressure of a kind only', () => {
    const events = Array.from({ length: 60 }, (_, i) => event(`t${i}`, day(i), 'A tax'));
    const ids = service.analyzeEventClusters(events).flatMap(({ evidence_event_ids }) => evidence_event_ids);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(60);
  });
});

describe('a graph of 5,000 events', () => {
  const words = ['tax', 'protest', 'parliament', 'flood', 'letter', 'wedding', 'ship', 'song'];
  const events = Array.from({ length: 5_000 }, (_, i) =>
    event(`n${i}`, day(i * 7 + ((i * 37) % 11)), `The ${words[(i * i + 3 * i) % words.length]} of number ${i}`)
  );

  it('is read in a few seconds, and other work runs meanwhile', async () => {
    let longest = 0;
    let last = performance.now();
    let turns = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
      turns++;
    }, 1);
    const started = performance.now();
    let found: Awaited<ReturnType<typeof service.detectPressures>> = [];
    const worked = await processorMs(async () => (found = await service.detectPressures(events)));
    const took = performance.now() - started;
    clearInterval(timer);
    expect(found.length).toBeGreaterThan(0);
    expect(worked).toBeLessThan(5_000);
    expect(turns).toBeGreaterThan(3);
    expect(longest).toBeLessThan(took / 2);
    console.info(
      `5,000 events: ${Math.round(worked)} ms of work, longest hold ${Math.round(longest)} ms, ${found.length} found`
    );
  });
});
