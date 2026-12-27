/**
 * The rules an event, an arc or a link must meet to be stored, in one place.
 *
 * The importer has always refused a document that breaks them. The routes that
 * write one entity, the batches and the CLI's direct engine did not, so the
 * app could hold a graph whose own export it would not take back. Every
 * write path and every validation route now judges by these:
 *
 *   - an id a client gives is text that can be used in a URL ({@link suppliedIdProblem});
 *   - `metadata` is an object, and the arc it names is named by text
 *     ({@link metadataProblem});
 *   - a weight and a confidence are numbers from 0 to 1 ({@link isScore}), an
 *     event's and an arc's in their metadata ({@link confidenceProblem});
 *   - an event placed in an arc names an arc of the graph and is dated within
 *     its span ({@link placementProblems}), so an arc cannot be moved or
 *     shrunk away from the events in it either (`ArcHierarchySession.preflight`).
 *
 * The arc hierarchy's own rules are `ArcHierarchyPlan`'s, and a link's (its
 * two events, their order, loops at one moment) `CausalService`'s.
 *
 * A graph can hold events that were placed outside their arc before the rule.
 * They stay editable: a write is refused only for what it makes wrong, or
 * makes worse ({@link placementProblems}, `before`). Validation reports them.
 */

import { shortName } from '@/utils/shortName';
import { type AxisTime, toAxisTime, toInstant } from '@althistory/calendar';
import { TemporalConstraintError, ValidationError } from '@/utils/errors';

/** Whether a value is a weight or a confidence: a number from 0 to 1. NaN is not. */
export function isScore(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

/** The longest id a client may give a new entity. */
export const MAX_ID_LENGTH = 200;

/** The one id that cannot be stored (see {@link suppliedIdProblem}). */
export const UNSTORABLE_ID = '__proto__';

/**
 * Why an id a client gives a new entity cannot be used, or undefined when it
 * can (or none is given). An id is a segment of the URL its entity is read,
 * edited and deleted at: one that is not text, has space at its ends or a
 * slash in it, or is `.` or `..` would name an entity nothing could reach.
 * `__proto__` is no key of a plain object, which is how a graph's version holds
 * its entities: what was stored under it was lost.
 */
export function suppliedIdProblem(id: unknown): string | undefined {
  if (id === undefined || id === null) return undefined;
  if (typeof id !== 'string' || id.trim() === '')
    return 'id must be a non-empty string (or left out, to have one made)';
  if (id !== id.trim()) return 'id must not begin or end with a space';
  if (id.length > MAX_ID_LENGTH) return `id must be at most ${MAX_ID_LENGTH} characters`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f/\\]/.test(id) || id === '.' || id === '..')
    return 'id must not contain a slash, a backslash or a control character, or be "." or ".."';
  if (id === UNSTORABLE_ID) return `id must not be "${UNSTORABLE_ID}"`;
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Why an event's or an arc's `metadata` cannot be stored, or undefined. The
 * arc an event names (`arcId`) is text, or null or empty for none; one an
 * event already holds (`existing`) may stay as it is.
 */
export function metadataProblem(metadata: unknown, existing?: Record<string, unknown>): string | undefined {
  if (metadata === undefined || metadata === null) return undefined;
  if (!isRecord(metadata)) return 'metadata must be an object';
  const { arcId } = metadata;
  if (arcId === undefined || arcId === null || typeof arcId === 'string' || arcId === existing?.arcId) return undefined;
  return 'metadata.arcId must be the id of an arc, as text (or null for none)';
}

/**
 * Why the confidence an event or an arc is given cannot be stored, or
 * undefined. It is `metadata.confidence`, a number from 0 to 1, or null for
 * none; one the entity already holds (`existing`, its metadata) may stay as it
 * is. A `confidence` beside the other fields, where a link has its own, was
 * dropped without a word: it is refused, saying where it belongs.
 */
