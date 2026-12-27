import type { WorldCalendarSet } from '@althistory/calendar'
import { DEMO_MODE } from '@/demo/flag'
import { CalendarOutdatedError, calendarsReadFor, readWithOthers } from '@/services/graphCalendar'
import { enqueueMutation, type MutationRequest } from '@/offline/mutationQueue'
import { replayQueuedMutations } from '@/offline/offlineSync'
import { hasGoneOut, layEdit, type Laid, type LaidEdit } from '@/offline/onTheWay'

/**
 * Moves of one event or arc made quickly after each other (an arrow key held
 * down, or pressed again before the last save was answered) are one run: the
 * mark goes along with every press, the first move is saved at once, those
 * after it when the keys pause, each write after the answer to the one before
 * it and the last place last; and the run is one change to undo.
 *
 * Where a write in the middle fails, the last place is still sent; only when
 * that fails too does the mark go back to the last place saved, and the
 * failure is said, once.
 *
 * Its places are moments read in the calendars the graph had as it began. When
 * the graph gets others, what was not sent is refused, as the server refuses a
 * single move (409 `CALENDAR_CHANGED`): sent afterwards it would pass for a
 * date of the new ones.
 */

/** How long the moves must pause before what they came to is saved. */
export const RUN_PAUSE_MS = 250
/** A run that does not pause is saved this often. */
export const RUN_SAVE_EVERY_MS = 3000
/** A move this long after the last is a run of its own. */
export const RUN_GAP_MS = 400

/** How a run of moves of one entity is drawn, saved and recorded; `V` is a place. */
export interface MoveSteps<V> {
  graphId: string | null
  /** `event:<id>` or `arc:<id>`. */
  entityKey: string
  same: (a: V, b: V) => boolean
  /** The move as it is laid over what is drawn. */
  laid: (to: V) => Pick<LaidEdit, 'body' | 'metadataPatch'>
  /** Saves it. */
  send: (from: V, to: V) => Promise<unknown>
  /** The same write, for the offline queue: the page closes before it could be sent. */
  request: (from: V, to: V) => MutationRequest
  /** Where the entity is by what was last read of it, to see that someone else has moved it meanwhile. */
  read: () => V | undefined
  /**
   * What the run has saved, `from` where it was `to` where it is: at first,
   * and again with the same `part` as it goes on. A write that waits in the
   * offline queue, or that follows someone else's change, is a part of its own.
   */
  saved: (part: { from: V; to: V; outcome: unknown }, previous: unknown) => unknown
  failed: (error: unknown) => void
}

interface Run<V = unknown> {
  steps: MoveSteps<V>
  /** The calendars its places were read with; undefined when not known. */
  calendar: WorldCalendarSet | null | undefined
  /** Where the run has been: a read that finds it elsewhere is of someone else's change. */
  places: V[]
  saved: V
  wanted: V
  sending: { to: V } | null
  laid: Laid | null
  part: { from: V; record: unknown; queued: boolean } | null
  sentAt: number
  movedAt: number
  hurry: boolean
  savedAny: boolean
  failed: boolean
  timer: ReturnType<typeof setTimeout> | null
  /** Left to the offline queue. */
  over: boolean
  settled: Promise<void>
  settle: () => void
}

const runs = new Map<string, Run>()
const keyOf = (graphId: string | null, entityKey: string) => `${graphId ?? ''}\u0000${entityKey}`
const isQueued = (outcome: unknown) => (outcome as { delivery?: unknown } | null | undefined)?.delivery === 'queued'

/** Moves an entity, `from` where it is drawn. Resolves once nothing of its run is left to save. */
export function moveInRun<V>(steps: MoveSteps<V>, from: V, to: V): Promise<void> {
  const key = keyOf(steps.graphId, steps.entityKey)
  let run = runs.get(key) as Run<V> | undefined
  const now = Date.now()
  if (run && isOutdated(run)) {
    pump(key, run)
    run = undefined
  }
  if (run && !run.sending && run.steps.same(run.wanted, run.saved) && now - run.movedAt > RUN_GAP_MS) run = undefined
  if (!run) {
    run = {
      steps, calendar: calendarsReadFor(steps.graphId), places: [from], saved: from, wanted: from, sending: null, laid: null, part: null, sentAt: 0, movedAt: now,
      hurry: false, savedAny: false, failed: false, timer: null, over: false, settled: Promise.resolve(), settle: () => {},
    }
    runs.set(key, run as unknown as Run)
  }
  if (isSettled(run)) {
    const open = run
    open.settled = new Promise((resolve) => (open.settle = resolve))
  }
  run.steps = steps
  run.wanted = to
  run.movedAt = now
  const edit = { entityKey: steps.entityKey, graphId: steps.graphId, ...steps.laid(to) }
  if (run.laid) run.laid.replace(edit)
  else run.laid = layEdit(edit)
  const { settled } = run
  pump(key, run)
  return settled
}

/** Whether the graph has other calendars than those the run's places were read with. */
const isOutdated = <V>(run: Run<V>): boolean => readWithOthers(run.steps.graphId, run.calendar)

const isSettled = <V>(run: Run<V>): boolean => run.laid === null && run.sending === null

