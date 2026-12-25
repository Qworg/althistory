import { compareInstants, toInstant } from '@althistory/calendar'
import type { QueryClient } from '@tanstack/react-query'
import { apiClient } from '@/services/api'
import { apiErrorType, isRefusal } from '@/services/rateLimitNotice'
import { isOnline } from '@/offline/connectivity'
import { queuedEditsOf, withQueuedEdits } from '@/offline/queuedEdits'
import { hasWaiting, queuedWrite, type QueuedWrite } from '@/offline/waiting'
import type { Arc, CausalRelationship, DeletedArc, Event, InferredPressure, UpdateArcRequest, UpdateEventRequest } from '@/types'
import type { EditHistoryEntry, EditStepResult } from './useEditHistory'
import { type EntryNotices, entryNotices } from './undoNotices'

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
 *
 * A write that got no answer may have been made all the same: the next attempt
 * takes an entity that is already as wanted for done (see `Tries`).
 *
 * What someone else brought back before this entry could is in the graph, which
 * is all the step was for; but the entry goes on knowing only what it knew. It
 * never takes the entity as it is then for its own, or its next step would
 * delete what others put there since.
 */

// ---------------------------------------------------------------------------
// Reading an entity as it is

const statusOf = (error: unknown): unknown => (error as { status?: unknown } | null)?.status

/** What a step had to see before it writes could not be read: nothing was sent. */
export class ReadFailed extends Error {
  constructor(what: string, public readonly why: unknown) {
    super(`the ${what} could not be read`)
  }
}

/** An entity as the server has it, or `null` when it is gone. Throws {@link ReadFailed} when that cannot be told. */
async function read<T>(what: string, get: () => Promise<T>): Promise<T | null> {
  let value: T
  try {
    value = await get()
  } catch (error) {
    if (statusOf(error) === 404) return null
    throw new ReadFailed(what, error)
  }
  if (value === undefined || value === null) throw new ReadFailed(what, undefined)
  return value
}

/** The graph a read is of: the one the change was made in. */
export interface ReadScope {
  graphId?: string | null
}
export const readEvent = (id: string, scope: ReadScope): Promise<Event | null> => read('event', () => apiClient.events.getById(id, ...inGraph(scope)))
const readArc = (id: string, scope: ReadScope): Promise<Arc | null> => read('arc', () => apiClient.arcs.getById(id, ...inGraph(scope)))

/** The links at an event. */
export const linksAt = async (id: string, scope: ReadScope): Promise<CausalRelationship[]> => {
  const links = (await read('links of the event', () => apiClient.causal.getRelationships(...inGraph(scope)))) ?? []
  return links.filter((link) => link.cause_event_id === id || link.effect_event_id === id)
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
  // The server keeps no empty text: an arc made with none reads back with none.
  if ((a ?? '') === '' && (b ?? '') === '') return true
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
function isFinal(error: unknown): boolean {
  const status = statusOf(error)
  return status !== undefined && !NOT_NOW.has(status as number)
}

const isServerError = (error: unknown): boolean => Number(statusOf(error)) >= 500

/** What an entry remembers of the attempts at its step that failed. */
export class Tries {
  /** A write went out and had no answer, or a failure for one: it may have been made. */
  mayBeDone = false
  private serverErrors = 0

  async send<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write()
    } catch (error) {
      const status = statusOf(error)
      if (!status || status === 408 || isServerError(error)) this.mayBeDone = true
      throw error
    }
  }

  /**
   * Whether the entry is kept after `error`, to be tried again. A server error
   * is worth one more try, as its message says; a second means the change
   * itself cannot be taken back.
   */
  keeps(error: unknown): boolean {
    if (!isFinal(error)) return true
    if (!isServerError(error)) return false
    this.serverErrors += 1
    return this.serverErrors < 2
  }

  /** The step was made: the next one starts afresh. */
  reset(): void {
    this.mayBeDone = false
    this.serverErrors = 0
  }
}

/** Why an entry is dropped, as the end of a sentence. */
export const dropReason = (error: unknown): string =>
  isServerError(error) ? 'the server failed twice, so it was dropped from the changes to go back through' : plainReason(error)

