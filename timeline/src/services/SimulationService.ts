import {
  type CalendarStep,
  type WorldCalendarSet,
  addCalendarStep,
  axisOf,
  compareInstants,
  inAxisRange,
  instantOfAxisTime,
  msApart,
} from '@althistory/calendar';
import { Event, InferredPressure, PressureType } from '@/models';
import { CausalRelationship } from '@/models/relationships';
import { NotFoundError, SimulationRecordError, ValidationError, type SimulationEntityIds } from '@/utils/errors';
import { InferenceService } from './InferenceService';
import { ValidationService } from './ValidationService';
import type { StoredCausalRelationship } from './CausalService';
import type { GraphScopedRepositories } from '@/container';
import { createLogger } from '@/utils/logger';
import { deferLiveStoreSaves, flushDeferredLiveStoreSaves } from '@/utils/LocalGraphStore';
import { fitText } from '@/utils/inputLimits';
import { calendarMark, withGraphWrite } from '@/utils/graphWriteLock';

/**
 * Domains the simulation engine can evolve a timeline through.
 *
 * Wider than `PressureType` because a counterfactual forward-evolution is
 * usually framed around military or scientific developments, neither of which
 * the pressure model names directly. `pressureTypeFor` maps each domain onto
 * the pressure signal the existing `InferenceService` actually infers, so the
 * simulation reads real signals rather than inventing a parallel taxonomy.
 */
export type SimulationDomain = 'political' | 'military' | 'economic' | 'scientific' | 'social' | 'environmental';

/** A hop when the request names no span: one year of the graph's own calendar. */
export const DEFAULT_SIMULATION_STEP: CalendarStep = { unit: 'year', count: 1 };

export { SimulationRecordError };

const simulationLogger = createLogger('SimulationService');

/** Hard bounds, so a request cannot ask the engine to run away. */
export const MIN_SIMULATION_STEPS = 1;
export const MAX_SIMULATION_STEPS = 10;

const SIMULATION_DOMAINS: readonly SimulationDomain[] = [
  'political',
  'military',
  'economic',
  'scientific',
  'social',
  'environmental',
];

/** Runtime guard for a domain arriving from an untyped request body. */
export function isSimulationDomain(value: unknown): value is SimulationDomain {
  return typeof value === 'string' && (SIMULATION_DOMAINS as readonly string[]).includes(value);
}

/** Map a simulation domain onto the pressure signal it is driven by. */
const DOMAIN_PRESSURE: Record<SimulationDomain, PressureType> = {
  political: 'political',
  military: 'political',
  economic: 'economic',
  scientific: 'economic',
  social: 'social',
  environmental: 'environmental',
};

/**
 * Fill-in-the-blank sentences, taken in turn so that the hops of a run do not
 * repeat one another. No language model writes them, and the events say so
 * (`metadata.generationSource: 'template'`).
 */
const DOMAIN_TEMPLATES: Record<SimulationDomain, Array<(actor: string, target: string) => string>> = {
  political: [
    (actor, target) => `${actor} gains political control over ${target} as rival factions are pushed aside`,
    (actor, target) => `${actor} presses a new settlement on ${target}`,
    (actor, target) => `Opposition to ${actor} gathers around ${target}`,
  ],
  military: [
    (actor, target) => `${actor} mobilises armed forces against ${target}`,
    (actor, target) => `Fighting spreads between ${actor} and ${target}`,
    (actor, target) => `${actor} and ${target} agree an uneasy truce`,
  ],
  economic: [
    (actor, target) => `${actor} restructures trade with ${target}`,
    (actor, target) => `Money and goods move from ${target} towards ${actor}`,
    (actor, target) => `${actor} and ${target} dispute taxes and tariffs`,
  ],
  scientific: [
    (actor, target) => `${actor} makes a technical advance that changes dealings with ${target}`,
    (actor, target) => `${target} takes up methods first used by ${actor}`,
    (actor, target) => `${actor} and ${target} compete to build on new knowledge`,
  ],
  social: [
    (actor, target) => `Social change around ${actor} alters relations with ${target}`,
    (actor, target) => `Unrest grows between ${actor} and ${target}`,
    (actor, target) => `${actor} introduces reforms that reach ${target}`,
  ],
  environmental: [
    (actor, target) => `Environmental strain changes how ${actor} deals with ${target}`,
    (actor, target) => `${actor} and ${target} compete for scarcer resources`,
    (actor, target) => `${actor} recovers ground lost to hard conditions, with help from ${target}`,
  ],
};

