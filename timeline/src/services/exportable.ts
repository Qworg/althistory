/**
 * A graph's data as an export writes it: what an import takes back, always.
 *
 * Every write now keeps the rules the importer judges by (`entityRules.ts`),
 * but a graph can hold what was written before them, and its backup must still
 * restore. {@link settleGraph} finds every place a graph breaks a rule the
 * importer refuses, and says how the document settles it:
 *
 *   - an arc whose parent is missing, does not hold it or is below it goes to
 *     the top level, and the arcs under it move with it; an arc at a level
 *     that does not fit its parent takes the one that does;
 *   - an event dated outside the arc it is placed in leaves that arc;
 *   - a weight or a confidence that is no number from 0 to 1 is written as the
 *     default the app shows for it, 0.5 and 0.7;
 *   - what no import takes in any form (a link that joins nothing, runs
 *     backwards in time or closes a loop, a record whose id another holds) is
 *     left out.
 *
 * Nothing is lost: `metadata.adjustments` of the export holds the original
 * values of whatever it changed and, whole, every record it left out. The
 * graph itself is not changed.
 *
 * What the graph has but nobody can read (`unreadable`: a damaged or missing
 * file) is the one thing a document cannot hold. It is named there as left out,
 * with no record.
 *
 * The validation routes judge by the same findings (`problems`), so what they
 * pass is what an export writes unchanged and an import takes as it is. The
 * test that holds the three to each other is `random-writes.test.ts`.
 */

import {
  type WorldCalendarSet,
  compareInstants,
  isoOfAxisTime,
  readWorldTimestamp,
  toAxisTime,
  toInstant,
} from '@althistory/calendar';
import { arcSpanProblem, isArcLevel } from '../models/Arc';
import type { ResolvedGraphData } from '../repositories/VersionRepository';
import { isTemporalInversion } from '../utils/causalOrder';
import { readImportedTime } from '../utils/importedTime';
import { LINK_TYPE_MESSAGE } from '../utils/inputLimits';
import { momentText } from './ArcHierarchyService';
import { stronglyConnected, successors } from './importPlan';
import {
  type ArcSpan,
  arcSpan,
  distanceOutside,
  isScore,
  placedEvent,
  placementMessage,
  placementProblems,
  withoutArcs,
} from './entityRules';

export type GraphRule =
  | 'id_shared'
  | 'event_fields'
  | 'event_within_arc'
  | 'arc_fields'
  | 'arc_order'
  | 'arc_parent_missing'
  | 'arc_within_parent'
  | 'arc_parent_cycle'
  | 'arc_level'
  | 'link_event_missing'
  | 'link_graph_missing'
  | 'link_self'
  | 'link_type'
  | 'link_fields'
  | 'link_score'
  | 'causal_order'
  | 'causal_cycle'
  | 'pressure_type'
  | 'pressure_reference'
  | 'reference_malformed';

export type GraphEntityType = 'event' | 'arc' | 'relationship' | 'pressure';

/** One place a graph breaks a rule the importer refuses. */
export interface GraphProblem {
  rule: GraphRule;
  entityType: GraphEntityType;
  entityId: string;
  message: string;
  details?: Record<string, unknown>;
}

/** A record the export wrote differently from how the graph holds it. */
export interface ChangedRecord {
  type: GraphEntityType;
  id: string;
  /** Why, a sentence each. */
  reasons: string[];
  /** The fields that were changed, as the graph holds them. */
  original: Record<string, unknown>;
}

/** A record the export left out of `data`, whole; `record` is null when it could not be read. */
export interface LeftOutRecord {
  type: GraphEntityType;
  id: string;
  reasons: string[];
  record: Record<string, unknown> | null;
}

/** What an export changed or left out so that it can be imported (`metadata.adjustments`). */
export interface ExportAdjustments {
  /** How many of each; one with none is left out. */
  counts: Partial<Record<AdjustmentCount, number>>;
  changed: ChangedRecord[];
  leftOut: LeftOutRecord[];
}

export type AdjustmentCount =
  | 'arcsLifted'
  | 'arcsRelevelled'
  | 'eventsUnplaced'
  | 'scoresReset'
  | 'otherChanges'
  | 'eventsLeftOut'
  | 'arcsLeftOut'
  | 'linksLeftOut'
  | 'pressuresLeftOut'
  | 'unreadable';

const COUNT_WORDS: ReadonlyArray<[AdjustmentCount, one: string, many: string]> = [
  ['arcsLifted', 'arc moved to the top level', 'arcs moved to the top level'],
  ['arcsRelevelled', 'arc given the level its parent implies', 'arcs given the level their parents imply'],
  [
    'eventsUnplaced',
    'event taken out of an arc its date is outside',
    'events taken out of arcs their dates are outside',
  ],
  [
    'scoresReset',
    'link given the default weight or confidence for one that is no number from 0 to 1',
    'links given the default weight or confidence for one that is no number from 0 to 1',
  ],
  [
    'otherChanges',
    'record with a value an import cannot read rewritten',
    'records with a value an import cannot read rewritten',
  ],
  ['eventsLeftOut', 'event left out', 'events left out'],
  ['arcsLeftOut', 'arc left out', 'arcs left out'],
  ['linksLeftOut', 'link left out', 'links left out'],
  ['pressuresLeftOut', 'pressure left out', 'pressures left out'],
];

