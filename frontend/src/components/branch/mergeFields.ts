/**
 * The fields of a record in conflict, as a person chooses between them: a date
 * with its precision is one field, an arc's parent is one however it is
 * recorded, and each entry of the metadata is a field of its own.
 */

import { toAxisTime, withDatePrecision, type DatePrecision } from '@althistory/calendar'
import type { GraphCalendar, MergeConflict } from '@/types'
import { formatEventDate, formatHistoricalEnd } from '@/utils/historicalTime'

export type MergeRecord = Record<string, unknown>
export type FieldKind = 'text' | 'number' | 'date' | 'end-date' | 'reference' | 'other'

export interface MergeField {
  /** The record's own name for it; `metadata.x` for an entry of the metadata. */
  readonly id: string
  readonly label: string
  readonly kind: FieldKind
}

const KNOWN: ReadonlyArray<readonly [id: string, label: string, kind: FieldKind]> = [
  ['name', 'name', 'text'],
  ['description', 'description', 'text'],
  ['actor', 'actor', 'text'],
  ['target', 'target', 'text'],
  ['timestamp', 'date', 'date'],
  ['start_time', 'start', 'date'],
  ['end_time', 'end', 'end-date'],
  ['level', 'level', 'number'],
  ['parent_arc_id', 'parent arc', 'reference'],
  ['metadata.arcId', 'arc', 'reference'],
  ['cause_event_id', 'cause', 'reference'],
  ['effect_event_id', 'effect', 'reference'],
  ['relationship_type', 'kind of link', 'other'],
  ['weight', 'strength', 'number'],
  ['confidence', 'confidence', 'number'],
  ['confidence_score', 'confidence', 'number'],
  ['evidence', 'evidence', 'text'],
  ['evidence_event_ids', 'events it rests on', 'reference'],
  ['affected_arc_ids', 'arcs it acts on', 'reference'],
  ['sourceRef', 'source', 'other'],
]

const FIELDS: ReadonlyMap<string, MergeField> = new Map(KNOWN.map(([id, label, kind]) => [id, { id, label, kind }]))

const METADATA = 'metadata.'
/** Recorded with the field they belong to, not on their own. */
const PART_OF_ANOTHER = new Set(['datePrecision', 'dateCalendar', 'parentArcId', 'arc_id'])
/**
 * What the app writes into the metadata for itself: how the record came into
 * its graph (`IMPORT_STAMPS` in the backend, and the batch routes' own two).
 */
const INTERNAL = new Set(
  [
    'graphId',
    'batchImport',
    'imported',
    'importedAt',
    'sourceGraphId',
    'sourceGraphVersion',
    'importMode',
    'importJobId',
    'importedBy',
    'originalId',
    'originalCreatedAt',
  ].map((key) => METADATA + key)
)

/** A key in words: `source_url` and `sourceUrl` are "source url". */
const keyInWords = (key: string): string =>
  key
    .replace(/_/g, ' ')
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .toLowerCase()

/** The field of an id: a known one, or one named by its key. */
export function fieldOf(id: string): MergeField {
  return FIELDS.get(id) ?? { id, label: keyInWords(id.replace(METADATA, '')), kind: 'other' }
}

const objectOf = (value: unknown): MergeRecord =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as MergeRecord) : {}

export function fieldValue(record: MergeRecord, id: string): unknown {
  const metadata = objectOf(record.metadata)
  if (id === 'parent_arc_id') return record.parent_arc_id ?? metadata.parentArcId ?? null
  if (id === 'metadata.arcId') return metadata.arcId ?? metadata.arc_id ?? null
  return (id.startsWith(METADATA) ? metadata[id.slice(METADATA.length)] : record[id]) ?? null
}

/** A value to compare by: two spellings of one moment are one, a month is not its first day. */
function comparable(record: MergeRecord, { id, kind }: Pick<MergeField, 'id' | 'kind'>): string {
  const value = fieldValue(record, id)
  if (kind !== 'date' && kind !== 'end-date') return JSON.stringify(value)
  const { datePrecision = 'day', dateCalendar = null } = id === 'timestamp' ? objectOf(record.metadata) : {}
  return JSON.stringify([String(toAxisTime(value) ?? value), datePrecision, dateCalendar])
}

export function sameField(a: MergeRecord, b: MergeRecord, field: Pick<MergeField, 'id' | 'kind'>): boolean {
  return comparable(a, field) === comparable(b, field)
}

/** The fields on which the two sides differ; none when one of them deleted the record. */
export function differingFields({ targetVersion, sourceVersion }: Pick<MergeConflict, 'targetVersion' | 'sourceVersion'>): MergeField[] {
  if (!targetVersion || !sourceVersion) return []
  const ids = new Set(FIELDS.keys())
  for (const record of [targetVersion, sourceVersion]) {
    for (const key of Object.keys(record)) if (key !== 'id' && key !== 'metadata') ids.add(key)
    for (const key of Object.keys(objectOf(record.metadata))) if (!PART_OF_ANOTHER.has(key)) ids.add(METADATA + key)
  }
  const differing = [...ids].map(fieldOf).filter((field) => !sameField(targetVersion, sourceVersion, field))
  // An arc's level follows from its parent, and the merge sets it: not a choice beside another.
  return differing.length > 1 ? differing.filter((field) => field.id !== 'level') : differing
}

