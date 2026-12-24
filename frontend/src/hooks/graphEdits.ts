import { compareInstants, toInstant } from '@althistory/calendar'
import type { QueryClient } from '@tanstack/react-query'
import { apiClient } from '@/services/api'
import { isRefusal } from '@/services/rateLimitNotice'
import { useGlobalStore } from '@/stores/globalStore'
import type { Arc, CausalRelationship, Event, UpdateArcRequest, UpdateEventRequest } from '@/types'
import type { EditHistoryEntry, EditStepResult } from './useEditHistory'

/**
 * How each change to a graph is taken back, and made again.
 *
 * An entry holds what the change found and what it left. Before it writes, it
 * reads the entity as the server has it now: where that is no longer what the
 * change left, someone else (another tab, an agent, the CLI) has changed it
 * since, and the entry stands aside rather than write over them.
 */

// ---------------------------------------------------------------------------
// Ids. Undoing a delete can bring an entity back under another id; an older
// entry that names it by the first one reaches the copy that is there now.

const replacedBy = new Map<string, string>()

/** An entity came back under another id. */
export function noteReplaced(oldId: string, newId: string): void {
  if (oldId !== newId) replacedBy.set(oldId, newId)
}

/** The id an entity has now. */
export function idNow(id: string): string {
  const seen = new Set<string>()
  let now = id
  while (replacedBy.has(now) && !seen.has(now)) {
    seen.add(now)
    now = replacedBy.get(now)!
  }
  return now
}

// ---------------------------------------------------------------------------
// Reading an entity as it is

/** The entity, `null` when it is gone, `undefined` when it cannot be read now (offline, a refusal). */
type Current<T> = T | null | undefined

async function readNow<T>(read: () => Promise<T>): Promise<Current<T>> {
  try {
    return (await read()) ?? undefined
  } catch (error) {
    return (error as { status?: unknown } | null)?.status === 404 ? null : undefined
  }
}

export const readEvent = (id: string): Promise<Current<Event>> => readNow(() => apiClient.events.getById(idNow(id)))
export const readArc = (id: string): Promise<Current<Arc>> => readNow(() => apiClient.arcs.getById(idNow(id)))
const readLinks = (): Promise<Current<CausalRelationship[]>> => readNow(() => apiClient.causal.getRelationships())

const TIME_FIELDS = new Set(['timestamp', 'start_time', 'end_time'])

