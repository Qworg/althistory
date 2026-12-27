/**
 * The pressures a person has kept, and the ones the graph suggests beside them.
 *
 * Detecting (`pressureDetection.ts`) writes nothing: a pressure it finds is a
 * suggestion. A kept one is a record of the graph, in its version history,
 * its exports, copies and merges, linked to the events it rests on and the
 * arcs it acts on, until it is removed. Pressures are held in the version
 * store alone; the live store has none.
 *
 * Run what writes as the only write on the graph (`withGraphWrite`): it checks
 * what is there, then writes.
 */

import { type AxisTime, toAxisTime, type WorldCalendarSet } from '@althistory/calendar';
import type { Container } from '../container';
import type { Arc } from '../models/Arc';
import type { Event } from '../models/Event';
import type { EntityChanges, ResolvedGraphData } from '../repositories/VersionRepository';
import { type IInferredPressure, InferredPressure, type PressureType } from '../models/InferredPressure';
import { IntegrityError, NotFoundError, ValidationError } from '../utils/errors';
import { checkTextLimits } from '../utils/inputLimits';
import { entry, findDeletion, unreadableDeletion } from './deletionHistory';
import { arcsOf, isScore, suppliedIdProblem } from './entityRules';
import { currentDescription, type Dated, isOwnSentence, pressureId, restingOn, surestFirst } from './pressureDetection';

export const PRESSURE_TYPES: readonly PressureType[] = ['social', 'economic', 'political', 'environmental'];

export function isPressureType(value: unknown): value is PressureType {
  return (PRESSURE_TYPES as readonly unknown[]).includes(value);
}

export interface PressureRecord extends IInferredPressure {
  /** `kept`: a record of the graph. `suggested`: found by rule just now, and stored nowhere. */
  status: 'kept' | 'suggested';
  /** Not to be relied on: only suggested, or kept with a confidence below one half or with none of its events left. */
  tentative: boolean;
  /** The arcs it acts on. */
  affected_arc_ids: string[];
}

type PressureContainer = Pick<
  Container,
  'graphRepository' | 'graphScopedRepositories' | 'graphWriteVersioningService' | 'inferenceService'
>;

const texts = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

function recordOf(pressure: InferredPressure, status: PressureRecord['status'], arcIds: string[]): PressureRecord {
  return {
    ...pressure.toJSON(),
    affected_arc_ids: arcIds,
    status,
    tentative: status === 'suggested' || pressure.isTentative() || pressure.evidence_event_ids.length === 0,
  };
}

/** A stored pressure as it is read: what its events say of it is read from them, so an edited event shows. */
function keptRecord(
  id: string,
  data: Record<string, unknown>,
  events: ReadonlyMap<string, Event>,
  calendar: WorldCalendarSet | undefined
): PressureRecord {
  const ids = texts(data.evidence_event_ids);
  const rests = ids.flatMap((eventId) => events.get(eventId) ?? []);
  const type = isPressureType(data.pressure_type) ? data.pressure_type : 'social';
  const description = String(data.description ?? '').trim() || 'A pressure without a description';
  const pressure = new InferredPressure({
    id,
    description: currentDescription(description, type, rests, calendar),
    confidence_score: isScore(data.confidence_score) ? data.confidence_score : 0,
    pressure_type: type,
    evidence_event_ids: ids,
    ...restingOn(rests),
  });
  return recordOf(pressure, 'kept', texts(data.affected_arc_ids));
}

/**
 * The arcs a pressure acts on: those its events are placed in, or where none
 * is placed in any, those whose span holds the whole of its time.
 */