/** Whether an entry of a document's `leftOut` is of a record nobody could read, and so nobody has. */
export const isUnreadableEntry = (entry: unknown): entry is Record<string, unknown> & { record: null } =>
  isRecord(entry) && entry.record === null;

/** What an export changed or left out so that it can be imported, a line each: "2 arcs moved to the top level". */
export function describeCounts(counts: ExportAdjustments['counts']): string[] {
  return COUNT_WORDS.flatMap(([name, one, many]) => {
    const count = counts[name];
    return Number.isInteger(count) && count! > 0 ? [`${count} ${count === 1 ? one : many}`] : [];
  });
}

const isCounts = (value: unknown): value is ExportAdjustments['counts'] => isRecord(value);

/**
 * The counts of the adjustments a document records, if it records any. The
 * document may be anyone's: how many records could not be read is what its
 * list says, not its number.
 */
export function adjustmentCounts(document: unknown): ExportAdjustments['counts'] | undefined {
  const adjustments = isRecord(document) && isRecord(document.metadata) ? document.metadata.adjustments : undefined;
  if (!isRecord(adjustments)) return undefined;
  const { unreadable: _said, ...counts } = isCounts(adjustments.counts) ? adjustments.counts : {};
  const unreadable = Array.isArray(adjustments.leftOut) ? adjustments.leftOut.filter(isUnreadableEntry).length : 0;
  if (describeCounts(counts).length === 0 && unreadable === 0) return undefined;
  return { ...counts, ...(unreadable > 0 ? { unreadable } : {}) };
}

/** Entries of a document's adjustments an import names one by one. */
const MAX_NAMED = 100;

/** `EXPORT_UNREADABLE` of what the export could not read, which no file has; `EXPORT_ADJUSTED` of the rest. */
export interface AdjustmentWarning {
  path: string;
  message: string;
  code: 'EXPORT_ADJUSTED' | 'EXPORT_UNREADABLE';
}

/**
 * What an import of a document says of its adjustments: what is lost, that the
 * file alone has the other originals, then each record, the lost ones first.
 */
export function adjustmentWarnings(metadata: unknown): AdjustmentWarning[] {
  const adjustments = isRecord(metadata) ? metadata.adjustments : undefined;
  if (!isRecord(adjustments)) return [];
  const path = '$.metadata.adjustments';
  const entries = (['changed', 'leftOut'] as const).flatMap((list) => {
    const records = adjustments[list];
    return (Array.isArray(records) ? records : []).flatMap((record: unknown, index): AdjustmentWarning[] => {
      if (!isRecord(record)) return [];
      const reasons = Array.isArray(record.reasons) ? record.reasons.filter(isText) : [];
      const what = `${String(record.type)} "${String(record.id)}"`;
      const said = list === 'changed' ? `The export changed ${what}` : `The export left out ${what}`;
      return [
        {
          path: `${path}.${list}[${index}]`,
          message: reasons.length > 0 ? `${said}: ${reasons.join('; ')}` : said,
          code: list === 'leftOut' && isUnreadableEntry(record) ? 'EXPORT_UNREADABLE' : 'EXPORT_ADJUSTED',
        },
      ];
    });
  });
  if (entries.length === 0) return [];
  const more = entries.length - MAX_NAMED;
  const lost = entries.filter(({ code }) => code === 'EXPORT_UNREADABLE');
  const kept = entries.filter(({ code }) => code === 'EXPORT_ADJUSTED');
  return [
    ...(lost.length > 0
      ? [
          {
            path,
            code: 'EXPORT_UNREADABLE' as const,
            message:
              `The export could not read ${lost.length} of the records of the graph this file came from, so the file ` +
              'does not have them. Look for them in an older export or a backup',
          },
        ]
      : []),
    ...(kept.length > 0
      ? [
          {
            path,
            code: 'EXPORT_ADJUSTED' as const,
            message:
              'The graph this file came from broke rules an import checks, so the export changed or left out ' +
              `${kept.length} of its records. Keep the file: their originals are only in its metadata.adjustments`,
          },
        ]
      : []),
    ...[...lost, ...kept].slice(0, MAX_NAMED),
    ...(more > 0
      ? [
          {
            path,
            // The lost ones come first: with any of the others there, those are what is cut off.
            code: kept.length > 0 ? ('EXPORT_ADJUSTED' as const) : ('EXPORT_UNREADABLE' as const),
            message: `And ${more} more, listed in the file's metadata.adjustments`,
          },
        ]
      : []),
  ];
}

