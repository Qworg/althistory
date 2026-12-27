/**
 * Multi-Pass Timeline Generator Service.
 * Implements 5-pass generation for alternate history timelines:
 * Pass 1: Strategic Premise & Point of Divergence analysis
 * Pass 2: Chronological micro-event generation with strict ISO-8601 timestamps
 * Pass 3: Hierarchical narrative arc clustering based on depth
 * Pass 4: Causal ripple synthesis linking divergence causes to downstream effects
 * Pass 5: Integrity verification pass ensuring temporal constraints and DAG acyclicity
 */

import { arcSpan, distanceOutside } from '@/services/entityRules';
import { calendarMark, calendarsSettled, graphWriteWaits, withGraphWrite } from '@/utils/graphWriteLock';
import { Container } from '@/container';
import { LLMClient, describeLLMError } from '@/services/llm/LLMClient';
import { Event } from '@/models/Event';
import { Arc } from '@/models/Arc';
import { newGraphId } from '@/models/Graph';
import { detachedUntil } from '@/utils/requestBudget';
import { withGraphRead } from '@/utils/graphReaders';
import { discardCopy } from '@/services/graphCopyJobs';
import { CausalRelationship } from '@/models/relationships';
import {
  GenerateTimelineOptions,
  GenerateBranchOptions,
  GenerateExpandOptions,
  GenerationResultDto,
  EventDto,
  ArcDto,
  CausalRelationshipDto,
  ValidationReportDto,
  ValidationIssueDto,
} from '../types';
import { clusterEventsIntoArcs } from './arcClustering';
import { ExtractedArc, ExtractedEvent } from '@/services/ingestion/types';
import { findDates, firstBareYear } from '@/services/ingestion/text-patterns';
import { isTemporalInversion } from '@/utils/causalOrder';
import {
  type WorldCalendarSet,
  calendarIn,
  calendarSetFromInput,
  calendarSetInstructions,
  dateAt,
  datePrecisionMetadata,
  formatInWorld,
  formatBoundAt,
  formatWorldYearOf,
  unreadDateReason,
  isCalendarSet,
  parseIsoInstant,
  positionOf,
  readWorldTimestamp,
  storedCalendarSet,
  toInstant,
  toAxisTime,
  compareInstants,
  addInstantMs,
  calendarsAgree,
  type AxisTime,
  MAX_AXIS_MS,
  MIN_AXIS_MS,
  floorDivMod,
  instantOfAxisTime,
  isoOfAxisTime,
} from '@althistory/calendar';
import { formatHistoricalDate } from '@/utils/historicalDate';
import { ValidationErrorCLI } from '../utils/exitCodes';
import { CalendarChangedError, NotFoundError } from '@/utils/errors';
import { COUNTERFACTUAL_PROMPT_LIMIT, fitText } from '@/utils/inputLimits';
import { GenerationRun, type GenerationHooks } from './GenerationHooks';

/**
 * The year a generated era's name carries: the world's own year in a world, and
 * otherwise the year as a person types it -- ASCII digits of any size, "BCE"
 * before 1 CE ("44 BCE"), nothing after -- never the first four characters of
 * the stored text.
 */
export function eraYearLabel(timestamp: string, calendar?: WorldCalendarSet): string {
  if (!calendar) return formatBoundAt(toInstant(timestamp), 'year');
  const primary = calendarIn(calendar);
  return formatWorldYearOf(primary.definition, dateAt(primary, toAxisTime(toInstant(timestamp)) ?? 0n).year);
}

export interface TimelineGeneratorConfig {
  readonly llmClient?: LLMClient | null;
}

interface IntermediateEvent {
  description: string;
  timestamp: string;
  actor: string;
  target: string;
  importance: number;
  /** A month or a year the model gave, rather than a day (Req 16). */
  datePrecision?: 'day' | 'month' | 'year';
  /** The world calendar that month or year was given in. */
  dateCalendar?: string;
}

/** The metadata an event's date records: a month's or a year's precision, and its calendar. */
function dateMetadataOf(event: IntermediateEvent): Record<string, unknown> {
  return datePrecisionMetadata({ precision: event.datePrecision ?? 'day', calendar: event.dateCalendar });
}

/** The length of a day on the plan's timeline: the world's, or 24 hours. */
function dayMsOf(calendar: WorldCalendarSet | undefined): number {
  return calendar ? calendarIn(calendar).dayMs : MS_PER_DAY;
}

interface IntermediateCausalLink {
  causeIndex: number;
  effectIndex: number;
  weight: number;
  type: 'direct' | 'indirect' | 'contributory';
  reasoning: string;
}

/** An arc together with its place in the hierarchy. */
interface StructuredArc {
  tempId: string;
  name: string;
  description: string;
  start_time: string;
  end_time: string;
  level: number;
  parentArcId?: string;
}

/**
 * What a `generate timeline` request comes to once it is checked: an alternate
 * history turning away from real history, or the chronicle of an invented world.
 */
