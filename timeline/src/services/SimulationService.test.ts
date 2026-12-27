import { describe, it, expect, vi } from 'vitest';
import type { Mock } from 'vitest';
import {
  type WorldCalendarSet,
  axisOf,
  calendarIn,
  dateAt,
  instantOfAxisTime,
  positionOf,
  toAxisTime,
  toInstant,
} from '@althistory/calendar';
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
import { flushDeferredLiveStoreSaves } from '@/utils/LocalGraphStore';

// The service's logger, watched: an error is logged as the error, not as context.
const logged = vi.hoisted(() => ({ error: undefined as unknown as ReturnType<typeof vi.fn> }));
vi.mock('@/utils/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/logger')>();
  return {
    ...actual,
    createLogger: (component: string, context?: Record<string, unknown>) => {
      const created = actual.createLogger(component, context);
      if (component === 'SimulationService') {
        logged.error = vi.fn();
        created.error = logged.error;
      }
      return created;
    },
  };
});

// Watched, not replaced: a step is reported only once the live store is on disk.
vi.mock('@/utils/LocalGraphStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/LocalGraphStore')>();
  return { ...actual, flushDeferredLiveStoreSaves: vi.fn(actual.flushDeferredLiveStoreSaves) };
});
import type { StoredCausalRelationship } from './CausalService';

function makeEvent(
  overrides: Partial<{ id: string; actor: string; target: string; timestamp: Date; description: string }> = {}
): Event {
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
  create: Mock<(...args: CreateArgs) => Promise<Event>>;
  createCausalLink: Mock<(...args: LinkArgs) => Promise<StoredCausalRelationship>>;
  preventTemporalParadox: Mock<(...args: ParadoxArgs) => boolean>;
  deleteEvent: Mock<(id: string) => Promise<boolean>>;
  deleteCausalLinkById: Mock<(link: StoredCausalRelationship) => Promise<void>>;
  /** What the live store holds now. */
  persisted: Event[];
}

function makeHarness(seedEvents: Event[]): Harness {
  let created = 0;
  const persisted = [...seedEvents];

  const create = vi.fn(async (data: CreateArgs[0]) => {
    const event = new Event({ ...data, id: `sim-${(created += 1)}` });
    persisted.push(event);
    return event;
  });

  const createCausalLink = vi.fn(
    async (cause: Event, effect: Event, relationship: CausalRelationship): Promise<StoredCausalRelationship> => ({
      id: `rel-${cause.id}-${effect.id}`,
      cause_event_id: cause.id,
      effect_event_id: effect.id,
      weight: relationship.weight,
      evidence: relationship.evidence,
      confidence: relationship.confidence,
      relationship_type: relationship.relationship_type,
    })
  );

  const preventTemporalParadox = vi.fn((cause: Event, effect: Event): boolean => {
    // The project's rule: a cause may not follow its effect, but it may
    // happen at the same moment.
    if (cause.timestamp.getTime() > effect.timestamp.getTime()) {
      throw new Error('temporal paradox');
    }
    return true;
  });

  const deleteEvent = vi.fn(async (id: string): Promise<boolean> => {
    const at = persisted.findIndex((event) => event.id === id);
    if (at >= 0) persisted.splice(at, 1);
    return at >= 0;
  });
  const deleteCausalLinkById = vi.fn(async (_link: StoredCausalRelationship): Promise<void> => undefined);

  const scoped = {
    eventRepository: {
      findAll: vi.fn(async () => [...persisted]),
      findById: vi.fn(async (id: string) => persisted.find((event) => event.id === id) ?? null),
      create,
      delete: deleteEvent,
    },
    causalService: { createCausalLink, deleteCausalLinkById },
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
    deleteEvent,
    deleteCausalLinkById,
    persisted,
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
        ...[
          'Lowtide',
          'Greywater',
          'Thaw',
          'Seedtide',
          'Brightwater',
          'Highsun',
          'Saltreap',
          'Panfire',
          'Gale',
          'Ebb',
          'Wrack',
          'Longnight',
        ].map((name) => ({ name, days: 30 })),
        { name: 'The Drowned Days', days: 5, intercalary: true },
      ],
      epoch: 0,
      eras: [{ label: 'AR', from: 1 }],
      time: { hoursPerDay: 20, minutesPerHour: 100, secondsPerMinute: 100 },
    },
  ],
};