export function confidenceProblem(data: object, existing?: Record<string, unknown>): string | undefined {
  const { confidence: misplaced, metadata } = data as { confidence?: unknown; metadata?: unknown };
  if (misplaced !== undefined)
    return 'confidence belongs in metadata: give it as metadata.confidence, a number from 0 to 1';
  const confidence = isRecord(metadata) ? metadata.confidence : undefined;
  if (confidence === undefined || confidence === null || isScore(confidence)) return undefined;
  if (existing && 'confidence' in existing && sameValue(confidence, existing.confidence)) return undefined;
  return 'metadata.confidence must be a number from 0 to 1 (or null for none)';
}

/** Refuse an event or an arc with a confidence that cannot be stored ({@link confidenceProblem}). */
export function assertConfidence(data: object, existing?: Record<string, unknown>): void {
  const problem = confidenceProblem(data, existing);
  if (!problem) return;
  const { confidence, metadata } = data as { confidence?: unknown; metadata?: { confidence?: unknown } };
  if (confidence !== undefined) throw new ValidationError(problem, 'confidence', confidence);
  throw new ValidationError(problem, 'metadata.confidence', metadata?.confidence);
}

/**
 * Refuse a request's new entity (`isNew`) or edit whose id, metadata or
 * confidence cannot be stored: a 400, before anything reads them.
 */
export function assertEntityFields(
  data: { id?: unknown; metadata?: unknown },
  { isNew, existing }: { isNew: boolean; existing?: Record<string, unknown> }
): void {
  const problem = isNew ? suppliedIdProblem(data.id) : undefined;
  if (problem) throw new ValidationError(problem, 'id', data.id);
  const inMetadata = metadataProblem(data.metadata, existing);
  if (inMetadata) throw new ValidationError(inMetadata, 'metadata', data.metadata);
  assertConfidence(data, existing);
}

/** The arcs an event's metadata places it in: `arcId`, and the older `arc_ids`. */
export function arcsOf(metadata: unknown): string[] {
  if (!metadata || typeof metadata !== 'object') return [];
  const { arcId, arc_ids: arcIds } = metadata as { arcId?: unknown; arc_ids?: unknown };
  const named = typeof arcId === 'string' && arcId !== '' ? [arcId] : [];
  if (Array.isArray(arcIds))
    for (const id of arcIds) if (typeof id === 'string' && id !== '' && !named.includes(id)) named.push(id);
  return named;
}

/** An event's metadata without some of the arcs it names; the same object when it names none of them. */
export function withoutArcs(
  metadata: Record<string, unknown> | undefined,
  gone: (arcId: string) => boolean
): Record<string, unknown> | undefined {
  if (!metadata) return metadata;
  const isGone = (id: unknown): boolean => typeof id === 'string' && id !== '' && gone(id);
  const { arcId, arc_id: arcIdOld, arc_ids: arcIds } = metadata;
  const listed = Array.isArray(arcIds) && arcIds.some(isGone);
  if (!isGone(arcId) && !isGone(arcIdOld) && !listed) return metadata;
  const out = { ...metadata };
  if (isGone(arcId)) delete out.arcId;
  if (isGone(arcIdOld)) delete out.arc_id;
  if (listed) {
    const kept = (arcIds as unknown[]).filter((id) => !isGone(id));
    if (kept.length > 0) out.arc_ids = kept;
    else delete out.arc_ids;
  }
  return out;
}

/** An arc, as an event is judged against it. */
export interface ArcSpan {
  readonly id: string;
  readonly name: string;
  readonly start?: Date;
  readonly end?: Date;
}

/** An event, as it is judged against the arcs it names. */
export interface PlacedEvent {
  readonly id: string;
  readonly description?: string;
  readonly time?: Date;
  /** Its metadata, for how much of its date is known. */
  readonly metadata?: unknown;
  readonly arcs: readonly string[];
}