/** Why the server would not take a change back, without its ids. */
function plainReason(error: unknown): string {
  const text = error instanceof Error ? error.message.replace(/[.\s]+$/, '') : ''
  if (/^Causal paradox/.test(text)) return 'a cause would come after its effect'
  if (/^Causal cycle/.test(text)) return 'its causes would run in a loop'
  return text || 'unknown error'
}

/**
 * What a step that failed comes to. A failure that is not about the change
 * (a busy server, a refused key, a read that failed) keeps the entry, to try
 * again: nothing older could be undone then either. Any other stands aside, so
 * that one change that cannot be taken back never blocks the ones before it.
 */
function stepFailed(step: Step, name: string, error: unknown, tries: Tries, notices: EntryNotices): EditStepResult {
  const why = error instanceof ReadFailed ? error.why : error
  // The entity, or what it hangs on, went between the read and the write.
  if (statusOf(error) === 404) return goneSince(step, name)
  if (error instanceof ReadFailed || tries.keeps(error)) {
    const reason = isRefusal(why) ? 'the server is busy, try again shortly' : plainReason(error)
    notices.tell(`The change to "${name}" could not be ${DONE[step]}: ${reason}.`, 'failure', apiErrorType(why, 'network'))
    return false
  }
  return { standAside: `Nothing was ${DONE[step]}: "${name}" could not be changed back, because ${dropReason(error)}.` }
}

/** A step that must not go on: `message` is what the status line says. */
class StandAside extends Error {}

/**
 * Takes back a deletion. `null` when it is in the graph already: someone else
 * brought it back, and what the step is for is done.
 */
async function bringBack<T>(step: Step, name: string, { tries }: EntryState, restore: () => Promise<T>): Promise<T | null> {
  try {
    return await tries.send(restore)
  } catch (error) {
    const status = statusOf(error)
    if (status === 409) return null
    if (status !== 404) throw error
    const why = error instanceof Error && /one of its events/.test(error.message) ? 'one of its events is gone' : 'the graph has no record of its deletion'
    throw new StandAside(`Nothing was ${DONE[step]}: "${name}" could not be brought back, because ${why}.`)
  }
}

/** What one entry keeps from attempt to attempt. */
interface EntryState {
  graphId: ReadScope['graphId']
  tries: Tries
  notices: EntryNotices
}
const entryState = ({ graphId }: ReadScope): EntryState => ({ graphId, tries: new Tries(), notices: entryNotices(graphId) })

/** Runs a step; see {@link stepFailed} for what a failure comes to. */
async function attempt(
  state: EntryState,
  step: Step,
  name: string,
  run: () => Promise<EditStepResult | void>,
  /** The step's write can wait in the offline queue. */
  canQueue = false
): Promise<EditStepResult> {
  const { tries, notices } = state
  notices.clear('failure')
  if (!canQueue) {
    // It would go ahead of what waits, and be judged by a graph without it.
    const why = !isOnline() ? 'You are offline' : hasWaiting(state.graphId) ? 'Earlier changes are still waiting to be sent' : null
    if (why) {
      notices.tell(`${why}, so this cannot be ${DONE[step]} yet.`, 'failure', 'info')
      return false
    }
  }
  try {
    const result = (await run()) ?? true
    if (result !== false && !(typeof result === 'object' && 'standAside' in result)) tries.reset()
    return result
  } catch (error) {
    return error instanceof StandAside ? { standAside: error.message } : stepFailed(step, name, error, tries, notices)
  }
}

/** How a change to an entity's fields is taken back and made again. */
interface FieldChange<T> {
  read: () => Promise<T | null>
  /** Whether the entity is as it was before the change, or as the change left it. */
  is: (current: T, side: Side) => boolean
  write: (current: T, side: Side) => Promise<unknown>
  /**
   * For a write that can wait in the offline queue: the key it waits under, and
   * the copy held here. While offline there is nothing to ask, and while an
   * earlier write to the entity waits the server does not have it yet. Without
   * this, the change waits until everything before it is sent. `first` is the
   * change's own write, if it was queued.
   */
  queue?: { entityKey: string; copy: () => T | undefined; first?: QueuedWrite }
}
type Side = 'before' | 'after'