function arcsActedOn(events: readonly Event[], arcs: readonly Arc[]): string[] {
  const named = new Set(events.flatMap((event) => arcsOf(event.metadata)));
  const placed = arcs.filter((arc) => named.has(arc.id));
  if (placed.length > 0) return placed.map((arc) => arc.id);
  const times = events.map((event) => toAxisTime(event.timestamp)).filter((time): time is AxisTime => time !== null);
  if (times.length === 0) return [];
  const [start, end] = [times.reduce((a, b) => (b < a ? b : a)), times.reduce((a, b) => (b > a ? b : a))];
  return arcs
    .filter((arc) => {
      const [from, to] = [toAxisTime(arc.start_time), toAxisTime(arc.end_time)];
      return from !== null && to !== null && from <= start && to >= end;
    })
    .map((arc) => arc.id);
}

/**
 * The pressures whose description is the detection's sentence, with their time
 * as `after` writes it, for a graph given that calendar instead of `before`:
 * once it has it, nobody could tell the old one's dates from a person's words.
 */
export function pressuresRedated(
  { events, pressures }: Pick<ResolvedGraphData, 'events' | 'pressures'>,
  moved: ReadonlyMap<string, Record<string, unknown>>,
  before: WorldCalendarSet | null,
  after: WorldCalendarSet | null
): EntityChanges['modified'] {
  return Object.entries(pressures as Record<string, Record<string, unknown>>).flatMap(([id, pressure]) => {
    const { description, pressure_type: type } = pressure;
    if (typeof description !== 'string' || !isPressureType(type)) return [];
    const rests = texts(pressure.evidence_event_ids).flatMap(
      (event) => (moved.get(event) ?? entry(events, event) ?? []) as Dated | []
    );
    const now = currentDescription(description, type, rests, after ?? undefined, before ?? undefined);
    return now === description ? [] : [{ type: 'pressure' as const, id, data: { ...pressure, description: now } }];
  });
}

/**
 * The data a merge compares with the target's (the source's, then each common
 * version's), with the detection's sentence in a pressure as the target has
 * it: a change of calendar on either side says it anew, which is no edit of a
 * person's. One the target lacks, or has in a person's words, is said in the
 * target's calendars.
 */
export async function sentencesAsOne(
  target: { data: ResolvedGraphData; calendar: WorldCalendarSet | null },
  others: ReadonlyArray<{ data: ResolvedGraphData; calendar: () => Promise<WorldCalendarSet | null> }>
): Promise<ResolvedGraphData[]> {
  type Pressures = Record<string, Record<string, unknown>>;
  const inTarget = target.calendar ?? undefined;
  const calendars = new Map<number, WorldCalendarSet | undefined>();
  const result = others.map(({ data }) => data);
  for (const id of new Set(others.flatMap(({ data }) => Object.keys(data.pressures)))) {
    const held = entry(target.data.pressures as Pressures, id);
    // As the target says it, or as the first of the others is said there.
    let sentence =
      typeof held?.description === 'string' && isOwnSentence(held.description, inTarget) ? held.description : undefined;
    for (const [index, { data, calendar }] of others.entries()) {
      const pressure = entry(data.pressures as Pressures, id);
      const { description, pressure_type: type } = pressure ?? {};
      if (typeof description !== 'string' || !isPressureType(type) || description === sentence) continue;
      if (!calendars.has(index)) calendars.set(index, (await calendar()) ?? undefined);
      const writtenIn = calendars.get(index);
      if (!isOwnSentence(description, writtenIn) && !isOwnSentence(description, inTarget)) continue;
      if (sentence === undefined) {
        const rests = texts(pressure!.evidence_event_ids).flatMap(
          (event) => (entry(data.events, event) ?? []) as Dated | []
        );
        sentence = rests.length > 0 ? currentDescription(description, type, rests, inTarget, writtenIn) : description;
        if (sentence === description) continue;
      }
      const now = result[index]!;
      result[index] = { ...now, pressures: { ...now.pressures, [id]: { ...pressure, description: sentence } } };
    }
  }
  return result;
}

/** Whether a suggestion says what a kept pressure says: the same kind, on at least half of the same events. */
function saysTheSame(suggested: InferredPressure, kept: PressureRecord): boolean {
  if (suggested.pressure_type !== kept.pressure_type) return false;
  const held = new Set(kept.evidence_event_ids);
  const shared = suggested.evidence_event_ids.filter((id) => held.has(id)).length;
  return shared * 2 >= suggested.evidence_event_ids.length;
}