/** Saves what is to be saved now, or sets when to look again. */
function pump<V>(key: string, run: Run<V>): void {
  if (run.timer !== null) clearTimeout(run.timer)
  run.timer = null
  if (run.sending || run.over) return
  const again = (ms: number) => {
    run.timer = setTimeout(() => pump(key, run), ms)
  }
  const now = Date.now()
  const outdated = isOutdated(run)
  if (outdated && !run.steps.same(run.wanted, run.saved)) {
    run.failed = true
    run.wanted = run.saved
    run.steps.failed(new CalendarOutdatedError())
  }
  if (run.steps.same(run.wanted, run.saved)) {
    run.laid?.drop()
    run.laid = null
    run.settle()
    // Kept a little for the next press; the test for a run that is over is in moveInRun too, as timers are late.
    const left = run.movedAt + RUN_GAP_MS - now
    if (run.hurry || outdated || left <= 0) {
      if (runs.get(key) === (run as unknown as Run)) runs.delete(key)
    } else again(left)
    return
  }
  const pause = run.movedAt + RUN_PAUSE_MS - now
  const due = run.sentAt + RUN_SAVE_EVERY_MS - now
  if (run.sentAt === 0 || run.hurry || pause <= 0 || due <= 0) void save(key, run)
  else again(Math.min(pause, due))
}

async function save<V>(key: string, run: Run<V>): Promise<void> {
  const { steps, wanted: to } = run
  const there = steps.read()
  if (run.sentAt !== 0 && there !== undefined && !run.places.some((place) => steps.same(place, there))) {
    // Someone else has moved it since: undoing this goes back to where they put it.
    run.saved = there
    run.part = null
  }
  const from = run.saved
  run.sending = { to }
  run.sentAt = Date.now()
  run.places.push(to)
  try {
    const outcome = await steps.send(from, to)
    run.saved = to
    run.savedAny = true
    run.failed = false
    const queued = isQueued(outcome)
    // What was done before the calendar changed cannot be undone after it (`useWorldCalendarSync`).
    if (isOutdated(run)) {
      run.sending = null
      pump(key, run)
      return
    }
    const goesOn = run.part !== null && !queued && !run.part.queued
    const part = goesOn ? run.part! : { from, record: undefined as unknown, queued }
    part.record = steps.saved({ from: part.from, to, outcome }, part.record)
    run.part = part
  } catch (error) {
    // A later place is still to be sent, which says all that this one did.
    if (steps.same(run.wanted, to)) {
      run.failed = true
      run.wanted = run.saved
      steps.failed(error)
    }
  }
  run.sending = null
  pump(key, run)
}

const runsOf = (graphId: string | null): Array<[string, Run]> => [...runs].filter(([, run]) => run.steps.graphId === graphId)

/** Whether moves in the graph have still to be saved. */
export const hasUnsavedMoves = (graphId: string | null): boolean => runsOf(graphId).some(([, run]) => !isSettled(run))

/**
 * Ends the runs in a graph, saving what is left of them now: what comes next
 * (an undo, another view) comes after them. `undefined` when nothing was left
 * to save; else resolves to whether what they came to can be gone on from
 * (false: the move was not saved, so there is nothing of it to undo).
 */
export function endMoveRuns(graphId: string | null): Promise<boolean> | undefined {
  const open = runsOf(graphId)
  const left = open.filter(([, run]) => !isSettled(run))
  for (const [key, run] of open) {
    run.hurry = true
    pump(key, run)
  }
  if (left.length === 0) return undefined
  return Promise.all(left.map(([, run]) => run.settled)).then(() => left.every(([, run]) => run.savedAny || !run.failed))
}

/** The page is going: what was not sent yet waits in the offline queue, and is sent when the app is next open. */
function keepUnsent(): void {
  // The demo has no server to send it to later.
  if (DEMO_MODE) return
  for (const [key, run] of [...runs]) {
    const { sending, saved, wanted, steps } = run
    if (isSettled(run) || (sending && steps.same(sending.to, wanted) && hasGoneOut(steps.graphId, steps.entityKey))) continue
    try {
      enqueueMutation({ ...steps.request(saved, wanted), ...(run.calendar === undefined ? {} : { calendar: run.calendar }) })
    } catch {
      continue // No storage: there is nowhere to keep it.
    }
    // Shown by the queue from here on, should the page live on after all.
    run.laid?.drop()
    run.laid = null
    if (run.timer !== null) clearTimeout(run.timer)
    run.over = true
    run.settle()
    runs.delete(key)
  }
}

if (typeof window !== 'undefined') {
  const onHidden = () => {
    // A phone may close a page in the background without another word.
    if (document.visibilityState !== 'hidden') return
    for (const [key, run] of [...runs]) {
      run.hurry = true
      pump(key, run)
    }
  }
  const onShown = (event: PageTransitionEvent) => {
    if (event.persisted && !DEMO_MODE) void replayQueuedMutations()
  }
  window.addEventListener('pagehide', keepUnsent)
  window.addEventListener('pageshow', onShown)
  document.addEventListener('visibilitychange', onHidden)
  import.meta.hot?.dispose(() => {
    window.removeEventListener('pagehide', keepUnsent)
    window.removeEventListener('pageshow', onShown)
    document.removeEventListener('visibilitychange', onHidden)
  })
}