interface GenerationPlan {
  kind: 'counterfactual' | 'world';
  /** The premise, or the invented world. */
  subject: string;
  /** Where real history turns; empty for an invented world. */
  divergencePoint: string;
  /** The world's calendars; only an invented world has them. */
  calendar?: WorldCalendarSet;
  /** Where the timeline starts and ends, exactly (docs/specs/deep-time.md, Req 3). */
  start: AxisTime;
  end: AxisTime;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MS_PER_YEAR = 365.25 * MS_PER_DAY;

/** How long an invented world's chronicle runs when no end date is given. */
const WORLD_DEFAULT_SPAN_YEARS = 300;

/**
 * An ISO-8601 instant as an exact axis time, null when absent or not ISO 8601.
 * Arc bounds and what is compared with them are read this way: a double moves
 * an odd millisecond of a deep moment into the next year. What reaches the
 * generator is text a person (--start-date, --window) or a model writes, so it
 * is read strictly (`parseIsoInstant`): a date-time without a zone is UTC, like
 * every historical date here (`Date.parse` would read it in the host's zone),
 * and prose is refused rather than guessed at.
 */
function parseAxis(value: string | undefined): AxisTime | null {
  return value ? (parseIsoInstant(value.trim())?.time ?? null) : null;
}

/** An arc that ends where it starts (or before) is given a day, exactly, and never past the axis's bound. */
function widenedEndAxis(start: AxisTime, end: AxisTime): AxisTime {
  if (start < end) return end;
  const widened = start + BigInt(MS_PER_DAY);
  return widened > MAX_AXIS_MS ? MAX_AXIS_MS : widened;
}

/** A year of the plan's timeline in milliseconds: the world's average year, or a Gregorian one. */
function yearMsOf(calendar: WorldCalendarSet | undefined): number {
  if (!calendar) return MS_PER_YEAR;
  const compiled = calendarIn(calendar);
  return (compiled.cycleDays / compiled.cycleYears) * compiled.dayMs;
}

/** A year either side of a moment, exactly, and never past the axis's bound. */
function spanAround(at: AxisTime, calendar: WorldCalendarSet | undefined): { start: AxisTime; end: AxisTime } {
  const year = BigInt(Math.round(yearMsOf(calendar)));
  const start = at - year;
  const end = at + year;
  return { start: start < MIN_AXIS_MS ? MIN_AXIS_MS : start, end: end > MAX_AXIS_MS ? MAX_AXIS_MS : end };
}

/**
 * The generator plans in exact axis times: past about 285,000 years a double
 * has no whole seconds, so a start, a step or a day computed in one lands
 * beside the moment it means. Only a spacing (a step between events, a gap
 * between arcs) is a number, and it is added to an exact time.
 */

/** `time` plus `ms` milliseconds, exactly, and never past the axis's bound. */
function addClamped(time: AxisTime, ms: number): AxisTime {
  const sum = time + BigInt(Math.trunc(ms));
  return sum > MAX_AXIS_MS ? MAX_AXIS_MS : sum < MIN_AXIS_MS ? MIN_AXIS_MS : sum;
}

/** The ISO text of an axis time. */
const isoOf = (time: AxisTime): string => isoOfAxisTime(time);

/** The Date (an AxisDate beyond a Date's range) of an axis time. */
const instantOf = (time: AxisTime): Date => instantOfAxisTime(time) ?? new Date(NaN);

/** Exactly, for sorting: a time that is not ISO 8601 sorts last. */
function compareAxisText(a: string | undefined, b: string | undefined): number {
  const x = parseAxis(a);
  const y = parseAxis(b);
  if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
  return x < y ? -1 : x > y ? 1 : 0;
}

/** The stored year an invented world's year 1 falls on when nothing says otherwise. */
const WORLD_DEFAULT_EPOCH_YEAR = 1000;

/** The ages a template chronicle of an invented world moves through. */
const WORLD_MILESTONES = [
  'The founding age, when the first peoples of the world settle the land',
  'Rival powers rise and contest the land',
  'A pact or law sets the order of the age',
  'War, schism or catastrophe breaks the old order',
  'A new faith, craft or discovery changes daily life',
  'Old enemies become allies against a new threat',
  'An age of trade and learning',
  'Decline, and the seeds of the next age',
];

/** How each style words a milestone of an invented world's template chronicle. */
const WORLD_STYLE_RENDERERS: Record<NarrativeStyle, (milestone: string, world: string) => string> = {
  academic: (milestone, world) => `${milestone}, as recorded in the chronicle of ${world}.`,
  narrative: (milestone, world) => `In the chronicle of ${world}, ${lowerFirst(milestone)}.`,
  concise: (milestone) => `${milestone}.`,
};

/**
 * Who wrote a generated timeline: a model, or the template used when there is
 * no model key or the model's answer could not be used. A template is a
 * skeleton to rewrite, and the result says so, so an agent does not present it
 * as a history.
 */
type GenerationSource = 'model' | 'template';

/**
 * When an alternate history starts: the date the point of divergence names
 * (a whole date, or a year such as "476" or "44 BC"), else the premise's.
 */
function divergenceTime(divergencePoint: string, premise: string): AxisTime | null {
  const whole = divergencePoint.trim();
  const read = readWorldTimestamp(null, /^\d{1,3}$/.test(whole) ? whole.padStart(4, '0') : whole, 'start');
  if (read) return read.time;
  // A year read with an assumed era is a guess ("wins by 537"): never a start date.
  for (const text of [divergencePoint, premise]) {
    const date = findDates(text).dates.find((found) => !found.eraAssumed);
    if (date) return parseAxis(date.iso);
    const year = firstBareYear(text);
    if (year) return parseAxis(`${year}-01-01T00:00:00Z`);
  }
  return null;
}

/** The narrative styles the generator can write in. */
type NarrativeStyle = 'academic' | 'narrative' | 'concise';

/** How each style words a milestone of the generated timeline. */
const STYLE_RENDERERS: Record<NarrativeStyle, (milestone: string, premise: string) => string> = {
  academic: (milestone, premise) => `${milestone}, a direct consequence of ${premise}.`,
  narrative: (milestone, premise) => `In the wake of ${premise}, ${lowerFirst(milestone)}.`,
  concise: (milestone) => `${milestone}.`,
};

/** What each style asks of the language model. */
const STYLE_GUIDANCE: Record<NarrativeStyle, string> = {
  academic: 'formal, analytical, precise in its claims',
  narrative: 'narrated in the voice of a historian telling the story',
  concise: 'terse, one sentence per event',
};

/** Text cut to at most `max` characters at a word boundary, with an ellipsis when cut. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, '')}…`;
}

function lowerFirst(text: string): string {
  return text.length === 0 ? text : text.charAt(0).toLowerCase() + text.slice(1);
}

/**
 * Read a `start/end` time window.
 *
 * The window is two dates separated by a slash (`1871-03/1871-09`,
 * `2020-01-01T00:00:00Z/2020-12-31T00:00:00Z`, or in a world graph
 * `Thaw 312 AR/Gale 312 AR`), each read by the rule every door applies, with
 * the graph's calendars: its end, without a time, is the last moment it names.
 * A window that cannot be read is a mistake the caller has to hear about, so
 * it raises rather than falling back to the graph's own span.
 */
export function parseTimeWindow(value: string, calendar?: WorldCalendarSet): { start: number; end: number } {
  const { start, end } = parseTimeWindowExact(value, calendar);
  return { start: Number(start), end: Number(end) };
}

/** The `calendarMark` of a graph just made: its calendars have not been changed. */
const NEW_GRAPH = 0;

/** The arc a generated event is recorded in: the one made to hold it, when its date is within that arc. */
function inArc(arc: Arc, timestamp: string): { arcId?: string } {
  return distanceOutside(toInstant(timestamp), arcSpan(arc)) === 0n ? { arcId: arc.id } : {};
}

/**
 * {@link parseTimeWindow} with exact axis times: past about 287,000 CE a double
 * has no whole milliseconds, and a window's end (the last millisecond of a
 * year, month or day) would round up into the next one.
 */
export function parseTimeWindowExact(value: string, calendar?: WorldCalendarSet): { start: AxisTime; end: AxisTime } {
  // Every place the window could split ("..", or "/" — which a world's dates
  // may contain, as "4/Thaw/312 AR" does): the one split whose halves both
  // read as dates is the window.
  const splits: Array<[string, string]> = [];
  for (const separator of ['..', '/']) {
    for (let at = value.indexOf(separator); at >= 0; at = value.indexOf(separator, at + 1)) {
      splits.push([value.slice(0, at).trim(), value.slice(at + separator.length).trim()]);
    }
  }
  if (splits.length === 0) {
    throw new Error(
      `Invalid time window "${value}": expected two dates separated by a slash, for example ` +
        '"1871-03/1871-09" or "2020-01-01T00:00:00Z/2020-12-31T00:00:00Z"'
    );
  }
  const readable = splits
    .map(([rawStart, rawEnd]) => ({
      rawStart,
      rawEnd,
      start: readWorldTimestamp(calendar, rawStart, 'start'),
      end: readWorldTimestamp(calendar, rawEnd, 'end'),
    }))
    .filter((split) => split.start && split.end);
  if (readable.length > 1) {
    throw new Error(
      `Invalid time window "${value}": it can be read as more than one pair of dates; separate them with ".."`
    );
  }
  if (readable.length === 0) {
    // Say what is wrong with the most likely reading: the split nearest the middle.
    const [rawStart, rawEnd] = splits.reduce((best, split) =>
      Math.abs(split[0].length - split[1].length) < Math.abs(best[0].length - best[1].length) ? split : best
    );
    const bad = readWorldTimestamp(calendar, rawStart, 'start') ? rawEnd : rawStart;
    throw new Error(`Invalid time window "${value}": ${unreadDateReason(calendar, bad)}`);
  }
  const start = readable[0]!.start!.time;
  const end = readable[0]!.end!.time;

  if (start >= end) {
    throw new Error(`Invalid time window "${value}": the start must be before the end`);
  }

  return { start, end };
}

/** How long the making of a branch runs before it lets other requests in. */
const YIELD_EVERY_MS = 20;

export class TimelineGenerator {
  private readonly llmClient: LLMClient | null;

  constructor(config: TimelineGeneratorConfig = {}) {
    this.llmClient = config.llmClient ?? null;
  }

  /**
   * Generates a complete alternate history timeline from a counterfactual premise.
   */
  async generateTimeline(
    options: GenerateTimelineOptions,
    container: Container,
    hooks: GenerationHooks = {}
  ): Promise<GenerationResultDto> {
    const run = new GenerationRun(hooks);
    run.report('planning', 'Checking the request');
    // Pass 1: Determine Macro Bounds & Epoch Span
    return this.generateFromPlan(options, this.resolvePlan(options), container, run);
  }

  /**
   * Check a `generate timeline` request without running it: throws the
   * `ValidationErrorCLI` the run would, naming what is wrong. The app uses it to
   * refuse a bad request before it starts a job.
   */
  checkTimelineRequest(options: GenerateTimelineOptions): void {
    this.resolvePlan(options);
  }