/** How aggressively the engine should push each forward step. */
export const MIN_AGGRESSIVENESS = 0;
export const MAX_AGGRESSIVENESS = 1;
const DEFAULT_AGGRESSIVENESS = 0.5;

export interface SimulationRequest {
  /** Graph whose history is being evolved forward. */
  graphId: string;
  /**
   * Point of divergence. When omitted the latest event in the graph is used as
   * the anchor, so the engine always starts from real history.
   */
  anchorEventId?: string;
  /** Number of discrete forward hops. Clamped to [1, 10]. */
  steps?: number;
  /**
   * A fixed span of each hop, in milliseconds. Give this or `step`, not both;
   * with neither, a hop is one year of the graph's calendar.
   */
  stepDurationMs?: number;
  /**
   * Each hop as so many of the graph's own months or years (a whole number,
   * at least 1), stepped in its calendar: a world's when it has world
   * calendars (whose months and years are not Earth's), else the Gregorian.
   */
  step?: CalendarStep;
  /** Dominant domain to evolve. When omitted the dominant inferred pressure wins. */
  domain?: SimulationDomain;
  /** 0..1 - biases causal weights and importance upward. Defaults to 0.5. */
  aggressiveness?: number;
  /** Optional free-text premise recorded on every generated event. */
  seedContext?: string;
}

/** One generated milestone together with the evidence that produced it. */
export interface SimulationStep {
  /** Zero-based index of the step within the run. */
  index: number;
  /** The persisted (or, in a dry run, planned) event. */
  event: Event;
  /** The pressure signal that drove this step. */
  pressure: InferredPressure;
  /** Link from the previous milestone, absent on the first step. */
  causalLink?: StoredCausalRelationship;
}

export interface SimulationResult {
  graphId: string;
  anchorEventId?: string;
  /** Domain actually used (explicit request, or the dominant inferred signal). */
  domain: SimulationDomain;
  steps: number;
  /** The span of the first hop, in milliseconds (a calendar step's hops can differ). */
  stepDurationMs: number;
  /** The calendar step each hop took, when the hops were stepped in the graph's calendar. */
  step?: CalendarStep;
  aggressiveness: number;
  dryRun: boolean;
  events: Event[];
  relationships: StoredCausalRelationship[];
  /** All inferred pressures observed while evolving the timeline. */
  pressures: InferredPressure[];
}

/** Repositories the engine reads and writes through. */
export interface SimulationRepositories {
  eventRepository: {
    findAll(): Promise<Event[]>;
    findById(id: string): Promise<Event | null>;
    /** Undoes a milestone whose version could not be recorded. */
    delete(id: string): Promise<boolean>;
    create(data: {
      description: string;
      actor: string;
      target: string;
      timestamp: Date;
      metadata?: Record<string, unknown>;
    }): Promise<Event>;
  };
  causalService: {
    createCausalLink(cause: Event, effect: Event, relationship: CausalRelationship): Promise<StoredCausalRelationship>;
    /** Undoes a link whose version could not be recorded. */
    deleteCausalLinkById(link: StoredCausalRelationship): Promise<void>;
  };
  temporalService: {
    preventTemporalParadox(cause: Event, effect: Event): boolean;
  };
}

export interface SimulationServiceDependencies {
  inferenceService: InferenceService;
  validationService: ValidationService;
  graphScopedRepositories(graphId: string): Promise<GraphScopedRepositories>;
  /** Refuses (`NotFoundError`) a graph that was deleted since the run began. */
  requireGraph?(graphId: string): Promise<void>;
  /**
   * Told of every event and link the engine persists, as the write routes tell
   * the version history. The container binds it to the versioning bridge, which
   * commits a version and announces the change on the live feed, so a person
   * with the graph open sees a simulation's milestones as they land. A failure
   * here undoes that write and stops the run with a {@link SimulationRecordError}
   * saying what was kept and what was undone.
   */
  recorder?: SimulationWriteRecorder;
  /** The graph's world calendars, if any: a hop of months or years is stepped in them, and dates are named in them. */
  graphCalendar?: (graphId: string) => Promise<WorldCalendarSet | null | undefined>;
}