export interface SettleOptions {
  graphId: string;
  /** Every arc of the graph, when `data` is a part of it: an event is judged by the arcs it is in, there or not. */
  arcs?: ResolvedGraphData['arcs'];
  /** What the graph has but could not be read: not in `data`, and named as left out. */
  unreadable?: ReadonlyArray<{ type: GraphEntityType; id: string }>;
  /** `data` is what filters took: whether they would take an unreadable record is not known. */
  filtered?: boolean;
  /** The graph's world calendars, for reading its dates and naming them. */
  calendar?: WorldCalendarSet;
  /** The other graphs its links name that do not exist ({@link missingGraphs}). */
  missingGraphs?: ReadonlySet<string>;
  /** How a problem names a moment, in place of the API's way (a world's date, then ISO 8601). */
  when?: (date: Date) => string;
  /**
   * Find every fault of a record, also what an export has no need to look at
   * once it has left the record out or moved it. For the problems alone: the
   * data and the adjustments are then not a document's.
   */
  everyFault?: boolean;
}

export interface SettledGraph {
  /** The graph's data as it can be imported: the same object when there was nothing to settle. */
  data: ResolvedGraphData;
  problems: GraphProblem[];
  adjustments?: ExportAdjustments;
}

type Entity = Record<string, unknown>;
type Kind = 'events' | 'arcs' | 'relationships' | 'pressures';
type When = ReturnType<typeof momentText>;

const TYPE_OF = { events: 'event', arcs: 'arc', relationships: 'relationship', pressures: 'pressure' } as const;
const NAME_OF = { event: 'an event', arc: 'an arc', relationship: 'a link', pressure: 'a pressure' } as const;
const LEFT_OUT_COUNT = {
  event: 'eventsLeftOut',
  arc: 'arcsLeftOut',
  relationship: 'linksLeftOut',
  pressure: 'pressuresLeftOut',
} as const;

/** What a read shows for a link's score when the stored one is no score (`CausalService`). */
const SCORE_DEFAULTS = { weight: 0.5, confidence: 0.7 } as const;
const LINK_TYPES = ['direct', 'indirect', 'contributory'];
const PRESSURE_TYPES = ['economic', 'social', 'environmental', 'political'];

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const isRecord = (value: unknown): value is Entity =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const has = (record: object, id: string): boolean => Object.prototype.hasOwnProperty.call(record, id);

/** The parent an arc names: its own field, else what its metadata records (the order the export and the import read). */
function parentOf(arc: Entity): string | null {
  if (typeof arc.parent_arc_id === 'string' && arc.parent_arc_id !== '') return arc.parent_arc_id;
  const recorded = isRecord(arc.metadata) ? arc.metadata.parentArcId : undefined;
  return typeof recorded === 'string' && recorded !== '' ? recorded : null;
}

/** The other graph a link's end or a reference names, if any. */
const graphOf = (link: Entity, end: 'cause' | 'effect', graphId: string): unknown => {
  const named = link[`${end}GraphId`];
  return named === undefined || named === null || named === '' || named === graphId ? undefined : named;
};

/** Whether a metadata's reference says which entity of which graph it is to: the export drops one that does not. */
function namesAnEntity(reference: unknown): boolean {
  if (!isRecord(reference)) return false;
  const { referencedGraphId, referencedEntityId, referencedEntityType } = reference;
  return (
    typeof referencedGraphId === 'string' &&
    referencedGraphId !== '' &&
    typeof referencedEntityId === 'string' &&
    referencedEntityId !== '' &&
    (referencedEntityType === 'event' || referencedEntityType === 'arc')
  );
}

/** Metadata an older version kept as JSON text, read. */
function readMetadata(metadata: unknown): unknown {
  if (typeof metadata !== 'string') return metadata;
  try {
    return JSON.parse(metadata) as unknown;
  } catch {
    return metadata;
  }
}

/**
 * The graphs the links of `data` name that are not there: an import refuses
 * such a link. (A reference in an entity's metadata joins nothing, so an
 * import takes one it cannot resolve, and an export says no more of it than
 * the caller may know.)
 */
export async function missingGraphs(
  data: ResolvedGraphData,
  graphId: string,
  exists: (graphId: string) => Promise<boolean>
): Promise<Set<string>> {
  const named = new Set<string>();
  for (const link of Object.values(data.relationships) as Entity[]) {
    for (const end of ['cause', 'effect'] as const) {
      const other = graphOf(link, end, graphId);
      if (typeof other === 'string') named.add(other);
    }
  }
  const missing = new Set<string>();
  for (const id of named) if (!(await exists(id).catch(() => false))) missing.add(id);
  return missing;
}

class Settler {
  readonly problems: GraphProblem[] = [];
  private readonly when: When;
  private readonly changed = new Map<string, ChangedRecord>();
  private readonly leftOut = new Map<string, LeftOutRecord>();
  private readonly counts: ExportAdjustments['counts'] = {};
  /** See `timeOf`. */
  private readonly times = new Map<string, Date>();
  /** Why a record cannot be in a document, by `kind:id`, though `everyFault` keeps it to look at the rest. */
  private readonly unusable = new Map<string, string>();
  /** Each kind's records as the document will have them; one that is left out is not here. */
  private readonly now: Record<Kind, Map<string, Entity>>;

