import { useState, useCallback, useMemo } from 'react'
import { useMutation } from '@tanstack/react-query'
import { apiClient } from '@/services/api'
import { getTabGraphId } from '@/services/activeGraph'
import { useGlobalStore } from '@/stores/globalStore'
import { useShallow } from 'zustand/react/shallow'
import { reportApiError } from '@/services/rateLimitNotice'
import { isCopyDone, useCopyStore } from '@/stores/copyStore'
import { getActiveCalendar } from '@/stores/worldCalendarStore'
import { 
  CopyOperation, 
  CopyResult, 
  TimeRange, 
  EntityFilter,
  GraphCopyState 
} from '@/types'

/** How many consecutive status failures before the polling of a copy slows down. */
const MAX_POLL_FAILURES = 5

/** The longest wait between status checks of a copy that cannot be reached, in 2 s ticks (30 s). */
const MAX_POLL_SKIP = 14

/** What a copy the server no longer knows (no job, no graph) is reported as. */
export const COPY_GONE_MESSAGE = 'The server no longer knows this copy; it was not kept.'

/**
 * Watch a copy on the server until it ends, unless it is already watched.
 * Module-level, not a hook's: the copies a page reload restores from storage
 * are watched again when the app starts (`resumeCopyPolling`), before any
 * copy form is open.
 */
export function watchCopy(copyId: string): void {
  const { pollingIntervals, startPolling, stopPolling, updateOperation, forgetOperation } = useCopyStore.getState()
  if (pollingIntervals.has(copyId)) {
    return // Already polling
  }

  // A copy runs on the server for as long as it takes (#47), and a server
  // that restarts meanwhile marks it failed: the polling slows down while the
  // server cannot be reached, up to every 30 s, but does not give up, or the
  // copy would read "Copying" for good.
  let consecutiveFailures = 0
  let skip = 0
  // A check that hangs is not joined by more: one at a time.
  let checking = false

  const interval = setInterval(async () => {
    if (checking) return
    if (skip > 0) {
      skip -= 1
      return
    }
    checking = true
    try {
      const result = await apiClient.graph.getCopyStatus(copyId)
      consecutiveFailures = 0

      // A cancel the app asked for stays shown until the server says the copy ended.
      const asked = useCopyStore.getState().activeOperations.find((operation) => operation.id === copyId)?.cancelling === true
      updateOperation(copyId, {
        status: result.status,
        progress: result.progress,
        estimated_completion: result.estimated_completion,
        error_message: result.error_message,
        completed_at: result.completed_at,
        cancelling: result.cancelling === true || asked,
      })

      // Stop polling if operation is complete
      if (isCopyDone(result.status)) {
        stopPolling(copyId)
      }
    } catch (error) {
      const status = (error as { status?: unknown } | null)?.status
      if (status === 401 || status === 403) {
        // This key may not read the copy's status (any more): asking again
        // will not change that, and a copy kept across reloads would read
        // "Copying" for good, so it is no longer tracked.
        stopPolling(copyId)
        forgetOperation(copyId)
        console.warn(`No longer tracking copy ${copyId}: this key may not read its status`)
        return
      }
      if (status === 404) {
        // Neither its job nor its graph is there: it is not coming back.
        stopPolling(copyId)
        updateOperation(copyId, {
          status: 'failed',
          error_message: COPY_GONE_MESSAGE,
          // No end time: every end the app keeps is the server's, and "Clear
          // list" compares them; this one would be the browser's clock.
        })
        return
      }
      consecutiveFailures += 1
      console.error(`Failed to check status for copy ${copyId}:`, error)
      // A network outage says nothing about the copy, so it is left as it
      // is; the checks only come less often.
      if (consecutiveFailures >= MAX_POLL_FAILURES) {
        skip = Math.min(2 ** (consecutiveFailures - MAX_POLL_FAILURES + 1), MAX_POLL_SKIP + 1) - 1
      }
    } finally {
      checking = false
    }
  }, 2000) // Poll every 2 seconds

  startPolling(copyId, interval)
}

/** Watch again every copy still running when the page was last left (a reload, a new tab): its progress carries on showing (#47). */
export function resumeCopyPolling(): void {
  for (const operation of useCopyStore.getState().activeOperations) {
    watchCopy(operation.id)
  }
}

// A copy another tab started reaches this one when its lists are read back
// in (the store's `storage` listener): it is watched here too.
useCopyStore.persist.onFinishHydration(() => resumeCopyPolling())

interface UseGraphCopyReturn {
  // State
  copyState: GraphCopyState
  
  // Actions
  setCopyName: (name: string) => void
  setSelectedTimeRange: (range: TimeRange | null) => void
  setSelectedFilter: (filter: EntityFilter | null) => void
  
  // Copy operations
  createFullCopy: () => Promise<void>
  createTimeRangeCopy: () => Promise<void>
  createFilteredCopy: (filter?: EntityFilter) => Promise<void>
  
