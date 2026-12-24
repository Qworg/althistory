/**
 * Unit tests for Whole-Cloth Alternate History Timeline Generator (Phase 3).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DirectEngine } from './engine/DirectEngine';
import { TimelineGenerator, eraYearLabel, parseTimeWindow } from './generator/TimelineGenerator';
import { LLMClient } from '../services/llm/LLMClient';
import { ExtractedEvent } from '../services/ingestion/types';
import { axisOf, formatInWorld, storedCalendarSet, toAxisTime, toInstant } from '@althistory/calendar';
import { createProgram } from './index';
import type { GenerationResultDto } from './types';

function createMockLLM(events: ExtractedEvent[]): LLMClient {
  return {
    provider: 'mock-llm',
    extractEvents: vi.fn().mockResolvedValue(events),
    suggestRelationships: vi.fn().mockResolvedValue([]),
    enrichDescription: vi.fn().mockResolvedValue('enriched'),
  };
}

describe('TimelineGenerator Multi-Pass Engine', () => {
  let engine: DirectEngine;

  beforeEach(() => {
    engine = new DirectEngine();
  });

  afterEach(async () => {
    await engine.shutdown();
  });

  it('generates a complete alternate history timeline in dry-run mode', async () => {
    const result = await engine.generateTimeline({
      premise: 'What if Napoleon won Waterloo?',
      divergencePoint: 'Napoleon cavalry charge succeeds on 18 June 1815',
      eventCount: 5,
      dryRun: true,
    });

    expect(result.eventCount).toBe(5);
    expect(result.events).toHaveLength(5);
    expect(result.arcs.length).toBeGreaterThanOrEqual(1);
    expect(result.relationships.length).toBeGreaterThanOrEqual(4);
    expect(result.validation.valid).toBe(true);
    expect(result.validation.errorCount).toBe(0);

    // Verify chronological progression
    for (let i = 1; i < result.events.length; i++) {
      const prev = new Date(result.events[i - 1].timestamp).getTime();
      const curr = new Date(result.events[i].timestamp).getTime();
      expect(curr).toBeGreaterThan(prev);
    }

    // Verify causal links strictly satisfy cause < effect
    const eventTimeMap = new Map(result.events.map((e) => [e.id, new Date(e.timestamp).getTime()]));
    for (const rel of result.relationships) {
      const causeTime = eventTimeMap.get(rel.causeId);
      const effectTime = eventTimeMap.get(rel.effectId);
      expect(causeTime).toBeDefined();
      expect(effectTime).toBeDefined();
      expect(causeTime!).toBeLessThan(effectTime!);
    }
  });

  it('persists generated timeline entities to graph and database', async () => {
    const result = await engine.generateTimeline({
      premise: 'What if the Library of Alexandria was never destroyed?',
      divergencePoint: 'Roman legionnaires extinguish library fire in 48 BC',
      startDate: '0048-01-01T00:00:00Z',
      eventCount: 4,
      dryRun: false,
      graphName: 'Alexandria Preservation Timeline',
    });

    expect(result.graphId).toBeDefined();
    expect(result.eventCount).toBe(4);

    // Verify persisted events in engine
    const persistedEvents = await engine.listEvents(result.graphId);
    expect(persistedEvents).toHaveLength(4);

    // Verify persisted arcs
    const persistedArcs = await engine.listArcs(result.graphId);
    expect(persistedArcs.length).toBeGreaterThanOrEqual(1);

    // Verify persisted causal relationships
    const persistedRels = await engine.listCausalLinks(result.graphId);
    expect(persistedRels.length).toBeGreaterThanOrEqual(3);
  });

  it('branches an existing graph at a pivot event', async () => {
    // First generate a base timeline
    const base = await engine.generateTimeline({
      premise: 'American Revolution',
      divergencePoint: 'Declaration of Independence in 1776',
      eventCount: 4,
      dryRun: false,
    });

    const pivotEvent = base.events[1];
    expect(pivotEvent).toBeDefined();

    // Branch from pivot event
    const branched = await engine.generateBranch({
      sourceGraphId: base.graphId,
      divergeAtEventId: pivotEvent.id,
      counterfactualPrompt: 'Continental Army surrenders at Valley Forge',
      branchName: 'British Victory Branch',
      eventCount: 4,
      dryRun: false,
    });

    expect(branched.graphId).not.toBe(base.graphId);
    expect(branched.graphName).toBe('British Victory Branch');
    expect(branched.eventCount).toBeGreaterThanOrEqual(4);

    // Verify branch link links pivot event to new divergent events
    const branchRels = await engine.listCausalLinks(branched.graphId);
    const pivotLink = branchRels.find((r) => r.causeId === pivotEvent.id);
    expect(pivotLink).toBeDefined();
  });

  it("finishes a branch whose events' descriptions are longer than a link's evidence may be, and refuses an over-long prompt first (#86)", async () => {
    const base = await engine.generateTimeline({
      premise: 'American Revolution',
      divergencePoint: 'Declaration of Independence in 1776',
      eventCount: 4,
      dryRun: false,
    });
    const pivot = base.events[1]!;
    const long = (n: number, year: number): ExtractedEvent => ({
      tempId: `long-${n}`,
      description: `${'A very long account of what happened next. '.repeat(300)}(${n})`,
      actor: 'Crown',
      target: 'Colonies',
      timestamp: `${year}-06-01T00:00:00Z`,
      confidence: 0.95,
      source: { type: 'llm', extractedAt: '2026-01-01T00:00:00Z' },
      selected: true,
      edited: false,
    });
    const generator = new TimelineGenerator({
      llmClient: createMockLLM([long(1, 1878), long(2, 1879), long(3, 1880), long(4, 1881)]),
    });
    const container = await engine.getContainer();
    const options = {
      sourceGraphId: base.graphId,
      divergeAtEventId: pivot.id,
      branchName: 'Long branch',
      eventCount: 4,
      dryRun: false,
    };

    await expect(
      generator.generateBranch({ ...options, counterfactualPrompt: 'p'.repeat(2001) }, container)
    ).rejects.toThrow(/counterfactualPrompt is 2001 characters long; the most it may be is 2000/);

    const branched = await generator.generateBranch(
      { ...options, counterfactualPrompt: 'The Crown concedes' },
      container
    );
    const links = await engine.listCausalLinks(branched.graphId);
    const cascade = links.filter((link) => link.reasoning?.startsWith('Divergent cascade from'));
    expect(cascade.length).toBeGreaterThan(0);
    for (const link of cascade) {
      expect(link.reasoning!.length).toBeLessThanOrEqual(10_000);
      expect(link.reasoning!.endsWith('…')).toBe(true);
    }

    // A dry run previews the same evidence the real run writes.
    const preview = await generator.generateBranch(
      { ...options, dryRun: true, counterfactualPrompt: 'The Crown concedes' },
      container
    );
    const previewed = preview.relationships.filter((link) => link.reasoning?.startsWith('Divergent cascade from'));
    expect(previewed.length).toBeGreaterThan(0);
    expect(previewed.map((link) => link.reasoning)).toEqual(
      cascade.slice(0, previewed.length).map((link) => link.reasoning)
    );
  });

  it('interpolates sub-events using generateExpand', async () => {
    const base = await engine.generateTimeline({
      premise: 'Space Race',
      divergencePoint: 'Soviets land on the moon first in 1968',
      eventCount: 3,
      dryRun: false,
    });

    const expanded = await engine.generateExpand({
      graphId: base.graphId,
      eventCount: 2,
      dryRun: false,
    });

    expect(expanded.eventCount).toBe(2);
    const allEvents = await engine.listEvents(base.graphId);
    expect(allEvents.length).toBe(5); // 3 base + 2 expanded
  });

  it('expands the time window it is given and records the expansion as an arc', async () => {
    const base = await engine.generateTimeline({
      premise: 'Space Race',
      divergencePoint: 'Soviets land on the moon first in 1968',
      startDate: '1960-01-01T00:00:00Z',
      endDate: '1980-01-01T00:00:00Z',
      eventCount: 3,
      dryRun: false,
    });

    const expanded = await engine.generateExpand({
      graphId: base.graphId,
      timeWindow: '1965-01-01T00:00:00Z/1966-01-01T00:00:00Z',
      eventCount: 2,
      dryRun: false,
    });

    expect(expanded.eventCount).toBe(2);
    expect(expanded.arcCount).toBe(1);

    // The events are inside the window that was asked for.
    for (const event of expanded.events) {
      const time = new Date(event.timestamp).getTime();
      expect(time).toBeGreaterThanOrEqual(new Date('1965-01-01T00:00:00Z').getTime());
      expect(time).toBeLessThanOrEqual(new Date('1966-01-01T00:00:00Z').getTime());
    }

    // The expansion is recorded as an arc, and the events belong to it.
    const arcs = await engine.listArcs(base.graphId);
    const expansionArc = arcs.find((arc) => arc.id === expanded.arcs[0].id);
    expect(expansionArc).toBeDefined();
    expect(expansionArc?.startTime).toBe('1965-01-01T00:00:00.000Z');
    expect(expansionArc?.endTime).toBe('1966-01-01T00:00:00.000Z');
  });

  it('refuses a time window it cannot read', async () => {
    const base = await engine.generateTimeline({
      premise: 'Space Race',
      divergencePoint: 'Soviets land on the moon first in 1968',
      eventCount: 3,
      dryRun: false,
    });

    await expect(
      engine.generateExpand({
        graphId: base.graphId,
        timeWindow: '1965-01-01T00:00:00Z',
        eventCount: 2,
        dryRun: true,
      })
    ).rejects.toThrow(/Invalid time window/);
  });

  describe('a graph too small to have a span', () => {
    async function graphWith(timestamps: string[]): Promise<string> {
      const graph = await engine.createGraph('Expand me');
      for (const [i, timestamp] of timestamps.entries()) {
        await engine.createEvent(graph.id, { description: `Event ${i + 1}`, timestamp, actor: 'A', target: 'B' });
      }
      return graph.id;
    }

    function expectAround(expanded: GenerationResultDto, at: string): void {
      const [arc] = expanded.arcs;
      expect(arc).toBeDefined();
      const start = toAxisTime(arc!.startTime)!;
      const end = toAxisTime(arc!.endTime)!;
      const event = toAxisTime(at)!;
      expect(start < event && event < end).toBe(true);
      for (const generated of expanded.events) {
        const time = toAxisTime(generated.timestamp)!;
        expect(start <= time && time <= end).toBe(true);
      }
    }

    it('expands a graph of one event over a span around it', async () => {
      const graphId = await graphWith(['1815-06-18T00:00:00.000Z']);
      const expanded = await engine.generateExpand({ graphId, eventCount: 3, dryRun: false });
      expect(expanded.eventCount).toBe(3);
      expectAround(expanded, '1815-06-18T00:00:00.000Z');
      expect(await engine.listEvents(graphId)).toHaveLength(4);
      const preview = await engine.generateExpand({
        graphId: await graphWith(['1815-06-18T00:00:00.000Z']),
        eventCount: 2,
        dryRun: true,
      });
      expectAround(preview, '1815-06-18T00:00:00.000Z');
    });

    it('expands a graph whose events are all at one moment', async () => {
      const graphId = await graphWith(['-000043-03-15T00:00:00.000Z', '-000043-03-15T00:00:00.000Z']);
      const expanded = await engine.generateExpand({ graphId, eventCount: 2, dryRun: false });
      expectAround(expanded, '-000043-03-15T00:00:00.000Z');
    });

    it('expands one event far beyond what a double holds exactly', async () => {
      const at = '-200000000-01-01T00:00:00.001Z';
      const graphId = await graphWith([at]);
      const expanded = await engine.generateExpand({ graphId, eventCount: 2, dryRun: false });
      expectAround(expanded, at);
    });

    it('expands an empty graph over the time window it is given, and says what it needs without one', async () => {
      const graphId = await graphWith([]);
      await expect(engine.generateExpand({ graphId, eventCount: 2, dryRun: true })).rejects.toThrow(
        /has no events.*time window/
      );
      const expanded = await engine.generateExpand({
        graphId,
        timeWindow: '1965-01-01T00:00:00Z/1966-01-01T00:00:00Z',
        eventCount: 2,
        dryRun: false,
      });
      expect(expanded.eventCount).toBe(2);
      expect(expanded.arcs[0]?.startTime).toBe('1965-01-01T00:00:00.000Z');
      expect(expanded.events[0]?.description).toMatch(/the start of the window/);
    });
  });

  it('builds an arc hierarchy of the requested depth', async () => {
    const flat = await engine.generateTimeline({
      premise: 'What if Napoleon won Waterloo?',
      divergencePoint: 'The charge succeeds on 18 June 1815',
      eventCount: 6,
      depth: 1,
      dryRun: true,
    });
    const nested = await engine.generateTimeline({
      premise: 'What if Napoleon won Waterloo?',
      divergencePoint: 'The charge succeeds on 18 June 1815',
      eventCount: 6,
      depth: 2,
      dryRun: true,
    });

    expect(flat.arcs.every((arc) => arc.level === 0)).toBe(true);
    expect(nested.arcs.length).toBeGreaterThan(flat.arcs.length);
    expect(nested.arcs.some((arc) => arc.level === 0)).toBe(true);
    expect(nested.arcs.some((arc) => arc.level === 1)).toBe(true);
  });

  it('keeps every arc one level below its parent at every depth', async () => {
    for (const depth of [2, 3, 4]) {
      const result = await engine.generateTimeline({
        premise: 'What if Napoleon won Waterloo?',
        divergencePoint: 'The charge succeeds on 18 June 1815',
        eventCount: 8,
        depth,
        dryRun: true,
      });

      const byId = new Map(result.arcs.map((arc) => [arc.id, arc]));
      const children = result.arcs.filter((arc) => arc.parentArcId);
      expect(children.length, `depth ${depth}`).toBeGreaterThan(0);

      for (const arc of children) {
        const parent = byId.get(arc.parentArcId as string);
        expect(parent, `the parent of ${arc.id} at depth ${depth}`).toBeDefined();
        // A child is below its parent, never on the same level and never
        // above it.
        expect(arc.level).toBe((parent?.level ?? -1) + 1);
      }

      // The top level is the level without a parent, and the deepest level
      // is one below the number of levels asked for.
      expect(result.arcs.some((arc) => arc.level === 0)).toBe(true);
      expect(result.arcs.some((arc) => arc.level === depth - 1)).toBe(true);
    }
  });

  it('persists the parents of the hierarchy before their children', async () => {
    const result = await engine.generateTimeline({
      premise: 'What if Napoleon won Waterloo?',
      divergencePoint: 'The charge succeeds on 18 June 1815',
      eventCount: 8,
      depth: 3,
      dryRun: false,
    });

    const arcs = await engine.listArcs(result.graphId);
    const byId = new Map(arcs.map((arc) => [arc.id, arc]));
    const children = arcs.filter((arc) => arc.parentArcId);

    expect(children.length).toBeGreaterThan(0);
    for (const arc of children) {
      // The parent is a real arc of this graph, not an id that names nothing.
      const parent = byId.get(arc.parentArcId as string);
      expect(parent).toBeDefined();
      expect(parent?.level).toBe((arc.level ?? 0) - 1);
    }
  });

  it('writes the timeline in the style it is asked for', async () => {
    const academic = await engine.generateTimeline({
      premise: 'What if Napoleon won Waterloo?',
      divergencePoint: 'The charge succeeds on 18 June 1815',
      eventCount: 4,
      style: 'academic',
      dryRun: true,
    });
    const concise = await engine.generateTimeline({
      premise: 'What if Napoleon won Waterloo?',
      divergencePoint: 'The charge succeeds on 18 June 1815',
      eventCount: 4,
      style: 'concise',
      dryRun: true,
    });

    expect(academic.events[1].description).toContain('a direct consequence of');
    expect(concise.events[1].description).not.toContain('a direct consequence of');
    expect(concise.events[1].description.length).toBeLessThan(academic.events[1].description.length);
  });

  it('simulates forward progression into the future', async () => {
    const base = await engine.generateTimeline({
      premise: 'Pax Romana',
      divergencePoint: 'Augustus centralizes empire',
      startDate: '0027-01-16',
      eventCount: 3,
      dryRun: false,
    });

    const simulated = await engine.generateSimulate({
      graphId: base.graphId,
      steps: 3,
      timeAdvanceMonths: 24,
      dryRun: false,
    });

    expect(simulated.eventCount).toBe(3);
    const allEvents = await engine.listEvents(base.graphId);
    expect(allEvents.length).toBe(6); // 3 base + 3 simulated
  });

  it("simulates a world graph in the world's own months, not 30.4-day spans (#93)", async () => {
    const world = {
      version: 2,
      dayLength: 30 * 3600,
      primary: 'reckoning',
      calendars: [
        {
          id: 'reckoning',
          name: 'the Reckoning',
          parts: ['Lowtide', 'Greywater', 'Thaw', 'Seedtide'].map((name) => ({ name, days: 40 })),
          epoch: 0,
          eras: [{ label: 'AR', from: 1 }],
        },
      ],
    };
    const graph = await engine.createGraph('Vael', undefined, world as never);
    await engine.createEvent(graph.id, {
      description: 'The thaw council',
      timestamp: 'Thaw 4, 312 AR',
      actor: 'Council',
      target: 'Isles',
    });
    const simulated = await engine.generateSimulate({
      graphId: graph.id,
      steps: 3,
      timeAdvanceMonths: 1,
      dryRun: true,
    });
    const dates = simulated.events.map((event) =>
      formatInWorld(storedCalendarSet(world)!, axisOf(toInstant(event.timestamp)) ?? 0n)
    );
    expect(dates).toEqual(['Seedtide 4, 312 AR', 'Lowtide 4, 313 AR', 'Greywater 4, 313 AR']);
    await engine.deleteGraph(graph.id);
  });

  it('offers no --provider or --model on generate simulate, which never calls a model (#93)', () => {
    const simulate = createProgram()
      .commands.find((command) => command.name() === 'generate')!
      .commands.find((command) => command.name() === 'simulate')!;
    const flags = simulate.options.map((option) => option.long);
    expect(flags).toContain('--months');
    expect(flags).not.toContain('--provider');
    expect(flags).not.toContain('--model');
  });

  it('integrates mocked LLMClient when provided', async () => {
    const mockEvents: ExtractedEvent[] = [
      {
        tempId: 'llm-e1',
        description: 'First LLM counterfactual milestone',
        actor: 'Ottoman Empire',
        target: 'Holy Roman Empire',
        timestamp: '1683-09-12T00:00:00Z',
        confidence: 0.95,
        source: { type: 'llm', extractedAt: '2026-01-01T00:00:00Z' },
        selected: true,
        edited: false,
      },
      {
        tempId: 'llm-e2',
        description: 'Second LLM counterfactual milestone',
        actor: 'Ottoman Empire',
        target: 'Vienna',
        timestamp: '1685-05-01T00:00:00Z',
        confidence: 0.95,
        source: { type: 'llm', extractedAt: '2026-01-01T00:00:00Z' },
        selected: true,
        edited: false,
      },
      {
        tempId: 'llm-e3',
        description: 'Third LLM counterfactual milestone',
        actor: 'Treaty of Buda',
        target: 'Central Europe',
        timestamp: '1690-01-01T00:00:00Z',
        confidence: 0.95,
        source: { type: 'llm', extractedAt: '2026-01-01T00:00:00Z' },
        selected: true,
        edited: false,
      },
    ];

    const mockLLM = createMockLLM(mockEvents);
    const generator = new TimelineGenerator({ llmClient: mockLLM });

    // Use a direct container to run generator with mockLLM
    const container = await engine.getContainer();
    const result = await generator.generateTimeline(
      {
        premise: 'What if Vienna fell in 1683?',
        divergencePoint: 'Ottomans breach Vienna walls on 12 September 1683',
        eventCount: 3,
        dryRun: true,
      },
      container
    );

    expect(mockLLM.extractEvents).toHaveBeenCalled();
    expect(result.eventCount).toBe(3);
    expect(result.events[0].description).toBe('First LLM counterfactual milestone');
    expect(result.events[0].actor).toBe('Ottoman Empire');
    expect(result.source).toBe('model');
    expect(result.modelError).toBeUndefined();
  });

  it("says why a configured model's answer was not used when it falls back to the template", async () => {
    const failing = createMockLLM([]);
    vi.mocked(failing.extractEvents).mockRejectedValue(
      new Error('Anthropic request to claude-3-5-haiku-latest failed: 404 not_found_error')
    );
    const container = await engine.getContainer();
    const options = {
      premise: 'What if Vienna fell in 1683?',
      divergencePoint: 'Ottomans breach Vienna walls',
      eventCount: 3,
      dryRun: true,
    };

    const result = await new TimelineGenerator({ llmClient: failing }).generateTimeline(options, container);
    expect(result.source).toBe('template');
    expect(result.modelError).toMatch(/claude-3-5-haiku-latest failed: 404/);

    // Too few usable events is a reason too.
    const thin = await new TimelineGenerator({ llmClient: createMockLLM([]) }).generateTimeline(options, container);
    expect(thin.source).toBe('template');
    expect(thin.modelError).toMatch(/returned 0 usable events; at least 3 are needed/);

    // With no model configured, the template is all there is: no error to report.
    const none = await new TimelineGenerator({ llmClient: null }).generateTimeline(options, container);
    expect(none.modelError).toBeUndefined();
  });
});

describe('a time window', () => {
  it("is split where both halves read as dates, so a world's dates may hold a slash", () => {
    const slashed = {
      version: 2 as const,
      dayLength: 86_400,
      primary: 'r',
      calendars: [
        {
          id: 'r',
          name: 'R',
          parts: [
            { name: 'Thaw', days: 30 },
            { name: 'Gale', days: 30 },
          ],
          epoch: 0,
          eras: [{ label: 'AR', from: 1 }],
          notation: { date: '{day}/{month}/{year}' },
        },
      ],
    };
    const window = parseTimeWindow('4/Thaw/312 AR..5/Gale/312 AR', slashed);
    expect(window.end).toBeGreaterThan(window.start);
    expect(parseTimeWindow('1871-03/1871-09')).toEqual({
      start: Date.parse('1871-03-01T00:00:00.000Z'),
      end: Date.parse('1871-09-30T23:59:59.999Z'),
    });
    expect(() => parseTimeWindow('1871/1872/1873')).toThrow(/Invalid time window/);
  });
});

describe('the year an era is named for', () => {
  it('is the whole year, however many digits, not the first four characters of the text', () => {
    expect(eraYearLabel('1843-01-01T00:00:00.000Z')).toBe('1843');
    expect(eraYearLabel('+300000-01-01T00:00:00.000Z')).toBe('300000');
    expect(eraYearLabel('+300030-12-31T00:00:00.000Z')).toBe('300030');
    expect(eraYearLabel('0005-01-01T00:00:00.000Z')).toBe('5');
  });

  it('writes a BCE year as a person types it: ASCII digits and "BCE", not its sign and zeros', () => {
    expect(eraYearLabel('-000043-03-15T00:00:00.000Z')).toBe('44 BCE');
    expect(eraYearLabel('-200000-01-01T00:00:00.000Z')).toBe('200001 BCE');
    expect(eraYearLabel('0000-06-01T00:00:00.000Z')).toBe('1 BCE');
  });
});