  constructor(
    private readonly data: ResolvedGraphData,
    private readonly options: SettleOptions
  ) {
    // A date alone where that is all there is to say.
    const when = momentText(options.calendar);
    const shown = options.when;
    this.when = shown
      ? (date) => (date ? shown(date) : when(date))
      : (date) => when(date).replace('T00:00:00.000Z', '');
    const kept = (kind: Kind): Map<string, Entity> => new Map(Object.entries(data[kind] as Record<string, Entity>));
    this.now = {
      events: kept('events'),
      arcs: kept('arcs'),
      relationships: kept('relationships'),
      pressures: kept('pressures'),
    };
  }

  /** Settle the graph, with a pause between the rules, where a caller may let others in. */
  *run(): Generator<undefined, SettledGraph> {
    this.nameUnreadable();
    this.settleIds();
    this.settleEvents();
    yield;
    this.settleArcs();
    yield;
    this.settlePlacement();
    yield;
    this.settleLinks();
    yield;
    this.settleLoops();
    this.settleScores();
    this.settlePressures();
    if (this.changed.size === 0 && this.leftOut.size === 0) return { data: this.data, problems: this.problems };
    return {
      data: {
        ...this.data,
        events: Object.fromEntries(this.now.events),
        arcs: Object.fromEntries(this.now.arcs),
        relationships: Object.fromEntries(this.now.relationships),
        pressures: Object.fromEntries(this.now.pressures),
      } as ResolvedGraphData,
      problems: this.problems,
      adjustments: {
        counts: this.counts,
        changed: [...this.changed.values()],
        leftOut: [...this.leftOut.values()],
      },
    };
  }

  private count(name: AdjustmentCount): void {
    this.counts[name] = (this.counts[name] ?? 0) + 1;
  }

  private problem(rule: GraphRule, kind: Kind, id: string, message: string, details?: Record<string, unknown>): string {
    this.problems.push({ rule, entityType: TYPE_OF[kind], entityId: id, message, ...(details ? { details } : {}) });
    return message;
  }

  /** Write a record with other values, keeping the ones it had. */
  private change(kind: Kind, id: string, values: Entity, reason: string): void {
    const type = TYPE_OF[kind];
    const current = this.now[kind].get(id)!;
    const stored = (this.data[kind] as Record<string, Entity>)[id];
    this.now[kind].set(id, { ...current, ...values });
    const key = `${kind}:${id}`;
    const change = this.changed.get(key) ?? { type, id, reasons: [], original: {} };
    if (!change.reasons.includes(reason)) change.reasons.push(reason);
    // JSON has no `undefined`: a field the graph does not have is null here.
    for (const field of Object.keys(values)) change.original[field] = stored[field] ?? null;
    this.changed.set(key, change);
  }

  /**
   * Leave a record out of the document. Not while every fault is looked for,
   * unless it cannot be read: false then, and its other rules are checked too.
   */
  private leave(kind: Kind, id: string, reasons: string[], readable = true): boolean {
    this.unusable.set(`${kind}:${id}`, reasons.join('; '));
    if (this.options.everyFault && readable) return false;
    this.leftOut.set(`${kind}:${id}`, {
      type: TYPE_OF[kind],
      id,
      reasons,
      record: { ...(this.data[kind] as Record<string, Entity>)[id], id },
    });
    this.changed.delete(`${kind}:${id}`);
    this.now[kind].delete(id);
    this.count(LEFT_OUT_COUNT[TYPE_OF[kind]]);
    return true;
  }

  private nameUnreadable(): void {
    const { unreadable = [], filtered } = this.options;
    for (const { type, id } of unreadable) {
      const reason =
        `The ${type === 'relationship' ? 'link' : type} ${id} could not be read: its file is damaged or missing` +
        (filtered ? '. Whether the filters would have taken it is not known' : '');
      this.leftOut.set(`unreadable:${type}:${id}`, { type, id, reasons: [reason], record: null });
      this.count('unreadable');
    }
  }

  private isUnreadable(type: GraphEntityType, id: unknown): boolean {
    return this.leftOut.has(`unreadable:${type}:${String(id)}`);
  }

  /** Whether the document has a record another one names. */
  private holds(kind: Kind, id: unknown): boolean {
    return typeof id === 'string' && this.now[kind].has(id) && !this.unusable.has(`${kind}:${id}`);
  }

  /** An id is one record's in a document, whatever its kind: the first keeps it. */
  private settleIds(): void {
    const owners = new Map<string, Kind>();
    for (const kind of ['events', 'arcs', 'relationships', 'pressures'] as const) {
      for (const id of [...this.now[kind].keys()]) {
        const owner = owners.get(id);
        if (owner === undefined) owners.set(id, kind);
        else {
          const message = `The id "${id}" is used by ${NAME_OF[TYPE_OF[owner]]} and by ${NAME_OF[TYPE_OF[kind]]}`;
          this.leave(kind, id, [this.problem('id_shared', kind, id, message, { alsoUsedBy: TYPE_OF[owner] })]);
        }
      }
    }
  }