/**
 * The fields on which two graphs' copies of a record differ, as the API lists
 * them: not when each was written or how it came into its graph, nor an arc's
 * level, which follows from where it is.
 */
export function differencesOf(a: MergeRecord, b: MergeRecord): MergeField[] {
  return differingFields({ targetVersion: a, sourceVersion: b }).filter(
    ({ id }) => id !== 'level' && !INTERNAL.has(id) && (FIELDS.has(id) || id.startsWith(METADATA))
  )
}

/** The side to start a field on: the one that changed it, or the branch's when both did. */
export function startingSide(conflict: MergeConflict, field: MergeField): 'target' | 'source' {
  const { baseVersion: base, targetVersion, sourceVersion } = conflict
  if (base && targetVersion && sourceVersion && sameField(base, sourceVersion, field)) return 'target'
  return 'source'
}

/** `into` with a field as `from` has it. A field `from` lacks is cleared. */
export function takeField(into: MergeRecord, field: MergeField, from: MergeRecord): MergeRecord {
  const metadata = { ...objectOf(into.metadata) }
  const theirs = objectOf(from.metadata)
  const copy = (key: string): void => {
    if (theirs[key] === undefined) delete metadata[key]
    else metadata[key] = theirs[key]
  }
  let next: MergeRecord = { ...into }
  if (field.id.startsWith(METADATA)) {
    copy(field.id.slice(METADATA.length))
    if (field.id === 'metadata.arcId') copy('arc_id')
  } else {
    next = { ...next, [field.id]: from[field.id] ?? null }
    if (field.id === 'timestamp') ['datePrecision', 'dateCalendar'].forEach(copy)
    if (field.id === 'parent_arc_id') copy('parentArcId')
  }
  return into.metadata === undefined && Object.keys(metadata).length === 0 ? next : { ...next, metadata }
}

/** `into` with a date the user gave. */
export function takeDate(
  into: MergeRecord,
  field: MergeField,
  read: { iso: string; precision: DatePrecision; calendar?: string }
): MergeRecord {
  const next = { ...into, [field.id]: read.iso }
  if (field.id !== 'timestamp') return next
  const metadata = withDatePrecision(objectOf(into.metadata), read)
  return into.metadata === undefined && Object.keys(metadata).length === 0 ? next : { ...next, metadata }
}

/** Any value in words: a list is "a, b", an object "document: The Times; page: 4". */
function inWords(value: unknown): string {
  if (value === null || value === undefined || value === '') return 'none'
  if (typeof value === 'boolean') return value ? 'yes' : 'no'
  if (typeof value !== 'object') return String(value)
  if (Array.isArray(value)) {
    const nested = value.some((each) => typeof each === 'object' && each !== null)
    return value.map(inWords).join(nested ? '; ' : ', ') || 'none'
  }
  return (
    Object.entries(value)
      .map(([key, each]) => `${keyInWords(key)}: ${inWords(each)}`)
      .join('; ') || 'none'
  )
}

/** A side's value in words. */
export function showField(
  record: MergeRecord,
  { id, kind }: MergeField,
  names: ReadonlyMap<string, string>,
  calendar: GraphCalendar | null | undefined
): string {
  const value = fieldValue(record, id)
  if (value === null || value === '' || (Array.isArray(value) && value.length === 0)) return 'none'
  const name = (each: unknown): string => (typeof each === 'string' ? (names.get(each) ?? each) : inWords(each))
  switch (kind) {
    case 'date':
      return formatEventDate(
        { timestamp: String(value), metadata: id === 'timestamp' ? objectOf(record.metadata) : undefined },
        undefined,
        calendar
      )
    case 'end-date':
      return formatHistoricalEnd(String(value), undefined, calendar)
    case 'reference':
      return Array.isArray(value) ? value.map(name).join(', ') : name(value)
    default:
      return inWords(value)
  }
}

/** What a person calls the record. */
export function recordLabel(
  { entityType, entityId, targetVersion, sourceVersion }: MergeConflict,
  names: ReadonlyMap<string, string>
): string {
  const record = targetVersion ?? sourceVersion ?? {}
  if (entityType === 'relationship') {
    const end = (value: unknown): string => names.get(String(value)) ?? String(value)
    return `${end(record.cause_event_id)} → ${end(record.effect_event_id)}`
  }
  const own = entityType === 'arc' ? record.name : record.description
  return typeof own === 'string' && own.trim() !== '' ? own : (names.get(entityId) ?? entityId)
}

/** The server's message with each record's id replaced by its name. */
export function namedIn(message: string, names: ReadonlyMap<string, string>): string {
  return message.replace(/['"]?(\w[\w-]+)['"]?/g, (whole, id: string) => {
    const name = names.get(id)
    return name === undefined ? whole : `“${name}”`
  })
}
