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
 *
 * What was deleted comes back through the server's restore routes, under the
 * id it had: an older entry that names it needs nothing more. Every read and
 * write names the graph the change was made in (`GraphEditContext`), whatever
 * the tab has open by then.
 */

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

/** The graph a read is of: the one the change was made in. */
export interface ReadScope {
  graphId?: string | null
}
export const readEvent = (id: string, scope: ReadScope): Promise<Current<Event>> => readNow(() => apiClient.events.getById(id, ...inGraph(scope)))
export const readArc = (id: string, scope: ReadScope): Promise<Current<Arc>> => readNow(() => apiClient.arcs.getById(id, ...inGraph(scope)))

/** An entity that must be read before it is written: a failure is the step's (see {@link stepFailed}). */
async function read<T>(current: Promise<Current<T>>, what: string): Promise<T | null> {
  const value = await current
  if (value === undefined) throw new Error(`the ${what} could not be read`)
  return value
}

/** The links at an event. */
export const linksAt = async (id: string, scope: ReadScope): Promise<Current<CausalRelationship[]>> => {
  const links = await readNow(() => apiClient.causal.getRelationships(...inGraph(scope)))
  return links && links.filter((link) => link.cause_event_id === id || link.effect_event_id === id)
}

/** What names the graph in an API call: nothing when no graph was open. */
function inGraph({ graphId }: ReadScope): [] | [{ graphId: string }] {
  return graphId ? [{ graphId }] : []
}

const TIME_FIELDS = new Set(['timestamp', 'start_time', 'end_time'])

/** Whether two values of a field say the same: times by their moment, an absent value like an empty one. */
export function sameValue(field: string, a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (TIME_FIELDS.has(field) && typeof a === 'string' && typeof b === 'string') {
    return compareInstants(toInstant(a), toInstant(b)) === 0
  }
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

/** Whether a failure is about the change itself, so that trying it again would come to the same. */
export function isFinal(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status
  return status !== undefined && !NOT_NOW.has(status as number)
}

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
  if (!isFinal(error)) {
    const reason = isRefusal(error) ? 'the server is busy, try again shortly' : plainReason(error)
    useGlobalStore.getState().addError({ type: 'request', message: `The change to "${name}" could not be ${DONE[step]}: ${reason}.` })
    return false
  }
  return { standAside: `Nothing was ${DONE[step]}: "${name}" could not be changed back, because ${plainReason(error)}.` }
}

/** A step that must not go on: `message` is what the status line says. */
class StandAside extends Error {}

/**
 * Takes back a deletion. `null` when it is in the graph already: someone else
 * brought it back, and what the step is for is done.
 */
async function bringBack<T>(step: Step, name: string, restore: () => Promise<T>): Promise<T | null> {
  try {
    return await restore()
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status
    if (status === 409) return null
    if (status !== 404) throw error
    const why = error instanceof Error && /one of its events/.test(error.message) ? 'one of its events is gone' : 'the graph has no record of its deletion'
    throw new StandAside(`Nothing was ${DONE[step]}: "${name}" could not be brought back, because ${why}.`)
  }
}

/** Said when something came back, but not all of it. */
const partlyBack = (message: string): void => {
  useGlobalStore.getState().addError({ type: 'general', message })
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
    return error instanceof StandAside ? { standAside: error.message } : stepFailed(step, name, error)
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

export interface GraphEditContext extends ReadScope {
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
      const current = await read(readEvent(before.id, ctx), 'event')
      if (!current) return goneSince(step, after.description)
      if (!holds(eventValues(current), fields[expected]) || !holds(current.metadata ?? {}, metadata[expected])) {
        return changedSince(step, after.description)
      }
      const data: UpdateEventRequest = { ...fields[wanted] }
      // Metadata is replaced whole: the changed keys go onto what it is now. A
      // date sent without any is taken for a day, so the two always go together.
      if (Object.keys(metadata[wanted]).length > 0) data.metadata = metadataWith(current.metadata, metadata[wanted])
      await apiClient.events.update(current.id, data, ...inGraph(ctx))
      refresh(ctx.queryClient)
    })
  }
  return { description: description ?? `edited "${after.description}"`, undo: () => apply('undo'), redo: () => apply('redo') }
}

/** The ids of a set are all among `known`: nothing was added to it since. */
const onlyKnown = (now: ReadonlyArray<{ id: string }>, known: ReadonlySet<string>): boolean => now.every(({ id }) => known.has(id))

