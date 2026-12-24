/**
 * What the server says of an import file, in words for the person importing it.
 *
 * It answers one entry a record, with a code, an id and a JSON path. Here they
 * become one sentence for each kind of problem, and under it the records it is
 * about by what they are called in the file.
 */

import { toInstant } from '@althistory/calendar'
import { createContext } from 'react'
import { quoted } from '@/components/branch/branchUi'
import { counted } from './importCounts'
import type { AlthistoryExport, ImportConflict } from '@/types'
import { formatHistoricalTimestamp } from '@/utils/historicalTime'

/** An entry of the server's: an error, a warning, or a reason an import was refused. */
export interface ImportProblem {
  code: string
  message: string
  path: string
}

export interface ProblemKind {
  /** The kind in a sentence, with how many records it is about. */
  said: string
  /** Each record it is about, once a line; empty when the sentence says it all. */
  records: string[]
}

type Section = 'events' | 'arcs' | 'causalRelationships' | 'inferredPressures' | 'crossGraphRefs'

/** What the records of a file (and of the graph it conflicts with) are called. */
export interface RecordNames {
  byId: ReadonlyMap<string, string>
  /** The record at a place in the file. */
  at(section: Section, index: number): string | undefined
}

export const NO_NAMES: RecordNames = { byId: new Map(), at: () => undefined }

/** The names of the file being imported, for every step of the wizard. */
export const ImportRecordNames = createContext<RecordNames>(NO_NAMES)

const LONGEST_NAME = 120

const named = (text: unknown): string | undefined => {
  if (typeof text !== 'string' || text.trim() === '') return undefined
  const name = text.trim()
  return quoted(name.length > LONGEST_NAME ? `${name.slice(0, LONGEST_NAME)}…` : name)
}

/** The file may be anyone's: a list that is none, and a record that is no object, name nothing. */
export function recordNames(file: AlthistoryExport | null, conflicts: readonly ImportConflict[] = []): RecordNames {
  const list = (section: Section): readonly unknown[] => {
    const records = (file?.data as Record<string, unknown> | undefined)?.[section]
    return Array.isArray(records) ? records : []
  }
  const field = (record: unknown, key: string): unknown =>
    typeof record === 'object' && record !== null ? (record as Record<string, unknown>)[key] : undefined
  const nameOf = (record: unknown) => named(field(record, 'name') ?? field(record, 'description'))

  const byId = new Map<string, string>()
  const learn = (record: unknown, name: string | undefined) => {
    const id = field(record, 'id')
    if (typeof id === 'string' && name) byId.set(id, name)
  }
  for (const { existingEntity } of conflicts) learn(existingEntity, nameOf(existingEntity))
  for (const record of list('events')) learn(record, named(field(record, 'description')))
  for (const record of list('arcs')) learn(record, named(field(record, 'name')))
  for (const record of list('inferredPressures')) learn(record, named(field(record, 'description')))

  const linkName = (link: unknown) => {
    const end = (key: string) => byId.get(String(field(link, key))) ?? 'an event that is not in the file'
    return `${end('cause_event_id')} → ${end('effect_event_id')}`
  }
  for (const link of list('causalRelationships')) learn(link, `the link ${linkName(link)}`)

  return {
    byId,
    at(section, index) {
      const record = list(section)[index]
      if (record === undefined || section === 'crossGraphRefs') return undefined
      if (section === 'causalRelationships') return linkName(record)
      return section === 'arcs' ? named(field(record, 'name')) : named(field(record, 'description'))
    },
  }
}