/** The one way a change to an entity's fields is undone and redone: read, check, write. */
function fieldSteps<T>(ctx: GraphEditContext, name: string, change: FieldChange<T>): Pick<EditHistoryEntry, 'undo' | 'redo' | 'stands'> {
  const state = entryState(ctx)
  // Which side each write made, the change's own first. One that was queued
  // and then refused or discarded made neither: the write before it stands.
  const writes: Array<{ side: Side; queued?: QueuedWrite }> = [{ side: 'after', queued: change.queue?.first }]
  const standing = (): Side => writes.filter(({ queued }) => !queued?.dropped()).pop()?.side ?? 'before'
  const apply = (step: Step) => {
    const [left, wanted]: [Side, Side] = step === 'undo' ? ['after', 'before'] : ['before', 'after']
    return attempt(
      state,
      step,
      name,
      async () => {
        const { queue } = change
        // Asked before the read: what is sent by then, the read sees.
        const unseen = queue !== undefined && (!isOnline() || hasWaiting(ctx.graphId, queue.entityKey))
        const current = (unseen ? queue.copy() : undefined) ?? (isOnline() ? await change.read() : null)
        if (!current) return goneSince(step, name)
        let outcome: unknown
        if (!unseen && !change.is(current, left)) {
          // There already: an attempt whose answer was lost made it, or what it takes back was never sent.
          const neverSent = standing() === wanted
          if (!((state.tries.mayBeDone || neverSent) && change.is(current, wanted))) {
            return neverSent ? { standAside: `Nothing was ${DONE[step]}: the change to "${name}" was not saved.` } : changedSince(step, name)
          }
        } else {
          outcome = await state.tries.send(() => change.write(current, wanted))
        }
        refresh(ctx.queryClient)
        const queued = queuedWrite(outcome)
        writes.push({ side: wanted, queued })
        // Dropped, it matters only if it leaves the other side standing.
        return queued ? { queued: { ...queued, dropped: () => queued.dropped() && standing() !== wanted } } : true
      },
      change.queue !== undefined
    )
  }
  return { undo: () => apply('undo'), redo: () => apply('redo'), stands: () => standing() === 'after' }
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

  const at = (side: Side) => (side === 'before' ? 'from' : 'to')
  return {
    needs: 'write:events',
    description: description ?? `edited "${after.description}"`,
    ...fieldSteps<Event>(ctx, after.description, {
      read: () => readEvent(before.id, ctx),
      is: (current, side) => holds(eventValues(current), fields[at(side)]) && holds(current.metadata ?? {}, metadata[at(side)]),
      write: (current, side) => {
        const data: UpdateEventRequest = { ...fields[at(side)] }
        // Metadata is replaced whole: the changed keys go onto what it is now. A
        // date sent without any is taken for a day, so the two always go together.
        if (Object.keys(metadata[at(side)]).length > 0) data.metadata = metadataWith(current.metadata, metadata[at(side)])
        return apiClient.events.update(current.id, data, ...inGraph(ctx))
      },
    }),
  }
}

/** An event's date, with how much of it is known. */
export interface EventMoment {
  timestamp: string
  datePrecision?: unknown
  dateCalendar?: unknown
}

/** How the view that moved something writes it, now or in the offline queue. */
export interface MovedBy<T, V> {
  /** What the move's own write came to: sent, or queued. */
  outcome?: unknown
  /** The copy held here, for a write the server cannot be asked about first. */
  copy: () => T | undefined
  /** Resolves to what the write came to. */
  write: (current: T, to: V) => Promise<unknown>
}

/** The copy is taken as it will be once what waits is sent, so that an undo takes back the precision of a queued move too. */
function queueOf<T extends { metadata?: unknown }, V>(ctx: GraphEditContext, entityKey: string, by: MovedBy<T, V>): FieldChange<T>['queue'] {
  const copy = () => {
    const held = by.copy()
    return held && withQueuedEdits(held, queuedEditsOf(entityKey, ctx.graphId ?? null))
  }
  return { entityKey, copy, first: queuedWrite(by.outcome) }
}

/** An event was moved on the timeline. */
export function eventMoved(
  ctx: GraphEditContext,
  event: Event,
  before: EventMoment,
  after: EventMoment,
  description: EditHistoryEntry['description'],
  by: MovedBy<Event, EventMoment>
): EditHistoryEntry {
  const moments = { before, after }
  return {
    needs: 'write:events',
    description,
    queued: queuedWrite(by.outcome),
    ...fieldSteps<Event>(ctx, event.description, {
      read: () => readEvent(event.id, ctx),
      is: (current, side) =>
        sameValue('timestamp', current.timestamp, moments[side].timestamp) && sameValue('datePrecision', current.metadata?.datePrecision, moments[side].datePrecision),
      write: (current, side) => by.write(current, moments[side]),
      queue: queueOf(ctx, `event:${event.id}`, by),
    }),
  }
}