  /** A stored date as the document writes it: as it is when an import reads it, else its moment in ISO 8601. */
  private dateOf(value: unknown, edge: 'start' | 'end'): string | undefined {
    if (typeof value === 'string' && readImportedTime(value, this.options.calendar, edge)) return value;
    if (typeof value !== 'string' && !(value instanceof Date)) return undefined;
    const time = toAxisTime(toInstant(value));
    return time === null ? undefined : isoOfAxisTime(time);
  }

  /** The metadata the document can carry; a reference no reader could follow is taken out of it. */
  private settleMetadata(kind: 'events' | 'arcs' | 'relationships', id: string): void {
    const { metadata: stored } = this.now[kind].get(id)!;
    if (stored === undefined || stored === null) return;
    const metadata = readMetadata(stored);
    const name = `${kind === 'relationships' ? 'link' : TYPE_OF[kind]} "${id}"`;
    if (!isRecord(metadata)) {
      this.change(
        kind,
        id,
        { metadata: {} },
        this.problem(
          kind === 'relationships' ? 'link_fields' : `${TYPE_OF[kind] as 'event' | 'arc'}_fields`,
          kind,
          id,
          `The metadata of ${name} is not an object`
        )
      );
      this.count('otherChanges');
      return;
    }
    // The same metadata, kept as text by an older version: read, and nothing is different.
    if (metadata !== stored) this.now[kind].set(id, { ...this.now[kind].get(id)!, metadata });
    const { crossGraphRefs: listed } = metadata;
    if (listed === undefined || listed === null) return;
    const references = Array.isArray(listed) ? listed.filter(namesAnEntity) : [];
    if (Array.isArray(listed) && references.length === listed.length) return;
    this.change(
      kind,
      id,
      { metadata: { ...metadata, crossGraphRefs: references } },
      this.problem(
        'reference_malformed',
        kind,
        id,
        `The ${name} has a reference into another graph that does not name what it refers to`
      )
    );
    this.count('otherChanges');
  }

  private settleEvents(): void {
    for (const [id, event] of [...this.now.events]) {
      const missing = ['description', 'actor', 'target'].filter((field) => !isText(event[field]));
      const timestamp = this.dateOf(event.timestamp, 'start');
      if (timestamp === undefined) missing.push('timestamp');
      if (id === '') missing.push('id');
      if (missing.length > 0) {
        const message = `The event "${id}" has no usable ${missing.join(', ')}`;
        const reason = this.problem('event_fields', 'events', id, message, { fields: missing });
        if (this.leave('events', id, [reason], timestamp !== undefined)) continue;
      }
      if (timestamp !== event.timestamp) {
        this.change('events', id, { timestamp }, this.dateReason('events', id, 'timestamp', event.timestamp));
        this.count('otherChanges');
      }
      this.settleMetadata('events', id);
    }
  }

  private dateReason(kind: 'events' | 'arcs', id: string, field: string, value: unknown): string {
    const message = `The ${field} of ${TYPE_OF[kind]} "${id}" is stored in a form no import reads: ${JSON.stringify(value)}`;
    return this.problem(`${TYPE_OF[kind] as 'event' | 'arc'}_fields`, kind, id, message, { field });
  }

  private settleArcs(): void {
    const { arcs } = this.now;
    const spans = new Map<string, ArcSpan>();
    for (const [id, arc] of [...arcs]) {
      const [start, end] = [this.dateOf(arc.start_time, 'start'), this.dateOf(arc.end_time, 'end')];
      const missing = [
        ...(isText(arc.name) ? [] : ['name']),
        ...(start === undefined ? ['start_time'] : []),
        ...(end === undefined ? ['end_time'] : []),
        ...(id === '' ? ['id'] : []),
      ];
      if (missing.length > 0) {
        const message = `The arc "${id}" has no usable ${missing.join(', ')}`;
        const reason = this.problem('arc_fields', 'arcs', id, message, { fields: missing });
        if (this.leave('arcs', id, [reason], start !== undefined && end !== undefined)) continue;
      }
      const span = this.spanOf({ ...arc, start_time: start, end_time: end }, id);
      if (arcSpanProblem(compareInstants(span.start!, span.end!)) !== null) {
        const message = `Arc "${span.name}" does not start before it ends`;
        const details = { start_time: span.start!.toISOString(), end_time: span.end!.toISOString() };
        if (this.leave('arcs', id, [this.problem('arc_order', 'arcs', id, message, details)])) continue;
      }
      spans.set(id, span);
      for (const [field, read] of [
        ['start_time', start],
        ['end_time', end],
      ] as const) {
        if (read === arc[field]) continue;
        this.change('arcs', id, { [field]: read }, this.dateReason('arcs', id, field, arc[field]));
        this.count('otherChanges');
      }
      this.settleMetadata('arcs', id);
    }
    this.settleHierarchy(spans);
  }

