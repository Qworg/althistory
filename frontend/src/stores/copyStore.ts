import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import { axisOf, isoOfAxisTime, toInstant } from '@althistory/calendar'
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
  return {
    ...operation,
    parameters: timeRange ? { ...parameters, timeRange: { start: isoOf(timeRange.start), end: isoOf(timeRange.end) } } : parameters,
  }
}

function fromStored(stored: StoredOperation): CopyOperation {
  const { timeRange, ...parameters } = stored.parameters ?? {}
  return {
    ...stored,
    parameters: timeRange ? { ...parameters, timeRange: { start: toInstant(timeRange.start), end: toInstant(timeRange.end) } } : parameters,
  }
}

/** Only well-formed entries survive a reload: the storage is the browser's, and anything may be in it. */
function isStoredOperation(value: unknown): value is StoredOperation {
  const op = value as Partial<StoredOperation> | null
  return (
    typeof op === 'object' &&
    op !== null &&
    typeof op.id === 'string' &&
    typeof op.name === 'string' &&
    typeof op.status === 'string' &&
    ['pending', 'in_progress', 'completed', 'failed', 'cancelled'].includes(op.status) &&
    typeof op.created_at === 'string'
  )
}

/** An ended copy is no longer cancelling, whatever the last poll said. */
function endedOperation(operation: CopyOperation): CopyOperation {
  const ended = { ...operation }
  delete ended.cancelling
  return ended
}

const restore = (list: unknown): CopyOperation[] =>
  Array.isArray(list) ? list.filter(isStoredOperation).map(fromStored) : []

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
  /** A running copy was asked to stop: it shows as cancelling until the server says it has. */
  markCancelling: (id: string) => void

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

      clearCompletedOperations: () => set({ completedOperations: [] }),

      markCancelling: (id) =>
        set((state) =>
          state.activeOperations.some((operation) => operation.id === id)
            ? {
                activeOperations: state.activeOperations.map((operation) =>
                  operation.id === id ? { ...operation, cancelling: true } : operation
                ),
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
      storage: createJSONStorage(() => localStorage),
      // The lists only: an interval does not outlive the page. The copies
      // still running are watched again when the app starts
      // (`resumeCopyPolling`).
      partialize: (state) => ({
        activeOperations: state.activeOperations.map(toStored),
        completedOperations: state.completedOperations.slice(-KEPT_COMPLETED).map(toStored),
      }),
      merge: (persisted, current) => {
        const stored = (persisted ?? {}) as { activeOperations?: unknown; completedOperations?: unknown }
        return {
          ...current,
          activeOperations: restore(stored.activeOperations).filter((operation) => !isCopyDone(operation.status)),
          completedOperations: restore(stored.completedOperations),
        }
      },
    }
  )
)

// The polling intervals are released when a copy finishes, when the server
// no longer knows it, and by `stopAllPolling`. A hot reload of a file that imports this
// one does not re-evaluate this module, so the store -- and the intervals it
// holds -- survive the reload.