  /** Passes 2 to 5, and the write, for a checked request. */
  private async generateFromPlan(
    options: GenerateTimelineOptions,
    plan: GenerationPlan,
    container: Container,
    run: GenerationRun
  ): Promise<GenerationResultDto> {
    const eventCount = Math.max(3, Math.min(options.eventCount || 8, 30));
    const stepMs = Math.max(30 * MS_PER_DAY, Math.floor(Number(plan.end - plan.start) / eventCount));
    const targetGraphName =
      options.graphName ||
      (plan.kind === 'world' ? `World: ${clip(plan.subject, 40)}` : `What If: ${plan.subject.slice(0, 40)}`);

    // Pass 2: Generate Chronological Micro-Events
    run.report('drafting', 'Drafting the events');
    const {
      events: intermediateEvents,
      source,
      modelError,
    } = await this.generateEventsPass(options, plan, eventCount, plan.start, stepMs);
    run.target(undefined, source);
    run.checkpoint();

    // Pass 3: Narrative Arc Structuring
    const extractedEvents: ExtractedEvent[] = intermediateEvents.map((e, idx) => ({
      tempId: `gen-evt-${idx}`,
      description: e.description,
      actor: e.actor,
      target: e.target,
      timestamp: e.timestamp,
      confidence: 0.9,
      source: { type: 'llm', extractedAt: new Date().toISOString() },
      selected: true,
      edited: false,
    }));

    const clusteredArcs = clusterEventsIntoArcs(
      extractedEvents,
      { type: 'llm', extractedAt: new Date().toISOString() },
      { calendar: plan.calendar }
    );

    // The requested depth decides how many levels of arcs the timeline has.
    const structuredArcs = this.buildArcHierarchy(clusteredArcs, options.depth ?? 1, plan.calendar);

    // Pass 4: Causal Ripple Synthesis
    const causalLinks = this.generateCausalRipplesPass(intermediateEvents);

    // Pass 5: Integrity Verification
    const validation = this.verifyIntegrityPass(intermediateEvents, structuredArcs, causalLinks);

    // Persist or Dry-Run
    if (options.dryRun) {
      const dryGraphId = `dry-${Date.now()}`;
      const dryArcIdByTempId = new Map<string, string>(
        structuredArcs.map((arc, index) => [arc.tempId, `arc-dry-${index}`])
      );
      // The preview places each event as the write would: in the innermost
      // arc that holds it (an arc that ends where it starts is widened to a
      // day, as there).
      const dryArcEndOf = (startText: string, endText: string): string => {
        const start = parseAxis(startText);
        const end = parseAxis(endText);
        return start === null || end === null ? endText : isoOfAxisTime(widenedEndAxis(start, end));
      };
      const dryArcIdOf = (timestamp: string): string | undefined => {
        const time = parseAxis(timestamp);
        const holding = structuredArcs
          .filter((arc) => {
            const start = parseAxis(arc.start_time);
            const end = parseAxis(arc.end_time);
            if (time === null || start === null || end === null) return false;
            return start <= time && time <= widenedEndAxis(start, end);
          })
          .sort((a, b) => b.level - a.level);
        return holding[0] ? dryArcIdByTempId.get(holding[0].tempId) : undefined;
      };
      const eventDtos: EventDto[] = intermediateEvents.map((e, idx) => {
        const arcId = dryArcIdOf(e.timestamp);
        return {
          id: `evt-dry-${idx}`,
          graphId: dryGraphId,
          description: e.description,
          timestamp: e.timestamp,
          actor: e.actor,
          target: e.target,
          importance: e.importance,
          metadata: {
            ...dateMetadataOf(e),
            importance: e.importance,
            generationSource: source,
            ...(arcId ? { arcId } : {}),
          },
        };
      });
      const arcDtos: ArcDto[] = structuredArcs.map((a, idx) => ({
        id: `arc-dry-${idx}`,
        graphId: dryGraphId,
        name: a.name,
        description: a.description,
        startTime: a.start_time,
        endTime: dryArcEndOf(a.start_time, a.end_time),
        level: a.level,
        parentArcId: a.parentArcId ? dryArcIdByTempId.get(a.parentArcId) : undefined,
      }));

      const relDtos: CausalRelationshipDto[] = causalLinks.map((l, idx) => ({
        id: `rel-dry-${idx}`,
        graphId: dryGraphId,
        causeId: `evt-dry-${l.causeIndex}`,
        effectId: `evt-dry-${l.effectIndex}`,
        weight: l.weight,
        type: l.type,
        // As the real run writes it, so the preview shows what would be stored.
        reasoning: fitText(l.reasoning, 'evidence'),
        confidence: 0.9,
      }));

      return {
        graphId: dryGraphId,
        graphName: targetGraphName,
        premise: plan.subject,
        divergencePoint: plan.divergencePoint,
        ...this.worldFields(plan),
        source,
        ...(modelError ? { modelError } : {}),
        eventCount: eventDtos.length,
        arcCount: arcDtos.length,
        relationshipCount: relDtos.length,
        events: eventDtos,
        arcs: arcDtos,
        relationships: relDtos,
        validation,
      };
    }

    // Persist to Container
    run.plan({ events: intermediateEvents.length, arcs: structuredArcs.length, relationships: causalLinks.length });
    run.checkpoint();
    const graph = await container.graphService.createGraph({
      name: targetGraphName,
      description:
        plan.kind === 'world' ? `Invented world: ${plan.subject}` : `Generated counterfactual: ${plan.subject}`,
      calendar: plan.calendar,
    });
    const graphId = graph.id;
    run.target(graphId, source);
    run.report('graph', `Created the graph "${targetGraphName}"`);
    const persistedArcs: ArcDto[] = [];
    const persistedEvents: EventDto[] = [];
    const persistedRels: CausalRelationshipDto[] = [];
    // The only write on it until it is whole: its events are dated in the calendars it was made with.
    const write = async (): Promise<void> => {
      const scoped = await container.graphScopedRepositories(graphId);

      // The parents are created first, so that a child arc can name the arc it
      // belongs to by its real id.
      const arcIdByTempId = new Map<string, string>();
      const createdByTempId = new Map<string, Arc>();
      const orderedArcs = [...structuredArcs].sort((a, b) => a.level - b.level);
      for (const a of orderedArcs) {
        run.checkpoint();
        let startTime = toInstant(a.start_time);
        let endTime = toInstant(a.end_time);
        // Exactly, as the engine does: through a double an odd millisecond of a
        // deep end moves into the next year.
        if (compareInstants(startTime, endTime) >= 0) endTime = addInstantMs(startTime, MS_PER_DAY);
        // The hierarchy obeys the rules whatever the plan proposed: a child is
        // one level below a parent that exists, inside its span; an arc whose
        // parent is missing, or cannot hold it, is top level.
        let parentArc = a.parentArcId ? createdByTempId.get(a.parentArcId) : undefined;
        if (parentArc) {
          if (compareInstants(startTime, parentArc.start_time) < 0) startTime = parentArc.start_time;
          if (compareInstants(endTime, parentArc.end_time) > 0) endTime = parentArc.end_time;
          if (compareInstants(startTime, endTime) >= 0) parentArc = undefined;
        }
        const created = await scoped.arcRepository.create({
          name: a.name,
          description: a.description || '',
          start_time: startTime,
          end_time: endTime,
          level: parentArc ? parentArc.level + 1 : 0,
          metadata: parentArc ? { parentArcId: parentArc.id } : {},
        });
        createdByTempId.set(a.tempId, created);
        arcIdByTempId.set(a.tempId, created.id);
        try {
          await container.graphWriteVersioningService.recordArc(graphId, created, 'create');
        } catch {
          // Best effort
        }
        persistedArcs.push({
          id: created.id,
          graphId,
          name: created.name,
          description: created.description,
          startTime: created.start_time.toISOString(),
          endTime: created.end_time.toISOString(),
          level: created.level,
        });
        run.written.arcs += 1;
        run.report('arcs', `Writing arcs (${run.written.arcs} of ${orderedArcs.length})`);
      }

      // Each event goes in the innermost arc that holds it, which is what the app
      // and the exports read (`metadata.arcId`); otherwise every event was left
      // outside the arcs that were drawn around it.
      const arcIdOf = (timestamp: string): string | undefined => {
        const time = parseAxis(timestamp);
        const holding = persistedArcs
          .filter((arc) => {
            const start = parseAxis(arc.startTime);
            const end = parseAxis(arc.endTime);
            return time !== null && start !== null && end !== null && start <= time && time <= end;
          })
          .sort((a, b) => (b.level ?? 0) - (a.level ?? 0));
        return holding[0]?.id;
      };

      const domainEvents: Event[] = [];
      for (const e of intermediateEvents) {
        run.checkpoint();
        const created = await scoped.eventRepository.create({
          description: e.description,
          timestamp: toInstant(e.timestamp),
          actor: e.actor,
          target: e.target,
          metadata: {
            ...dateMetadataOf(e),
            importance: e.importance,
            generationSource: source,
            ...(arcIdOf(e.timestamp) ? { arcId: arcIdOf(e.timestamp) } : {}),
          },
        });
        try {
          await container.graphWriteVersioningService.recordEvent(graphId, created, 'create');
        } catch {
          // Best effort
        }
        domainEvents.push(created);
        persistedEvents.push({
          id: created.id,
          graphId,
          description: created.description,
          timestamp: created.timestamp.toISOString(),
          actor: created.actor,
          target: created.target,
          importance: e.importance,
          metadata: created.metadata,
        });
        run.written.events += 1;
        run.report('events', `Writing events (${run.written.events} of ${intermediateEvents.length})`);
      }

      for (const l of causalLinks) {
        run.checkpoint();
        const cause = domainEvents[l.causeIndex];
        const effect = domainEvents[l.effectIndex];
        if (cause && effect) {
          const linkRel: CausalRelationship = {
            weight: l.weight,
            // A model's reasoning, cut to the evidence limit rather than stopping the run on it (#86).
            evidence: fitText(l.reasoning, 'evidence'),
            confidence: 0.9,
            relationship_type: l.type,
          };
          const created = await scoped.causalService.createCausalLink(cause, effect, linkRel);
          try {
            await container.graphWriteVersioningService.recordRelationship(graphId, created, 'create');
          } catch {
            // Best effort
          }
          persistedRels.push({
            id: created.id,
            graphId,
            causeId: created.cause_event_id,
            effectId: created.effect_event_id,
            weight: created.weight,
            type: created.relationship_type,
            reasoning: created.evidence,
            confidence: created.confidence,
          });
          run.written.relationships += 1;
          run.report('links', `Linking causes (${run.written.relationships} of ${causalLinks.length})`);
        }
      }
    };
    await withGraphWrite(graphId, write, { datesReadAt: NEW_GRAPH });

    run.report('done', 'Done');
    return {
      graphId,
      graphName: targetGraphName,
      premise: plan.subject,
      divergencePoint: plan.divergencePoint,
      ...this.worldFields(plan),
      source,
      ...(modelError ? { modelError } : {}),
      eventCount: persistedEvents.length,
      arcCount: persistedArcs.length,
      relationshipCount: persistedRels.length,
      events: persistedEvents,
      arcs: persistedArcs,
      relationships: persistedRels,
      validation,
    };
  }

  /**
   * Build the arc hierarchy for a generated timeline.
   *
   * The clustered arcs are the deepest level. Each further level wraps the
   * level below it in an enclosing arc, so a depth of two produces a set of
   * periods inside a set of eras, and a depth of three adds a set of eras
   * inside a set of grand-eras. The levels are counted from the top: the
   * arcs with no parent are the top level, and every arc is one level below
   * its parent. A child is therefore never at the same level as its parent,
   * and never above it.
   */
  private buildArcHierarchy(baseArcs: ExtractedArc[], depth: number, calendar?: WorldCalendarSet): StructuredArc[] {
    const yearOf = (timestamp: string): string => eraYearLabel(timestamp, calendar);
    const maxDepth = Math.max(1, Math.min(Math.trunc(depth) || 1, 4));

    let current: StructuredArc[] = baseArcs.map((arc) => ({
      tempId: arc.tempId,
      name: arc.name,
      description: arc.description,
      start_time: arc.start_time,
      end_time: arc.end_time,
      level: 0,
    }));
    const all: StructuredArc[] = [...current];

    for (let pass = 0; pass < maxDepth - 1; pass++) {
      const groups = this.groupArcsForParents(current);
      const parents: StructuredArc[] = [];

      groups.forEach((group, index) => {
        const parentId = `arc-era-${pass}-${index}`;
        const start = group[0].start_time;
        const end = group[group.length - 1].end_time;
        const parent: StructuredArc = {
          tempId: parentId,
          name: calendar ? `Era ${yearOf(start)}–${yearOf(end)}` : `Era ${yearOf(start)}-${yearOf(end)}`,
          description: `Enclosing narrative arc for ${group.length} periods`,
          start_time: start,
          end_time: end,
          level: 0,
        };
        for (const child of group) {
          child.parentArcId = parentId;
        }
        parents.push(parent);
      });

      all.push(...parents);
      current = parents;
    }

    // The level of an arc is the number of its ancestors. Counting it from
    // the top keeps a child below its parent at every depth: the levels are
    // not the pass number, which would put a child of a grand-era on the
    // same level as the periods it holds.
    const byTempId = new Map(all.map((arc) => [arc.tempId, arc]));
    const levelOf = (arc: StructuredArc, seen: Set<string>): number => {
      if (seen.has(arc.tempId)) return 0;
      seen.add(arc.tempId);
      const parentId = arc.parentArcId;
      if (!parentId) return 0;
      const parent = byTempId.get(parentId);
      if (!parent) return 0;
      return levelOf(parent, seen) + 1;
    };
    for (const arc of all) {
      arc.level = levelOf(arc, new Set<string>());
    }

    return all;
  }

