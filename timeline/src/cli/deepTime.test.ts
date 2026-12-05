/**
 * @vitest-environment node
 */

/**
 * Deep time, end to end through the direct engine (docs/specs/deep-time.md):
 * a Gregorian history from 500,000 BCE to 300,000 CE, and a chronicle of a
 * million years in a world whose day is 30 hours long, are created, listed in
 * order, causally validated, filtered by --from and --to, exported (as "1.1"),
 * and imported again with the same moments to the millisecond.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { compareAxisTime, isoOfAxisTime, toAxisTime, MAX_AXIS_MS, type WorldCalendarSet } from '@althistory/calendar';
import * as crypto from 'crypto';
import { DirectEngine } from './engine/DirectEngine';
import type { EventDto } from './types';
import { TimelineGenerator } from './generator/TimelineGenerator';
import { withAxisTimes } from './mcp/worldDates';

/** The moment of each event as an axis time, which every reader of a timestamp reads alike. */
const momentsOf = (events: EventDto[]) => events.map((event) => toAxisTime(event.timestamp)!);

const isSorted = (moments: bigint[]) =>
  moments.every((moment, index) => index === 0 || compareAxisTime(moments[index - 1]!, moment) <= 0);

/** The checksum an export document claims, and the one its data section has. */
function checksums(content: string): { claimed: string; actual: string; version: string; document: any } {
  const document = JSON.parse(content);
  return {
    claimed: document.metadata.checksum,
    actual: crypto.createHash('sha256').update(JSON.stringify(document.data)).digest('hex'),
    version: document.version,
    document,
  };
}

describe("the generator's integrity pass beyond a Date's range", () => {
  // verifyIntegrityPass is private; it is what reports a generated timeline's
  // inverted links and unordered events, and it must read deep moments exactly.
  const pass = (
    events: Array<{ timestamp: string }>,
    arcs: Array<{ start_time: string; end_time: string }>,
    links: Array<{ causeIndex: number; effectIndex: number }>
  ) =>
    (
      new TimelineGenerator() as unknown as {
        verifyIntegrityPass: (e: unknown, a: unknown, l: unknown) => { issues: Array<{ type: string }> };
      }
    ).verifyIntegrityPass(events, arcs, links);

  it('reports a cause that follows its effect at +300000', () => {
    const report = pass(
      [{ timestamp: '+299000-01-01T00:00:00.000Z' }, { timestamp: '+300000-01-01T00:00:00.000Z' }],
      [],
      [{ causeIndex: 1, effectIndex: 0 }]
    );
    expect(report.issues.map((issue) => issue.type)).toContain('causal_direction');
  });

  it('tells apart events and an arc end a millisecond apart', () => {
    const report = pass(
      [{ timestamp: '+300000-01-01T00:00:00.001Z' }, { timestamp: '+300000-01-01T00:00:00.002Z' }],
      [{ start_time: '+300000-01-01T00:00:00.001Z', end_time: '+300000-01-01T00:00:00.002Z' }],
      []
    );
    expect(report.issues).toEqual([]);
  });
});