const moment = (value: Date | string | null | undefined): Date | undefined =>
  value === undefined || value === null ? undefined : toInstant(value);

export function placedEvent(event: {
  id?: string;
  description?: string;
  timestamp?: Date | string;
  metadata?: unknown;
}): PlacedEvent {
  return {
    id: event.id ?? '',
    description: event.description,
    time: moment(event.timestamp),
    metadata: event.metadata,
    arcs: arcsOf(event.metadata),
  };
}

export function arcSpan(arc: {
  id: string;
  name: string;
  start_time?: Date | string;
  end_time?: Date | string;
}): ArcSpan {
  return { id: arc.id, name: arc.name, start: moment(arc.start_time), end: moment(arc.end_time) };
}

/** How far a moment lies outside an arc's span, in ms: 0 inside it, or when either is not known. */
export function distanceOutside(time: Date | undefined, arc: ArcSpan | null | undefined): AxisTime {
  const at = time === undefined ? null : toAxisTime(time);
  const start = arc?.start === undefined ? null : toAxisTime(arc.start);
  const end = arc?.end === undefined ? null : toAxisTime(arc.end);
  if (at === null || start === null || end === null) return 0n;
  if (at < start) return start - at;
  return at > end ? at - end : 0n;
}

export interface PlacementProblem {
  readonly event: PlacedEvent;
  readonly arcId: string;
  /** Set when the arc is there and the event lies outside it. */
  readonly arc?: ArcSpan;
  readonly kind: 'missing' | 'outside';
}

type ArcLookup = (id: string) => ArcSpan | null | undefined;

/**
 * Where an event does not fit the arcs it names: an arc the graph does not
 * hold, or one whose span the event's date is outside.
 *
 * With `before`, the event and the arcs as they were, only what the change
 * makes wrong or worse: an event already outside the same arc, and now no
 * further from it, or one that already named an arc that is gone, is let
 * through, so a graph that held one before the rule can still be edited.
 */
export function placementProblems(
  event: PlacedEvent,
  arcOf: ArcLookup,
  before?: { event: PlacedEvent; arcOf: ArcLookup }
): PlacementProblem[] {
  const problems: PlacementProblem[] = [];
  for (const arcId of event.arcs) {
    const arc = arcOf(arcId);
    const was = before?.event.arcs.includes(arcId) ? before : undefined;
    if (!arc) {
      if (was && !was.arcOf(arcId)) continue;
      problems.push({ event, arcId, kind: 'missing' });
      continue;
    }
    const outside = distanceOutside(event.time, arc);
    if (outside === 0n) continue;
    if (was && outside <= distanceOutside(was.event.time, was.arcOf(arcId))) continue;
    problems.push({ event, arcId, arc, kind: 'outside' });
  }
  return problems;
}

/** How a message names a moment (`momentText` of the arc hierarchy). */
type When = (date: Date | undefined, metadata?: unknown) => string;

/** How a message names an event: by its description, shortened, else its id. */
function nameOf(event: PlacedEvent): string {
  return shortName(event.description?.trim() || event.id);
}

/** What one placement problem says. */
export function placementMessage(problem: PlacementProblem, when: When): string {
  const { event, arc } = problem;
  if (!arc) return `Event "${nameOf(event)}" is placed in arc "${problem.arcId}", which is not an arc of this graph`;
  return `Event "${nameOf(event)}" (${when(event.time, event.metadata)}) falls outside arc "${shortName(arc.name)}" (${when(arc.start)} to ${when(arc.end)})`;
}

/** Refuse a write that leaves an event where it does not fit, saying what to do about it. */
export function refusePlacement(problems: readonly PlacementProblem[], when: When): void {
  const first = problems[0];
  if (!first) return;
  if (first.kind === 'missing') {
    throw new ValidationError(
      `${placementMessage(first, when)}. Name an existing arc, or leave metadata.arcId out.`,
      'metadata.arcId',
      first.arcId
    );
  }
  throw new TemporalConstraintError(
    `${placementMessage(first, when)}. Give it a date within the arc, or take it out of the arc.`,
    first.event.id || undefined,
    first.arcId
  );
}