  /**
   * Group arcs into the eras that enclose them.
   *
   * The arcs that are close together in time belong to the same era, so the
   * boundary is drawn where the gap between two arcs is much larger than the
   * gaps around it.
   */
  private groupArcsForParents(arcs: StructuredArc[]): StructuredArc[][] {
    const sorted = [...arcs].sort((a, b) => compareAxisText(a.start_time, b.start_time));

    // The gap between two arcs, from exact times (an unreadable bound is no gap).
    const gapBefore = (i: number): number => {
      const previousEnd = toAxisTime(toInstant(sorted[i - 1].end_time));
      const currentStart = toAxisTime(toInstant(sorted[i].start_time));
      return previousEnd === null || currentStart === null ? 0 : Number(currentStart - previousEnd);
    };
    const gaps: number[] = [];
    for (let i = 1; i < sorted.length; i++) {
      gaps.push(Math.max(0, gapBefore(i)));
    }
    const sortedGaps = [...gaps].sort((a, b) => a - b);
    const medianGap = sortedGaps[Math.floor(sortedGaps.length / 2)] || 0;
    const fiveYearsMs = 5 * 365.25 * 24 * 60 * 60 * 1000;
    const threshold = Math.max(medianGap * 3, fiveYearsMs);

    const groups: StructuredArc[][] = [];
    let current: StructuredArc[] = [sorted[0]];

    for (let i = 1; i < sorted.length; i++) {
      if (gapBefore(i) > threshold) {
        groups.push(current);
        current = [sorted[i]];
      } else {
        current.push(sorted[i]);
      }
    }
    groups.push(current);

    return groups;
  }

  /**
   * Forks an existing graph at a specific event and synthesizes divergent history forward.
   */
  async generateBranch(
    options: GenerateBranchOptions,
    container: Container,
    hooks: GenerationHooks = {}
  ): Promise<GenerationResultDto> {
    // Refused before anything is made (the route refuses it too): it is written
    // into the branch's arc and its first link.
    if (options.counterfactualPrompt.length > COUNTERFACTUAL_PROMPT_LIMIT) {
      throw new ValidationErrorCLI(
        `counterfactualPrompt is ${options.counterfactualPrompt.length} characters long; the most it may be is ${COUNTERFACTUAL_PROMPT_LIMIT}`
      );
    }
    const run = new GenerationRun(hooks);
    run.report('planning', 'Finding the point of divergence');
    const eventCount = Math.max(3, Math.min(options.eventCount || 6, 20));
    await calendarsSettled(options.sourceGraphId);
    const sourceScoped = await container.graphScopedRepositories(options.sourceGraphId);
    const pivotEvent = await sourceScoped.eventRepository.findById(options.divergeAtEventId);
    if (!pivotEvent) {
      throw new NotFoundError(
        `Divergence pivot event not found: ${options.divergeAtEventId}`,
        'event',
        options.divergeAtEventId
      );
    }

    // Exactly: the branch's events start a day after the pivot, to the millisecond.
    const pivotTime = toAxisTime(pivotEvent.timestamp) ?? 0n;
    const oneYearMs = 365.25 * 24 * 60 * 60 * 1000;
    const stepMs = oneYearMs * 2;

    const divergentTimelineOptions: GenerateTimelineOptions = {
      premise: options.counterfactualPrompt,
      divergencePoint: pivotEvent.description,
      startDate: isoOf(addClamped(pivotTime, MS_PER_DAY)),
      endDate: isoOf(addClamped(pivotTime, stepMs * eventCount)),
      eventCount,
      graphName: options.branchName,
      dryRun: options.dryRun,
    };

    // A branch of an invented world is still that world: it is written as one,
    // in its calendar, rather than as a turn away from real history.
    const sourceGraph = await container.graphService.getGraph(options.sourceGraphId);
    const branchPlan: GenerationPlan = {
      kind: sourceGraph.calendar ? 'world' : 'counterfactual',
      subject: options.counterfactualPrompt,
      divergencePoint: pivotEvent.description,
      calendar: sourceGraph.calendar,
      start: addClamped(pivotTime, dayMsOf(sourceGraph.calendar)),
      end: addClamped(pivotTime, stepMs * eventCount),
    };

    // Generate divergent events
    run.checkpoint();
    run.report('drafting', 'Drafting the divergent events');
    const {
      events: intermediateEvents,
      source,
      modelError,
    } = await this.generateEventsPass(divergentTimelineOptions, branchPlan, eventCount, branchPlan.start, stepMs);
    run.target(undefined, source);
    run.checkpoint();
    const times = intermediateEvents
      .map((e) => parseAxis(e.timestamp))
      .filter((time): time is AxisTime => time !== null);
    const arcStart = times.reduce((least, time) => (time < least ? time : least), times[0] ?? branchPlan.start);
    const latest = times.reduce((most, time) => (time > most ? time : most), arcStart);
    const atLeastADay = addClamped(arcStart, MS_PER_DAY);
    const arcEnd = latest > atLeastADay ? latest : atLeastADay;
    const branchArcName = `${options.branchName} Divergence Era`;
    const branchArcDescription = branchPlan.calendar
      ? `Another course for the chronicle from ${pivotEvent.actor}: ${options.counterfactualPrompt}`
      : `Counterfactual divergent timeline from ${pivotEvent.actor}: ${options.counterfactualPrompt}`;

    // The preview is what the write below makes: the same events, one arc
    // holding them, a link from the pivot and a chain through them.
    if (options.dryRun) {
      const dryGraphId = `dry-${Date.now()}`;
      const arcId = 'arc-dry-0';
      const events: EventDto[] = intermediateEvents.map((e, idx) => ({
        id: `evt-dry-${idx}`,
        graphId: dryGraphId,
        description: e.description,
        timestamp: e.timestamp,
        actor: e.actor,
        target: e.target,
        importance: e.importance,
        metadata: { ...dateMetadataOf(e), importance: e.importance, generationSource: source, arcId },
      }));
      const chain: IntermediateCausalLink[] = intermediateEvents.slice(1).map((_, idx) => ({
        causeIndex: idx,
        effectIndex: idx + 1,
        weight: 0.85,
        type: 'direct',
        reasoning: fitText(`Divergent cascade from ${intermediateEvents[idx].description}`, 'evidence'),
      }));
      const relationships: CausalRelationshipDto[] = [
        ...(events.length > 0
          ? [
              {
                id: 'rel-dry-pivot',
                graphId: dryGraphId,
                causeId: pivotEvent.id,
                effectId: events[0].id,
                weight: 0.95,
                type: 'direct',
                reasoning: fitText(`Counterfactual branch point: ${options.counterfactualPrompt}`, 'evidence'),
                confidence: 0.95,
              },
            ]
          : []),
        ...chain.map((link, idx) => ({
          id: `rel-dry-${idx}`,
          graphId: dryGraphId,
          causeId: events[link.causeIndex].id,
          effectId: events[link.effectIndex].id,
          weight: link.weight,
          type: link.type,
          reasoning: link.reasoning,
          confidence: 0.9,
        })),
      ];
      const arcPreview = { start_time: isoOf(arcStart), end_time: isoOf(arcEnd) };
      const droppedInPreview = options.keepLaterEvents
        ? 0
        : (await sourceScoped.eventRepository.findAll()).filter(
            (e) => compareInstants(e.timestamp, pivotEvent.timestamp) > 0
          ).length;
      return {
        droppedLaterEvents: droppedInPreview,
        graphId: dryGraphId,
        graphName: options.branchName,
        premise: options.counterfactualPrompt,
        divergencePoint: pivotEvent.description,
        ...(branchPlan.calendar ? { calendar: branchPlan.calendar } : {}),
        source,
        ...(modelError ? { modelError } : {}),
        eventCount: events.length,
        arcCount: 1,
        relationshipCount: relationships.length,
        events,
        arcs: [
          {
            id: arcId,
            graphId: dryGraphId,
            name: branchArcName,
            description: branchArcDescription,
            startTime: arcPreview.start_time,
            endTime: arcPreview.end_time,
            level: 0,
          },
        ],
        relationships,
        validation: { ...this.verifyIntegrityPass(intermediateEvents, [arcPreview], chain), graphId: dryGraphId },
      };
    }

    // Branch source graph
    run.plan({
      events: intermediateEvents.length,
      arcs: 1,
      relationships: intermediateEvents.length > 0 ? intermediateEvents.length : 0,
    });
    const {
      graphId: branchedGraphId,
      pivot: branchPivotEvent,
      droppedLaterEvents,
    } = await withGraphRead(options.sourceGraphId, 'branch', () =>
      // Its original cannot be removed for good while it is read.
      this.makeBranch(options, container, run, pivotEvent, branchPlan.calendar)
    );
    run.target(branchedGraphId, source);
    run.report('graph', `Branched the graph as "${options.branchName}"`);
    const persistedArcs: ArcDto[] = [];
    const persistedEvents: EventDto[] = [];
    const persistedRels: CausalRelationshipDto[] = [];
    // As for a new timeline: the only write on the branch until the events dated in its calendars are in it.
    const write = async (): Promise<void> => {
      const targetScoped = await container.graphScopedRepositories(branchedGraphId);

      // The branch's arc holds the events it adds, so it is made first and each
      // event is placed in it. A top-level arc: it has no parent, so it is level
      // 0 (an export of a level-1 arc without a parent fails the import's
      // hierarchy check). It is recorded like the events, or an export of the
      // branch would leave it out. No checkpoint before it: the branch is there
      // now, so a run cancelled here has written something, and says so.
      const arc = await targetScoped.arcRepository.create({
        name: branchArcName,
        description: branchArcDescription,
        start_time: instantOf(arcStart),
        end_time: instantOf(arcEnd),
        level: 0,
      });
      try {
        await container.graphWriteVersioningService.recordArc(branchedGraphId, arc, 'create');
      } catch {
        // Best effort
      }
      persistedArcs.push({
        id: arc.id,
        graphId: branchedGraphId,
        name: arc.name,
        description: arc.description,
        startTime: arc.start_time.toISOString(),
        endTime: arc.end_time.toISOString(),
        level: arc.level,
      });
      run.written.arcs += 1;
      run.report('arcs', 'Wrote the branch arc');

      const domainEvents: Event[] = [];
      for (const e of intermediateEvents) {
        run.checkpoint();
        const created = await targetScoped.eventRepository.create({
          description: e.description,
          timestamp: toInstant(e.timestamp),
          actor: e.actor,
          target: e.target,
          metadata: {
            ...dateMetadataOf(e),
            importance: e.importance,
            generationSource: source,
            ...inArc(arc, e.timestamp),
          },
        });
        try {
          await container.graphWriteVersioningService.recordEvent(branchedGraphId, created, 'create');
        } catch {
          // Best effort
        }
        domainEvents.push(created);
        persistedEvents.push({
          id: created.id,
          graphId: branchedGraphId,
          description: created.description,
          timestamp: created.timestamp.toISOString(),
          actor: created.actor,
          target: created.target,
          importance: e.importance,
          metadata: created.metadata,
        });
        run.written.events += 1;
        run.report('events', `Writing events (${run.written.events} of ${intermediateEvents.length})`);
      }

      // Create branch causal link from pivot event to the first divergent event
      if (domainEvents.length > 0) {
        run.checkpoint();
        const branchRel: CausalRelationship = {
          weight: 0.95,
          confidence: 0.95,
          evidence: fitText(`Counterfactual branch point: ${options.counterfactualPrompt}`, 'evidence'),
          relationship_type: 'direct',
        };
        const branchLink = await targetScoped.causalService.createCausalLink(
          branchPivotEvent,
          domainEvents[0],
          branchRel
        );
        // Recorded, like the events and the arc: otherwise a diff cannot see the
        // link, a merge leaves it behind, and a rollback of the branch loses it.
        try {
          await container.graphWriteVersioningService.recordRelationship(branchedGraphId, branchLink, 'create');
        } catch {
          // Best effort
        }
        persistedRels.push({
          id: branchLink.id,
          graphId: branchedGraphId,
          causeId: branchLink.cause_event_id,
          effectId: branchLink.effect_event_id,
          weight: branchLink.weight,
          type: branchLink.relationship_type,
          reasoning: branchLink.evidence,
          confidence: branchLink.confidence,
        });
        run.written.relationships += 1;
        run.report('links', 'Linked the branch to its point of divergence');
      }

      // Chain newly created divergent events
      for (let i = 0; i < domainEvents.length - 1; i++) {
        run.checkpoint();
        const cause = domainEvents[i];
        const effect = domainEvents[i + 1];
        const linkRel: CausalRelationship = {
          weight: 0.85,
          confidence: 0.9,
          // An event's description may be far longer than a link's evidence.
          evidence: fitText(`Divergent cascade from ${cause.description}`, 'evidence'),
          relationship_type: 'direct',
        };
        const link = await targetScoped.causalService.createCausalLink(cause, effect, linkRel);
        try {
          await container.graphWriteVersioningService.recordRelationship(branchedGraphId, link, 'create');
        } catch {
          // Best effort
        }
        persistedRels.push({
          id: link.id,
          graphId: branchedGraphId,
          causeId: link.cause_event_id,
          effectId: link.effect_event_id,
          weight: link.weight,
          type: link.relationship_type,
          reasoning: link.evidence,
          confidence: link.confidence,
        });
        run.written.relationships += 1;
        run.report('links', `Linking causes (${run.written.relationships} of ${domainEvents.length})`);
      }
    };
    await withGraphWrite(branchedGraphId, write, { datesReadAt: NEW_GRAPH });

    run.report('done', 'Done');
    return {
      graphId: branchedGraphId,
      graphName: options.branchName,
      premise: options.counterfactualPrompt,
      divergencePoint: pivotEvent.description,
      ...(branchPlan.calendar ? { calendar: branchPlan.calendar } : {}),
      source,
      ...(modelError ? { modelError } : {}),
      eventCount: persistedEvents.length,
      arcCount: persistedArcs.length,
      relationshipCount: persistedRels.length,
      events: persistedEvents,
      arcs: persistedArcs,
      relationships: persistedRels,
      droppedLaterEvents,
      validation: {
        valid: true,
        graphId: branchedGraphId,
        errorCount: 0,
        warningCount: 0,
        issues: [],
      },
    };
  }