describe('deep time', () => {
  let engine: DirectEngine;
  const created: string[] = [];

  beforeEach(() => {
    engine = new DirectEngine();
  });

  afterEach(async () => {
    for (const id of created.splice(0)) {
      try {
        await engine.deleteGraph(id);
      } catch {
        // Best-effort cleanup
      }
    }
    await engine.shutdown();
  });

  describe('a Gregorian history from 500,000 BCE to 300,000 CE', () => {
    const DATES = [
      ['The first hearths are lit', '-499999-06-15T00:00:00Z'],
      ['Mount Toba erupts', '-070000-01-01T00:00:00Z'],
      ['Caesar is killed', '-000043-03-15T00:00:00Z'],
      ['Hastings', '1066-10-14T09:00:00Z'],
      ['The last city is built', '+300000-01-01T00:00:00Z'],
    ] as const;

    async function build(): Promise<{ graphId: string; ids: string[] }> {
      const graph = await engine.createGraph('Deep Gregorian');
      created.push(graph.id);
      const ids: string[] = [];
      // Created out of order, so the listing's order is the store's, not the insertion's.
      for (const index of [3, 0, 4, 2, 1]) {
        const [description, timestamp] = DATES[index]!;
        const event = await engine.createEvent(graph.id, { description, timestamp, actor: 'People', target: 'World' });
        ids[index] = event.id;
      }
      return { graphId: graph.id, ids };
    }

    it('lists its events in the order of time, whatever order they were written in', async () => {
      const { graphId } = await build();
      const listed = await engine.listEvents(graphId);
      expect(listed.map((event) => event.description)).toEqual(DATES.map(([description]) => description));
      expect(isSorted(momentsOf(listed))).toBe(true);
      expect(listed.map((event) => event.timestamp)).toEqual(
        DATES.map(([, timestamp]) => isoOfAxisTime(toAxisTime(timestamp)!))
      );
    });

    it('reads the year-first text the app writes, and keeps 500,000 BCE as it is', async () => {
      const graph = await engine.createGraph('Year first');
      created.push(graph.id);
      const event = await engine.createEvent(graph.id, {
        description: 'Fire',
        timestamp: '500000 BCE',
        actor: 'A',
        target: 'B',
      });
      expect(event.timestamp).toBe('-499999-01-01T00:00:00.000Z');
      expect(withAxisTimes(event)).toMatchObject({ timestampMs: String(toAxisTime('-499999-01-01T00:00:00.000Z')) });
    });

    it('filters by --from and --to, to the millisecond', async () => {
      const { graphId } = await build();
      const inside = await engine.listEvents(graphId, { from: '-100000-01-01', to: '+100000-01-01' });
      expect(inside.map((event) => event.description)).toEqual(['Mount Toba erupts', 'Caesar is killed', 'Hastings']);
      const onwards = await engine.listEvents(graphId, { from: '2000-01-01' });
      expect(onwards.map((event) => event.description)).toEqual(['The last city is built']);
      const upTo = await engine.listEvents(graphId, { to: '-400000-01-01' });
      expect(upTo.map((event) => event.description)).toEqual(['The first hearths are lit']);
      // The end of a year is its last moment, so the year of the last city holds the last city.
      const lastYear = await engine.listEvents(graphId, { from: '+300000', to: '+300000' });
      expect(lastYear.map((event) => event.description)).toEqual(['The last city is built']);
    });

    it('orders two moments a millisecond apart, far past where a double can tell them apart', async () => {
      const graph = await engine.createGraph('Milliseconds');
      created.push(graph.id);
      const later = await engine.createEvent(graph.id, {
        description: 'later',
        timestamp: '+200000000-01-01T00:00:00.001Z',
        actor: 'A',
        target: 'B',
      });
      const earlier = await engine.createEvent(graph.id, {
        description: 'earlier',
        timestamp: '+200000000-01-01T00:00:00.000Z',
        actor: 'A',
        target: 'B',
      });
      const listed = await engine.listEvents(graph.id);
      expect(listed.map((event) => event.description)).toEqual(['earlier', 'later']);
      // A cause one millisecond after its effect is a paradox, and refused.
      await expect(
        engine.createCausalLink(graph.id, { reasoning: 'Test evidence', causeId: later.id, effectId: earlier.id })
      ).rejects.toThrow();
      await expect(
        engine.createCausalLink(graph.id, { reasoning: 'Test evidence', causeId: earlier.id, effectId: later.id })
      ).resolves.toBeDefined();
    });

    it('validates causal order across the whole range, and refuses a cause after its effect', async () => {
      const { graphId, ids } = await build();
      await engine.createCausalLink(graphId, {
        reasoning: 'Test evidence',
        causeId: ids[0]!,
        effectId: ids[1]!,
        type: 'indirect',
      });
      await engine.createCausalLink(graphId, {
        reasoning: 'Test evidence',
        causeId: ids[2]!,
        effectId: ids[3]!,
        type: 'indirect',
      });
      await expect(
        engine.createCausalLink(graphId, { reasoning: 'Test evidence', causeId: ids[4]!, effectId: ids[0]! })
      ).rejects.toThrow(/after|paradox|before/i);
      const report = await engine.validateGraph(graphId);
      expect(report.valid).toBe(true);
      expect(report.errorCount).toBe(0);
    });

    it('holds an arc from 500,000 BCE to 300,000 CE, with its events in it', async () => {
      const { graphId, ids } = await build();
      const arc = await engine.createArc(graphId, {
        name: 'The whole story',
        startTime: '-499999-01-01T00:00:00Z',
        endTime: '+300000-12-31T23:59:59.999Z',
      });
      expect(arc.startTime).toBe('-499999-01-01T00:00:00.000Z');
      expect(arc.endTime).toBe('+300000-12-31T23:59:59.999Z');
      await engine.assignEventToArc(graphId, ids[4]!, arc.id);
      expect(withAxisTimes(arc)).toMatchObject({
        startTimeMs: String(toAxisTime(arc.startTime)),
        endTimeMs: String(toAxisTime(arc.endTime)),
      });
      const report = await engine.validateGraph(graphId);
      expect(report.errorCount).toBe(0);
    });

    it('expands inside an arc that ends on the last millisecond of +300000, to the millisecond', async () => {
      // Past about 287,000 CE a double has no whole milliseconds: this end rounds up to the next year if it goes through getTime().
      const { graphId, ids } = await build();
      const arc = await engine.createArc(graphId, {
        name: 'Age',
        startTime: '+300000-01-01T00:00:00Z',
        endTime: '+300000-12-31T23:59:59.999Z',
      });
      await engine.assignEventToArc(graphId, ids[4]!, arc.id);

      const preview = await engine.generateExpand({ graphId, arcId: arc.id, eventCount: 3, dryRun: true });
      expect(preview.arcs[0]!.startTime).toBe('+300000-01-01T00:00:00.000Z');
      expect(preview.arcs[0]!.endTime).toBe('+300000-12-31T23:59:59.999Z');

      const expanded = await engine.generateExpand({ graphId, arcId: arc.id, eventCount: 3, dryRun: false });
      const sub = expanded.arcs[0]!;
      expect(sub.startTime).toBe('+300000-01-01T00:00:00.000Z');
      expect(sub.endTime).toBe('+300000-12-31T23:59:59.999Z');
      const moments = momentsOf(expanded.events);
      expect(moments).toHaveLength(3);
      expect(isSorted(moments)).toBe(true);
      for (const moment of moments) {
        expect(moment > toAxisTime(arc.startTime)! && moment < toAxisTime(arc.endTime)!).toBe(true);
      }

      // A time window inside the arc is clamped to it exactly, too.
      const windowed = await engine.generateExpand({
        graphId,
        arcId: arc.id,
        timeWindow: '+300000-06/+300000-12',
        eventCount: 2,
        dryRun: true,
      });
      expect(windowed.arcs[0]!.endTime).toBe('+300000-12-31T23:59:59.999Z');
      expect((await engine.validateGraph(graphId)).errorCount).toBe(0);
    });

    it('is exported as version 1.1, with a checksum that matches, and imports again to the same moments', async () => {
      const { graphId, ids } = await build();
      await engine.createCausalLink(graphId, { reasoning: 'Test evidence', causeId: ids[0]!, effectId: ids[1]! });
      await engine.createArc(graphId, {
        name: 'Ages',
        startTime: '-499999-01-01T00:00:00Z',
        endTime: '+300000-12-31T23:59:59.999Z',
      });

      const exported = checksums((await engine.exportGraph(graphId, 'json')).content!);
      expect(exported.version).toBe('1.1');
      expect(exported.claimed).toBe(exported.actual);
      expect(exported.document.data.events.map((event: { timestamp: string }) => event.timestamp)).toContain(
        '+300000-01-01T00:00:00.000Z'
      );
      expect(exported.document.data.events.map((event: { timestamp: string }) => event.timestamp)).toContain(
        '-499999-06-15T00:00:00.000Z'
      );

      const imported = await engine.importGraph(JSON.stringify(exported.document), {
        graphId: (await engine.createGraph('Imported')).id,
      });
      created.push(imported.graphId);
      expect(imported.imported.events).toBe(DATES.length);
      const before = await engine.listEvents(graphId);
      const after = await engine.listEvents(imported.graphId);
      expect(momentsOf(after)).toEqual(momentsOf(before));
      expect(after.map((event) => event.description)).toEqual(before.map((event) => event.description));

      // Exported again, it is the same document: the same version and the same data checksum.
      const again = checksums((await engine.exportGraph(imported.graphId, 'json')).content!);
      expect(again.version).toBe('1.1');
      expect(again.claimed).toBe(again.actual);
      expect(again.document.data.events.map((event: { timestamp: string }) => event.timestamp)).toEqual(
        exported.document.data.events.map((event: { timestamp: string }) => event.timestamp)
      );
    });

    it('exports the same graph as Markdown, Graphviz and GraphML with the true dates', async () => {
      const { graphId } = await build();
      for (const format of ['markdown', 'dot', 'graphml'] as const) {
        const content = (await engine.exportGraph(graphId, format)).content!;
        expect(content, format).toContain('300000');
        // GraphML keeps the instant (ISO's astronomical year); Markdown and DOT write the date as it is typed.
        expect(content, format).toContain(format === 'graphml' ? '-499999-06-15' : '500000-06-15 BCE');
        expect(content, format).not.toContain('Invalid');
      }
    });
  });

  describe('real history is exported as it always was', () => {
    it('writes version 1.0 for a graph inside what a Date holds, with its checksum', async () => {
      const graph = await engine.createGraph('Modern');
      created.push(graph.id);
      await engine.createEvent(graph.id, {
        description: 'Sarajevo',
        timestamp: '1914-06-28T10:00:00Z',
        actor: 'Princip',
        target: 'Franz Ferdinand',
      });
      await engine.createEvent(graph.id, {
        description: 'Caesar',
        timestamp: '-000043-03-15T00:00:00Z',
        actor: 'Senate',
        target: 'Caesar',
      });
      const exported = checksums((await engine.exportGraph(graph.id, 'json')).content!);
      expect(exported.version).toBe('1.0');
      expect(exported.claimed).toBe(exported.actual);
    });

    it('lists a history with years before 1 CE in the order of time', async () => {
      const graph = await engine.createGraph('Antiquity');
      created.push(graph.id);
      for (const [description, timestamp] of [
        ['b', '-000043-03-15T00:00:00Z'],
        ['a', '-000100-07-12T00:00:00Z'],
        ['c', '0001-01-01T00:00:00Z'],
      ] as const) {
        await engine.createEvent(graph.id, { description, timestamp, actor: 'A', target: 'B' });
      }
      expect((await engine.listEvents(graph.id)).map((event) => event.description)).toEqual(['a', 'b', 'c']);
    });
  });

  describe('a chronicle of a million years in a world with a 30-hour day', () => {
    const WORLD: WorldCalendarSet = {
      version: 2,
      dayLength: 30 * 3600,
      primary: 'ages',
      calendars: [
        {
          id: 'ages',
          name: 'The Count of Ages',
          parts: [
            { name: 'Ember', days: 40 },
            { name: 'Ash', days: 41 },
            { name: 'Rest', days: 3, intercalary: true },
          ],
          leapRules: [{ every: 10, part: 2, days: 1 }],
          epoch: 0,
          eras: [{ label: 'AF', from: 1 }],
          beforeEra: 'BF',
          time: { hoursPerDay: 30, minutesPerHour: 60, secondsPerMinute: 60 },
        },
      ],
    };

    async function build(): Promise<{ graphId: string; ids: string[] }> {
      const graph = await engine.createGraph('Chronicle', 'A million years', WORLD);
      created.push(graph.id);
      const texts = ['Ember 4, 20 BF', 'Ash 9, 250000 AF', 'Rest 2, 500000 AF, 17:30', 'Ember 1, 1000000 AF'];
      const ids: string[] = [];
      for (const [index, timestamp] of [2, 0, 3, 1].entries()) {
        const event = await engine.createEvent(graph.id, {
          description: `Event ${timestamp}`,
          timestamp: texts[timestamp]!,
          actor: 'Folk',
          target: 'Land',
        });
        ids[timestamp] = event.id;
        expect(index).toBeGreaterThanOrEqual(0);
      }
      return { graphId: graph.id, ids };
    }

    it("keeps each event where it falls, listed in order, and shows them in the world's notation", async () => {
      const { graphId } = await build();
      const listed = await engine.listEvents(graphId);
      expect(listed.map((event) => event.description)).toEqual(['Event 0', 'Event 1', 'Event 2', 'Event 3']);
      expect(isSorted(momentsOf(listed))).toBe(true);
      // A million world years of 128 days of 30 hours is well beyond a Date.
      expect(listed[3]!.timestamp).toMatch(/^\+\d{6,9}-/);
      expect(listed[0]!.timestamp).toMatch(/^[-+]?\d+-/);
      expect(momentsOf(listed).every((moment) => moment < MAX_AXIS_MS)).toBe(true);
    });

    it("filters by the world's own dates, and validates causal order", async () => {
      const { graphId, ids } = await build();
      const middle = await engine.listEvents(graphId, { from: 'Ember 1, 100 AF', to: 'Rest 3, 600000 AF' });
      expect(middle.map((event) => event.description)).toEqual(['Event 1', 'Event 2']);
      await engine.createCausalLink(graphId, {
        reasoning: 'Test evidence',
        causeId: ids[0]!,
        effectId: ids[3]!,
        type: 'indirect',
      });
      await expect(
        engine.createCausalLink(graphId, { reasoning: 'Test evidence', causeId: ids[3]!, effectId: ids[1]! })
      ).rejects.toThrow();
      expect((await engine.validateGraph(graphId)).valid).toBe(true);
    });

    it('is exported as 1.1 with the calendar, and imports to the same moments, shown the same', async () => {
      const { graphId } = await build();
      const exported = checksums((await engine.exportGraph(graphId, 'json')).content!);
      expect(exported.version).toBe('1.1');
      expect(exported.claimed).toBe(exported.actual);
      expect(exported.document.metadata.calendar.dayLength).toBe(30 * 3600);
      const target = await engine.createGraph('Chronicle copy', undefined, WORLD);
      created.push(target.id);
      const imported = await engine.importGraph(JSON.stringify(exported.document), { graphId: target.id });
      expect(imported.imported.events).toBe(4);
      expect(momentsOf(await engine.listEvents(target.id))).toEqual(momentsOf(await engine.listEvents(graphId)));
    });

    it('generates a chronicle that runs past the year 9999 and past a Date', async () => {
      const result = await engine.generateTimeline({
        world: 'The Long Count',
        calendar: WORLD,
        startDate: 'Ember 1, 1 AF',
        endDate: 'Ember 1, 3000000 AF',
        eventCount: 6,
        dryRun: true,
      });
      expect(result.events.length).toBe(6);
      const moments = result.events.map((event) => toAxisTime(event.timestamp)!);
      expect(isSorted(moments)).toBe(true);
      expect(moments[moments.length - 1]! > 8_640_000_000_000_000n).toBe(true);
    });

    it("expands a chronicle of one event over a year of the world's either side of it", async () => {
      const graph = await engine.createGraph('One event', 'A single moment', WORLD);
      created.push(graph.id);
      const event = await engine.createEvent(graph.id, {
        description: 'The Thaw',
        timestamp: 'Ash 9, 250000 AF',
        actor: 'Folk',
        target: 'Land',
      });
      const expanded = await engine.generateExpand({ graphId: graph.id, eventCount: 2, dryRun: false });
      const at = toAxisTime(event.timestamp)!;
      // The world's average year: 84.1 thirty-hour days.
      const year = BigInt(Math.round(84.1 * 30 * 3600 * 1000));
      expect(toAxisTime(expanded.arcs[0]!.startTime)).toBe(at - year);
      expect(toAxisTime(expanded.arcs[0]!.endTime)).toBe(at + year);
    });

    it('dates a template chronicle 500 million of its years on at the start of its days, exactly', async () => {
      // There a double holds only every 512th millisecond: a day start computed in one
      // lands hundreds of milliseconds before or after midnight.
      const result = await engine.generateTimeline({
        world: 'The Long Count',
        calendar: WORLD,
        startDate: 'Ember 1, 500000000 AF',
        endDate: 'Ember 1, 500000300 AF',
        eventCount: 6,
        dryRun: true,
      });
      const dayMs = BigInt(WORLD.dayLength * 1000);
      const moments = result.events.map((event) => toAxisTime(event.timestamp)!);
      expect(moments.map((moment) => ((moment % dayMs) + dayMs) % dayMs)).toEqual(moments.map(() => 0n));
      expect(isSorted(moments)).toBe(true);
    });
  });

  describe("the generator's plan, near 200 million years BCE where a double holds no whole seconds", () => {
    // A second apart, and one double.
    const EARLIER = '-200000001-12-31T23:59:59.500Z';
    const LATER = '-200000000-01-01T00:00:00.500Z';

    it('takes a span a second long, and starts at the moment it is given', async () => {
      const result = await engine.generateTimeline({
        premise: 'The first reef',
        divergencePoint: 'A reef forms',
        startDate: EARLIER,
        endDate: LATER,
        eventCount: 3,
        dryRun: true,
      });
      const moments = result.events.map((event) => toAxisTime(event.timestamp)!);
      expect(moments[0]).toBe(toAxisTime(EARLIER));
      expect(isSorted(moments)).toBe(true);
    });

    it('refuses a span a second inside-out', async () => {
      await expect(
        engine.generateTimeline({
          premise: 'The first reef',
          divergencePoint: 'A reef forms',
          startDate: LATER,
          endDate: EARLIER,
          eventCount: 3,
          dryRun: true,
        })
      ).rejects.toThrow(/end date must be after the start date/);
    });

    it('steps a simulation and a branch from the exact moment of the last event and the pivot', async () => {
      const graph = await engine.createGraph('Reef');
      created.push(graph.id);
      const at = '-200000000-01-01T00:00:00.001Z';
      const pivot = await engine.createEvent(graph.id, {
        description: 'A reef forms',
        timestamp: at,
        actor: 'Coral',
        target: 'Sea',
      });

      const simulated = await engine.generateSimulate({
        graphId: graph.id,
        steps: 2,
        timeAdvanceMonths: 12,
        dryRun: true,
      });
      // Twelve months of the graph's calendar (Gregorian here): the same day a year on, to the millisecond.
      expect(simulated.events.map((event) => toAxisTime(event.timestamp)!)).toEqual([
        toAxisTime('-199999999-01-01T00:00:00.001Z')!,
        toAxisTime('-199999998-01-01T00:00:00.001Z')!,
      ]);

      const branch = await engine.generateBranch({
        sourceGraphId: graph.id,
        divergeAtEventId: pivot.id,
        counterfactualPrompt: 'The reef fails',
        branchName: 'No Reef',
        eventCount: 3,
        dryRun: true,
      });
      const first = branch.events.map((event) => toAxisTime(event.timestamp)!).sort(compareAxisTime)[0];
      expect(first).toBe(toAxisTime(at)! + 86_400_000n);
    });
  });
});