/** `text` with each id of a record as its name. A plain word or number is taken for an id only in quotes. */
export function withNames(text: string, { byId }: RecordNames): string {
  return text.replace(/(["'])([^"']+)\1|[^\s"'(),;:→]+/g, (whole, quote: string | undefined, inQuotes: string | undefined) => {
    if (quote) return byId.get(inQuotes!) ?? whole
    if (!/[_-]|[a-z]\d/i.test(whole)) return whole
    const id = whole.replace(/\.$/, '')
    const name = byId.get(id)
    return name ? name + whole.slice(id.length) : whole
  })
}

const NOUNS: Record<Section, string> = {
  events: 'event',
  arcs: 'arc',
  causalRelationships: 'link',
  inferredPressures: 'pressure',
  crossGraphRefs: 'reference',
}

const FIELDS: Record<string, string> = {
  description: 'description',
  actor: 'actor',
  target: 'target',
  timestamp: 'date',
  start_time: 'start date',
  end_time: 'end date',
  cause_event_id: 'cause',
  effect_event_id: 'effect',
}

interface Place {
  section?: Section
  index?: number
  field: string
}

function placeOf(path: string): Place {
  const found = /(?:^|\.)data\.(\w+)(?:\[(\d+)\])?\.?([\w.]*)/.exec(path)
  const section = found?.[1]
  if (!section || !(section in NOUNS)) return { field: path }
  return { section: section as Section, ...(found[2] ? { index: Number(found[2]) } : {}), field: found[3] ?? '' }
}

/** Kinds said without their records: they are about the file. */
const ABOUT_THE_FILE = new Set(['CHECKSUM_MISMATCH', 'MISSING_CHECKSUM', 'EMPTY_COLLECTION'])

/** Where a problem leaves out the sentence for its code, its own message is shown. */
function sentenceOf(code: string, { section, field }: Place, n: number, settleable: boolean): string | undefined {
  if (!section && !ABOUT_THE_FILE.has(code) && code !== 'EXPORT_ADJUSTED') return undefined
  const count = section ? counted(n, NOUNS[section]) : ''
  const be = (one: string, many: string) => (n === 1 ? one : many)
  const have = be('has', 'have')
  switch (code) {
    case 'ORPHAN_REFERENCE': {
      if (field.endsWith('GraphId')) return `${count} ${be('leads', 'lead')} to a graph that is not here.`
      const what =
        section === 'causalRelationships'
          ? `${be('points at an event that is', 'point at events that are')} not in this file`
          : section === 'arcs'
            ? `${be('is', 'are')} inside an arc that is not in this file`
            : `${be('names', 'name')} events or arcs that are not in this file`
      return `${count} ${what}, so it cannot be imported. Export the graph again, without removing anything by hand.`
    }
    case 'MISSING_FIELD':
      return section && field ? `${count} ${have} no ${FIELDS[field] ?? field}.` : undefined
    case 'INVALID_VALUE':
      if (!section || field.endsWith('sourceRef')) return undefined
      if (/timestamp|_time$/.test(field)) return `${count} ${have} a date that cannot be read.`
      if (field === 'weight' || field === 'confidence') return `${count} ${have} a ${field} that is not from 0 to 1.`
      return `${count} ${have} a value that cannot be used.`
    case 'INVALID_TYPE':
      return section ? `${count} ${be('is', 'are')} not written the way an export writes ${be('it', 'them')}.` : undefined
    case 'DUPLICATE_ID':
      return section ? `${count} ${be('has', 'have')} an id that another record has too.` : undefined
    case 'TEMPORAL_VIOLATION':
      return section === 'events'
        ? `${count} ${be('is', 'are')} dated outside the arc ${be('it is', 'they are')} in.`
        : section === 'arcs'
          ? `${count} ${have} dates that do not fit.`
          : undefined
    case 'CAUSAL_PARADOX':
      return section
        ? settleable
          ? `${count} ${have} a cause that is later than its effect, at the dates the graph has now. Your choices under Conflicts may put that right.`
          : `${count} ${have} a cause that is later than its effect.`
        : undefined
    case 'ARC_HIERARCHY_VIOLATION': {
      if (section !== 'events' && section !== 'arcs') return undefined
      const what =
        section === 'events'
          ? `${count} ${be('is', 'are')} dated outside the arc ${be('it is', 'they are')} in`
          : `${count} ${be('does', 'do')} not fit the arc ${be('it is', 'they are')} in`
      return settleable ? `${what}, as the graph has it now. Your choices under Conflicts may put that right.` : `${what}.`
    }
    case 'CHECKSUM_MISMATCH':
      return 'The file was changed after it was exported, or it is damaged. Export the graph again.'
    case 'MISSING_CHECKSUM':
      return 'The file has no checksum, so it cannot be checked for damage.'
    case 'FUTURE_DATE':
      return `${count} ${be('is', 'are')} dated in the future.`
    case 'LOW_CONFIDENCE':
      return `${count} ${have} low confidence.`
    case 'MISSING_EVIDENCE':
      return `${count} ${have} no evidence recorded.`
    case 'RENAMED_ID':
      return `${count} ${be('is', 'are')} given a new id, because another has the same one.`
    case 'DEPRECATED_FIELD':
      return `${count} ${have} notes that the import may overwrite.`
    case 'EMPTY_COLLECTION':
      return section ? `The file has no ${NOUNS[section]}s.` : undefined
    case 'LINK_LEFT_OUT':
      return `${count} ${be('is', 'are')} left out: an event ${be('it joins', 'they join')} is skipped, and the graph does not have it.`
    case 'PRESSURE_LEFT_OUT':
      return `${count} ${be('names', 'name')} events or arcs that are skipped, and ${be('is', 'are')} left out or trimmed.`
    case 'ARC_LEFT_OUT':
      return `${count} ${be('names', 'name')} an arc the graph does not end up with, and ${be('comes', 'come')} in without it.`
    case 'EXPORT_ADJUSTED':
      return 'When this file was exported, records that break the rules of an import were changed or left out. The file has each original.'
    case 'REFERENCE_NOT_FOUND':
      return `${count} ${be('leads', 'lead')} to a graph that is not here. ${be('It is', 'They are')} kept.`
    default:
      return undefined
  }
}

/**
 * The problems by kind, in the order the first of each came. `settleable` for
 * the notes of a merge whose choices are still to be made.
 */
export function problemKinds(problems: readonly ImportProblem[], names: RecordNames, settleable = false): ProblemKind[] {
  const kinds = new Map<string, Array<{ problem: ImportProblem; place: Place }>>()
  for (const problem of problems) {
    // A standard export has none: nothing to tell anyone.
    if (problem.code === 'MISSING_PROVENANCE') continue
    const place = placeOf(problem.path)
    const perField = place.section === undefined || problem.code === 'MISSING_FIELD' || problem.code === 'INVALID_VALUE'
    const graph = problem.code === 'ORPHAN_REFERENCE' && place.field.endsWith('GraphId') ? 'graph' : ''
    // The export's own notes all lie under one path; each is one record.
    const key =
      sentenceOf(problem.code, place, 1, settleable) === undefined
        ? // No sentence covers it: only the same message is the same kind.
          `${problem.code}|${problem.message}`
        : problem.code === 'EXPORT_ADJUSTED'
          ? problem.code
          : `${problem.code}|${place.section ?? ''}|${perField ? place.field : graph}`
    const kind = kinds.get(key)
    if (kind) kind.push({ problem, place })
    else kinds.set(key, [{ problem, place }])
  }

  return [...kinds.values()].map((kind) => {
    const { problem, place } = kind[0]!
    const recordOf = ({ index }: Place) => (index === undefined ? undefined : `${index}`)
    const n = new Set(kind.map(({ place: at }, i) => recordOf(at) ?? `#${i}`)).size
    const said = sentenceOf(problem.code, place, n, settleable)
    if (!said) {
      const name = place.section && place.index !== undefined ? names.at(place.section, place.index) : undefined
      const message = withNames(problem.message, names)
      return { said: name && !message.includes(name) ? `${name}: ${message}` : message, records: [] }
    }
    const lines = ABOUT_THE_FILE.has(problem.code)
      ? []
      : kind.map(({ problem: { code, message, path }, place: at }) => {
          const name = at.section && at.index !== undefined ? names.at(at.section, at.index) : undefined
          // The sentence says what is wrong with all of these: the record is what is left to say.
          if (name && (code === 'ORPHAN_REFERENCE' || code === 'MISSING_FIELD' || code === 'LINK_LEFT_OUT')) return name
          const told = withNames(message, names)
          if (name) return told.includes(name) ? told : `${name}: ${told}`
          return at.section && at.index !== undefined ? `${NOUNS[at.section]} ${at.index + 1} in the file: ${told}` : `${told}${at.section ? '' : ` (${path})`}`
        })
    return { said, records: [...new Set(lines)] }
  })
}

/** The fields of a record that are shown when two versions of it differ. */
const SHOWN: Record<string, string> = {
  description: 'Description',
  name: 'Name',
  actor: 'Actor',
  target: 'Target',
  timestamp: 'Date',
  start_time: 'Start',
  end_time: 'End',
  parent_arc_id: 'Inside',
  cause_event_id: 'Cause',
  effect_event_id: 'Effect',
  weight: 'Weight',
  confidence: 'Confidence',
  confidence_score: 'Confidence',
  evidence: 'Evidence',
  relationship_type: 'Type',
  pressure_type: 'Type',
}

const DATES = new Set(['timestamp', 'start_time', 'end_time'])

/** The fields a record's two versions differ in, each as the graph and as the file has it. */
export function differingFields(
  graph: Record<string, unknown>,
  file: Record<string, unknown>,
  names: RecordNames
): Array<{ label: string; graph: string; file: string }> {
  const read = (record: Record<string, unknown>, key: string): string => {
    const value =
      record[key] ?? (key === 'parent_arc_id' ? (record.metadata as { parentArcId?: unknown } | undefined)?.parentArcId : undefined)
    if (value === undefined || value === null) return ''
    if (!DATES.has(key)) return typeof value === 'object' ? JSON.stringify(value) : String(value)
    const time = toInstant(String(value))
    return isNaN(time.getTime()) ? String(value) : time.toISOString()
  }
  const said = (key: string, text: string): string => {
    if (text === '') return 'nothing'
    if (DATES.has(key)) return formatHistoricalTimestamp(text) || text
    return names.byId.get(text) ?? (/^[\d.]+$/.test(text) ? text : (named(text) ?? text))
  }
  const fields = Object.entries(SHOWN).flatMap(([key, label]) => {
    const [inGraph, inFile] = [read(graph, key), read(file, key)]
    return inGraph === inFile ? [] : [{ label, graph: said(key, inGraph), file: said(key, inFile) }]
  })
  // The two differ, or there would be no choice: in what has no line of its own.
  return fields.length > 0 ? fields : [{ label: 'Notes or other details', graph: 'one version', file: 'another' }]
}