  /**
   * The branch a run writes to: a copy of the source, without what came after
   * the pivot unless the run keeps it. It is hidden while it is made, so a run
   * that is cancelled, or fails, before it is whole leaves nothing behind, and
   * a stopped server's next start removes what it had made.
   */
  private async makeBranch(
    options: GenerateBranchOptions,
    container: Container,
    run: GenerationRun,
    pivotEvent: Event,
    /** The calendars the run's events are dated in. */
    calendar: WorldCalendarSet | undefined
  ): Promise<{ graphId: string; pivot: Event; droppedLaterEvents: number }> {
    const graphId = newGraphId();
    let yieldedAt = Date.now();
    const step = async (): Promise<void> => {
      run.checkpoint();
      if (Date.now() - yieldedAt < YIELD_EVERY_MS) return;
      // Local writes never wait for anything outside the process: a cancel is only heard in a pause.
      await new Promise((resolve) => setImmediate(resolve));
      yieldedAt = Date.now();
    };
    try {
      run.copying(0);
      // Copied twice: into the branch's first version, then from it into its live store.
      let [stage, last] = [0, 0];
      const onProgress = (done: number, total: number): void => {
        if (done < last) stage = 1;
        last = done;
        run.copying((stage + done / Math.max(1, total)) / 2);
      };
      const { name: from } = await container.graphService.getGraph(options.sourceGraphId);
      // Its reads and writes stop at their own checkpoints too: a large source is a long read before the first progress.
      const { name, calendar: has } = await detachedUntil(run.signal, () =>
        container.graphService.branchGraph(options.sourceGraphId, { name: options.branchName }, graphId, { onProgress })
      );
      run.copying(1);
      const { eventRepository } = await container.graphScopedRepositories(graphId);

      // The run's events are dated from the pivot, in the source's calendars as
      // it read them. A change since, or one under way then, is in the branch.
      const copied = await eventRepository.findById(pivotEvent.id);
      const moved = copied !== null && compareInstants(copied.timestamp, pivotEvent.timestamp) !== 0;
      if (moved || !calendarsAgree(storedCalendarSet(has), storedCalendarSet(calendar))) {
        throw new CalendarChangedError(
          options.sourceGraphId,
          `${moved ? 'The date of the event it starts from' : "The graph's calendar"} changed while the new events were ` +
            'written, so their dates would be wrong. No branch was made. Generate it again.'
        );
      }

      // Copy ancestor events up to pivot into target graph store if not already present
      const sourceScoped = await container.graphScopedRepositories(options.sourceGraphId);
      const present = new Set((await eventRepository.findAll()).map(({ id }) => id));
      for (const ancestor of await sourceScoped.eventRepository.findAll()) {
        await step();
        if (present.has(ancestor.id) || compareInstants(ancestor.timestamp, pivotEvent.timestamp) > 0) continue;
        await eventRepository.create({
          id: ancestor.id,
          description: ancestor.description,
          timestamp: ancestor.timestamp,
          actor: ancestor.actor,
          target: ancestor.target,
          metadata: ancestor.metadata,
        });
      }

      // The other course replaces what came after the divergence, unless the
      // caller asked to keep it beside the new events.
      if (!options.keepLaterEvents) run.report('copying', 'Leaving out what came after the event');
      const droppedLaterEvents = options.keepLaterEvents
        ? 0
        : await this.dropLaterHistory(container, graphId, pivotEvent, step);
      const pivot = (await eventRepository.findById(pivotEvent.id)) ?? pivotEvent;
      run.checkpoint();
      if (!(await container.graphService.finishCopy(graphId, `Branched “${from}” as “${name}”`))) {
        throw new Error('The branch could not be opened');
      }
      return { graphId, pivot, droppedLaterEvents };
    } catch (error) {
      await discardCopy(container, graphId);
      // However the cancel was met, it is one.
      run.checkpoint();
      throw error;
    }
  }

  /**
   * Take out of a new branch what happened after its point of divergence: the
   * events, their links, and the arcs that begin after it. Recorded as one
   * version, so the branch can be rolled back to the full copy. Returns how
   * many events went.
   */
  private dropLaterHistory(
    container: Container,
    graphId: string,
    pivot: Event,
    /** Awaited between writes; throwing stops it, for a branch that is then discarded. */
    step: () => Promise<void>
  ): Promise<number> {
    return withGraphWrite(graphId, () => this.dropLaterHistoryNow(container, graphId, pivot, step));
  }