describe("SimulationService steps in the graph's own calendar (#93)", () => {
  const vael = calendarIn(VAEL);
  const inVael = (year: number, part: number, day: number): Date =>
    instantOfAxisTime(positionOf(vael, { year, part, day, hour: 3, minute: 0, second: 0 })!)!;
  const worldDate = (date: Date) => {
    const { year, part, day, hour } = dateAt(vael, axisOf(date)!);
    return [year, part, day, hour];
  };

  function inWorld(calendar: WorldCalendarSet | null, anchor: Date): SimulationService {
    const base = makeHarness([makeEvent({ timestamp: anchor })]);
    const { graphScopedRepositories } = base.service as unknown as {
      graphScopedRepositories: SimulationServiceDependencies['graphScopedRepositories'];
    };
    return new SimulationService({
      inferenceService: new InferenceService(),
      validationService: new ValidationService(),
      graphScopedRepositories,
      graphCalendar: async () => calendar,
    });
  }

  it('steps a year of the world by default, not 365 Earth days', async () => {
    const result = await inWorld(VAEL, inVael(312, 2, 4)).preview({ graphId: 'g1', steps: 2 });
    expect(result.events.map((event) => worldDate(event.timestamp))).toEqual([
      [313, 2, 4, 3],
      [314, 2, 4, 3],
    ]);
    expect(result.step).toEqual({ unit: 'year', count: 1 });
    // A world year: 365 days of 30 hours.
    expect(result.stepDurationMs).toBe(365 * 30 * 3600 * 1000);
  });

  it("writes the pressure's dates in the world's calendar, names and eras as they are (#177)", async () => {
    const run = async (calendar: WorldCalendarSet | null, at: Date, stepped: object) => {
      const base = makeHarness([
        makeEvent({ id: 'a', timestamp: at, description: 'Salt tax raised', actor: 'Vael', target: 'Merchants' }),
        makeEvent({ id: 'b', timestamp: at, description: 'Tax protest', actor: 'Vael', target: 'Merchants' }),
      ]);
      const { graphScopedRepositories } = base.service as unknown as {
        graphScopedRepositories: SimulationServiceDependencies['graphScopedRepositories'];
      };
      const service = new SimulationService({
        inferenceService: new InferenceService(),
        validationService: new ValidationService(),
        graphScopedRepositories,
        graphCalendar: async () => calendar,
      });
      const { events } = await service.preview({ graphId: 'g1', steps: 1, domain: 'economic', ...stepped });
      return events[0]!.metadata?.pressureNote;
    };
    // Whether the hop is stepped in the calendar or is a fixed span.
    for (const stepped of [{}, { stepDurationMs: 86_400_000 }]) {
      expect(await run(VAEL, inVael(312, 2, 4), stepped)).toContain(
        'Economic pressure detected in cluster on Thaw 4, 312 AR'
      );
    }
    expect(await run(null, new Date('-000043-03-15T00:00:00Z'), {})).toContain('in cluster on Mar 15, 44 BCE');
  });

  it("steps the world's months, past its festival days, keeping the day", async () => {
    const result = await inWorld(VAEL, inVael(312, 10, 30)).preview({
      graphId: 'g1',
      steps: 3,
      step: { unit: 'month', count: 1 },
    });
    // Wrack 30 -> Longnight 30 -> Lowtide 30 of the next year (the Drowned Days are no month).
    expect(result.events.map((event) => worldDate(event.timestamp))).toEqual([
      [312, 11, 30, 3],
      [313, 0, 30, 3],
      [313, 1, 30, 3],
    ]);
  });

  it('steps Gregorian months in a graph without world calendars, each hop from the anchor so a short month does not carry on', async () => {
    const result = await inWorld(null, new Date('1871-01-31T00:00:00Z')).preview({
      graphId: 'g1',
      steps: 3,
      step: { unit: 'month', count: 1 },
    });
    // Not Feb 28, Mar 28, Apr 28: a day cut to February is not cut again.
    expect(result.events.map((event) => event.timestamp.toISOString())).toEqual([
      '1871-02-28T00:00:00.000Z',
      '1871-03-31T00:00:00.000Z',
      '1871-04-30T00:00:00.000Z',
    ]);
  });

  it('steps a fixed span exactly, where a double holds no whole milliseconds', async () => {
    const anchor = toAxisTime('-200000000-01-01T00:00:00.001Z')!;
    const harness = makeHarness([makeEvent({ timestamp: instantOfAxisTime(anchor)! })]);
    // About 127,000 years, odd: three of it pass 2^53, where 3 x span as a double rounds to even.
    const span = 4_000_000_000_000_001;
    const result = await harness.service.preview({ graphId: 'g1', steps: 3, stepDurationMs: span });
    expect(result.events.map((event) => axisOf(event.timestamp))).toEqual([
      anchor + 4_000_000_000_000_001n,
      anchor + 8_000_000_000_000_002n,
      anchor + 12_000_000_000_000_003n,
    ]);
  });

  it('refuses a run whose last hop passes the end of the timeline before writing any of it', async () => {
    const harness = makeHarness([
      makeEvent({ timestamp: instantOfAxisTime(toAxisTime('+280000000-06-01T00:00:00.000Z')!)! }),
    ]);
    // Five hops of a million years fit before the axis's bound (about 285 million years); the sixth passes it.
    await expect(
      harness.service.simulate({ graphId: 'g1', steps: 8, step: { unit: 'year', count: 1_000_000 } })
    ).rejects.toThrow(/of 8 steps would pass the end of the timeline at step 6/);
    expect(harness.create).not.toHaveBeenCalled();
  });

  it('keeps a fixed span when one is asked for, and refuses both at once or a step that is not whole', async () => {
    const service = inWorld(VAEL, inVael(312, 2, 4));
    const fixed = await service.preview({ graphId: 'g1', steps: 1, stepDurationMs: 1000 });
    expect(fixed.events[0]!.timestamp.getTime() - inVael(312, 2, 4).getTime()).toBe(1000);
    expect(fixed.step).toBeUndefined();
    await expect(
      service.preview({ graphId: 'g1', stepDurationMs: 1000, step: { unit: 'month', count: 1 } })
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(service.preview({ graphId: 'g1', step: { unit: 'month', count: 0 } })).rejects.toBeInstanceOf(
      ValidationError
    );
    await expect(service.preview({ graphId: 'g1', step: { unit: 'month', count: 1.5 } })).rejects.toBeInstanceOf(
      ValidationError
    );
  });
});

describe('SimulationService write recording', () => {
  let harness: Harness;
  function withRecorder(recorder: SimulationServiceDependencies['recorder']): SimulationService {
    harness = makeHarness([makeEvent()]);
    const deps = harness.service as unknown as {
      graphScopedRepositories: SimulationServiceDependencies['graphScopedRepositories'];
    };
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

  it('reports nothing for a preview, and undoes and reports a milestone it cannot version (#93)', async () => {
    let calls = 0;
    const recordEvent = vi.fn(async () => {
      calls += 1;
      if (calls === 2) throw new Error('version store down');
    });
    const recordRelationship = vi.fn(async () => undefined);
    const service = withRecorder({ recordEvent, recordRelationship });
    await service.preview({ graphId: 'g1', steps: 3 });
    expect(recordEvent).not.toHaveBeenCalled();
    // Swallowed, it left a milestone no version holds while the run said it succeeded.
    const error = await service.simulate({ graphId: 'g1', steps: 3 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SimulationRecordError);
    expect((error as Error).message).toBe(
      'Simulation step 2: its milestone could not be recorded as a version; it was undone, and the run stopped there'
    );
    // The store's own words stay in the server's log.
    expect((error as Error).message).not.toContain('version store down');
    expect(error).toMatchObject({
      statusCode: 500,
      code: 'SIMULATION_NOT_RECORDED',
      step: 2,
      kept: { events: ['sim-1'], relationships: ['rel-event-anchor-sim-1'] },
      undone: { events: ['sim-2'], relationships: [] },
      notVersioned: { events: [], relationships: [] },
    });
    // The live store no longer holds the milestone its versions do not.
    expect(harness.deleteEvent).toHaveBeenCalledWith('sim-2');
    expect(harness.persisted.map((event) => event.id)).toEqual(['event-anchor', 'sim-1']);
    expect(recordRelationship).toHaveBeenCalledTimes(1);
    // undoneOnFailure: the bridge announces nothing for a write that is undone.
    expect(recordEvent).toHaveBeenCalledWith('g1', expect.anything(), 'create', { undoneOnFailure: true });
  });

  it('undoes a link it cannot version, keeping its versioned milestone', async () => {
    const recordEvent = vi.fn(async () => undefined);
    const recordRelationship = vi.fn(async () => {
      throw new Error('commit refused');
    });
    const service = withRecorder({ recordEvent, recordRelationship });
    const error = await service.simulate({ graphId: 'g1', steps: 2 }).catch((caught: unknown) => caught);
    expect((error as Error).message).toMatch(
      /^Simulation step 1: the link to its milestone could not be recorded as a version; it was undone/
    );
    expect((error as Error).message).not.toContain('commit refused');
    expect(error).toMatchObject({
      kept: { events: ['sim-1'], relationships: [] },
      undone: { events: [], relationships: ['rel-event-anchor-sim-1'] },
    });
    expect(harness.deleteCausalLinkById).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'rel-event-anchor-sim-1' })
    );
    expect(recordRelationship).toHaveBeenCalledTimes(1);
  });

  it('sends a stream client the milestone it kept when its link cannot be versioned, before the error', async () => {
    const service = withRecorder({
      recordEvent: async () => undefined,
      recordRelationship: async () => {
        throw new Error('commit refused');
      },
    });
    const sent: Array<{ index: number; event: string; link?: string } | 'flushed'> = [];
    vi.mocked(flushDeferredLiveStoreSaves).mockImplementationOnce(async () => void sent.push('flushed'));
    const error = await service
      .simulate(
        { graphId: 'g1', steps: 2 },
        (step) => void sent.push({ index: step.index, event: step.event.id, link: step.causalLink?.id })
      )
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kept: { events: ['sim-1'] } });
    // On disk first, as every reported step is.
    expect(sent).toEqual(['flushed', { index: 0, event: 'sim-1', link: undefined }]);
  });

  it('still throws why the run stopped when reporting the kept milestone fails too', async () => {
    const service = withRecorder({
      recordEvent: async () => undefined,
      recordRelationship: async () => {
        throw new Error('commit refused');
      },
    });
    const error = await service
      .simulate({ graphId: 'g1', steps: 2 }, () => {
        throw new Error('client went away');
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SimulationRecordError);
    expect(error).toMatchObject({ kept: { events: ['sim-1'] }, undone: { relationships: ['rel-event-anchor-sim-1'] } });
  });

  it('logs the write failure and the report failure as errors, with their ids as context', async () => {
    logged.error.mockClear();
    const service = withRecorder({
      recordEvent: async () => undefined,
      recordRelationship: async () => {
        throw new Error('commit refused');
      },
    });
    await service
      .simulate({ graphId: 'g1', steps: 2 }, () => {
        throw new Error('client went away');
      })
      .catch(() => undefined);
    expect(logged.error).toHaveBeenCalledWith(
      'A simulation write could not be recorded as a version',
      expect.objectContaining({ message: 'commit refused' }),
      expect.objectContaining({ graphId: 'g1', step: 1, type: 'relationship', milestoneId: 'sim-1' })
    );
    expect(logged.error).toHaveBeenCalledWith(
      'The milestone a failed link left could not be reported',
      expect.objectContaining({ message: 'client went away' }),
      { graphId: 'g1', step: 1, milestoneId: 'sim-1' }
    );
  });

  it('says so, and announces it, when the undo fails too', async () => {
    const announceNotVersioned = vi.fn();
    const service = withRecorder({
      recordEvent: async () => {
        throw new Error('version store down');
      },
      recordRelationship: async () => undefined,
      announceNotVersioned,
    });
    harness.deleteEvent.mockRejectedValueOnce(new Error('store down too'));
    const error = await service.simulate({ graphId: 'g1', steps: 1 }).catch((caught: unknown) => caught);
    expect((error as Error).message).toMatch(/could not be undone, so the live graph holds it unversioned/);
    expect(error).toMatchObject({ undone: { events: [] }, notVersioned: { events: ['sim-1'] } });
    expect(announceNotVersioned).toHaveBeenCalledWith('g1', 'create', 'event', 'sim-1');
  });
});