  /** The dates of an arc as an import reads them: an end that names a day, a month or a year is the last of it. */
  private spanOf(arc: Entity, id: string): ArcSpan {
    const { calendar } = this.options;
    const read = (value: unknown, edge: 'start' | 'end'): Date => {
      const named = typeof value === 'string' ? readWorldTimestamp(calendar, value, edge) : null;
      return toInstant(named?.iso ?? (value as string));
    };
    return {
      ...arcSpan({ id, name: String(arc.name) }),
      start: read(arc.start_time, 'start'),
      end: read(arc.end_time, 'end'),
    };
  }

  private settleHierarchy(spans: ReadonlyMap<string, ArcSpan>): void {
    const { arcs } = this.now;
    const { everyFault } = this.options;
    const parents = new Map<string, string>();
    const lifted = new Map<string, string>();
    for (const [id, arc] of arcs) {
      const named = parentOf(arc);
      if (named === null) continue;
      const span = spans.get(id)!;
      const parent = named === named.trim() ? spans.get(named) : undefined;
      if (!parent || !this.holds('arcs', named)) {
        const why = this.unusable.get(`arcs:${named}`);
        const lost = this.isUnreadable('arc', named) ? 'could not be read' : 'is not an arc of the graph';
        const message = `Arc "${span.name}" names a parent that ${why ? `an export leaves out: ${why}` : lost}`;
        lifted.set(id, this.problem('arc_parent_missing', 'arcs', id, message, { parentArcId: named }));
      } else if (arc.level === 0) {
        // The app shows it at the top, whatever an older version recorded beside it.
        const message = `Arc "${span.name}" is at the top level and names a parent, "${parent.name}"`;
        lifted.set(id, this.problem('arc_level', 'arcs', id, message, { level: 0, parentArcId: named }));
      }
      if (!parent || (lifted.has(id) && !everyFault)) continue;
      if (distanceOutside(span.start, parent) !== 0n || distanceOutside(span.end, parent) !== 0n) {
        const message = `Arc "${span.name}" (${this.when(span.start)} to ${this.when(span.end)}) does not lie within its parent "${parent.name}" (${this.when(parent.start)} to ${this.when(parent.end)})`;
        const span_ = { start_time: span.start!.toISOString(), end_time: span.end!.toISOString() };
        const parentSpan = { start_time: parent.start!.toISOString(), end_time: parent.end!.toISOString() };
        lifted.set(
          id,
          this.problem('arc_within_parent', 'arcs', id, message, { span: span_, parentSpan, parentArcId: named })
        );
      }
      if (!lifted.has(id) || everyFault) parents.set(id, named);
    }
    // A level is wrong beside the one its parent has now, whatever an export would make of the two.
    if (everyFault) {
      for (const [id, { level }] of arcs) {
        const parentArcId = parents.get(id);
        const fits = parentArcId === undefined ? 0 : Number(arcs.get(parentArcId)!.level) + 1;
        if (level === fits) continue;
        const message = `Arc "${spans.get(id)!.name}" is at level ${String(level)}, not ${fits}`;
        this.problem('arc_level', 'arcs', id, message, { level, ...(parentArcId ? { parentArcId } : {}) });
      }
    }

    // A loop of parents is opened at the first of its arcs.
    const reached = new Set<string>();
    for (const start of arcs.keys()) {
      const path = new Set<string>();
      for (let id: string | undefined = start; id !== undefined && !reached.has(id); id = parents.get(id)) {
        if (path.has(id)) {
          const loop = [...path].slice([...path].indexOf(id));
          const message = `Arc "${spans.get(id)!.name}" is its own ancestor (${[...loop, id].join(' under ')})`;
          lifted.set(id, this.problem('arc_parent_cycle', 'arcs', id, message, { parentArcId: parents.get(id), loop }));
          parents.delete(id);
          break;
        }
        path.add(id);
      }
      for (const id of path) reached.add(id);
    }

    if (everyFault) return;

    const levels = new Map<string, number>();
    const levelOf = (id: string): number => {
      const chain: string[] = [];
      let at: string | undefined = id;
      while (at !== undefined && !levels.has(at)) {
        chain.push(at);
        at = parents.get(at);
      }
      let level = at === undefined ? -1 : levels.get(at)!;
      for (const next of chain.reverse()) levels.set(next, ++level);
      return levels.get(id)!;
    };
    for (const [id, arc] of [...arcs]) {
      const reason = lifted.get(id);
      const level = levelOf(id);
      if (reason !== undefined) {
        const values: Entity = { level: 0, parent_arc_id: null };
        if (isRecord(arc.metadata) && 'parentArcId' in arc.metadata) {
          const { parentArcId: _was, ...rest } = arc.metadata;
          values.metadata = rest;
        }
        this.change('arcs', id, values, reason);
        // Where it was, though only its metadata said so.
        this.changed.get(`arcs:${id}`)!.original.parent_arc_id = parentOf(arc);
        this.count('arcsLifted');
        continue;
      }
      if (arc.level === level) continue;
      const { name } = spans.get(id)!;
      const parentId = parents.get(id);
      const parent = parentId === undefined ? undefined : (this.data.arcs[parentId] as Entity);
      const fits = isArcLevel(arc.level) && parent !== undefined && arc.level === Number(parent.level) + 1;
      this.change(
        'arcs',
        id,
        { level },
        fits
          ? `Arc "${name}" moved with its parent "${String(parent.name)}"`
          : this.problem(
              'arc_level',
              'arcs',
              id,
              parent === undefined
                ? `Arc "${name}" has no parent and is at level ${String(arc.level)}, not at the top level (0)`
                : `Arc "${name}" is at level ${String(arc.level)}, not one below its parent "${String(parent.name)}" (level ${String(parent.level)})`,
              parent === undefined
                ? { level: arc.level }
                : { level: arc.level, parentArcId: parentId, parentLevel: parent.level }
            )
      );
      this.count('arcsRelevelled');
    }
  }