/** An arc's two ends. */
export type ArcBounds = Pick<Arc, 'start_time' | 'end_time'>

/** An arc was moved or resized on the timeline. */
export function arcMoved(
  ctx: GraphEditContext,
  arc: Arc,
  before: ArcBounds,
  after: ArcBounds,
  description: EditHistoryEntry['description'],
  by: MovedBy<Arc, ArcBounds>
): EditHistoryEntry {
  const bounds = { before, after }
  return {
    needs: 'write:arcs',
    description,
    queued: queuedWrite(by.outcome),
    ...fieldSteps<Arc>(ctx, arc.name, {
      read: () => readArc(arc.id, ctx),
      is: (current, side) => holds({ ...current }, { ...bounds[side] }),
      write: (current, side) => by.write(current, bounds[side]),
      queue: queueOf(ctx, `arc:${arc.id}`, by),
    }),
  }
}

/** The ids of a set are all among `known`: nothing was added to it since. */
const onlyKnown = (now: ReadonlyArray<{ id: string }>, known: ReadonlySet<string>): boolean => now.every(({ id }) => known.has(id))

/** An event was created, with the link from its cause when one was named. */
export function eventCreated(ctx: GraphEditContext, event: Event, link?: CausalRelationship): EditHistoryEntry {
  const name = event.description
  const state = entryState(ctx)
  const asMade = (given: Event): Values => ({ ...pick(eventValues(given), EVENT_FIELDS), metadata: given.metadata ?? {} })
  let made = asMade(event)
  /** Its links that are this entry's: the one it made. */
  let links = new Set(link ? [link.id] : [])
  return {
    needs: 'write:events',
    description: `created "${name}"`,
    undo: () =>
      attempt(state, 'undo', name, async () => {
        const current = await readEvent(event.id, ctx)
        if (current) {
          if (!holds({ ...eventValues(current), metadata: current.metadata ?? {} }, made)) return changedSince('undo', name)
          const touching = await linksAt(event.id, ctx)
          // Linked to by someone else since, or its own link edited: that would go with it.
          const ownNow = touching.find((other) => other.id === link?.id)
          if (!onlyKnown(touching, links) || (link && ownNow && !sameLink(ownNow, link))) return changedSince('undo', name)
          await state.tries.send(() => apiClient.events.delete(event.id, ...inGraph(ctx)))
        } else if (!state.tries.mayBeDone) {
          return goneSince('undo', name)
        }
        state.notices.clear('state')
        refresh(ctx.queryClient)
      }),
    redo: () =>
      attempt(state, 'redo', name, async () => {
        const back = await bringBack('redo', name, state, () => apiClient.events.restore(event.id, ...inGraph(ctx)))
        if (back) {
          made = asMade(back.event)
          links = new Set(back.links)
          if (back.lostLinks.length > 0) state.notices.tell(`"${name}" is back, but its causal link could not be restored.`, 'state')
          if (back.releasedFromArc) state.notices.tell(`"${name}" is back, but not in its arc, which was deleted or no longer covers its date.`, 'state')
        } else if (!(await readEvent(event.id, ctx))) {
          return goneSince('redo', name)
        }
        refresh(ctx.queryClient)
      }),
  }
}

export function arcEdited(ctx: GraphEditContext, before: Arc, after: Arc, description?: EditHistoryEntry['description']): EditHistoryEntry | null {
  const fields = difference({ ...before }, { ...after }, ARC_FIELDS)
  if (Object.keys(fields.to).length === 0) return null
  const at = (side: Side) => (side === 'before' ? 'from' : 'to')
  return {
    needs: 'write:arcs',
    description: description ?? `edited the arc "${after.name}"`,
    ...fieldSteps<Arc>(ctx, after.name, {
      read: () => readArc(before.id, ctx),
      is: (current, side) => holds({ ...current }, fields[at(side)]),
      write: (current, side) => apiClient.arcs.update(current.id, { ...fields[at(side)] } as UpdateArcRequest, ...inGraph(ctx)),
    }),
  }
}