/**
 * Every pressure of a graph, the surest first: the kept ones, and unless only
 * those are asked for, what its events suggest that is not kept already.
 */
export async function readPressures(
  container: PressureContainer,
  graphId: string,
  calendar: WorldCalendarSet | undefined,
  status?: PressureRecord['status']
): Promise<PressureRecord[]> {
  const { eventRepository, arcRepository } = await container.graphScopedRepositories(graphId);
  const { pressures: stored } = await container.graphRepository.checkoutSelected(graphId, { pressures: 'all' });
  const events = await eventRepository.findAll();
  const byId = new Map(events.map((event) => [event.id, event]));
  const kept = Object.entries(stored).map(([id, data]) => keptRecord(id, data, byId, calendar));
  if (status === 'kept') return kept.sort(byConfidence);

  const arcs = await arcRepository.findAll();
  const found = await container.inferenceService.detectPressures(events, calendar);
  const suggested = found
    .filter((pressure) => !kept.some((record) => saysTheSame(pressure, record)))
    .map((pressure) => {
      const evidence = pressure.evidence_event_ids.flatMap((id) => byId.get(id) ?? []);
      const record = recordOf(pressure, 'suggested', arcsActedOn(evidence, arcs));
      return { ...record, id: freeId(record.id, (id) => entry(stored, id) !== undefined) };
    });
  return (status === 'suggested' ? suggested : [...kept, ...suggested]).sort(byConfidence);
}

/**
 * The id a suggestion goes by. A kept pressure can hold the id made from its
 * events while it says something else: it has lost some of them since it was
 * kept, or it was kept under that id with another kind.
 */
function freeId(id: string, taken: (id: string) => boolean): string {
  let free = id;
  for (let n = 2; taken(free); n++) free = `${id}_${n}`;
  return free;
}

const byConfidence = (a: PressureRecord, b: PressureRecord): number =>
  surestFirst(a, b) || (a.status === b.status ? 0 : a.status === 'kept' ? -1 : 1);

/** A list of ids a body gives, each once; refused when it is not one. */
function idList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((id) => typeof id === 'string' && id !== '')) {
    throw new ValidationError(`${field} must be a list of ids`, field, value);
  }
  return [...new Set(value as string[])];
}

/** Whether a stored pressure is of this kind and rests on these events. */
function isAbout(stored: Record<string, unknown>, type: PressureType, eventIds: readonly string[]): boolean {
  const held = new Set(texts(stored.evidence_event_ids));
  return stored.pressure_type === type && held.size === eventIds.length && eventIds.every((id) => held.has(id));
}

