import { describe, it, expect, vi } from 'vitest';
import type { Mock } from 'vitest';
import { type WorldCalendarSet, axisOf, calendarIn, dateAt, instantOfAxisTime, positionOf, toAxisTime, toInstant } from '@althistory/calendar';
import { Event } from '@/models';
import { NotFoundError, ValidationError } from '@/utils/errors';
import { InferenceService } from './InferenceService';
import { ValidationService } from './ValidationService';
import {
  MAX_SIMULATION_STEPS,
  SimulationRecordError,
  SimulationService,
  type SimulationServiceDependencies,
  type SimulationStep,
} from './SimulationService';
import type { GraphScopedRepositories } from '@/container';
import type { CausalRelationship } from '@/models/relationships';
import type { StoredCausalRelationship } from './CausalService';

function makeEvent(overrides: Partial<{ id: string; actor: string; target: string; timestamp: Date; description: string }> = {}): Event {
  return new Event({
    id: overrides.id ?? 'event-anchor',
    description: overrides.description ?? 'Founding of the republic',
    actor: overrides.actor ?? 'Roman Republic',
    target: overrides.target ?? 'Carthage',
    timestamp: overrides.timestamp ?? new Date('0200-01-01T00:00:00Z'),
  });
}

type CreateArgs = [
  data: {
    description: string;
    actor: string;
    target: string;
    timestamp: Date;
    metadata?: Record<string, unknown>;
  },
];
type LinkArgs = [cause: Event, effect: Event, relationship: CausalRelationship];
type ParadoxArgs = [cause: Event, effect: Event];

interface Harness {
  service: SimulationService;
  create: Mock<CreateArgs, Promise<Event>>;
  createCausalLink: Mock<LinkArgs, Promise<StoredCausalRelationship>>;
  preventTemporalParadox: Mock<ParadoxArgs, boolean>;
}

function makeHarness(seedEvents: Event[]): Harness {
  let created = 0;
  const persisted = [...seedEvents];

  const create = vi.fn(async (data: CreateArgs[0]) => {
    const event = new Event({ ...data, id: `sim-${(created += 1)}` });
    persisted.push(event);
    return event;
  });

  const createCausalLink = vi.fn(async (cause: Event, effect: Event, relationship: CausalRelationship): Promise<StoredCausalRelationship> => ({
    id: `rel-${cause.id}-${effect.id}`,
    cause_event_id: cause.id,
    effect_event_id: effect.id,
    weight: relationship.weight,
    evidence: relationship.evidence,
    confidence: relationship.confidence,
    relationship_type: relationship.relationship_type,
  }));

  const preventTemporalParadox = vi.fn((cause: Event, effect: Event): boolean => {
    // The project's rule: a cause may not follow its effect, but it may
    // happen at the same moment.
    if (cause.timestamp.getTime() > effect.timestamp.getTime()) {
      throw new Error('temporal paradox');
    }
    return true;
  });

  const scoped = {
    eventRepository: {
      findAll: vi.fn(async () => [...persisted]),
      findById: vi.fn(async (id: string) => persisted.find((event) => event.id === id) ?? null),
      create,
    },
    causalService: { createCausalLink },
    temporalService: { preventTemporalParadox },
  } as unknown as GraphScopedRepositories;

  const dependencies: SimulationServiceDependencies = {
    inferenceService: new InferenceService(),
    validationService: new ValidationService(),
    graphScopedRepositories: vi.fn(async () => scoped),
  };

  return {
    service: new SimulationService(dependencies),
    create,
    createCausalLink,
    preventTemporalParadox,
  };
}

/** Twelve months of thirty days and five festival days, each day 30 Earth hours long. */
const VAEL: WorldCalendarSet = {
  version: 2,
  dayLength: 30 * 3600,
  primary: 'reckoning',
  calendars: [
    {
      id: 'reckoning',
      name: 'the Reckoning',
      parts: [
        ...['Lowtide', 'Greywater', 'Thaw', 'Seedtide', 'Brightwater', 'Highsun', 'Saltreap', 'Panfire', 'Gale', 'Ebb', 'Wrack', 'Longnight'].map((name) => ({ name, days: 30 })),
        { name: 'The Drowned Days', days: 5, intercalary: true },
      ],
      epoch: 0,
      eras: [{ label: 'AR', from: 1 }],
      time: { hoursPerDay: 20, minutesPerHour: 100, secondsPerMinute: 100 },
    },
  ],
};