/** What a persisted simulation step is reported through. */
export interface SimulationWriteRecorder {
  /** `undoneOnFailure`: the engine undoes a write it cannot version, so nothing is announced for it. */
  recordEvent(
    graphId: string,
    event: Event,
    operation: 'create',
    options?: { undoneOnFailure?: boolean }
  ): Promise<void>;
  recordRelationship(
    graphId: string,
    relationship: StoredCausalRelationship,
    operation: 'create',
    options?: { undoneOnFailure?: boolean }
  ): Promise<void>;
  /** Tells the live feed of a write that could be neither versioned nor undone. */
  announceNotVersioned?(graphId: string, operation: 'create', type: 'event' | 'relationship', id: string): void;
}

/**
 * Autonomous historical simulation engine.
 *
 * Given an anchor event, the engine walks the timeline forward in discrete
 * hops. Each hop reads the recent causal window, infers the pressures acting on
 * it, picks the dominant (or explicitly requested) domain, synthesises one
 * milestone event, and persists it together with a causal link to the previous
 * milestone. Every candidate passes the same event validation and temporal
 * paradox guards the write API uses, so a simulation cannot inject a record the
 * rest of the system would reject.
 *
 * The engine owns no storage of its own: repositories come from the container
 * through {@link SimulationServiceDependencies}, which is what keeps the
 * graph-scoped reads honest and makes the whole thing testable without a
 * database.
 */
export class SimulationService {
  private readonly inferenceService: InferenceService;
  private readonly validationService: ValidationService;
  private readonly graphScopedRepositories: SimulationServiceDependencies['graphScopedRepositories'];
  private readonly recorder?: SimulationWriteRecorder;
  private readonly graphCalendar?: SimulationServiceDependencies['graphCalendar'];
  private readonly requireGraph?: SimulationServiceDependencies['requireGraph'];

  constructor(dependencies: SimulationServiceDependencies) {
    this.recorder = dependencies.recorder;
    this.graphCalendar = dependencies.graphCalendar;
    this.requireGraph = dependencies.requireGraph;
    this.inferenceService = dependencies.inferenceService;
    this.validationService = dependencies.validationService;
    this.graphScopedRepositories = dependencies.graphScopedRepositories;
  }

  /**
   * Evolve `graphId` forward, optionally reporting each persisted step.
   *
   * `onStep` is awaited before the next hop begins, which is what lets an SSE
   * route flush a milestone to the client before the engine produces the next
   * one. It is not called at all during a dry run, because nothing is written.
   */
  async simulate(
    request: SimulationRequest,
    onStep?: (step: SimulationStep) => Promise<void> | void
  ): Promise<SimulationResult> {
    // Each step's writes are saved once, before the step is reported, not
    // after each entity (#56); the rest when the simulation ends.
    return deferLiveStoreSaves(() => this.execute(request, onStep, false));
  }

  /**
   * Plan the same forward evolution without writing anything.
   *
   * Kept as a separate entry point rather than a request flag so a production
   * simulate call can never silently skip persistence.
   */
  async preview(request: SimulationRequest): Promise<SimulationResult> {
    return this.execute(request, undefined, true);
  }