/** Whether two values of a field say the same: times by their moment, an absent value like an empty one. */
export function sameValue(field: string, a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (TIME_FIELDS.has(field) && typeof a === 'string' && typeof b === 'string') {
    return compareInstants(toInstant(a), toInstant(b)) === 0
  }
  if (field === 'parent_arc_id') return idNow(String(a ?? '')) === idNow(String(b ?? ''))
  if (a == null && b == null) return true
  return stable(a) === stable(b)
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined)
    return `{${entries.sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

type Values = Record<string, unknown>
const holds = (current: Values, expected: Values): boolean =>
  Object.keys(expected).every((field) => sameValue(field, current[field], expected[field]))

// ---------------------------------------------------------------------------
// What is said

type Step = 'undo' | 'redo'
const DONE: Record<Step, string> = { undo: 'undone', redo: 'redone' }

export const changedSince = (step: Step, name: string): EditStepResult => ({
  standAside: `Nothing was ${DONE[step]}: "${name}" has been changed elsewhere since.`,
})
export const goneSince = (step: Step, name: string): EditStepResult => ({
  standAside: `Nothing was ${DONE[step]}: "${name}" no longer exists.`,
})

/** Failures that say nothing of the change itself: no connection, no usable key, a server that is busy or away. */
const NOT_NOW = new Set([0, 401, 403, 408, 429, 502, 503, 504])

/** Why the server would not take a change back, without its ids. */
function plainReason(error: unknown): string {
  const text = error instanceof Error ? error.message.replace(/[.\s]+$/, '') : ''
  if (/^Causal paradox/.test(text)) return 'a cause would come after its effect'
  if (/^Causal cycle/.test(text)) return 'its causes would run in a loop'
  return text || 'unknown error'
}

/**
 * What a step whose write failed comes to. A failure that is not about the
 * change (offline, a busy server, a refused key) keeps the entry, to try
 * again: nothing older could be undone then either. Any other stands aside, so
 * that one change that cannot be taken back never blocks the ones before it.
 */
export function stepFailed(step: Step, name: string, error: unknown): EditStepResult {
  const status = (error as { status?: unknown } | null)?.status
  // The entity, or what it hangs on, went between the read and the write.
  if (status === 404) return goneSince(step, name)
  if (status === undefined || NOT_NOW.has(status as number)) {
    const reason = isRefusal(error) ? 'the server is busy, try again shortly' : plainReason(error)
    useGlobalStore.getState().addError({ type: 'request', message: `The change to "${name}" could not be ${DONE[step]}: ${reason}.` })
    return false
  }
  return { standAside: `Nothing was ${DONE[step]}: "${name}" could not be changed back, because ${plainReason(error)}.` }
}

/** Runs a step's writes; see {@link stepFailed} for what a failure comes to. */
async function attempt(step: Step, name: string, write: () => Promise<EditStepResult | void>): Promise<EditStepResult> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    useGlobalStore.getState().addError({ type: 'info', message: `You are offline, so this cannot be ${DONE[step]} yet.` })
    return false
  }
  try {
    return (await write()) ?? true
  } catch (error) {
    return stepFailed(step, name, error)
  }
}

/** Everything read from the graph's contents is read again. */
function refresh(queryClient: QueryClient | undefined): void {
  for (const root of ['events', 'arcs', 'causal', 'inference', 'graphs']) void queryClient?.invalidateQueries({ queryKey: [root] })
}

const metadataWith = (metadata: Values | undefined, patch: Values): Values => {
  const next = { ...(metadata ?? {}), ...patch }
  for (const key of Object.keys(patch)) if (patch[key] === undefined) delete next[key]
  return next
}

/** The fields of `after` that `before` had otherwise, on either side. */
function difference(before: Values, after: Values, fields: readonly string[]): { from: Values; to: Values } {
  const from: Values = {}
  const to: Values = {}
  for (const field of fields) {
    if (sameValue(field, before[field], after[field])) continue
    from[field] = before[field]
    to[field] = after[field]
  }
  return { from, to }
}

const EVENT_FIELDS = ['description', 'actor', 'target', 'timestamp'] as const
const ARC_FIELDS = ['name', 'description', 'start_time', 'end_time', 'level', 'parent_arc_id'] as const
const LINK_FIELDS = ['relationship_type', 'weight', 'confidence', 'evidence'] as const

/** The metadata that belongs to an event's date: its precision, and the calendar that was given in. */
const DATE_KEYS = ['datePrecision', 'dateCalendar'] as const

const eventValues = (event: Event): Values => ({ ...event })
const pick = (values: Values, fields: readonly string[]): Values => Object.fromEntries(fields.map((field) => [field, values[field]]))

export interface GraphEditContext {
  queryClient?: QueryClient
}

/** An event's fields were changed: `before` and `after` whole, as the server gave them. */
export function eventEdited(ctx: GraphEditContext, before: Event, after: Event, description?: EditHistoryEntry['description']): EditHistoryEntry | null {
  const fields = difference(eventValues(before), eventValues(after), EVENT_FIELDS)
  const keys = [...new Set([...Object.keys(before.metadata ?? {}), ...Object.keys(after.metadata ?? {})])]
  const metadata = difference(before.metadata ?? {}, after.metadata ?? {}, keys)
  // How much of a date is known is part of the date: they are judged and written together.
  if (fields.to.timestamp !== undefined) {
    for (const key of DATE_KEYS) {
      metadata.from[key] = before.metadata?.[key]
      metadata.to[key] = after.metadata?.[key]
    }
  }
  if (Object.keys(fields.to).length === 0 && Object.keys(metadata.to).length === 0) return null

  const apply = (step: Step) => {
    const [expected, wanted] = step === 'undo' ? (['to', 'from'] as const) : (['from', 'to'] as const)
    return attempt(step, after.description, async () => {
      const current = await readEvent(before.id)
      if (current === null) return goneSince(step, after.description)
      if (current === undefined) throw new Error('the event could not be read')
      if (!holds(eventValues(current), fields[expected]) || !holds(current.metadata ?? {}, metadata[expected])) {
        return changedSince(step, after.description)
      }
      const data: UpdateEventRequest = { ...fields[wanted] }
      // Metadata is replaced whole: the changed keys go onto what it is now. A
      // date sent without any is taken for a day, so the two always go together.
      if (Object.keys(metadata[wanted]).length > 0) data.metadata = metadataWith(current.metadata, arcIdNow(metadata[wanted]))
      await apiClient.events.update(current.id, data)
      refresh(ctx.queryClient)
    })
  }
  return { description: description ?? `edited "${after.description}"`, undo: () => apply('undo'), redo: () => apply('redo') }
}

/** Metadata naming an arc names the one that is there now. */
const arcIdNow = (metadata: Values): Values =>
  typeof metadata.arcId === 'string' ? { ...metadata, arcId: idNow(metadata.arcId) } : metadata

/** An event was created, with the link from its cause when one was named. */
export function eventCreated(ctx: GraphEditContext, event: Event, link?: CausalRelationship): EditHistoryEntry {
  const made = { ...pick(eventValues(event), EVENT_FIELDS), metadata: event.metadata ?? {} }
  let links = link ? 1 : 0
  return {
    description: `created "${event.description}"`,
    undo: () =>
      attempt('undo', event.description, async () => {
        const id = idNow(event.id)
        const current = await readEvent(id)
        if (current === null) return goneSince('undo', event.description)
        if (current === undefined) throw new Error('the event could not be read')
        if (!holds({ ...eventValues(current), metadata: current.metadata ?? {} }, made)) return changedSince('undo', event.description)
        const touching = (await readLinks())?.filter((other) => other.cause_event_id === id || other.effect_event_id === id)
        // Linked to by someone else since: their link would go with it.
        if (touching && touching.length > links) return changedSince('undo', event.description)
        await apiClient.events.delete(id)
        refresh(ctx.queryClient)
      }),
    redo: () =>
      attempt('redo', event.description, async () => {
        const again = await apiClient.events.create({
          description: event.description,
          actor: event.actor,
          target: event.target,
          timestamp: event.timestamp,
          ...(event.metadata ? { metadata: arcIdNow(event.metadata) } : {}),
        })
        noteReplaced(idNow(event.id), again.id)
        links = 0
        if (link) {
          await makeLink(link)
          links = 1
        }
        refresh(ctx.queryClient)
      }),
  }
}

export function arcEdited(ctx: GraphEditContext, before: Arc, after: Arc, description?: EditHistoryEntry['description']): EditHistoryEntry | null {
  const fields = difference({ ...before }, { ...after }, ARC_FIELDS)
  if (Object.keys(fields.to).length === 0) return null
  const apply = (step: Step) => {
    const [expected, wanted] = step === 'undo' ? (['to', 'from'] as const) : (['from', 'to'] as const)
    return attempt(step, after.name, async () => {
      const current = await readArc(before.id)
      if (current === null) return goneSince(step, after.name)
      if (current === undefined) throw new Error('the arc could not be read')
      if (!holds({ ...current }, fields[expected])) return changedSince(step, after.name)
      const data: UpdateArcRequest = { ...fields[wanted] }
      if (data.parent_arc_id) data.parent_arc_id = idNow(data.parent_arc_id)
      await apiClient.arcs.update(current.id, data)
      refresh(ctx.queryClient)
    })
  }
  return { description: description ?? `edited the arc "${after.name}"`, undo: () => apply('undo'), redo: () => apply('redo') }
}

const arcRequest = (arc: Arc) => ({
  name: arc.name,
  description: arc.description,
  start_time: arc.start_time,
  end_time: arc.end_time,
  level: arc.level,
  ...(arc.parent_arc_id ? { parent_arc_id: idNow(arc.parent_arc_id) } : {}),
})

export function arcCreated(ctx: GraphEditContext, arc: Arc): EditHistoryEntry {
  return {
    description: `created the arc "${arc.name}"`,
    undo: () => attempt('undo', arc.name, () => removeArc(ctx, 'undo', arc, 0)),
    redo: () =>
      attempt('redo', arc.name, async () => {
        const again = await apiClient.arcs.create(arcRequest(arc))
        noteReplaced(idNow(arc.id), again.id)
        refresh(ctx.queryClient)
      }),
  }
}

/** Deletes an arc that is as `arc` says and holds `children` sub-arcs. */
async function removeArc(ctx: GraphEditContext, step: Step, arc: Arc, children: number): Promise<EditStepResult | void> {
  const current = await readArc(arc.id)
  if (current === null) return goneSince(step, arc.name)
  if (current === undefined) throw new Error('the arc could not be read')
  if (!holds({ ...current }, pick({ ...arc }, ['name', 'description', 'start_time', 'end_time', 'parent_arc_id']))) return changedSince(step, arc.name)
  const all = await readNow(() => apiClient.arcs.getAll())
  if ((all ?? []).filter((other) => other.parent_arc_id === current.id).length > children) return changedSince(step, arc.name)
  await apiClient.arcs.delete(current.id)
  refresh(ctx.queryClient)
}

/**
 * An arc was deleted. The server moved its sub-arcs up a level and let go of
 * the events assigned to it (`childIds`, `eventIds`); undoing puts back each
 * one that is still where that left it.
 */
export function arcDeleted(ctx: GraphEditContext, arc: Arc, childIds: readonly string[], eventIds: readonly string[]): EditHistoryEntry {
  return {
    description: `deleted the arc "${arc.name}"`,
    undo: () =>
      attempt('undo', arc.name, async () => {
        const again = await apiClient.arcs.create(arcRequest(arc))
        noteReplaced(idNow(arc.id), again.id)
        let left = 0
        for (const childId of childIds) {
          try {
            const child = await readArc(childId)
            if (child && sameValue('parent_arc_id', child.parent_arc_id, arc.parent_arc_id)) {
              await apiClient.arcs.update(child.id, { parent_arc_id: again.id })
            } else left++
          } catch {
            left++
          }
        }
        for (const eventId of eventIds) {
          try {
            const event = await readEvent(eventId)
            if (event && event.metadata?.arcId === undefined) {
              await apiClient.events.update(event.id, { metadata: { ...(event.metadata ?? {}), arcId: again.id } })
            } else left++
          } catch {
            left++
          }
        }
        if (left > 0) {
          useGlobalStore.getState().addError({
            type: 'general',
            message: `The arc "${arc.name}" is back, but ${left} of the sub-arcs and events it held could not be put back in it.`,
          })
        }
        refresh(ctx.queryClient)
      }),
    redo: () => attempt('redo', arc.name, () => removeArc(ctx, 'redo', arc, childIds.length)),
  }
}

// ---------------------------------------------------------------------------
// Links

const linkRequest = (link: CausalRelationship) => ({
  relationship_type: link.relationship_type,
  weight: link.weight,
  confidence: link.confidence,
  evidence: link.evidence,
})

async function makeLink(link: CausalRelationship): Promise<void> {
  const again = await apiClient.causal.createLink(idNow(link.cause_event_id), idNow(link.effect_event_id), linkRequest(link))
  noteReplaced(idNow(link.id), again.id)
}

/** The link as the graph has it now: by its id, or the only one of its kind between its events. */
async function readLink(link: CausalRelationship): Promise<Current<CausalRelationship>> {
  const links = await readLinks()
  if (!links) return undefined
  const id = idNow(link.id)
  const between = links.filter(
    (other) => other.cause_event_id === idNow(link.cause_event_id) && other.effect_event_id === idNow(link.effect_event_id)
  )
  return between.find((other) => other.id === id) ?? null
}

async function removeLink(ctx: GraphEditContext, step: Step, link: CausalRelationship, name: string): Promise<EditStepResult | void> {
  const current = await readLink(link)
  if (current === null) return goneSince(step, name)
  if (current === undefined) throw new Error('the link could not be read')
  if (!holds({ ...current }, linkRequest(link))) return changedSince(step, name)
  await apiClient.causal.deleteLink(current.cause_event_id, current.effect_event_id, current.id)
  refresh(ctx.queryClient)
}

/** `name` names the link's two ends: `The tide rises → The city floods`. */
export function linkCreated(ctx: GraphEditContext, link: CausalRelationship, name: string): EditHistoryEntry {
  return {
    description: `linked "${name}"`,
    undo: () => attempt('undo', name, () => removeLink(ctx, 'undo', link, name)),
    redo: () =>
      attempt('redo', name, async () => {
        await makeLink(link)
        refresh(ctx.queryClient)
      }),
  }
}

export function linkDeleted(ctx: GraphEditContext, link: CausalRelationship, name: string): EditHistoryEntry {
  return {
    description: `deleted the link "${name}"`,
    undo: () =>
      attempt('undo', name, async () => {
        await makeLink(link)
        refresh(ctx.queryClient)
      }),
    redo: () => attempt('redo', name, () => removeLink(ctx, 'redo', link, name)),
  }
}

export function linkEdited(ctx: GraphEditContext, before: CausalRelationship, after: CausalRelationship, name: string): EditHistoryEntry | null {
  const fields = difference({ ...before }, { ...after }, LINK_FIELDS)
  if (Object.keys(fields.to).length === 0) return null
  const apply = (step: Step) => {
    const [expected, wanted] = step === 'undo' ? (['to', 'from'] as const) : (['from', 'to'] as const)
    return attempt(step, name, async () => {
      const current = await readLink(before)
      if (current === null) return goneSince(step, name)
      if (current === undefined) throw new Error('the link could not be read')
      if (!holds({ ...current }, fields[expected])) return changedSince(step, name)
      await apiClient.causal.updateLink(current.cause_event_id, current.effect_event_id, { ...linkRequest(current), ...fields[wanted] }, current.id)
      refresh(ctx.queryClient)
    })
  }
  return { description: `edited the link "${name}"`, undo: () => apply('undo'), redo: () => apply('redo') }
}