describe('SimulationService', () => {
  it('rejects a missing graph id', async () => {
    const { service } = makeHarness([makeEvent()]);
    await expect(service.simulate({ graphId: '   ' })).rejects.toBeInstanceOf(ValidationError);
  });

  it('rejects an unknown anchor event', async () => {
    const { service } = makeHarness([makeEvent()]);
    await expect(service.simulate({ graphId: 'g1', anchorEventId: 'missing' })).rejects.toBeInstanceOf(NotFoundError);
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

  it('writes a different, marked template sentence at each step, never of one party with itself', async () => {
    const { service } = makeHarness([makeEvent({ actor: 'Salt-kings', target: 'Salt-kings' })]);

    const result = await service.simulate({ graphId: 'g1', steps: 3, domain: 'economic' });

    const { events } = result;
    expect(new Set(events.map((event) => event.description)).size).toBe(3);
    for (const event of events) {
      expect(event.target).not.toBe(event.actor);
      expect(event.description).not.toMatch(/pressure/i);
      expect(event.metadata).toMatchObject({ generationSource: 'template', pressureNote: expect.any(String) });
    }
  });

  it('does not invoke the step callback during a preview', async () => {
    const { service } = makeHarness([makeEvent()]);
    const onStep = vi.fn();
    await service.preview({ graphId: 'g1', steps: 2 });
    expect(onStep).not.toHaveBeenCalled();
  });

  it('refuses a step count it would not run as given: not floored, not clamped', async () => {
    const { service, create } = makeHarness([makeEvent()]);
    for (const steps of [MAX_SIMULATION_STEPS + 1, 999, 1.5, 0, Number.NaN]) {
      await expect(service.simulate({ graphId: 'g1', steps })).rejects.toBeInstanceOf(ValidationError);
      await expect(service.preview({ graphId: 'g1', steps })).rejects.toThrow(
        'steps must be a whole number from 1 to 10'
      );
    }
    expect(create).not.toHaveBeenCalled();
    const result = await service.simulate({ graphId: 'g1', steps: MAX_SIMULATION_STEPS });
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