/** An event was created, with the link from its cause when one was named. */
export function eventCreated(ctx: GraphEditContext, event: Event, link?: CausalRelationship): EditHistoryEntry {
  const name = event.description
  let made: Values = { ...pick(eventValues(event), EVENT_FIELDS), metadata: event.metadata ?? {} }
  let links = new Set(link ? [link.id] : [])
  return {
    description: `created "${name}"`,
    undo: () =>
      attempt('undo', name, async () => {
        const current = await read(readEvent(event.id, ctx), 'event')
        if (!current) return goneSince('undo', name)
        if (!holds({ ...eventValues(current), metadata: current.metadata ?? {} }, made)) return changedSince('undo', name)
        const touching = (await read(linksAt(event.id, ctx), 'links of the event')) ?? []
        // Linked to by someone else since, or its own link edited: that would go with it.
        const own = touching.find((other) => other.id === link?.id)
        if (!onlyKnown(touching, links) || (link && own && !sameLink(own, link))) return changedSince('undo', name)
        await apiClient.events.delete(event.id, ...inGraph(ctx))
        refresh(ctx.queryClient)
      }),
    redo: () =>
      attempt('redo', name, async () => {
        const back = await bringBack('redo', name, () => apiClient.events.restore(event.id, ...inGraph(ctx)))
        if (back) {
          made = { ...pick(eventValues(back.event), EVENT_FIELDS), metadata: back.event.metadata ?? {} }
          links = new Set(back.links)
          if (back.lostLinks.length > 0) partlyBack(`"${name}" is back, but its causal link could not be restored.`)
          if (back.releasedFromArc) partlyBack(`"${name}" is back, but not in its arc, which was deleted or no longer covers its date.`)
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
      const current = await read(readArc(before.id, ctx), 'arc')
      if (!current) return goneSince(step, after.name)
      if (!holds({ ...current }, fields[expected])) return changedSince(step, after.name)
      const data: UpdateArcRequest = { ...fields[wanted] }
      await apiClient.arcs.update(current.id, data, ...inGraph(ctx))
      refresh(ctx.queryClient)
    })
  }
  return { description: description ?? `edited the arc "${after.name}"`, undo: () => apply('undo'), redo: () => apply('redo') }
}

/** An arc as a change of ours left it: with what it held. */
interface HeldArc {
  arc: Arc
  childArcs: readonly string[]
  events: readonly string[]
}

export function arcCreated(ctx: GraphEditContext, arc: Arc): EditHistoryEntry {
  const steps = arcSteps(ctx, arc.name, { arc, childArcs: [], events: [] })
  return { description: `created the arc "${arc.name}"`, undo: () => steps.remove('undo'), redo: () => steps.restore('redo') }
}

/** An arc was deleted: undoing brings it back with what the server let go of. */
export function arcDeleted(ctx: GraphEditContext, arc: Arc): EditHistoryEntry {
  const steps = arcSteps(ctx, arc.name, { arc, childArcs: [], events: [] })
  return { description: `deleted the arc "${arc.name}"`, undo: () => steps.restore('undo'), redo: () => steps.remove('redo') }
}

/** Deletes an arc that is still as `held` says, and brings it back. */
function arcSteps(ctx: GraphEditContext, name: string, held: HeldArc) {
  return {
    remove: (step: Step) =>
      attempt(step, name, async () => {
        const { arc } = held
        const current = await read(readArc(arc.id, ctx), 'arc')
        if (!current) return goneSince(step, name)
        if (!holds({ ...current }, pick({ ...arc }, ['name', 'description', 'start_time', 'end_time', 'parent_arc_id']))) return changedSince(step, name)
        const all = (await read(readNow(() => apiClient.arcs.getAll(undefined, ...inGraph(ctx))), 'arcs')) ?? []
        // Whatever someone put in it since would be let go of with it.
        const children = all.filter((other) => other.parent_arc_id === arc.id)
        if (!onlyKnown(children, new Set(held.childArcs))) return changedSince(step, name)
        if (!onlyKnown(await eventsIn(ctx, current), new Set(held.events))) return changedSince(step, name)
        await apiClient.arcs.delete(arc.id, ...inGraph(ctx))
        refresh(ctx.queryClient)
      }),
    restore: (step: Step) =>
      attempt(step, name, async () => {
        const back = await bringBack(step, name, () => apiClient.arcs.restore(held.arc.id, ...inGraph(ctx)))
        if (back) {
          held = back
          const left = back.leftChildArcs.length + back.leftEvents.length
          if (left > 0) {
            partlyBack(
              `The arc "${name}" is back, but ${left} of the sub-arcs and events it held ${left === 1 ? 'stays' : 'stay'} out of it: moved, changed or deleted since.`
            )
          }
          if (back.releasedFromParent) {
            partlyBack(`The arc "${name}" is back at the top level: the arc it was in was deleted or no longer covers it.`)
          }
        }
        refresh(ctx.queryClient)
      }),
  }
}

const EVENTS_PER_READ = 1000

/** The events assigned to an arc, all of which lie within its dates. */
async function eventsIn(ctx: GraphEditContext, arc: Arc): Promise<Event[]> {
  const assigned: Event[] = []
  for (let offset = 0; ; offset += EVENTS_PER_READ) {
    const { events, total } = await apiClient.events.getPage(
      { startTime: arc.start_time, endTime: arc.end_time, limit: EVENTS_PER_READ, offset },
      ...inGraph(ctx)
    )
    assigned.push(...events.filter(({ metadata }) => (metadata?.arcId ?? metadata?.arc_id) === arc.id))
    if (events.length === 0 || offset + events.length >= total) return assigned
  }
}

// ---------------------------------------------------------------------------
// Links

const linkFields = (link: CausalRelationship) => ({
  relationship_type: link.relationship_type,
  weight: link.weight,
  confidence: link.confidence,
  evidence: link.evidence,
})

/** Whether a link still says what it did. */
export const sameLink = (now: CausalRelationship, was: CausalRelationship): boolean => holds({ ...now }, linkFields(was))

/** The link as the graph has it now. */
async function readLink(ctx: GraphEditContext, link: CausalRelationship): Promise<CausalRelationship | null> {
  const links = (await read(linksAt(link.cause_event_id, ctx), 'link')) ?? []
  return links.find((other) => other.id === link.id) ?? null
}

/** Deletes a link that is still as it was left, and brings it back. */
function linkSteps(ctx: GraphEditContext, link: CausalRelationship, name: string) {
  return {
    remove: (step: Step) =>
      attempt(step, name, async () => {
        const current = await readLink(ctx, link)
        if (!current) return goneSince(step, name)
        if (!sameLink(current, link)) return changedSince(step, name)
        await apiClient.causal.deleteLink(current.cause_event_id, current.effect_event_id, current.id, ...inGraph(ctx))
        refresh(ctx.queryClient)
      }),
    restore: (step: Step) =>
      attempt(step, name, async () => {
        await bringBack(step, name, () => apiClient.causal.restoreLink(link.id, ...inGraph(ctx)))
        refresh(ctx.queryClient)
      }),
  }
}

/** `name` names the link's two ends: `The tide rises → The city floods`. */
export function linkCreated(ctx: GraphEditContext, link: CausalRelationship, name: string): EditHistoryEntry {
  const steps = linkSteps(ctx, link, name)
  return { description: `linked "${name}"`, undo: () => steps.remove('undo'), redo: () => steps.restore('redo') }
}

export function linkDeleted(ctx: GraphEditContext, link: CausalRelationship, name: string): EditHistoryEntry {
  const steps = linkSteps(ctx, link, name)
  return { description: `deleted the link "${name}"`, undo: () => steps.restore('undo'), redo: () => steps.remove('redo') }
}

export function linkEdited(ctx: GraphEditContext, before: CausalRelationship, after: CausalRelationship, name: string): EditHistoryEntry | null {
  const fields = difference({ ...before }, { ...after }, LINK_FIELDS)
  if (Object.keys(fields.to).length === 0) return null
  const apply = (step: Step) => {
    const [expected, wanted] = step === 'undo' ? (['to', 'from'] as const) : (['from', 'to'] as const)
    return attempt(step, name, async () => {
      const current = await readLink(ctx, before)
      if (!current) return goneSince(step, name)
      if (!holds({ ...current }, fields[expected])) return changedSince(step, name)
      await apiClient.causal.updateLink(current.cause_event_id, current.effect_event_id, { ...linkFields(current), ...fields[wanted] }, current.id, ...inGraph(ctx))
      refresh(ctx.queryClient)
    })
  }
  return { description: `edited the link "${name}"`, undo: () => apply('undo'), redo: () => apply('redo') }
}