  private async dropLaterHistoryNow(
    container: Container,
    graphId: string,
    pivot: Event,
    step: () => Promise<void>
  ): Promise<number> {
    const scoped = await container.graphScopedRepositories(graphId);
    const later = (await scoped.eventRepository.findAll()).filter(
      (e) => compareInstants(e.timestamp, pivot.timestamp) > 0
    );
    const gone = new Set(later.map((e) => e.id));
    const links = (await scoped.causalService.getAllRelationships()).filter(
      (r) => gone.has(r.cause_event_id) || gone.has(r.effect_event_id)
    );
    const arcs = (await scoped.arcRepository.findAll()).filter(
      (a) => compareInstants(a.start_time, pivot.timestamp) > 0
    );
    // A kept event may sit in an arc that goes: it is let go of, or it would name nothing.
    const goneArcs = new Set(arcs.map((a) => a.id));
    const released: Event[] = [];
    for (const event of await scoped.eventRepository.findAll()) {
      if (gone.has(event.id)) continue;
      await step();
      const { arcId, arc_id: legacy, arc_ids: listed, ...rest } = event.metadata ?? {};
      const list = Array.isArray(listed) ? (listed as unknown[]) : [];
      const kept = list.filter((id) => !goneArcs.has(String(id)));
      const lets = (id: unknown): boolean => typeof id === 'string' && goneArcs.has(id);
      if (!lets(arcId) && !lets(legacy) && kept.length === list.length) continue;
      const updated = await scoped.eventRepository.update(event.id, {
        metadata: {
          ...rest,
          ...(arcId !== undefined && !lets(arcId) ? { arcId } : {}),
          ...(legacy !== undefined && !lets(legacy) ? { arc_id: legacy } : {}),
          ...(kept.length > 0 ? { arc_ids: kept } : {}),
        },
      });
      if (updated) released.push(updated);
    }
    for (const event of later) {
      await step();
      await scoped.eventRepository.delete(event.id);
    }
    for (const arc of arcs) await scoped.arcRepository.delete(arc.id);
    await container.graphWriteVersioningService.recordDeletions(
      graphId,
      [
        ...later.map((e) => ({ type: 'event' as const, id: e.id })),
        ...links.map((r) => ({ type: 'relationship' as const, id: r.id })),
        ...arcs.map((a) => ({ type: 'arc' as const, id: a.id })),
      ],
      `Left out ${later.length} events after the point of divergence`,
      released
    );
    return later.length;
  }

  /**
   * Expands an arc or time window with intermediate micro-events.
   *
   * The window is the arc's own span, the span of a `--time-window` range, or
   * the span of the graph's events, in that order of preference. The events
   * are placed inside the window and describe what happens between the
   * milestones that surround them, and the expansion is recorded as an arc of
   * its own -- a child of the arc that was expanded, when there is one.
   */
  async generateExpand(
    options: GenerateExpandOptions,
    container: Container,
    hooks: GenerationHooks = {}
  ): Promise<GenerationResultDto> {
    const run = new GenerationRun(hooks);
    run.report('planning', 'Reading the graph');
    const datesReadAt = calendarMark(options.graphId);
    const scoped = await container.graphScopedRepositories(options.graphId);
    const existingEvents = await scoped.eventRepository.findAll();
    const graph = await container.graphRepository.findById(options.graphId).catch(() => null);
    // A graph with events is there; one with none must be found to be expanded.
    if (existingEvents.length === 0 && !graph) {
      throw new Error(`Graph not found: ${options.graphId}`);
    }

    const count = Math.max(2, Math.min(options.eventCount || 3, 10));
    const sorted = [...existingEvents].sort((a, b) => compareInstants(a.timestamp, b.timestamp));

    // Exact axis times: past about 287,000 CE a double has no whole milliseconds, and an
    // arc that ends on a year's last millisecond would round up out of its parent.
    // Null until something gives the window: the graph's events, an arc or a time window.
    let windowStart: AxisTime | null = sorted.length > 0 ? toAxisTime(sorted[0].timestamp) : null;
    let windowEnd: AxisTime | null = sorted.length > 0 ? toAxisTime(sorted[sorted.length - 1].timestamp) : null;
    let parentArc: Arc | null = null;

    if (options.arcId) {
      const arc = await scoped.arcRepository.findById(options.arcId);
      if (!arc) throw new NotFoundError(`Arc not found: ${options.arcId}`, 'arc', options.arcId);
      if (arc) {
        parentArc = arc;
        windowStart = toAxisTime(arc.start_time) ?? windowStart;
        windowEnd = toAxisTime(arc.end_time) ?? windowEnd;
      }
    }

    // The graph's world calendars: the window is read, and the arc named, in them.
    const calendar = storedCalendarSet(graph?.calendar) ?? undefined;

    if (options.timeWindow) {
      const parsed = parseTimeWindowExact(options.timeWindow, calendar);
      if (parentArc) {
        // The expansion has to stay inside the arc it expands, or the graph
        // would hold an arc that is not contained by its parent.
        const start = windowStart !== null && windowStart > parsed.start ? windowStart : parsed.start;
        const end = windowEnd !== null && windowEnd < parsed.end ? windowEnd : parsed.end;
        if (start >= end) {
          throw new Error(
            `The time window ${options.timeWindow} does not overlap the arc ${parentArc.id} ` +
              `(${formatHistoricalDate(parentArc.start_time, calendar)} – ${formatHistoricalDate(parentArc.end_time, calendar)})`
          );
        }
        windowStart = start;
        windowEnd = end;
      } else {
        windowStart = parsed.start;
        windowEnd = parsed.end;
      }
    }

    if (windowStart === null || windowEnd === null) {
      throw new Error(
        `Cannot expand graph ${options.graphId}: it has no events to expand between; ` +
          'give a time window (start/end) or an arc to expand'
      );
    }
    // The graph's events alone give no span when there is one of them, or all
    // are at one moment: the expansion then runs a year either side of it.
    if (windowStart >= windowEnd) {
      const around = spanAround(windowStart, calendar);
      windowStart = around.start;
      windowEnd = around.end;
    }

    // Whole milliseconds, exactly, so that no event is placed outside the window.
    const slots = BigInt(count + 1);
    const intermediateEvents: IntermediateEvent[] = [];

    for (let i = 1; i <= count; i++) {
      const time = windowStart + ((windowEnd - windowStart) * BigInt(i)) / slots;
      const at = instantOfAxisTime(time) ?? new Date(NaN);
      const before = [...sorted].reverse().find((e) => compareInstants(e.timestamp, at) <= 0);
      const after = sorted.find((e) => compareInstants(e.timestamp, at) >= 0);
      intermediateEvents.push({
        description: this.describeExpansion(before, after, i, count),
        timestamp: isoOfAxisTime(time),
        actor: before?.actor || existingEvents[0]?.actor || 'Regional Faction',
        target: before?.target || existingEvents[0]?.target || 'Opposing Coalition',
        importance: 0.6,
      });
    }

    const expansionArcName = parentArc
      ? `Expansion within ${parentArc.name}`
      : `Expansion ${formatHistoricalDate(instantOfAxisTime(windowStart) ?? new Date(NaN), calendar)} to ${formatHistoricalDate(instantOfAxisTime(windowEnd) ?? new Date(NaN), calendar)}`;

    if (options.dryRun) {
      return {
        graphId: options.graphId,
        graphName: 'Expanded Preview',
        premise: 'Expansion',
        divergencePoint: 'Interpolation',
        source: 'template',
        eventCount: count,
        arcCount: 1,
        relationshipCount: 0,
        events: intermediateEvents.map((e, idx) => ({
          id: `evt-expand-${idx}`,
          graphId: options.graphId,
          description: e.description,
          timestamp: e.timestamp,
          actor: e.actor,
          target: e.target,
          importance: e.importance,
          metadata: { importance: e.importance, generationSource: 'template' },
        })),
        arcs: [
          {
            id: 'arc-expand-preview',
            graphId: options.graphId,
            name: expansionArcName,
            description: 'Arc covering the expanded window',
            startTime: isoOfAxisTime(windowStart),
            endTime: isoOfAxisTime(windowEnd),
            parentArcId: parentArc?.id,
          },
        ],
        relationships: [],
        validation: {
          valid: true,
          graphId: options.graphId,
          errorCount: 0,
          warningCount: 0,
          issues: [],
        },
      };
    }

    // The expansion is recorded as an arc, so that the new events are
    // contained by a narrative arc rather than floating on their own.
    run.plan({ events: intermediateEvents.length, arcs: 1, relationships: 0 });
    run.target(options.graphId, 'template');
    run.checkpoint();
    // The expansion lies within the arc it belongs to: a window that spills
    // over it is cut to it, and one that does not meet it stands alone.
    const [windowFrom, windowTo] = [windowStart, windowEnd].map((at) => instantOfAxisTime(at) ?? new Date(NaN)) as [
      Date,
      Date,
    ];
    // A run cancelled while it waits for the graph stops there, not when its turn comes.
    const inTurn = <T>(write: () => Promise<T>): Promise<T> => {
      // An import can hold the graph for minutes: the run says why it stands still.
      if (graphWriteWaits(options.graphId)) {
        run.report(run.written.arcs > 0 ? 'events' : 'arcs', 'Waiting for another change to this graph to finish');
      }
      return withGraphWrite(
        options.graphId,
        async () => {
          // Deleted while the run waited, or since its last write.
          await container.graphService.requireGraph(options.graphId);
          return write();
        },
        { signal: hooks.signal, datesReadAt }
      ).catch((error: unknown) => {
        run.checkpoint();
        throw error;
      });
    };
    const createdArc = await inTurn(async () => {
      let expansionStart = windowFrom;
      let expansionEnd = windowTo;
      // Read again in this turn: another write may have moved or deleted it.
      let expansionParent = parentArc ? await scoped.arcRepository.findById(parentArc.id) : null;
      if (parentArc && !expansionParent) {
        throw new Error(`The arc "${parentArc.name}" was deleted while it was being expanded; nothing was written`);
      }
      if (expansionParent) {
        if (compareInstants(expansionStart, expansionParent.start_time) < 0)
          expansionStart = expansionParent.start_time;
        if (compareInstants(expansionEnd, expansionParent.end_time) > 0) expansionEnd = expansionParent.end_time;
        if (compareInstants(expansionStart, expansionEnd) >= 0) {
          expansionParent = null;
          expansionStart = windowFrom;
          expansionEnd = windowTo;
        }
      }
      const made = await scoped.arcRepository.create({
        name: expansionArcName,
        description: expansionParent
          ? `Sub-arc of ${expansionParent.name} holding ${count} interpolated events`
          : `Arc holding ${count} interpolated events`,
        start_time: expansionStart,
        end_time: expansionEnd,
        level: expansionParent ? expansionParent.level + 1 : 0,
        metadata: expansionParent ? { parentArcId: expansionParent.id } : {},
      });
      // Recorded in the graph's history, like everything else the generator
      // writes: a merge or rollback rebuilds the live store from that history,
      // and an unrecorded expansion vanished from the graph.
      try {
        await container.graphWriteVersioningService.recordArc(options.graphId, made, 'create');
      } catch {
        // Best effort
      }
      return made;
    });
    run.written.arcs += 1;
    run.report('arcs', 'Wrote the expansion arc');

    const createdEvents: EventDto[] = [];
    for (const e of intermediateEvents) {
      run.checkpoint();
      const created = await inTurn(async () => {
        // The arc as it is now: an event is not put in one that has been deleted or moved away.
        const arc = await scoped.arcRepository.findById(createdArc.id);
        const made = await scoped.eventRepository.create({
          description: e.description,
          timestamp: toInstant(e.timestamp),
          actor: e.actor,
          target: e.target,
          metadata: {
            ...dateMetadataOf(e),
            importance: e.importance,
            generationSource: 'template',
            ...(arc ? inArc(arc, e.timestamp) : {}),
          },
        });
        try {
          await container.graphWriteVersioningService.recordEvent(options.graphId, made, 'create');
        } catch {
          // Best effort
        }
        return made;
      });
      createdEvents.push({
        id: created.id,
        graphId: options.graphId,
        description: created.description,
        timestamp: created.timestamp.toISOString(),
        actor: created.actor,
        target: created.target,
        importance: e.importance,
      });
      run.written.events += 1;
      run.report('events', `Writing events (${run.written.events} of ${intermediateEvents.length})`);
    }

    const createdArcs: ArcDto[] = [
      {
        id: createdArc.id,
        graphId: options.graphId,
        name: createdArc.name,
        description: createdArc.description,
        startTime: createdArc.start_time.toISOString(),
        endTime: createdArc.end_time.toISOString(),
        parentArcId: parentArc?.id,
      },
    ];

    run.report('done', 'Done');
    return {
      graphId: options.graphId,
      graphName: 'Expanded Timeline',
      premise: 'Detailed expansion of narrative window',
      divergencePoint: 'Intermediate interpolation',
      source: 'template',
      eventCount: createdEvents.length,
      arcCount: createdArcs.length,
      relationshipCount: 0,
      events: createdEvents,
      arcs: createdArcs,
      relationships: [],
      validation: {
        valid: true,
        graphId: options.graphId,
        errorCount: 0,
        warningCount: 0,
        issues: [],
      },
    };
  }

