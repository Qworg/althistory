import type { Arc, CausalRelationship, Event } from '@/types'
import { compareInstants, toAxisTime, toInstant } from '@althistory/calendar'

/**
 * What the Selected Event inspector says about *why* an event is there
 * (PRODUCT.md, Principle 1): how sure the record is, which period holds it,
 * where it came from, and what it caused and was caused by. Pure, so the
 * inspector stays a rendering of these answers.
 */

/** The event's confidence on the 0–1 scale, when the record carries one. */
export function eventConfidence(event: Event): number | null {
  const value = event.metadata?.confidence
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export interface ContainingArcs {
  /** Outermost first. */
  arcs: Arc[]
  /** `assigned` when the event names its arc (`metadata.arcId`); `date` when inferred from time bounds. */
  basis: 'assigned' | 'date'
}

/**
 * The arcs that contain `event`.
 *
 * An explicit assignment (`metadata.arcId`, the key the CLI and exporter use)
 * wins, with that arc's ancestors above it; otherwise every arc whose time
 * bounds contain the event's timestamp.
 */
export function containingArcs(event: Event, arcs: readonly Arc[]): ContainingArcs {
  const byId = new Map(arcs.map((arc) => [arc.id, arc]))
  const assignedId = event.metadata?.arcId
  if (typeof assignedId === 'string') {
    const chain: Arc[] = []
    const seen = new Set<string>()
    let current = byId.get(assignedId)
    while (current && !seen.has(current.id)) {
      chain.unshift(current)
      seen.add(current.id)
      current = current.parent_arc_id ? byId.get(current.parent_arc_id) : undefined
    }
    if (chain.length > 0) return { arcs: chain, basis: 'assigned' }
  }

  // Exact axis times: a deep date's getTime() is a rounded double.
  const time = toAxisTime(event.timestamp)
  if (time === null) return { arcs: [], basis: 'date' }
  const holding = arcs
    .filter((arc) => {
      const start = toAxisTime(arc.start_time)
      const end = toAxisTime(arc.end_time)
      return start !== null && end !== null && start <= time && time <= end
    })
    .sort((a, b) => a.level - b.level || compareInstants(toInstant(a.start_time), toInstant(b.start_time)))
  return { arcs: holding, basis: 'date' }
}

export interface EventSource {
  /** A link to the source document, when the record has one. */
  url?: string
  /** The source's title, or the URL when it has none. */
  title?: string
  /** How the event got into the graph, in words ("Extracted from Wikipedia by an LLM"). */
  origin?: string
}

const EXTRACTION_LABELS: Record<string, string> = {
  wikipedia: 'Wikipedia',
  wikidata: 'Wikidata',
  text: 'pasted text',
}

/** Where the event's record came from, or null when it says nothing about that. */
export function eventSource(event: Event): EventSource | null {
  const meta = event.metadata ?? {}
  const str = (key: string) => (typeof meta[key] === 'string' && meta[key] !== '' ? (meta[key] as string) : undefined)

  const url = str('sourceUrl')
  const title = str('articleTitle') ?? url

  let origin: string | undefined
  if (meta.simulated === true) {
    const pressure = str('pressureType')
    origin = pressure
      ? `Simulated forward from ${/^[aeiou]/i.test(pressure) ? 'an' : 'a'} ${pressure} pressure`
      : 'Simulated'
    if (meta.generationSource === 'template') origin += ' (template text, no language model)'
  } else if (meta.generationSource === 'template') {
    origin = 'Template placeholder, not history (no language model was used)'
  } else if (meta.generationSource === 'model') {
    origin = 'Written by an LLM, not from a source'
  } else {
    const extraction = str('extractionSource')
    if (extraction && extraction !== 'llm') {
      const label = EXTRACTION_LABELS[extraction] ?? extraction
      origin = meta.aiGenerated === true ? `Extracted from ${label} by an LLM` : `Extracted from ${label}`
    } else if (extraction === 'llm' || meta.aiGenerated === true) {
      origin = 'Extracted by an LLM'
    }
    if (meta.extractionMethod === 'rules') {
      origin = `${origin ?? 'Extracted'} by text rules: check actor, target and date`
    }
  }

  if (!url && !title && !origin) return null
  return { url, title, origin }
}

export interface CausalNeighbour {
  relationship: CausalRelationship
  event: Event
}

/**
 * The events that caused `eventId` and the events it caused, each in date
 * order. A link whose other end is not in `events` (a large graph's part
 * leaves it out, or it is in another graph) cannot be listed; the ids of those
 * ends are returned beside them, so that they are counted and said.
 */
export function causesAndEffects(
  eventId: string,
  relationships: readonly CausalRelationship[],
  events: readonly Event[]
): { causes: CausalNeighbour[]; effects: CausalNeighbour[]; hiddenCauseIds: string[]; hiddenEffectIds: string[] } {
  const byId = new Map(events.map((event) => [event.id, event]))
  const causes: CausalNeighbour[] = []
  const effects: CausalNeighbour[] = []
  const hiddenCauseIds: string[] = []
  const hiddenEffectIds: string[] = []
  for (const relationship of relationships) {
    if (relationship.effect_event_id === eventId) {
      const cause = byId.get(relationship.cause_event_id)
      if (cause) causes.push({ relationship, event: cause })
      else hiddenCauseIds.push(relationship.cause_event_id)
    } else if (relationship.cause_event_id === eventId) {
      const effect = byId.get(relationship.effect_event_id)
      if (effect) effects.push({ relationship, event: effect })
      else hiddenEffectIds.push(relationship.effect_event_id)
    }
  }
  const byTime = (a: CausalNeighbour, b: CausalNeighbour) =>
    compareInstants(toInstant(a.event.timestamp), toInstant(b.event.timestamp))
  return { causes: causes.sort(byTime), effects: effects.sort(byTime), hiddenCauseIds, hiddenEffectIds }
}