  private settlePlacement(): void {
    const arcs = (this.options.arcs ?? this.data.arcs) as Record<string, Entity>;
    const spans = new Map<string, ArcSpan | undefined>();
    const arcOf = (id: string): ArcSpan | undefined => {
      if (!spans.has(id)) {
        const arc = has(arcs, id) ? arcs[id] : undefined;
        // One the document leaves out is no arc to be outside of; one only a filter left out is.
        const gone = this.leftOut.has(`arcs:${id}`);
        spans.set(id, arc && !gone && (isText(arc.name) || this.options.everyFault) ? this.spanOf(arc, id) : undefined);
      }
      return spans.get(id);
    };
    for (const [id, event] of [...this.now.events]) {
      const outside = placementProblems(placedEvent({ ...event, id } as never), arcOf).filter(
        ({ kind }) => kind === 'outside'
      );
      if (outside.length === 0) continue;
      const gone = new Set(outside.map(({ arcId }) => arcId));
      const metadata = withoutArcs(event.metadata as Entity, (arcId) => gone.has(arcId)) ?? {};
      for (const problem of outside) {
        this.change(
          'events',
          id,
          { metadata },
          this.problem('event_within_arc', 'events', id, placementMessage(problem, this.when), {
            arcId: problem.arcId,
            timestamp: problem.event.time?.toISOString(),
            span: { start_time: problem.arc?.start?.toISOString(), end_time: problem.arc?.end?.toISOString() },
          })
        );
      }
      this.count('eventsUnplaced');
    }
  }

  private timeOf(eventId: string): Date | undefined {
    const timestamp = this.now.events.get(eventId)?.timestamp;
    if (typeof timestamp !== 'string') return undefined;
    // An event is asked for once for each of its links, and reading a date is the slow part.
    let time = this.times.get(timestamp);
    if (!time) {
      time = toInstant(readImportedTime(timestamp, this.options.calendar, 'start')?.iso ?? timestamp);
      this.times.set(timestamp, time);
    }
    return time;
  }

  private settleLinks(): void {
    const { graphId } = this.options;
    for (const [id, link] of [...this.now.relationships]) {
      const reasons: string[] = [];
      const wrong = (rule: GraphRule, message: string, details?: Record<string, unknown>): void => {
        reasons.push(this.problem(rule, 'relationships', id, message, details));
      };
      let here = true;
      for (const end of ['cause', 'effect'] as const) {
        const eventId = link[`${end}_event_id`];
        const other = graphOf(link, end, graphId);
        if (other !== undefined) {
          here = false;
          if (typeof other !== 'string' || this.options.missingGraphs?.has(other))
            wrong('link_graph_missing', `Link ${id} joins an event of a graph that does not exist: ${String(other)}`, {
              graphId: other,
            });
          else if (!isText(eventId)) wrong('link_event_missing', `Link ${id} names no ${end} event`);
        } else if (!this.holds('events', eventId)) {
          if (!this.now.events.has(eventId as string)) here = false;
          const why = this.unusable.get(`events:${String(eventId)}`);
          const lost = this.isUnreadable('event', eventId) ? 'could not be read' : 'is not in the graph';
          wrong(
            'link_event_missing',
            why
              ? `Link ${id} joins an event that an export leaves out: ${why}`
              : `Link ${id} names the event ${String(eventId)}, which ${lost}`,
            { eventId }
          );
        }
      }
      if (typeof link.relationship_type !== 'string' || !LINK_TYPES.includes(link.relationship_type))
        wrong(
          'link_type',
          `The type of link ${id} is ${JSON.stringify(link.relationship_type)}: ${LINK_TYPE_MESSAGE}`,
          {
            relationship_type: link.relationship_type,
          }
        );
      if (here) {
        const [cause, effect] = [String(link.cause_event_id), String(link.effect_event_id)];
        const [causeTime, effectTime] = [this.timeOf(cause), this.timeOf(effect)];
        if (cause === effect) wrong('link_self', `Link ${id} joins the event ${cause} to itself`, { eventId: cause });
        else if (causeTime && effectTime && isTemporalInversion(causeTime, effectTime))
          wrong('causal_order', `The cause (${cause}) of link ${id} follows its effect (${effect})`, {
            causeTimestamp: causeTime.toISOString(),
            effectTimestamp: effectTime.toISOString(),
          });
      }
      if (reasons.length > 0) this.leave('relationships', id, reasons);
      if (this.now.relationships.has(id)) this.settleMetadata('relationships', id);
    }
  }