  /**
   * Describe one interpolated event by the milestones it sits between.
   *
   * The description names the events on either side, so a reader can tell
   * which gap the event fills instead of reading a numbered placeholder.
   */
  private describeExpansion(before: Event | undefined, after: Event | undefined, index: number, count: number): string {
    if (before && before === after) return `Local development ${index} of ${count} alongside "${before.description}"`;
    const from = before ? `"${before.description}"` : 'the start of the window';
    const to = after ? `"${after.description}"` : 'the end of the window';
    return `Local development ${index} of ${count} between ${from} and ${to}`;
  }

  // --- Private Helpers for Passes ---

  /**
   * Check a `generate timeline` request and settle what it will write: which
   * kind of timeline, the span it covers and, for an invented world, its
   * calendar.
   */
  private resolvePlan(options: GenerateTimelineOptions): GenerationPlan {
    const world = options.world?.trim() ?? '';
    const premise = options.premise?.trim() ?? '';
    const divergencePoint = options.divergencePoint?.trim() ?? '';
    let startParsed = parseAxis(options.startDate);
    let endParsed = parseAxis(options.endDate);
    // An invented world's dates may be written in its own notation; they are
    // read once its calendar is settled, below. Without one, by the rule every
    // door applies: ISO 8601 or a year first ("312", "44 BCE"), an end
    // meaning the last moment of the day, month or year it names.
    if (!world) {
      const plainDate = (text: string | undefined, edge: 'start' | 'end'): AxisTime | null => {
        if (!text) return null;
        const read = readWorldTimestamp(null, text, edge);
        if (!read) throw new ValidationErrorCLI(`Invalid ${edge} date: ${unreadDateReason(null, text)}`);
        return read.time;
      };
      startParsed = plainDate(options.startDate, 'start');
      endParsed = plainDate(options.endDate, 'end');
    }

    if (world) {
      if (premise || divergencePoint) {
        throw new ValidationErrorCLI('Give either a world to invent, or a premise and a point of divergence, not both');
      }
      const startYear = startParsed === null ? undefined : instantOf(startParsed).getUTCFullYear();
      // A calendar set given whole (any shape), or the simple form: the
      // Gregorian calendar with its years counted from an epoch.
      let calendar: WorldCalendarSet;
      try {
        if (isCalendarSet(options.calendar)) calendar = calendarSetFromInput(options.calendar);
        else {
          const simple = (options.calendar ?? {}) as { epochYear?: number };
          // Checked as a new graph's calendar is, before any model is asked.
          calendar = calendarSetFromInput({
            ...simple,
            epochYear: simple.epochYear ?? startYear ?? WORLD_DEFAULT_EPOCH_YEAR,
          });
        }
      } catch (err) {
        throw new ValidationErrorCLI((err as Error).message);
      }
      // Dates in the world's notation ("Thaw 4, 312 AR") or ISO 8601.
      // The end of the chronicle is the last moment of the day, month or year it names.
      const readDate = (text: string | undefined, what: 'start' | 'end'): AxisTime | null => {
        if (!text) return null;
        const read = readWorldTimestamp(calendar, text, what);
        if (!read) {
          throw new ValidationErrorCLI(`Invalid ${what} date: ${unreadDateReason(calendar, text)}`);
        }
        return read.time;
      };
      startParsed = readDate(options.startDate, 'start');
      endParsed = readDate(options.endDate, 'end');
      // The world's year 1, unless a start is given.
      const yearOne =
        positionOf(calendarIn(calendar), { year: 1, part: 0, day: 1, hour: 0, minute: 0, second: 0 }) ?? 0n;
      const start = startParsed ?? yearOne;
      // The default span stops where the axis does; an end date past it was
      // already refused by the reader above, in the world's own words.
      const end = endParsed ?? addClamped(start, WORLD_DEFAULT_SPAN_YEARS * MS_PER_YEAR);
      if (end <= start) {
        throw new ValidationErrorCLI('The end date must be after the start date');
      }
      return { kind: 'world', subject: world, divergencePoint: '', calendar, start, end };
    }

    if (!premise || !divergencePoint) {
      throw new ValidationErrorCLI(
        'Give a premise and a point of divergence for an alternate history, or a world to invent one from scratch'
      );
    }
    if (options.calendar) {
      throw new ValidationErrorCLI('A calendar is for an invented world; an alternate history keeps the real calendar');
    }

    let start = startParsed;
    if (start === null) {
      start = divergenceTime(divergencePoint, premise);
      if (start === null) {
        throw new ValidationErrorCLI(
          'No date could be read in the point of divergence (a year under 1000 needs BC or AD). ' +
            'Give a start date (startDate, or --start-date).'
        );
      }
    }

    // Default to 15 years after start
    const end = endParsed ?? addClamped(start, 15 * MS_PER_YEAR);
    if (end <= start) {
      throw new ValidationErrorCLI('The end date must be after the start date');
    }

    return { kind: 'counterfactual', subject: premise, divergencePoint, start, end };
  }

  /** The result fields only an invented world has. */
  private worldFields(plan: GenerationPlan): Pick<GenerationResultDto, 'world' | 'calendar'> {
    return plan.kind === 'world' ? { world: plan.subject, calendar: plan.calendar } : {};
  }