/** An arc as a change of ours left it: with what it held. */
interface HeldArc {
  arc: Arc
  childArcs: readonly string[]
  events: readonly string[]
}

export function arcCreated(ctx: GraphEditContext, arc: Arc): EditHistoryEntry {
  const steps = arcSteps(ctx, arc.name, { arc, childArcs: [], events: [] })
  return { needs: 'write:arcs', description: `created the arc "${arc.name}"`, undo: () => steps.remove('undo'), redo: () => steps.restore('redo') }
}

/** An arc was deleted, letting go of what `held` names: undoing brings it back with them. */
export function arcDeleted(ctx: GraphEditContext, arc: Arc, held?: DeletedArc): EditHistoryEntry {
  const steps = arcSteps(ctx, arc.name, { arc, childArcs: held?.movedChildArcs ?? [], events: held?.unassignedEvents ?? [] })
  return { needs: 'write:arcs', description: `deleted the arc "${arc.name}"`, undo: () => steps.restore('undo'), redo: () => steps.remove('redo') }
}

/** Deletes an arc that is still as `held` says, and brings it back. */
function arcSteps(ctx: GraphEditContext, name: string, held: HeldArc) {
  const state = entryState(ctx)
  /** An arc's own fields, without its level, which follows from where it is. */
  const own = (arc: Arc): Values => ({
    ...pick({ ...arc }, ['name', 'description', 'start_time', 'end_time', 'parent_arc_id']),
    metadata: metadataWith(arc.metadata, { parentArcId: undefined }),
  })
  const childrenOf = async (id: string) =>
    ((await read('arcs', () => apiClient.arcs.getAll(undefined, ...inGraph(ctx)))) ?? []).filter((other) => other.parent_arc_id === id)
  return {
    remove: (step: Step) =>
      attempt(state, step, name, async () => {
        const { arc } = held
        const current = await readArc(arc.id, ctx)
        if (current) {
          if (!holds(own(current), own(arc))) return changedSince(step, name)
          // Whatever someone put in it since would be let go of with it.
          if (!onlyKnown(await childrenOf(arc.id), new Set(held.childArcs))) return changedSince(step, name)
          if (!onlyKnown(await eventsIn(ctx, arc.id), new Set(held.events))) return changedSince(step, name)
          await state.tries.send(() => apiClient.arcs.delete(arc.id, ...inGraph(ctx)))
        } else if (!state.tries.mayBeDone) {
          return goneSince(step, name)
        }
        state.notices.clear('state')
        refresh(ctx.queryClient)
      }),
    restore: (step: Step) =>
      attempt(state, step, name, async () => {
        const { id } = held.arc
        const back = await bringBack(step, name, state, () => apiClient.arcs.restore(id, ...inGraph(ctx)))
        if (back) {
          held = back
          const left = back.leftChildArcs.length + back.leftEvents.length
          if (left > 0) {
            state.notices.tell(
              `The arc "${name}" is back, but ${left} of the sub-arcs and events it held ${left === 1 ? 'stays' : 'stay'} out of it: moved, changed or deleted since.`,
              'state'
            )
          }
          if (back.releasedFromParent) {
            state.notices.tell(`The arc "${name}" is back at the top level: the arc it was in was deleted or no longer covers it.`, 'state')
          }
        } else if (!(await readArc(id, ctx))) {
          return goneSince(step, name)
        }
        refresh(ctx.queryClient)
      }),
  }
}

/** The events assigned to an arc. (Not every one need lie within its dates, so all are asked for.) */
async function eventsIn(ctx: GraphEditContext, arcId: string): Promise<Event[]> {
  const events = (await read('events', () => apiClient.events.getAll(undefined, ...inGraph(ctx)))) ?? []
  return events.filter(({ metadata }) => (metadata?.arcId ?? metadata?.arc_id) === arcId)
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
  const links = await linksAt(link.cause_event_id, ctx)
  return links.find((other) => other.id === link.id) ?? null
}