  private async execute(
    request: SimulationRequest,
    onStep: ((step: SimulationStep) => Promise<void> | void) | undefined,
    dryRun: boolean
  ): Promise<SimulationResult> {
    const graphId = this.requireGraphId(request);
    const { steps, stepDurationMs, step: calendarStep, aggressiveness, domain } = this.resolveOptions(request);
    // A hop of months or years is taken in the graph's own calendar, and every run names its dates in it.
    const datesReadAt = calendarMark(graphId);
    const calendar = (await this.graphCalendar?.(graphId)) ?? null;

    const scoped = await this.graphScopedRepositories(graphId);
    const repositories: SimulationRepositories = {
      eventRepository: scoped.eventRepository,
      causalService: scoped.causalService,
      temporalService: scoped.temporalService,
    };

    const anchor = await this.resolveAnchor(request.anchorEventId, repositories);
    // Every hop's moment, before anything is written: a run whose last hop
    // would pass the end of the timeline is refused whole, not after its first
    // milestones. Hop n is n steps from the anchor (not one step from hop n-1),
    // so a day cut to a short month is not carried on: Jan 31, Feb 29, Mar 31.
    // A fixed span is added on the axis (AxisTime, a bigint), so a hop in deep
    // time, where a double holds no whole milliseconds, lands exactly.
    const anchorAt = axisOf(anchor.timestamp);
    const span = stepDurationMs === undefined ? 0n : BigInt(Math.round(stepDurationMs));
    const hopTimes = Array.from({ length: steps }, (_, index) => {
      const fixed = anchorAt === null ? null : anchorAt + span * BigInt(index + 1);
      const at = calendarStep
        ? addCalendarStep(anchor.timestamp, calendar, {
            unit: calendarStep.unit,
            count: calendarStep.count * (index + 1),
          })
        : ((fixed !== null && inAxisRange(fixed) ? instantOfAxisTime(fixed) : null) ?? new Date(NaN));
      if (isNaN(at.getTime())) {
        throw new ValidationError(
          `A simulation of ${steps} steps would pass the end of the timeline at step ${index + 1}`,
          calendarStep ? 'step' : 'stepDurationMs',
          calendarStep ?? stepDurationMs
        );
      }
      return at;
    });
    const history = await repositories.eventRepository.findAll();
    const kept: SimulationEntityIds = { events: [], relationships: [] };

    const generatedEvents: Event[] = [];
    const relationships: StoredCausalRelationship[] = [];
    const observedPressures: InferredPressure[] = [];
    const stepResults: SimulationStep[] = [];

    let cursorEvent = anchor;
    let cursorTime: Date = anchor.timestamp;
    let previousEvent: Event | null = null;

    for (let index = 0; index < steps; index += 1) {
      const window = this.recentWindow(history, generatedEvents, cursorTime);
      const pressures = this.inferenceService.analyzeEventClusters(window, calendar ?? undefined);
      observedPressures.push(...pressures);

      const stepDomain = domain ?? this.dominantDomain(pressures);
      const pressure = this.selectPressure(pressures, stepDomain);
      const precursor: Event = previousEvent ?? cursorEvent;
      const event = this.buildCandidateEvent({
        domain: stepDomain,
        pressure,
        timestamp: hopTimes[index]!,
        window,
        anchor,
        aggressiveness,
        seedContext: request.seedContext,
        step: index,
      });

      const validation = this.validationService.validateCreateEvent({
        description: event.description,
        actor: event.actor,
        target: event.target,
        timestamp: event.timestamp,
        metadata: event.metadata,
      });
      if (!validation.isValid) {
        throw new ValidationError(`Simulated event failed validation: ${validation.errors.join(', ')}`, 'simulation', {
          ...request,
          step: index,
        });
      }

      // A generated milestone is always later than its precursor, so this is a
      // real guard rather than a formality: it rejects a request that manages to
      // place the anchor in the future beyond the step span.
      repositories.temporalService.preventTemporalParadox(precursor, event);

      const step: SimulationStep = { index, event, pressure };

      if (!dryRun) {
        // The milestone, its link and their versions in one turn on the graph.
        await withGraphWrite(
          graphId,
          async () => {
            await this.requireGraph?.(graphId);
            // Another write may have changed or deleted the event this one
            // follows while the run waited its turn: it is read again, and judged
            // as it is now.
            const from = await repositories.eventRepository.findById(precursor.id);
            if (!from) {
              throw new NotFoundError(
                `The simulation stopped at step ${index + 1}: the event it was to follow has been deleted`,
                'Event',
                precursor.id
              );
            }
            repositories.temporalService.preventTemporalParadox(from, event);
            const persisted = await repositories.eventRepository.create({
              description: event.description,
              actor: event.actor,
              target: event.target,
              timestamp: event.timestamp,
              metadata: event.metadata,
            });
            await this.record(
              graphId,
              index,
              kept,
              'event',
              persisted.id,
              persisted.id,
              () => this.recorder?.recordEvent(graphId, persisted, 'create', { undoneOnFailure: true }),
              async () => void (await repositories.eventRepository.delete(persisted.id))
            );
            kept.events.push(persisted.id);

            const relationship = this.buildRelationship(stepDomain, pressure, aggressiveness);
            const link = await repositories.causalService.createCausalLink(from, persisted, relationship);
            try {
              await this.record(
                graphId,
                index,
                kept,
                'relationship',
                link.id,
                persisted.id,
                () => this.recorder?.recordRelationship(graphId, link, 'create', { undoneOnFailure: true }),
                () => repositories.causalService.deleteCausalLinkById(link)
              );
            } catch (error) {
              // The milestone stays, versioned (the error's `kept` names it): a
              // stream client is sent it, without its link, before the error --
              // once it is on disk, as every step is. A failure to report it is
              // logged; the error the caller gets is still why the run stopped.
              if (onStep) {
                try {
                  await flushDeferredLiveStoreSaves();
                  await onStep({ index, event: persisted, pressure });
                } catch (reportError) {
                  simulationLogger.error('The milestone a failed link left could not be reported', reportError, {
                    graphId,
                    step: index + 1,
                    milestoneId: persisted.id,
                  });
                }
              }
              throw error;
            }
            kept.relationships.push(link.id);

            step.event = persisted;
            step.causalLink = link;
            relationships.push(link);
            generatedEvents.push(persisted);
            previousEvent = persisted;
            cursorEvent = persisted;
          },
          { datesReadAt }
        );
      } else {
        generatedEvents.push(event);
        previousEvent = event;
        cursorEvent = event;
      }

      cursorTime = event.timestamp;
      stepResults.push(step);
      if (!dryRun && onStep) {
        // A step is reported only once it is on disk.
        await flushDeferredLiveStoreSaves();
        await onStep(step);
      }
    }

    return {
      graphId,
      anchorEventId: anchor.id,
      domain: domain ?? this.dominantDomain(observedPressures),
      steps,
      stepDurationMs: stepDurationMs ?? msApart(anchor.timestamp, hopTimes[0]!),
      ...(calendarStep ? { step: calendarStep } : {}),
      aggressiveness,
      dryRun,
      events: stepResults.map((step) => step.event),
      relationships,
      pressures: observedPressures,
    };
  }