  private async generateEventsPass(
    options: GenerateTimelineOptions,
    plan: GenerationPlan,
    eventCount: number,
    start: AxisTime,
    stepMs: number
  ): Promise<{ events: IntermediateEvent[]; source: GenerationSource; modelError?: string }> {
    const style: NarrativeStyle = options.style || 'academic';
    const isWorld = plan.kind === 'world';
    // Why a configured model's answer was not used: the template below is
    // still written (a skeleton to rewrite, as `source` says), and the result
    // carries the reason instead of hiding it.
    let modelError: string | undefined;

    // If LLM client is available, prompt LLM for a structured narrative
    if (this.llmClient) {
      try {
        const prompt = isWorld
          ? this.worldPrompt(plan, style, eventCount)
          : `You are an expert counterfactual historian.
Premise: ${plan.subject}
Point of Divergence: ${plan.divergencePoint}
Style: ${style} (${STYLE_GUIDANCE[style]})
Generate ${eventCount} chronological historical events demonstrating this counterfactual reality.`;
        const extracted = await this.llmClient.extractEvents(prompt, {
          defaultTimeRange: {
            start: isoOf(plan.start),
            end: isoOf(plan.end),
          },
          // A world's dates come back in its notation, read with its calendars.
          ...(plan.calendar ? { calendar: plan.calendar } : {}),
        });
        if (extracted.length >= 3) {
          const sorted = [...extracted].sort((a, b) => compareAxisText(a.timestamp, b.timestamp));
          const events = sorted.map((e, idx) => ({
            description: e.description,
            timestamp: e.timestamp,
            actor: e.actor || (isWorld ? 'Unnamed Realm' : 'Divergent Government'),
            target: e.target || (isWorld ? 'Unnamed People' : 'Opposing Power'),
            importance: Math.max(0.4, 1.0 - idx * 0.05),
            ...(e.datePrecision ? { datePrecision: e.datePrecision } : {}),
            ...(e.dateCalendar ? { dateCalendar: e.dateCalendar } : {}),
          }));
          return { events, source: 'model' };
        }
        modelError = `The model returned ${extracted.length} usable event${extracted.length === 1 ? '' : 's'}; at least 3 are needed`;
      } catch (error) {
        // Fall back to the deterministic template below, and say why.
        modelError = describeLLMError(error);
      }
    }
    const reason = modelError ? { modelError } : {};

    if (isWorld) {
      return {
        events: this.worldTemplateEvents(plan, style, eventCount, start, stepMs),
        source: 'template',
        ...reason,
      };
    }

    // Deterministic counterfactual progression synthesizer
    const events: IntermediateEvent[] = [];
    const premise = plan.subject;
    const actor = premise.includes('Napoleon')
      ? 'French Empire'
      : premise.includes('Rome')
        ? 'Roman Empire'
        : premise.includes('America') || premise.includes('Washington')
          ? 'United States'
          : 'Divergent Coalition';

    const target =
      actor === 'French Empire'
        ? 'Coalition Allies'
        : actor === 'Roman Empire'
          ? 'Germanic Tribes'
          : actor === 'United States'
            ? 'British Crown'
            : 'Continental Alliance';

    const narrativeMilestones = [
      `Point of Divergence: ${plan.divergencePoint}`,
      `Immediate aftermath and consolidation following the turning point`,
      `Geopolitical realignment and formation of new strategic alliances`,
      `Economic and institutional mobilization under new leadership`,
      `Major treaty or confrontation redefining territorial sovereignty`,
      `Cultural and technological shifts emerging from the revised balance of power`,
      `Institutional entrenchment of the counterfactual status quo`,
      `Long-term legacy and global repercussions in the transformed world order`,
    ];

    for (let i = 0; i < eventCount; i++) {
      const time = addClamped(start, stepMs * i);
      const milestone = narrativeMilestones[i % narrativeMilestones.length];
      const desc = i === 0 ? plan.divergencePoint : STYLE_RENDERERS[style](milestone, premise.slice(0, 50));
      events.push({
        description: desc,
        timestamp: isoOf(time),
        actor: i % 2 === 0 ? actor : target,
        target: i % 2 === 0 ? target : actor,
        importance: i === 0 ? 1.0 : Math.max(0.5, 0.9 - i * 0.05),
      });
    }

    return { events, source: 'template', ...reason };
  }

  /**
   * What the model is asked for when it chronicles an invented world. The
   * world is not Earth, so it is told not to borrow real history, and it is
   * told how the world's years are stored so its dates land where they belong.
   */
  private worldPrompt(plan: GenerationPlan, style: NarrativeStyle, eventCount: number): string {
    const calendar = plan.calendar as WorldCalendarSet;
    // The world keeps its own time: the model writes dates in its notation,
    // which the server converts (readWorldTimestamp), whatever the calendar's shape.
    const calendarLine = `Calendar: ${calendarSetInstructions(calendar)}`;
    const range = `between ${formatInWorld(calendar, plan.start)} and ${formatInWorld(calendar, plan.end)}`;
    if (plan.divergencePoint) {
      return `You are a worldbuilder writing another course for the chronicle of an invented world. It is not Earth: do not borrow real people, nations, places or events.
The chronicle turns at: ${plan.divergencePoint}
In this telling: ${plan.subject}
${calendarLine}
Style: ${style} (${STYLE_GUIDANCE[style]})
Generate ${eventCount} chronological events that follow from this turn, dated in the world's own calendar ${range}. Give each a named actor and target from the world itself.`;
    }
    return `You are a worldbuilder writing the chronicle of an invented world. It is not Earth: do not borrow real people, nations, places or events.
World: ${plan.subject}
${calendarLine}
Style: ${style} (${STYLE_GUIDANCE[style]})
Generate ${eventCount} chronological events of this world's history, from its founding onwards, dated in the world's own calendar ${range}. Give each a named actor and target from the world itself.`;
  }

  /**
   * A template chronicle of an invented world, for when there is no model to
   * write one: the ages a world's history commonly moves through, spaced over
   * the span, for the author to rewrite.
   */
  private worldTemplateEvents(
    plan: GenerationPlan,
    style: NarrativeStyle,
    eventCount: number,
    start: AxisTime,
    stepMs: number
  ): IntermediateEvent[] {
    const world = clip(plan.subject, 50);
    const dayMs = BigInt(Math.round(dayMsOf(plan.calendar)));
    const events: IntermediateEvent[] = [];
    for (let i = 0; i < eventCount; i++) {
      const milestone = WORLD_MILESTONES[i % WORLD_MILESTONES.length];
      events.push({
        description:
          i === 0
            ? plan.divergencePoint
              ? `The chronicle turns: ${plan.subject}`
              : `The founding of the world: ${plan.subject}`
            : WORLD_STYLE_RENDERERS[style](milestone, world),
        // At the start of a day (the world's): a template date is a day, and an hour would show as one.
        timestamp: isoOf(floorDivMod(addClamped(start, stepMs * i), dayMs).quotient * dayMs),
        actor: i % 2 === 0 ? 'Founding People' : 'Rival Realm',
        target: i % 2 === 0 ? 'Rival Realm' : 'Founding People',
        importance: i === 0 ? 1.0 : Math.max(0.5, 0.9 - i * 0.05),
      });
    }
    return events;
  }

  private generateCausalRipplesPass(events: IntermediateEvent[]): IntermediateCausalLink[] {
    const links: IntermediateCausalLink[] = [];

    // Chain each event sequentially to downstream events (guaranteed DAG $cause < effect$)
    for (let i = 0; i < events.length - 1; i++) {
      links.push({
        causeIndex: i,
        effectIndex: i + 1,
        weight: 0.85,
        type: 'direct',
        reasoning: `Direct consequence: ${events[i].description} catalyzed ${events[i + 1].description}`,
      });

      // Transitive ripple every 2 events
      if (i + 2 < events.length) {
        links.push({
          causeIndex: i,
          effectIndex: i + 2,
          weight: 0.65,
          type: 'indirect',
          reasoning: `Secondary causal ripple propagating across intermediate milestones`,
        });
      }
    }

    return links;
  }

  private verifyIntegrityPass(
    events: IntermediateEvent[],
    arcs: Array<{ start_time: string; end_time: string }>,
    links: IntermediateCausalLink[]
  ): ValidationReportDto {
    const issues: ValidationIssueDto[] = [];

    // Temporal order
    for (let i = 1; i < events.length; i++) {
      const prev = toAxisTime(events[i - 1].timestamp);
      const curr = toAxisTime(events[i].timestamp);
      if (prev !== null && curr !== null && prev >= curr) {
        issues.push({
          type: 'temporal',
          severity: 'error',
          message: `Event ${i} timestamp does not strictly advance after event ${i - 1}`,
        });
      }
    }

    // Arc bounds
    for (let idx = 0; idx < arcs.length; idx++) {
      const start = toAxisTime(arcs[idx].start_time);
      const end = toAxisTime(arcs[idx].end_time);
      if (start !== null && end !== null && start >= end) {
        issues.push({
          type: 'temporal',
          severity: 'error',
          message: `Arc ${idx} start_time is not before end_time`,
        });
      }
    }

    // Causal direction (the cause may not follow the effect)
    for (const link of links) {
      const causeTime = toInstant(events[link.causeIndex].timestamp);
      const effectTime = toInstant(events[link.effectIndex].timestamp);
      if (isTemporalInversion(causeTime, effectTime)) {
        issues.push({
          type: 'causal_direction',
          severity: 'error',
          message: `Causal link invalid: cause (${events[link.causeIndex].timestamp}) is after effect (${events[link.effectIndex].timestamp})`,
        });
      }
    }

    // Acyclicity: the causal links must form a directed acyclic graph. A cycle
    // is not a temporal paradox -- every link in it can point forwards in
    // time -- but it makes the timeline causally impossible, so it is
    // reported as an error of its own.
    const cycle = this.detectIndexCycle(links);
    if (cycle) {
      issues.push({
        type: 'causal_cycle',
        severity: 'error',
        message: `Causal links form a cycle: ${cycle.map((i) => i + 1).join(' -> ')}`,
        details: { cycle },
      });
    }

    return {
      valid: issues.length === 0,
      graphId: 'preview',
      errorCount: issues.filter((i) => i.severity === 'error').length,
      warningCount: issues.filter((i) => i.severity === 'warning').length,
      issues,
    };
  }

  /**
   * Find a cycle among the causal links, if there is one.
   *
   * Returns the event indexes the cycle runs through, or `null` when the
   * links are acyclic.
   */
  private detectIndexCycle(links: IntermediateCausalLink[]): number[] | null {
    const adjacency = new Map<number, number[]>();
    for (const link of links) {
      const neighbours = adjacency.get(link.causeIndex) || [];
      neighbours.push(link.effectIndex);
      adjacency.set(link.causeIndex, neighbours);
    }

    const visited = new Set<number>();
    const stack: number[] = [];
    const onStack = new Set<number>();

    const walk = (node: number): number[] | null => {
      visited.add(node);
      stack.push(node);
      onStack.add(node);

      for (const neighbour of adjacency.get(node) || []) {
        if (onStack.has(neighbour)) {
          const start = stack.indexOf(neighbour);
          return [...stack.slice(start), neighbour];
        }
        if (!visited.has(neighbour)) {
          const found = walk(neighbour);
          if (found) return found;
        }
      }

      stack.pop();
      onStack.delete(node);
      return null;
    };

    for (const node of adjacency.keys()) {
      if (visited.has(node)) continue;
      const found = walk(node);
      if (found) return found;
    }

    return null;
  }
}