  /**
   * Links between events at one moment can close a loop, which no other link
   * in order can. Taken in the graph's order, the link that would close one is
   * left out, so as few go as that order allows.
   */
  private settleLoops(): void {
    const next = new Map<string, string[]>();
    const links: Array<{ id: string; cause: string; effect: string }> = [];
    for (const [id, link] of this.now.relationships) {
      const { graphId } = this.options;
      if (graphOf(link, 'cause', graphId) !== undefined || graphOf(link, 'effect', graphId) !== undefined) continue;
      const [cause, effect] = [String(link.cause_event_id), String(link.effect_event_id)];
      const [from, to] = [this.timeOf(cause), this.timeOf(effect)];
      if (!from || !to || compareInstants(from, to) !== 0) continue;
      links.push({ id, cause, effect });
    }
    // Only a link within one component can close a loop, so a graph without one costs one pass.
    const component = stronglyConnected(successors(links.map(({ cause, effect }) => ({ from: cause, to: effect }))));
    for (const { id, cause, effect } of links) {
      if (component.get(cause) !== component.get(effect)) continue;
      if (this.options.everyFault || leadsTo(next, effect, cause)) {
        const message = `Link ${id} (${cause} to ${effect}) closes a loop of causes among events at one moment`;
        const details = { causeEventId: cause, effectEventId: effect };
        this.leave('relationships', id, [this.problem('causal_cycle', 'relationships', id, message, details)]);
        continue;
      }
      const from = next.get(cause);
      if (from) from.push(effect);
      else next.set(cause, [effect]);
    }
  }

  private settleScores(): void {
    for (const [id, link] of [...this.now.relationships]) {
      const reset = (['weight', 'confidence'] as const).filter((field) => !isScore(link[field]));
      for (const field of reset)
        this.change(
          'relationships',
          id,
          { [field]: SCORE_DEFAULTS[field] },
          this.problem(
            'link_score',
            'relationships',
            id,
            `The ${field} of link ${id} is not a number between 0 and 1`,
            {
              field,
              value: link[field],
            }
          )
        );
      if (reset.length > 0) this.count('scoresReset');
    }
  }

  private settlePressures(): void {
    for (const [id, pressure] of [...this.now.pressures]) {
      if (id === '' || !PRESSURE_TYPES.includes(pressure.pressure_type as string)) {
        const message = `The type of pressure ${id} is ${JSON.stringify(pressure.pressure_type)}, not one of ${PRESSURE_TYPES.join(', ')}`;
        if (this.leave('pressures', id, [this.problem('pressure_type', 'pressures', id, message)])) continue;
      }
      let trimmed = false;
      for (const [field, kinds] of [
        ['evidence_event_ids', 'events'],
        ['affected_arc_ids', 'arcs'],
      ] as const) {
        const named = pressure[field];
        if (named === undefined || named === null) continue;
        if (!Array.isArray(named)) {
          const message = `The ${kinds} the pressure ${id} names are not a list: ${JSON.stringify(named)}`;
          this.change(
            'pressures',
            id,
            { [field]: [] },
            this.problem('pressure_reference', 'pressures', id, message, { field })
          );
          trimmed = true;
          continue;
        }
        const kept = named.filter((other) => this.holds(kinds, other));
        if (kept.length === named.length) continue;
        const gone = named.filter((other) => !kept.includes(other));
        const lost = gone.some((other) => this.isUnreadable(kinds === 'arcs' ? 'arc' : 'event', other));
        const message = `The pressure ${id} names ${kinds} the graph does not hold${lost ? ' or that could not be read' : ''}: ${gone.join(', ')}`;
        this.change(
          'pressures',
          id,
          { [field]: kept },
          this.problem('pressure_reference', 'pressures', id, message, { field, missing: gone })
        );
        trimmed = true;
      }
      if (trimmed) this.count('otherChanges');
    }
  }
}

/** Whether links lead from one event to another. */
function leadsTo(next: ReadonlyMap<string, readonly string[]>, from: string, to: string): boolean {
  const seen = new Set([from]);
  const open = [from];
  for (let id = open.pop(); id !== undefined; id = open.pop()) {
    if (id === to) return true;
    for (const effect of next.get(id) ?? []) {
      if (seen.has(effect)) continue;
      seen.add(effect);
      open.push(effect);
    }
  }
  return false;
}

/** Every rule of the importer `data` breaks, and the data as an import takes it. */
export function settleGraph(data: ResolvedGraphData, options: SettleOptions): SettledGraph {
  const steps = settleGraphInSteps(data, options);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** The same, for a caller that lets other requests in between the steps. */
export function settleGraphInSteps(
  data: ResolvedGraphData,
  options: SettleOptions
): Generator<undefined, SettledGraph> {
  return new Settler(data, options).run();
}