  /**
   * Version a persisted write. A failure stops the run: swallowed, it left a
   * milestone in the graph that no version holds (a rollback, branch or merge
   * then lost it) while the run reported success. The write is undone, as the
   * write routes undo one they cannot version, so the live graph and its
   * versions agree; what the run wrote before it stays, versioned. A link that
   * fails leaves its milestone, versioned, without the link to its precursor.
   */
  private async record(
    graphId: string,
    index: number,
    kept: SimulationEntityIds,
    type: 'event' | 'relationship',
    id: string,
    milestoneId: string,
    report: () => Promise<void> | undefined,
    undo: () => Promise<void>
  ): Promise<void> {
    try {
      await report();
    } catch (error) {
      const undone: SimulationEntityIds = { events: [], relationships: [] };
      const notVersioned: SimulationEntityIds = { events: [], relationships: [] };
      const ids = type === 'event' ? 'events' : 'relationships';
      try {
        await undo();
        undone[ids].push(id);
      } catch {
        notVersioned[ids].push(id);
        this.recorder?.announceNotVersioned?.(graphId, 'create', type, id);
      }
      // The store's own words (paths, a database's messages) go to the log,
      // not to the caller: the message names the step, `details` the ids.
      simulationLogger.error('A simulation write could not be recorded as a version', error, {
        graphId,
        step: index + 1,
        type,
        id,
        milestoneId,
      });
      const what = type === 'event' ? 'its milestone' : 'the link to its milestone';
      const fate =
        undone[ids].length > 0 ? 'it was undone' : 'it could not be undone, so the live graph holds it unversioned';
      throw new SimulationRecordError(
        `Simulation step ${index + 1}: ${what} could not be recorded as a version; ${fate}, and the run stopped there`,
        index + 1,
        { events: [...kept.events], relationships: [...kept.relationships] },
        undone,
        notVersioned,
        error instanceof Error ? error : undefined
      );
    }
  }