  // Status tracking
  refreshCopyStatus: (copyId: string) => void
  /** Ask the server to stop a running copy; it shows as cancelling until it has. */
  cancelCopy: (copyId: string) => Promise<void>
  clearCompletedOperations: () => void
  
  // Loading states
  isCreatingCopy: boolean
  isRefreshingStatus: boolean
}

/** A copy that was not asked for, because the form was not complete. The person has been told why. */
class CopyNotReady extends Error {}

/**
 * @param sourceGraphId The graph the copy form was opened on; without it a
 *   copy is of the tab's graph.
 */
export const useGraphCopy = (sourceGraphId?: string | null): UseGraphCopyReturn => {
  const { addError, addLoadingOperation, removeLoadingOperation } = useGlobalStore(useShallow((state) => ({ addError: state.addError, addLoadingOperation: state.addLoadingOperation, removeLoadingOperation: state.removeLoadingOperation })))

  // The operations are shared state, so every component that asks for them
  // sees the same ones. The form state (name, time range, filter) stays
  // local: it belongs to the form, not to the application.
  // Each slice is selected on its own: selecting the whole store would
  // re-render every consumer whenever the polling map changed.
  const activeOperations = useCopyStore((state) => state.activeOperations)
  const completedOperations = useCopyStore((state) => state.completedOperations)
  const addOperation = useCopyStore((state) => state.addOperation)
  const clearCompleted = useCopyStore((state) => state.clearCompletedOperations)
  const markCancelling = useCopyStore((state) => state.markCancelling)

  // The form state is local -- it belongs to the form, not to the
  // application -- and the operation lists are shared.
  const [formState, setFormState] = useState<{
    selectedTimeRange: TimeRange | null
    selectedFilter: EntityFilter | null
    copyName: string
    isCreatingCopy: boolean
  }>({
    selectedTimeRange: null,
    selectedFilter: null,
    copyName: '',
    isCreatingCopy: false,
  })

  // One object, built from the shared lists and the local form state, so the
  // hook's contract (one `copyState`) still holds for the components that
  // read it -- without a mirror that lags a commit behind.
  const copyState: GraphCopyState = useMemo(
    () => ({
      activeOperations,
      completedOperations,
      selectedTimeRange: formState.selectedTimeRange,
      selectedFilter: formState.selectedFilter,
      copyName: formState.copyName,
      isCreatingCopy: formState.isCreatingCopy,
    }),
    [activeOperations, completedOperations, formState]
  )

  // Mutation for creating copies
  const createCopyMutation = useMutation({
    mutationFn: async ({ 
      type, 
      name, 
      timeRange, 
      filter 
    }: {
      type: 'full' | 'time_range' | 'filtered'
      name: string
      timeRange?: TimeRange
      filter?: EntityFilter
    }) => {
      addLoadingOperation('create-copy')
      // Named on the request only when the form was opened on a graph.
      const scope = sourceGraphId ? [{ graphId: sourceGraphId }] as const : [] as const
      
      try {
        let result: CopyResult
        
        switch (type) {
          case 'full':
            result = await apiClient.graph.copyFull(name, ...scope)
            break
          case 'time_range':
            if (!timeRange) throw new Error('Time range is required for time range copy')
            result = await apiClient.graph.copyByTimeRange(timeRange, name, ...scope)
            break
          case 'filtered':
            if (!filter) throw new Error('Filter is required for filtered copy')
            result = await apiClient.graph.copyByFilter(filter, name, ...scope)
            break
          default:
            throw new Error(`Unknown copy type: ${type}`)
        }
        
        return result
      } finally {
        removeLoadingOperation('create-copy')
      }
    },
    // The graph the request copies, named on the request.
    onMutate: () => ({ sourceGraphId: sourceGraphId ?? getTabGraphId() }),
    onSuccess: (result, variables, context) => {
      const operation: CopyOperation = {
        id: result.id,
        name: result.name,
        type: variables.type,
        status: result.status,
        progress: result.progress,
        estimated_completion: result.estimated_completion,
        error_message: result.error_message,
        created_at: result.created_at,
        completed_at: result.completed_at,
        parameters: {
          timeRange: variables.timeRange,
          filter: variables.filter
        },
        // A copy is of the open graph, so its calendar is the source's.
        sourceCalendar: getActiveCalendar(),
        ...(context?.sourceGraphId ? { sourceGraphId: context.sourceGraphId } : {}),
      }

      addOperation(operation)

      setFormState(prev => ({
        ...prev,
        isCreatingCopy: false,
        copyName: '',
        selectedTimeRange: null,
        selectedFilter: null
      }))

      // The server copies as a job: it answers at once with the copy in
      // progress, and the copy is polled until it is completed or failed.
      if (result.status === 'pending' || result.status === 'in_progress') {
        startStatusPolling(result.id)
      }
    },
    onError: (error) => {
      reportApiError('Failed to create graph copy', error, 'network', addError)
      
      setFormState(prev => ({
        ...prev,
        isCreatingCopy: false
      }))
    }
  })

  // Status polling for active operations: one watcher per copy, shared by every caller.
  const startStatusPolling = useCallback((copyId: string) => watchCopy(copyId), [])

  /** Say why a copy was not started, and throw: the form stays open with what was entered. */
  const refuse = useCallback((message: string): never => {
    addError({ message, type: 'validation' })
    throw new CopyNotReady(message)
  }, [addError])

  // Actions
  const setCopyName = useCallback((name: string) => {
    setFormState(prev => ({ ...prev, copyName: name }))
  }, [])

  const setSelectedTimeRange = useCallback((range: TimeRange | null) => {
    setFormState(prev => ({
      ...prev,
      selectedTimeRange: range,
      selectedFilter: null, // Clear filter when time range is selected
    }))
  }, [])

  const setSelectedFilter = useCallback((filter: EntityFilter | null) => {
    setFormState(prev => ({
      ...prev,
      selectedFilter: filter,
      selectedTimeRange: null, // Clear time range when filter is selected
    }))
  }, [])

  const createFullCopy = useCallback(async () => {
    if (!copyState.copyName.trim()) {
      refuse('Please provide a name for the copy')
    }

    setFormState(prev => ({ ...prev, isCreatingCopy: true }))
    
    await createCopyMutation.mutateAsync({
      type: 'full',
      name: copyState.copyName.trim()
    })
  }, [copyState.copyName, createCopyMutation, refuse])

  const createTimeRangeCopy = useCallback(async () => {
    if (!copyState.copyName.trim()) {
      refuse('Please provide a name for the copy')
    }

    const timeRange = copyState.selectedTimeRange ?? refuse('Please select a time range for the copy')

    setFormState(prev => ({ ...prev, isCreatingCopy: true }))
    
    await createCopyMutation.mutateAsync({
      type: 'time_range',
      name: copyState.copyName.trim(),
      timeRange
    })
  }, [copyState.copyName, copyState.selectedTimeRange, createCopyMutation, refuse])

  const createFilteredCopy = useCallback(async (filter?: EntityFilter) => {
    if (!copyState.copyName.trim()) {
      refuse('Please provide a name for the copy')
    }

    // Prefer an explicitly supplied filter so a copy created in the same tick as
    // the filter selection does not read a not-yet-committed state value.
    const effectiveFilter = filter ?? copyState.selectedFilter ?? refuse('Please configure filters for the copy')

    setFormState(prev => ({ ...prev, selectedFilter: effectiveFilter, isCreatingCopy: true }))
    
    await createCopyMutation.mutateAsync({
      type: 'filtered',
      name: copyState.copyName.trim(),
      filter: effectiveFilter
    })
  }, [copyState.copyName, copyState.selectedFilter, createCopyMutation, refuse])

  const refreshCopyStatus = useCallback((copyId: string) => {
    startStatusPolling(copyId)
  }, [startStatusPolling])

  const clearCompletedOperations = useCallback(() => {
    clearCompleted()
  }, [clearCompleted])

  const cancelCopy = useCallback(async (copyId: string) => {
    const operation = useCopyStore.getState().activeOperations.find((candidate) => candidate.id === copyId)
    // Asked once: a second click while this tab's cancel is under way sends nothing more.
    if (!operation || operation.cancelling) return
    // Shown at once, so the button cannot be pressed twice; taken back if the server did not take the cancel.
    markCancelling(copyId)
    try {
      const { accepted, copy } = await apiClient.graph.cancelCopy(copyId)
      if (!accepted) {
        markCancelling(copyId, false)
        // It ended, or finished copying, first: say how, as the server says it.
        if (copy?.status === 'completed') {
          addError({ type: 'info', message: `The copy "${operation.name}" had already finished, so it was not cancelled.` })
        } else if (copy && !isCopyDone(copy.status)) {
          // Finishing, or being removed after a failure: the next check says which.
          addError({ type: 'info', message: `The copy "${operation.name}" was already ending, so it was not cancelled.` })
        } else if (copy?.status === 'failed') {
          addError({ type: 'info', message: `The copy "${operation.name}" had already failed, and nothing of it was kept.` })
        }
      }
    } catch (error) {
      markCancelling(copyId, false)
      reportApiError('Failed to cancel the copy', error, 'network', addError)
    } finally {
      // Watched until it ends either way (a restored copy may not be yet).
      watchCopy(copyId)
    }
  }, [addError, markCancelling])

  return {
    copyState,
    setCopyName,
    setSelectedTimeRange,
    setSelectedFilter,
    createFullCopy,
    createTimeRangeCopy,
    createFilteredCopy,
    refreshCopyStatus,
    cancelCopy,
    clearCompletedOperations,
    isCreatingCopy: createCopyMutation.isPending || copyState.isCreatingCopy,
    isRefreshingStatus: false // Could be enhanced with actual refresh state
  }
}