/** Deletes a link that is still as it was left, and brings it back. */
function linkSteps(ctx: GraphEditContext, link: CausalRelationship, name: string) {
  const state = entryState(ctx)
  return {
    remove: (step: Step) =>
      attempt(state, step, name, async () => {
        const current = await readLink(ctx, link)
        if (current) {
          if (!sameLink(current, link)) return changedSince(step, name)
          await state.tries.send(() => apiClient.causal.deleteLink(current.cause_event_id, current.effect_event_id, current.id, ...inGraph(ctx)))
        } else if (!state.tries.mayBeDone) {
          return goneSince(step, name)
        }
        refresh(ctx.queryClient)
      }),
    restore: (step: Step) =>
      attempt(state, step, name, async () => {
        const back = await bringBack(step, name, state, () => apiClient.causal.restoreLink(link.id, ...inGraph(ctx)))
        if (!back && !(await readLink(ctx, link))) return goneSince(step, name)
        refresh(ctx.queryClient)
      }),
  }
}

/** `name` names the link's two ends: `The tide rises → The city floods`. */
export function linkCreated(ctx: GraphEditContext, link: CausalRelationship, name: string): EditHistoryEntry {
  const steps = linkSteps(ctx, link, name)
  return { needs: 'write:relationships', description: `linked "${name}"`, undo: () => steps.remove('undo'), redo: () => steps.restore('redo') }
}

export function linkDeleted(ctx: GraphEditContext, link: CausalRelationship, name: string): EditHistoryEntry {
  const steps = linkSteps(ctx, link, name)
  return { needs: 'write:relationships', description: `deleted the link "${name}"`, undo: () => steps.restore('undo'), redo: () => steps.remove('redo') }
}

export function linkEdited(ctx: GraphEditContext, before: CausalRelationship, after: CausalRelationship, name: string): EditHistoryEntry | null {
  const fields = difference({ ...before }, { ...after }, LINK_FIELDS)
  if (Object.keys(fields.to).length === 0) return null
  const at = (side: Side) => (side === 'before' ? 'from' : 'to')
  return {
    needs: 'write:relationships',
    description: `edited the link "${name}"`,
    ...fieldSteps<CausalRelationship>(ctx, name, {
      read: () => readLink(ctx, before),
      is: (current, side) => holds({ ...current }, fields[at(side)]),
      write: (current, side) =>
        apiClient.causal.updateLink(current.cause_event_id, current.effect_event_id, { ...linkFields(current), ...fields[at(side)] }, current.id, ...inGraph(ctx)),
    }),
  }
}

// ---------------------------------------------------------------------------
// Pressures

/** How a pressure is named: by its kind. */
export const pressureName = ({ pressure_type: type }: Pick<InferredPressure, 'pressure_type'>): string =>
  `${type.charAt(0).toUpperCase()}${type.slice(1)} pressure`

/** Takes a kept pressure out of the graph, and brings it back. */
function pressureSteps(ctx: GraphEditContext, pressure: InferredPressure) {
  const state = entryState(ctx)
  const name = pressureName(pressure)
  const isKept = async (): Promise<boolean> => {
    const kept = await read('pressures', () => apiClient.inference.getPressures({ status: 'kept', limit: 1000 }, ...inGraph(ctx)))
    return (kept ?? []).some(({ id }) => id === pressure.id)
  }
  return {
    remove: (step: Step) =>
      attempt(state, step, name, async () => {
        if (await isKept()) await state.tries.send(() => apiClient.inference.removePressure(pressure.id, ...inGraph(ctx)))
        else if (!state.tries.mayBeDone) return goneSince(step, name)
        refresh(ctx.queryClient)
      }),
    restore: (step: Step) =>
      attempt(state, step, name, async () => {
        await bringBack(step, name, state, () => apiClient.inference.restorePressure(pressure.id, ...inGraph(ctx)))
        refresh(ctx.queryClient)
      }),
  }
}

export function pressureKept(ctx: GraphEditContext, pressure: InferredPressure): EditHistoryEntry {
  const steps = pressureSteps(ctx, pressure)
  return { needs: 'write:events', description: `kept "${pressureName(pressure)}"`, undo: () => steps.remove('undo'), redo: () => steps.restore('redo') }
}

export function pressureRemoved(ctx: GraphEditContext, pressure: InferredPressure): EditHistoryEntry {
  const steps = pressureSteps(ctx, pressure)
  return { needs: 'write:events', description: `removed "${pressureName(pressure)}"`, undo: () => steps.restore('undo'), redo: () => steps.remove('redo') }
}