  private requireGraphId(request: SimulationRequest): string {
    const graphId = request.graphId?.trim();
    if (!graphId) {
      throw new ValidationError('graphId is required', 'graphId', request.graphId);
    }
    return graphId;
  }

  private resolveOptions(request: SimulationRequest): {
    steps: number;
    stepDurationMs?: number;
    step?: CalendarStep;
    aggressiveness: number;
    domain?: SimulationDomain;
  } {
    // Refused, not floored or clamped: a run of other than the steps asked
    // for would look like success.
    const steps = request.steps ?? 3;
    if (!Number.isInteger(steps) || steps < MIN_SIMULATION_STEPS || steps > MAX_SIMULATION_STEPS) {
      throw new ValidationError(
        `steps must be a whole number from ${MIN_SIMULATION_STEPS} to ${MAX_SIMULATION_STEPS}`,
        'steps',
        request.steps
      );
    }

    if (request.stepDurationMs !== undefined && request.step !== undefined) {
      throw new ValidationError(
        'Give stepDurationMs or a calendar step, not both',
        'stepDurationMs',
        request.stepDurationMs
      );
    }
    const stepDurationMs = request.stepDurationMs;
    if (stepDurationMs !== undefined && (!Number.isFinite(stepDurationMs) || stepDurationMs <= 0)) {
      throw new ValidationError('stepDurationMs must be a positive number', 'stepDurationMs', request.stepDurationMs);
    }
    // Neither: a year of the graph's own calendar.
    const step = stepDurationMs === undefined ? (request.step ?? DEFAULT_SIMULATION_STEP) : undefined;
    if (
      step &&
      ((step.unit !== 'month' && step.unit !== 'year') || !Number.isSafeInteger(step.count) || step.count < 1)
    ) {
      throw new ValidationError(
        `A simulation step is a whole number of months or years, at least 1 (${step.unit === 'month' ? 'months' : 'years'}: ${String(step.count)})`,
        'step',
        step
      );
    }

    const rawAggressiveness = request.aggressiveness ?? DEFAULT_AGGRESSIVENESS;
    if (
      !Number.isFinite(rawAggressiveness) ||
      rawAggressiveness < MIN_AGGRESSIVENESS ||
      rawAggressiveness > MAX_AGGRESSIVENESS
    ) {
      throw new ValidationError(
        `aggressiveness must be between ${MIN_AGGRESSIVENESS} and ${MAX_AGGRESSIVENESS}`,
        'aggressiveness',
        request.aggressiveness
      );
    }

    if (request.domain !== undefined && !isSimulationDomain(request.domain)) {
      throw new ValidationError(`domain must be one of: ${SIMULATION_DOMAINS.join(', ')}`, 'domain', request.domain);
    }

    return {
      steps,
      stepDurationMs,
      step,
      aggressiveness: rawAggressiveness,
      domain: request.domain,
    };
  }

  private async resolveAnchor(anchorEventId: string | undefined, repositories: SimulationRepositories): Promise<Event> {
    if (anchorEventId) {
      const anchor = await repositories.eventRepository.findById(anchorEventId);
      if (!anchor) {
        throw new NotFoundError('Anchor event not found', 'Event', anchorEventId);
      }
      return anchor;
    }

    const events = await repositories.eventRepository.findAll();
    if (events.length === 0) {
      throw new ValidationError('Cannot simulate forward evolution on a graph with no events', 'graphId', undefined, [
        'graphId',
      ]);
    }

    return events.reduce((latest, candidate) =>
      compareInstants(candidate.timestamp, latest.timestamp) > 0 ? candidate : latest
    );
  }

  /**
   * The window of events the inference pass should read for this hop: real
   * history up to the cursor plus everything generated so far in this run.
   */
  private recentWindow(history: Event[], generated: Event[], cursorTime: Date): Event[] {
    const combined = [...history, ...generated];
    const upToCursor = combined.filter((event) => compareInstants(event.timestamp, cursorTime) <= 0);
    return upToCursor.length > 0 ? upToCursor : combined;
  }

  /** Pick the pressure type with the strongest confidence for the next hop. */
  private dominantDomain(pressures: InferredPressure[]): SimulationDomain {
    if (pressures.length === 0) {
      return 'political';
    }

    const strongest = pressures.reduce((best, candidate) =>
      candidate.confidence_score > best.confidence_score ? candidate : best
    );

    return this.domainForPressure(strongest.pressure_type);
  }

