import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import { axisOf, isoOfAxisTime, storedCalendarSet, toInstant } from '@althistory/calendar'
import { CopyOperation } from '@/types'

/** Whether a copy has ended: it no longer runs on the server. */
export function isCopyDone(status: CopyOperation['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

/** Where the copies are kept, so a page reload does not lose a running copy's progress (#47). */
export const COPY_STORAGE_KEY = 'althistory.copies'

/** How many ended copies are kept across reloads; older ones drop off the history. */
const KEPT_COMPLETED = 50

/**
 * A copy as stored. A time range's ends are written as exact ISO text (a
 * moment beyond a Date's range has no `toJSON`) and read back with
 * `toInstant`, the reader every stored date goes through.
 */
type StoredOperation = Omit<CopyOperation, 'parameters'> & {
  parameters: Omit<CopyOperation['parameters'], 'timeRange'> & { timeRange?: { start: string; end: string } }
}

const isoOf = (date: Date): string => {
  const axis = axisOf(date)
  return axis === null ? '' : isoOfAxisTime(axis)
}

function toStored(operation: CopyOperation): StoredOperation {
  const { timeRange, ...parameters } = operation.parameters
  // `cancelling` is this tab's own mark, never shared: another tab would keep
  // it after this one took it back, and pass it round for good. A tab learns
  // a cancel the server is making from the server (its polls).
  const shared = { ...operation }
  delete shared.cancelling
  return {
    ...shared,
    parameters: timeRange ? { ...parameters, timeRange: { start: isoOf(timeRange.start), end: isoOf(timeRange.end) } } : parameters,
  }
}

const COPY_TYPES: ReadonlyArray<CopyOperation['type']> = ['full', 'time_range', 'filtered']
const COPY_STATUSES: ReadonlyArray<CopyOperation['status']> = ['pending', 'in_progress', 'completed', 'failed', 'cancelled']

const textOr = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const texts = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined

/**
 * A stored copy, rebuilt field by field: the storage is the browser's, and
 * anything may be in it (another version of the app, a hand edit). An entry
 * without an id, a name, a known status and a start is dropped; any other
 * field that is not what the panels expect is left out, so nothing a panel
 * renders can be an object it cannot show.
 */
function restoreOperation(value: unknown): CopyOperation | null {
  if (typeof value !== 'object' || value === null) return null
  const op = value as Record<string, unknown>
  const status = op.status as CopyOperation['status']
  if (typeof op.id !== 'string' || typeof op.name !== 'string' || typeof op.created_at !== 'string' || !COPY_STATUSES.includes(status)) {
    return null
  }
  const parameters = (typeof op.parameters === 'object' && op.parameters !== null ? op.parameters : {}) as Record<string, unknown>
  const range = parameters.timeRange as { start?: unknown; end?: unknown } | undefined
  const start = typeof range?.start === 'string' ? toInstant(range.start) : null
  const end = typeof range?.end === 'string' ? toInstant(range.end) : null
  const filter = typeof parameters.filter === 'object' && parameters.filter !== null ? (parameters.filter as Record<string, unknown>) : null
  const restored: CopyOperation = {
    id: op.id,
    name: op.name,
    type: COPY_TYPES.includes(op.type as CopyOperation['type']) ? (op.type as CopyOperation['type']) : 'full',
    status,
    progress: typeof op.progress === 'number' && Number.isFinite(op.progress) ? op.progress : 0,
    created_at: op.created_at,
    parameters: {
      ...(start && end && axisOf(start) !== null && axisOf(end) !== null ? { timeRange: { start, end } } : {}),
      ...(filter
        ? {
            filter: {
              ...(texts(filter.actors) ? { actors: texts(filter.actors) } : {}),
              ...(texts(filter.targets) ? { targets: texts(filter.targets) } : {}),
              ...(texts(filter.event_types) ? { event_types: texts(filter.event_types) } : {}),
              ...(typeof filter.confidence_threshold === 'number' ? { confidence_threshold: filter.confidence_threshold } : {}),
            },
          }
        : {}),
    },
  }
  for (const key of ['estimated_completion', 'error_message', 'completed_at', 'sourceGraphId'] as const) {
    const text = textOr(op[key])
    if (text !== undefined) restored[key] = text
  }
  // A calendar that no longer checks out is left out: the dates then read in the open graph's calendar.
  if (op.sourceCalendar === null) restored.sourceCalendar = null
  else if (op.sourceCalendar !== undefined) {
    const calendar = storedCalendarSet(op.sourceCalendar)
    if (calendar) restored.sourceCalendar = calendar
  }
  return restored
}

/** An ended copy is no longer cancelling, whatever the last poll said. */
function endedOperation(operation: CopyOperation): CopyOperation {
  const ended = { ...operation }
  delete ended.cancelling
  return ended
}

const restore = (list: unknown): CopyOperation[] =>
  Array.isArray(list) ? list.map(restoreOperation).filter((op): op is CopyOperation => op !== null) : []

/** When a copy ended, for ordering the history and for "Clear list". */
const endOf = (operation: CopyOperation): string => operation.completed_at ?? operation.created_at

/**
 * The same copy as this tab and the stored lists know it: an ended copy wins
 * over a running one, and of two running ones, the further along. Whether
 * this tab is cancelling it stays this tab's (`toStored` never shares it).
 */
function combine(ours: CopyOperation, theirs: CopyOperation): CopyOperation {
  const oursDone = isCopyDone(ours.status)
  if (oursDone !== isCopyDone(theirs.status)) return oursDone ? ours : theirs
  if (oursDone) return ours
  const ahead = { ...(theirs.progress > ours.progress ? theirs : ours) }
  delete ahead.cancelling
  return ours.cancelling ? { ...ahead, cancelling: true } : ahead
}

/**
 * This tab's copies and another tab's (or the page before a reload), as one
 * set of lists. Every tab writes the whole lists, so taking either side alone
 * would drop the copies only the other knows. Ended copies from before the
 * last "Clear list" (in any tab) stay cleared.
 */
export function mergeCopies(
  ours: { activeOperations: CopyOperation[]; completedOperations: CopyOperation[]; clearedAt?: string },
  theirs: { activeOperations: CopyOperation[]; completedOperations: CopyOperation[]; clearedAt?: string }
): { activeOperations: CopyOperation[]; completedOperations: CopyOperation[]; clearedAt?: string } {
  const byId = new Map<string, CopyOperation>()
  for (const operation of [...ours.activeOperations, ...ours.completedOperations, ...theirs.activeOperations, ...theirs.completedOperations]) {
    const known = byId.get(operation.id)
    byId.set(operation.id, known ? combine(known, operation) : operation)
  }
  const clearedAt = [ours.clearedAt, theirs.clearedAt].filter((at): at is string => typeof at === 'string').sort().pop()
  const all = [...byId.values()]
  return {
    activeOperations: all.filter((operation) => !isCopyDone(operation.status)),
    completedOperations: all
      .filter((operation) => isCopyDone(operation.status) && (clearedAt === undefined || endOf(operation) > clearedAt))
      .map(endedOperation)
      .sort((a, b) => (endOf(a) < endOf(b) ? -1 : endOf(a) > endOf(b) ? 1 : 0)),
    ...(clearedAt !== undefined ? { clearedAt } : {}),
  }
}

/**
 * The browser's storage, made unable to throw: a full quota (the offline
 * queue can fill it) or storage the browser refuses must not break the
 * store's actions, which run inside polls, the copy form and app start-up.
 * The copies are then kept for this page only.
 */
const safeLocalStorage = {
  getItem: (name: string): string | null => {
    try {
      return localStorage.getItem(name)
    } catch {
      return null
    }
  },
  setItem: (name: string, value: string): void => {
    try {
      localStorage.setItem(name, value)
    } catch (error) {
      console.warn('Could not keep the copy list in the browser storage:', error)
    }
  },
  removeItem: (name: string): void => {
    try {
      localStorage.removeItem(name)
    } catch {
      // Nothing to keep.
    }
  },
}

/**
 * The state of the graph-copy operations, shared by everything that shows
 * them.
 *
 * It used to live in `useGraphCopy`'s own `useState`, which meant every
 * component that called the hook got its own copy of the operations: the modal
 * that started a copy saw it, the progress panel and the history panel did
 * not, and the completion notification could not be mounted anywhere that
 * outlived the modal.
 *
 * The operations are shared state, so they belong in a store. The polling
 * intervals live here too: two components polling the same copy would double
 * the requests and race each other's updates.
 */
interface CopyStoreState {
  /** Copies that are still running. */
  activeOperations: CopyOperation[]
  /** Copies that have finished, successfully or not. */
  completedOperations: CopyOperation[]
  /** When the history was last cleared, in any tab: ended copies from before it stay cleared. */
  clearedAt?: string

  /** The polling interval of each copy being watched, by copy id. */
  pollingIntervals: Map<string, ReturnType<typeof setInterval>>

  /** Register a running copy. */
  addOperation: (operation: CopyOperation) => void
  /**
   * Record the result of a status poll: the operation moves from the active
   * list to the completed list when it is done.
   */
  updateOperation: (
    id: string,
    update: Partial<CopyOperation>
  ) => void
  /** Remove a completed copy from the history. */
  clearCompletedOperations: () => void
  /** A running copy was asked to stop (or, `false`, the request did not reach it): it shows as cancelling until the server says it has. */
  markCancelling: (id: string, cancelling?: boolean) => void
  /** Stop tracking a copy whose status can no longer be read. */
  forgetOperation: (id: string) => void

  /** Start watching a copy, unless it is already watched. */
  startPolling: (id: string, interval: ReturnType<typeof setInterval>) => void
  /** Stop watching a copy and release its interval. */
  stopPolling: (id: string) => void
  /** Release every interval; used when the application tears down. */
  stopAllPolling: () => void
}

export const useCopyStore = create<CopyStoreState>()(
  persist(
    (set, get) => ({
      activeOperations: [],
      completedOperations: [],
      pollingIntervals: new Map(),

      addOperation: (operation) =>
        set((state) => {
          // A copy that has already finished is not running: it goes straight to
          // the completed list, so the panels do not offer to refresh it.
          if (isCopyDone(operation.status)) {
            return {
              completedOperations: [...state.completedOperations, operation],
            }
          }
          return {
            activeOperations: [...state.activeOperations, operation],
          }
        }),

      updateOperation: (id, update) =>
        set((state) => {
          // A poll that arrives after the copy is gone changes nothing, and must
          // not hand every consumer a new array.
          if (!state.activeOperations.some((operation) => operation.id === id)) {
            return state
          }

          const updated = state.activeOperations.map((operation) =>
            operation.id === id ? { ...operation, ...update } : operation
          )

          const stillActive = updated.filter((operation) => !isCopyDone(operation.status))
          const nowCompleted = updated
            .filter((operation) => isCopyDone(operation.status))
            .map(endedOperation)

          return {
            activeOperations: stillActive,
            completedOperations:
              nowCompleted.length > 0
                ? [...state.completedOperations, ...nowCompleted]
                : state.completedOperations,
          }
        }),

      // Cleared up to the latest end in the list, by the server's clock (as
      // every end is), not the browser's: a copy that ends after it stays.
      clearCompletedOperations: () =>
        set((state) => {
          const latest = state.completedOperations.map(endOf).sort().pop()
          const clearedAt = [state.clearedAt, latest].filter((at): at is string => at !== undefined).sort().pop()
          return { completedOperations: [], ...(clearedAt !== undefined ? { clearedAt } : {}) }
        }),

      forgetOperation: (id) =>
        set((state) => ({
          activeOperations: state.activeOperations.filter((operation) => operation.id !== id),
          completedOperations: state.completedOperations.filter((operation) => operation.id !== id),
        })),

      markCancelling: (id, cancelling = true) =>
        set((state) =>
          state.activeOperations.some((operation) => operation.id === id)
            ? {
                activeOperations: state.activeOperations.map((operation) => {
                  if (operation.id !== id) return operation
                  if (cancelling) return { ...operation, cancelling: true }
                  const rest = { ...operation }
                  delete rest.cancelling
                  return rest
                }),
              }
            : state
        ),

      startPolling: (id, interval) =>
        set((state) => {
          if (state.pollingIntervals.has(id)) {
            // The copy is already being watched: the interval that was just
            // handed over would never be cleared, so it is released here.
            clearInterval(interval)
            return state
          }
          const pollingIntervals = new Map(state.pollingIntervals)
          pollingIntervals.set(id, interval)
          return { pollingIntervals }
        }),

      stopPolling: (id) => {
        const interval = get().pollingIntervals.get(id)
        if (interval) clearInterval(interval)
        set((state) => {
          const pollingIntervals = new Map(state.pollingIntervals)
          pollingIntervals.delete(id)
          return { pollingIntervals }
        })
      },

      stopAllPolling: () => {
        for (const interval of get().pollingIntervals.values()) {
          clearInterval(interval)
        }
        set({ pollingIntervals: new Map() })
      },
    }),
    {
      name: COPY_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() => safeLocalStorage),
      // The lists only: an interval does not outlive the page. The copies
      // still running are watched again when the app starts
      // (`resumeCopyPolling`).
      partialize: (state) => ({
        activeOperations: state.activeOperations.map(toStored),
        completedOperations: state.completedOperations.slice(-KEPT_COMPLETED).map(toStored),
        ...(state.clearedAt !== undefined ? { clearedAt: state.clearedAt } : {}),
      }),
      // What is stored is merged with what this page holds, not put in its
      // place: on a reload that is the same thing, and when another tab wrote
      // (the `storage` listener below) neither tab's copies are lost.
      merge: (persisted, current) => {
        const stored = (persisted ?? {}) as { activeOperations?: unknown; completedOperations?: unknown; clearedAt?: unknown }
        return {
          ...current,
          ...mergeCopies(current, {
            activeOperations: restore(stored.activeOperations).filter((operation) => !isCopyDone(operation.status)),
            completedOperations: restore(stored.completedOperations).filter((operation) => isCopyDone(operation.status)),
            ...(typeof stored.clearedAt === 'string' ? { clearedAt: stored.clearedAt } : {}),
          }),
        }
      },
    }
  )
)

// Another tab wrote its copies: read them in, merged with this tab's. (The
// tab that writes is not told, so this cannot echo back and forth.)
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === COPY_STORAGE_KEY) void useCopyStore.persist.rehydrate()
  })
}

// The polling intervals are released when a copy finishes, when the server
// no longer knows it, and by `stopAllPolling`. A hot reload of a file that imports this
// one does not re-evaluate this module, so the store -- and the intervals it
// holds -- survive the reload.