/** Store a pressure in the graph: one it suggested, or one a person or a program puts into words itself. */
export async function keepPressure(
  container: PressureContainer,
  graphId: string,
  body: unknown,
  calendar: WorldCalendarSet | undefined
): Promise<PressureRecord> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ValidationError('The body must be a pressure', undefined, body);
  }
  const given = body as Record<string, unknown>;
  const { pressure_type: type, description, confidence_score: confidence } = given;
  if (!isPressureType(type)) {
    throw new ValidationError(`pressure_type must be one of: ${PRESSURE_TYPES.join(', ')}`, 'pressure_type', type);
  }
  if (typeof description !== 'string' || description.trim() === '') {
    throw new ValidationError('description is required', 'description', description);
  }
  checkTextLimits(given, ['description']);
  if (!isScore(confidence)) {
    throw new ValidationError('confidence_score must be a number from 0 to 1', 'confidence_score', confidence);
  }
  const eventIds = idList(given.evidence_event_ids, 'evidence_event_ids');
  if (eventIds.length === 0) {
    throw new ValidationError('evidence_event_ids must name at least one event', 'evidence_event_ids', eventIds);
  }
  const idProblem = suppliedIdProblem(given.id);
  if (idProblem) throw new ValidationError(idProblem, 'id', given.id);

  const { eventRepository, arcRepository, causalService } = await container.graphScopedRepositories(graphId);
  const events: Event[] = [];
  for (const id of eventIds) {
    const event = await eventRepository.findById(id);
    if (!event) throw new NotFoundError(`Event with ID ${id} is not in this graph`, 'Event', id);
    events.push(event);
  }
  const arcs = await arcRepository.findAll();
  let arcIds: string[];
  if (given.affected_arc_ids === undefined || given.affected_arc_ids === null) {
    arcIds = arcsActedOn(events, arcs);
  } else {
    arcIds = idList(given.affected_arc_ids, 'affected_arc_ids');
    const gone = arcIds.find((id) => !arcs.some((arc) => arc.id === id));
    if (gone !== undefined) throw new NotFoundError(`Arc with ID ${gone} is not in this graph`, 'Arc', gone);
  }

  const { pressures } = await container.graphRepository.checkoutSelected(graphId, { pressures: 'all' });
  let id = given.id as string | null | undefined;
  if (id === undefined || id === null) {
    id = pressureId(type, eventIds);
    // Without an id of its own it is the one made from its events, unless another pressure has that.
    id = freeId(id, (each) => {
      const held = entry(pressures, each);
      return held !== undefined && !isAbout(held, type, eventIds);
    });
  }
  if (entry(pressures, id)) throw new IntegrityError(`Pressure ${id} is kept already`, 'pressure_exists');
  await assertIdIsFree(id, { eventRepository, arcs, causalService });

  const data = {
    id,
    description: description.trim(),
    confidence_score: confidence,
    pressure_type: type,
    evidence_event_ids: eventIds,
    affected_arc_ids: arcIds,
  };
  await container.graphWriteVersioningService.recordPressure(graphId, id, data);
  return keptRecord(id, data, new Map(events.map((event) => [event.id, event])), calendar);
}

/** Ids are one set across a graph's document, which the importer refuses a repeat in. */
async function assertIdIsFree(
  id: string,
  among: {
    eventRepository: { findById(id: string): Promise<unknown> };
    arcs: readonly Arc[];
    causalService: { getAllRelationships(): Promise<ReadonlyArray<{ id?: string }>> };
  }
): Promise<void> {
  const taken = (await among.eventRepository.findById(id))
    ? 'an event'
    : among.arcs.some((arc) => arc.id === id)
      ? 'an arc'
      : (await among.causalService.getAllRelationships()).some((link) => link.id === id)
        ? 'a link'
        : null;
  if (taken) throw new ValidationError(`The id "${id}" is already used by ${taken} in this graph`, 'id', id);
}

/** The ids of the pressures a graph keeps, read at most once, and only when asked for. */
export function keptPressureIds(
  graphRepository: Pick<Container['graphRepository'], 'getHeadIds'>,
  graphId: string
): () => Promise<ReadonlySet<string>> {
  let ids: Promise<ReadonlySet<string>> | undefined;
  return () => (ids ??= graphRepository.getHeadIds(graphId, 'pressure').then((found) => new Set(found)));
}

/** Refuse a new event's or arc's given id that a kept pressure holds. */
export async function assertIdNotAPressures(id: unknown, kept: () => Promise<ReadonlySet<string>>): Promise<void> {
  if (typeof id !== 'string' || id === '') return;
  if ((await kept()).has(id)) {
    throw new ValidationError(`The id "${id}" is already used by a pressure in this graph`, 'id', id);
  }
}

/**
 * Refuse to bring an event, an arc or a link back under an id that a pressure
 * has been kept under since: which pressure, and what to do about it.
 */