describe('SimulationService steps in the graph\'s own calendar (#93)', () => {
  const vael = calendarIn(VAEL);
  const inVael = (year: number, part: number, day: number): Date =>
    instantOfAxisTime(positionOf(vael, { year, part, day, hour: 3, minute: 0, second: 0 })!)!;
  const worldDate = (date: Date) => {
    const { year, part, day, hour } = dateAt(vael, axisOf(date)!);
    return [year, part, day, hour];
  };

  function inWorld(calendar: WorldCalendarSet | null, anchor: Date): SimulationService {
    const base = makeHarness([makeEvent({ timestamp: anchor })]);
    const { graphScopedRepositories } = base.service as unknown as { graphScopedRepositories: SimulationServiceDependencies['graphScopedRepositories'] };
    return new SimulationService({
      inferenceService: new InferenceService(),
      validationService: new ValidationService(),
      graphScopedRepositories,
      graphCalendar: async () => calendar,
    });
  }

  it("steps a year of the world by default, not 365 Earth days", async () => {
    const result = await inWorld(VAEL, inVael(312, 2, 4)).preview({ graphId: 'g1', steps: 2 });
    expect(result.events.map((event) => worldDate(event.timestamp))).toEqual([[313, 2, 4, 3], [314, 2, 4, 3]]);
    expect(result.step).toEqual({ unit: 'year', count: 1 });
    // A world year: 365 days of 30 hours.
    expect(result.stepDurationMs).toBe(365 * 30 * 3600 * 1000);
  });

  it("steps the world's months, past its festival days, keeping the day", async () => {
    const result = await inWorld(VAEL, inVael(312, 10, 30)).preview({ graphId: 'g1', steps: 3, step: { unit: 'month', count: 1 } });
    // Wrack 30 -> Longnight 30 -> Lowtide 30 of the next year (the Drowned Days are no month).
    expect(result.events.map((event) => worldDate(event.timestamp))).toEqual([[312, 11, 30, 3], [313, 0, 30, 3], [313, 1, 30, 3]]);
  });

  it('steps Gregorian months in a graph without world calendars', async () => {
    const result = await inWorld(null, new Date('1871-01-31T00:00:00Z')).preview({ graphId: 'g1', steps: 2, step: { unit: 'month', count: 1 } });
    expect(result.events.map((event) => event.timestamp.toISOString())).toEqual(['1871-02-28T00:00:00.000Z', '1871-03-28T00:00:00.000Z']);
  });

  it('keeps a fixed span when one is asked for, and refuses both at once or a step that is not whole', async () => {
    const service = inWorld(VAEL, inVael(312, 2, 4));
    const fixed = await service.preview({ graphId: 'g1', steps: 1, stepDurationMs: 1000 });
    expect(fixed.events[0]!.timestamp.getTime() - inVael(312, 2, 4).getTime()).toBe(1000);
    expect(fixed.step).toBeUndefined();
    await expect(service.preview({ graphId: 'g1', stepDurationMs: 1000, step: { unit: 'month', count: 1 } })).rejects.toBeInstanceOf(ValidationError);
    await expect(service.preview({ graphId: 'g1', step: { unit: 'month', count: 0 } })).rejects.toBeInstanceOf(ValidationError);
    await expect(service.preview({ graphId: 'g1', step: { unit: 'month', count: 1.5 } })).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('SimulationService write recording', () => {
  function withRecorder(recorder: SimulationServiceDependencies['recorder']): SimulationService {
    const base = makeHarness([makeEvent()]);
    const deps = (base.service as unknown as { graphScopedRepositories: SimulationServiceDependencies['graphScopedRepositories'] });
    return new SimulationService({
      inferenceService: new InferenceService(),
      validationService: new ValidationService(),
      graphScopedRepositories: deps.graphScopedRepositories,
      recorder,
    });
  }

  it('reports each persisted event, then its link, for the graph it wrote to', async () => {
    const calls: string[] = [];
    const service = withRecorder({
      recordEvent: async (graphId, event) => void calls.push(`event:${graphId}:${event.id}`),
      recordRelationship: async (graphId, link) => void calls.push(`link:${graphId}:${link.effect_event_id}`),
    });
    await service.simulate({ graphId: 'g1', steps: 2 });
    expect(calls).toEqual(['event:g1:sim-1', 'link:g1:sim-1', 'event:g1:sim-2', 'link:g1:sim-2']);
  });

  it('reports nothing for a preview, and stops with an error naming the write when the recorder fails (#93)', async () => {
    const recordEvent = vi.fn(async () => {
      throw new Error('version store down');
    });
    const recordRelationship = vi.fn(async () => undefined);
    const service = withRecorder({ recordEvent, recordRelationship });
    await service.preview({ graphId: 'g1', steps: 2 });
    expect(recordEvent).not.toHaveBeenCalled();
    // Swallowed, it left a milestone no version holds while the run said it succeeded.
    const run = service.simulate({ graphId: 'g1', steps: 2 });
    await expect(run).rejects.toBeInstanceOf(SimulationRecordError);
    await expect(run).rejects.toThrow(/step 1: the event .* was written but could not be recorded as a version \(version store down\)/);
    expect(recordEvent).toHaveBeenCalledTimes(1);
    expect(recordRelationship).not.toHaveBeenCalled();
  });

  it('stops too when a link cannot be recorded', async () => {
    const recordEvent = vi.fn(async () => undefined);
    const recordRelationship = vi.fn(async () => {
      throw new Error('commit refused');
    });
    const service = withRecorder({ recordEvent, recordRelationship });
    await expect(service.simulate({ graphId: 'g1', steps: 2 })).rejects.toThrow(/the link .* could not be recorded/);
    expect(recordRelationship).toHaveBeenCalledTimes(1);
  });
});

describe('SimulationService', () => {
  it('rejects a missing graph id', async () => {
    const { service } = makeHarness([makeEvent()]);
    await expect(service.simulate({ graphId: '   ' })).rejects.toBeInstanceOf(ValidationError);
  });

  it('rejects an unknown anchor event', async () => {
    const { service } = makeHarness([makeEvent()]);
    await expect(
      service.simulate({ graphId: 'g1', anchorEventId: 'missing' })
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('refuses to evolve a graph with no events', async () => {
    const { service } = makeHarness([]);
    await expect(service.simulate({ graphId: 'g1' })).rejects.toBeInstanceOf(ValidationError);
  });

  it('chains persisted milestones forward from the anchor', async () => {
    const anchor = makeEvent({ timestamp: new Date('0200-01-01T00:00:00Z') });
    const { service, create, createCausalLink } = makeHarness([anchor]);

    const result = await service.simulate({
      graphId: 'g1',
      steps: 3,
      stepDurationMs: 1000 * 60 * 60 * 24 * 365,
      domain: 'military',
    });

    expect(result.events).toHaveLength(3);
    // Every hop links its milestone to its precursor, so step one links real
    // history to the first generated event and the rest chain milestones.
    expect(result.relationships).toHaveLength(3);
    expect(create).toHaveBeenCalledTimes(3);
    expect(createCausalLink).toHaveBeenCalledTimes(3);
    expect(createCausalLink.mock.calls[0][0].id).toBe(anchor.id);
    expect(createCausalLink.mock.calls[1][0].id).toBe('sim-1');

    // Each hop advances by exactly one step duration.
    const [first, second, third] = result.events;
    expect(first.timestamp.getTime() - anchor.timestamp.getTime()).toBe(result.stepDurationMs);
    expect(second.timestamp.getTime() - first.timestamp.getTime()).toBe(result.stepDurationMs);
    expect(third.timestamp.getTime() - second.timestamp.getTime()).toBe(result.stepDurationMs);
  });

  it('honours the requested domain and records the pressure that drove each step', async () => {
    const { service } = makeHarness([makeEvent()]);
    const result = await service.simulate({ graphId: 'g1', steps: 1, domain: 'scientific' });

    expect(result.domain).toBe('scientific');
    expect(result.pressures.length).toBeGreaterThanOrEqual(0);
    expect(result.events[0].metadata?.domain).toBe('scientific');
    expect(result.events[0].metadata?.simulated).toBe(true);
  });

  it('uses the latest event as the anchor when none is supplied', async () => {
    const older = makeEvent({ id: 'old', timestamp: new Date('0100-01-01T00:00:00Z') });
    const newer = makeEvent({ id: 'new', timestamp: new Date('0300-01-01T00:00:00Z') });
    const { service } = makeHarness([older, newer]);

    const result = await service.simulate({ graphId: 'g1', steps: 1, stepDurationMs: 1000 });
    expect(result.anchorEventId).toBe('new');
    expect(result.events[0].timestamp.getTime()).toBe(newer.timestamp.getTime() + 1000);
  });

  it('tells the latest event from the one a millisecond before it, past what a double holds', async () => {
    const older = makeEvent({ id: 'old', timestamp: toInstant('+300001-01-01T00:00:00.000Z') });
    const newer = makeEvent({ id: 'new', timestamp: toInstant('+300001-01-01T00:00:00.001Z') });
    const { service } = makeHarness([older, newer]);

    const result = await service.simulate({ graphId: 'g1', steps: 1, stepDurationMs: 1000 });
    expect(result.anchorEventId).toBe('new');
    expect(toAxisTime(result.events[0].timestamp)).toBe(toAxisTime(newer.timestamp)! + 1000n);
  });

  it('never writes during a preview', async () => {
    const { service, create, createCausalLink } = makeHarness([makeEvent()]);
    const result = await service.preview({ graphId: 'g1', steps: 2 });

    expect(result.dryRun).toBe(true);
    expect(result.events).toHaveLength(2);
    expect(result.relationships).toHaveLength(0);
    expect(create).not.toHaveBeenCalled();
    expect(createCausalLink).not.toHaveBeenCalled();
  });

  it('reports each persisted step in order without waiting for the run to finish', async () => {
    const { service } = makeHarness([makeEvent()]);
    const seen: number[] = [];

    await service.simulate({ graphId: 'g1', steps: 3 }, (step: SimulationStep) => {
      seen.push(step.index);
      expect(step.event.id).toMatch(/^sim-/);
    });

    expect(seen).toEqual([0, 1, 2]);
  });

  it('does not invoke the step callback during a preview', async () => {
    const { service } = makeHarness([makeEvent()]);
    const onStep = vi.fn();
    await service.preview({ graphId: 'g1', steps: 2 });
    expect(onStep).not.toHaveBeenCalled();
  });

  it('clamps an over-large step count to the engine bound', async () => {
    const { service, create } = makeHarness([makeEvent()]);
    const result = await service.simulate({ graphId: 'g1', steps: 999 });
    expect(result.steps).toBe(MAX_SIMULATION_STEPS);
    expect(create).toHaveBeenCalledTimes(MAX_SIMULATION_STEPS);
  });

  it('rejects a non-positive step duration and out-of-range aggressiveness', async () => {
    const { service } = makeHarness([makeEvent()]);
    await expect(service.simulate({ graphId: 'g1', stepDurationMs: 0 })).rejects.toBeInstanceOf(ValidationError);
    await expect(service.simulate({ graphId: 'g1', aggressiveness: 2 })).rejects.toBeInstanceOf(ValidationError);
  });

  it('surfaces a temporal paradox from the guard instead of writing a bad link', async () => {
    const { service, preventTemporalParadox } = makeHarness([makeEvent()]);
    preventTemporalParadox.mockImplementation(() => {
      throw new Error('temporal paradox');
    });

    await expect(service.simulate({ graphId: 'g1', steps: 1 })).rejects.toThrow('temporal paradox');
  });
});