/** How many of the events an arc would leave behind its refusal names. */
const NAMED_EVENTS = 5;

/** Refuse a change to arcs' spans that leaves events of theirs outside them, naming the events. */
export function refuseArcSpan(problems: readonly PlacementProblem[], when: When): void {
  const first = problems[0];
  if (!first?.arc) return refusePlacement(problems, when);
  const arc = first.arc;
  const left = problems.filter((problem) => problem.arcId === first.arcId);
  const named = left
    .slice(0, NAMED_EVENTS)
    .map(({ event }) => `"${nameOf(event)}" (${when(event.time, event.metadata)})`);
  const more = left.length - named.length;
  throw new TemporalConstraintError(
    `Arc "${shortName(arc.name)}" cannot run from ${when(arc.start)} to ${when(arc.end)}: ` +
      `${left.length === 1 ? '1 event in it would fall' : `${left.length} events in it would fall`} outside: ` +
      `${named.join(', ')}${more > 0 ? ` and ${more} more` : ''}. ` +
      `Choose dates that include ${left.length === 1 ? 'it' : 'them'}, or first move ${left.length === 1 ? 'it' : 'them'} or take ${left.length === 1 ? 'it' : 'them'} out of the arc.`,
    undefined,
    arc.id
  );
}

/** Whether two field values are the same: dates by their moment, the rest as JSON, whatever order their keys are in. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Date || b instanceof Date) {
    const [x, y] = [toAxisTime(a as Date), toAxisTime(b as Date)];
    return x !== null && x === y;
  }
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
  if (!isRecord(a) || !isRecord(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => key in b && sameValue(a[key], b[key]));
}

/** What judging an event's place needs of its graph. */
export interface PlacementReaders {
  arcRepository: {
    findById(id: string): Promise<{ id: string; name: string; start_time: Date; end_time: Date } | null>;
  };
  /** How messages name a moment; called only for a refusal. */
  when: () => Promise<When>;
}

/** The placement problems of an event a write leaves as `event`; `before` is it as it was, for an edit. */
export async function readPlacementProblems(
  { arcRepository }: Pick<PlacementReaders, 'arcRepository'>,
  event: PlacedEvent,
  before?: PlacedEvent
): Promise<PlacementProblem[]> {
  if (event.arcs.length === 0) return [];
  const arcs = new Map<string, ArcSpan | null>();
  for (const id of event.arcs) {
    const arc = await arcRepository.findById(id);
    arcs.set(id, arc ? arcSpan(arc) : null);
  }
  const arcOf: ArcLookup = (id) => arcs.get(id);
  return placementProblems(event, arcOf, before ? { event: before, arcOf } : undefined);
}

/** Refuse a write of one event that leaves it where it does not fit (see {@link placementProblems}). */
export async function assertEventPlacement(
  readers: PlacementReaders,
  event: PlacedEvent,
  before?: PlacedEvent
): Promise<void> {
  const problems = await readPlacementProblems(readers, event, before);
  if (problems.length > 0) refusePlacement(problems, await readers.when());
}

/**
 * Refuse a new event's or arc's given id that a link of the graph holds: ids
 * are one set across a graph's document, which the importer refuses a repeat
 * in. (An id an event or an arc holds is refused by the repositories.)
 */
export async function assertIdNotALinks(
  id: unknown,
  links: { getAllRelationships(): Promise<ReadonlyArray<{ id?: string }>> }
): Promise<void> {
  if (typeof id !== 'string' || id === '') return;
  const taken = (await links.getAllRelationships()).some((link) => link.id === id);
  if (taken) throw new ValidationError(`The id "${id}" is already used by a link in this graph`, 'id', id);
}