  /** The reverse of `DOMAIN_PRESSURE`, preferring the first matching domain. */
  private domainForPressure(pressureType: PressureType): SimulationDomain {
    const match = SIMULATION_DOMAINS.find((domain) => DOMAIN_PRESSURE[domain] === pressureType);
    return match ?? 'political';
  }

  /**
   * Choose the pressure record that best explains the requested domain, falling
   * back to a synthetic record when inference found nothing for it so a step is
   * always attributable to a named force.
   */
  private selectPressure(pressures: InferredPressure[], domain: SimulationDomain): InferredPressure {
    const wanted = DOMAIN_PRESSURE[domain];
    const matching = pressures.filter((pressure) => pressure.pressure_type === wanted);
    if (matching.length > 0) {
      return matching.reduce((best, candidate) =>
        candidate.confidence_score > best.confidence_score ? candidate : best
      );
    }

    if (pressures.length > 0) {
      return pressures.reduce((best, candidate) =>
        candidate.confidence_score > best.confidence_score ? candidate : best
      );
    }

    return new InferredPressure({
      description: `Latent ${wanted} pressure accumulated without overt evidence`,
      confidence_score: 0.3,
      pressure_type: wanted,
      evidence: ['No clustered events supplied direct evidence for this hop'],
    });
  }

  /**
   * Build the milestone event for one hop.
   *
   * The actor/target pair is deliberately drawn from the busiest participants in
   * the recent window (falling back to the anchor event when the window is
   * empty), so generated events continue the story that is already on the graph
   * instead of inventing unrelated cast members.
   */
  private buildCandidateEvent(input: {
    domain: SimulationDomain;
    pressure: InferredPressure;
    timestamp: Date;
    window: Event[];
    anchor: Event;
    aggressiveness: number;
    seedContext?: string;
    step: number;
  }): Event {
    const actor = this.mostFrequent(input.window.map((e) => e.actor)) ?? input.anchor.actor;
    // Never the actor again: the busiest other party, or nobody named.
    const target =
      this.mostFrequent(input.window.map((e) => e.target).filter((name) => name !== actor)) ??
      [input.anchor.target, input.anchor.actor].find((name) => name !== actor) ??
      'others';
    const templates = DOMAIN_TEMPLATES[input.domain];

    const description = templates[input.step % templates.length]!(actor, target);
    const importance = this.round(Math.min(1, 0.5 + input.aggressiveness * 0.5));

    return new Event({
      description,
      actor,
      target,
      timestamp: input.timestamp,
      metadata: {
        simulated: true,
        generationSource: 'template',
        pressureNote: input.pressure.description,
        domain: input.domain,
        pressureType: input.pressure.pressure_type,
        pressureConfidence: input.pressure.confidence_score,
        ...(input.seedContext ? { seedContext: input.seedContext } : {}),
        importance,
      },
    });
  }

  private buildRelationship(
    domain: SimulationDomain,
    pressure: InferredPressure,
    aggressiveness: number
  ): CausalRelationship {
    const weight = this.round(Math.min(1, 0.5 + aggressiveness * 0.4 + pressure.confidence_score * 0.1));

    return {
      weight,
      // A pressure's description comes from the graph's events: cut to the evidence limit (#86).
      evidence: fitText(`Forward simulation: ${domain} trajectory driven by ${pressure.description}`, 'evidence'),
      confidence: this.round(Math.min(1, pressure.confidence_score)),
      relationship_type:
        pressure.confidence_score >= 0.6 ? 'direct' : pressure.confidence_score >= 0.35 ? 'contributory' : 'indirect',
    };
  }

  private mostFrequent(values: string[]): string | undefined {
    if (values.length === 0) {
      return undefined;
    }

    const counts = new Map<string, number>();
    for (const value of values) {
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }

    let winner = values[0];
    let winnerCount = 0;
    for (const [value, count] of counts) {
      if (count > winnerCount) {
        winner = value;
        winnerCount = count;
      }
    }
    return winner;
  }

  private round(value: number): number {
    return Math.round(value * 1000) / 1000;
  }
}