export async function assertNoPressureInTheWay(
  container: Pick<Container, 'graphRepository' | 'graphScopedRepositories' | 'graphWriteVersioningService'>,
  graphId: string,
  id: string,
  what: 'event' | 'arc' | 'link'
): Promise<void> {
  const { graphRepository } = container;
  if (!(await graphRepository.getHeadIds(graphId, 'pressure')).includes(id)) return;
  const stored = entry((await graphRepository.checkoutSelected(graphId, { pressures: [id] })).pressures, id);
  let named = 'a kept pressure whose record cannot be read';
  if (stored) {
    const { eventRepository } = await container.graphScopedRepositories(graphId);
    const events = await Promise.all(texts(stored.evidence_event_ids).map((each) => eventRepository.findById(each)));
    const byId = new Map(events.flatMap((event) => (event ? [[event.id, event] as const] : [])));
    const calendar = await container.graphWriteVersioningService.calendarOf(graphId);
    named = `the kept pressure “${keptRecord(id, stored, byId, calendar).description}”`;
  }
  throw new ValidationError(
    `The id of this ${what} ("${id}") is now used by ${named}. Remove that pressure, then restore the ${what}.`,
    'id',
    id
  );
}

/** Take a kept pressure out of the graph. Its events and arcs stay as they are. */
export async function removePressure(container: PressureContainer, graphId: string, id: string): Promise<void> {
  // By its id in the head: one whose record is damaged can be removed too.
  const kept = await container.graphRepository.getHeadIds(graphId, 'pressure');
  if (!kept.includes(id)) throw new NotFoundError(`No pressure with ID ${id} is kept in this graph`, 'Pressure', id);
  await container.graphWriteVersioningService.recordDeletion(graphId, 'pressure', id);
}

export interface RestoredPressure {
  pressure: PressureRecord;
  /** The version whose deletion this takes back. */
  deletedInVersion: number;
}

/** Put a removed pressure back under the same id, without the events and arcs that have gone since. */
export async function restoreRemovedPressure(
  container: PressureContainer,
  graphId: string,
  id: string,
  calendar: WorldCalendarSet | undefined
): Promise<RestoredPressure> {
  const { graphRepository } = container;
  const inHead = await graphRepository.checkoutSelected(graphId, { pressures: [id] });
  if (entry(inHead.pressures, id)) {
    throw new IntegrityError(`Pressure ${id} is in the graph: there is nothing to restore`, 'pressure_exists');
  }
  const deletion = await findDeletion(graphRepository, graphId, 'pressure', id, {
    a: 'a pressure',
    resource: 'Pressure',
  });
  const what = `Pressure ${id}`;
  const before = await graphRepository
    .checkoutSelected(graphId, { pressures: [id] }, { strict: true }, deletion.from)
    .catch((error: unknown) => {
      throw unreadableDeletion(graphId, what, deletion.from, error);
    });
  const stored = entry(before.pressures, id);
  if (!stored) throw unreadableDeletion(graphId, what, deletion.from);

  const { eventRepository, arcRepository, causalService } = await container.graphScopedRepositories(graphId);
  const arcs = await arcRepository.findAll();
  await assertIdIsFree(id, { eventRepository, arcs, causalService });
  const events = new Map<string, Event>();
  for (const eventId of texts(stored.evidence_event_ids)) {
    const event = await eventRepository.findById(eventId);
    if (event) events.set(eventId, event);
  }
  const { description, pressure_type: type } = stored;
  const data = {
    ...stored,
    // The detection's sentence, in the calendars the graph has now.
    ...(typeof description === 'string' && isPressureType(type)
      ? {
          description: currentDescription(
            description,
            type,
            [...events.values()],
            calendar,
            (await graphRepository.calendarAt(graphId, deletion.from)) ?? undefined
          ),
        }
      : {}),
    evidence_event_ids: [...events.keys()],
    affected_arc_ids: texts(stored.affected_arc_ids).filter((arcId) => arcs.some((arc) => arc.id === arcId)),
  };
  await container.graphWriteVersioningService.recordPressure(graphId, id, data, 'Restored a pressure');
  return { pressure: keptRecord(id, data, events, calendar), deletedInVersion: deletion.version };
}
