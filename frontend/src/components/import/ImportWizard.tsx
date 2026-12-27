/**
 * ImportWizard Component
 * 
 * Imports an althistory export file in up to five steps:
 * Upload, Validate, Preview, Conflicts (only when the preview finds some),
 * and Import. Built on ModalBase like every other dialog, so it shares its
 * focus handling, Escape behaviour, phone sheet and theme tokens.
 */

import { useQueryClient } from '@tanstack/react-query'
import { useReducer, useCallback, useMemo, useState, useEffect, useRef } from 'react'
import {
  useValidateImport,
  usePreviewImport,
  useExecuteImport,
  importReducer,
  initialImportState,
} from '@/hooks/useImport'
import { graphKeys, useGraphs, useSwitchGraph } from '@/hooks/useGraphs'
import { ImportUploadStep } from './ImportUploadStep'
import { ImportValidationStep } from './ImportValidationStep'
import { ImportPreviewStep } from './ImportPreviewStep'
import { ImportConflictStep } from './ImportConflictStep'
import { ImportExecuteStep } from './ImportExecuteStep'
import { AlthistoryExport, ImportMode, ConflictResolution, ImportResult, ExecuteImportResponse, ImportJob, ImportPreview, SyncImportResponse } from '@/types'
import { storedCalendarSet } from '@althistory/calendar'
import { apiClient, APIError } from '@/services/api'
import { quoted } from '@/components/branch/branchUi'
import { newGraphName } from './newGraphName'
import { jobRefusalErrorsOf, refusalErrorsOf } from './importRefusal'
import { ProblemKinds } from './ImportProblems'
import { ImportRecordNames, recordNames, type ImportProblem } from './problemWords'
import { resolutionDependentCheck } from './resolutionDependentCheck'
import { describeWriteFailure } from '@/services/failureText'
import { reportApiError } from '@/services/rateLimitNotice'
import { ModalBase } from '@/components/modals/ModalBase'
import { useFocusThroughWrite } from '@/components/modals/useDialog'
import { useImportAsNewAccess, useKeyAccess } from '@/hooks/useKeyAccess'

/** FIX #19: Default polling interval for async imports (500ms) */
export const DEFAULT_POLLING_INTERVAL_MS = 500

export interface ImportWizardProps {
  isOpen: boolean
  onClose: () => void
  onImportComplete?: (result: ImportResult) => void
  targetGraphId?: string
  /** FIX #19: Polling interval in ms for async import status checks (default: 500) */
  pollingIntervalMs?: number
  /** Name of the graph the import writes into, shown so the destination is never a guess. */
  targetGraphName?: string
  /** The version that graph is at in Version history: what a replace can be taken back to. */
  targetGraphVersion?: number | null
}

type WizardStep = 'upload' | 'validate' | 'preview' | 'conflicts' | 'execute' | 'complete'

const STEP_ORDER: WizardStep[] = ['upload', 'validate', 'preview', 'conflicts', 'execute']

const STEP_LABELS: Record<WizardStep, string> = {
  upload: 'Upload',
  validate: 'Validate',
  preview: 'Preview',
  conflicts: 'Conflicts',
  execute: 'Import',
  complete: 'Complete',
}

/** Job polls that may fail in a row before the wizard stops polling and says so. */
const MAX_POLL_FAILURES = 5

/** What a refused import says first; what is wrong is listed under it. */
const REFUSED = 'The import was refused, so nothing was imported.'

export function ImportWizard({
  isOpen,
  onClose,
  onImportComplete,
  targetGraphId,
  pollingIntervalMs = DEFAULT_POLLING_INTERVAL_MS,
  targetGraphName,
  targetGraphVersion = null,
}: ImportWizardProps) {
  // A key limited to certain graphs could not open a new one: it starts at a merge.
  const asNew = useImportAsNewAccess()
  const importing = useKeyAccess('import')
  const firstMode: ImportMode = asNew.allowed || !targetGraphId ? initialImportState.mode : 'merge'
  const [state, dispatch] = useReducer(importReducer, {
    ...initialImportState,
    mode: firstMode,
    targetGraphId,
  })

  const [executeProgress, setExecuteProgress] = useState(0)
  const [records, setRecords] = useState<ImportJob['records'] | null>(null)
  const [doing, setDoing] = useState<string | null>(null)
  const switchGraph = useSwitchGraph({ quiet: true })
  const [openError, setOpenError] = useState<string | null>(null)
  const queryClient = useQueryClient()
  const { data: graphs } = useGraphs()
  // Fixed once the import starts: the graph it makes then holds the name itself.
  const [sentName, setSentName] = useState<string | null>(null)
  const newName = sentName ?? newGraphName(state.data?.metadata?.graphName, graphs?.graphs.map((graph) => graph.name) ?? [])
  // Each check of the file (on upload, on a change of mode) is numbered; an
  // answer to one that a later check has replaced is dropped.
  const checkSeq = useRef(0)
  // The mode whose check is on screen: where a failed check of another mode falls back to.
  const shownMode = useRef<ImportMode>(state.mode)
  // FIX #17: Track current async job for cancellation
  const [currentJobId, setCurrentJobId] = useState<string | null>(null)
  /** Each problem of a refused import, shown under the error so none is hidden behind the first. */
  // Belongs to the error on screen: cleared when the step or the mode changes,
  // so a later, different error never shows this list under it.
  const [refusalErrors, setRefusalErrors] = useState<ImportProblem[]>([])
  /**
   * The last refused import, kept as a note on the step Back leads to (the
   * choices that made it) until the next attempt, a change of mode or another
   * file: a step starts clean, which took the reasons away as the user went
   * back to act on them.
   */
  const [lastRefusal, setLastRefusal] = useState<{ errors: ImportProblem[] } | null>(null)
  /** What the import does with the choices made at Conflicts; null until they are made, or if it could not be worked out. */
  const [chosenPreview, setChosenPreview] = useState<ImportPreview | null>(null)
  const [isCancelling, setIsCancelling] = useState(false)
  /** The running import is saving its result: it can no longer be cancelled. */
  const [isTooLate, setIsTooLate] = useState(false)
  /** The last attempt was cancelled, and imported nothing. */
  const [wasCancelled, setWasCancelled] = useState(false)
  
  // FIX #2: Track polling interval for cleanup
  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  // Polls that failed in a row. The wizard counts as busy (and cannot be
  // closed) while it polls, so it must stop polling a job it cannot reach.
  const pollFailuresRef = useRef(0)
  // An import is running (sent, or its job still being polled). A second
  // Start or Retry while it runs is ignored: it used to send the import again,
  // and the server's 409 then stopped the polling of the job that was running.
  const executingRef = useRef(false)
  
  // FIX #2: Track mounted state to prevent state updates after unmount
  const isMountedRef = useRef(true)

  const validateMutation = useValidateImport()
  
  // FIX #2: Cleanup polling interval on unmount and track mounted state
  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      if (pollIntervalRef.current) {
        clearInterval(pollIntervalRef.current)
        pollIntervalRef.current = null
      }
    }
  }, [])
  
  // Also cleanup when wizard is closed
  useEffect(() => {
    if (!isOpen && pollIntervalRef.current) {
      clearInterval(pollIntervalRef.current)
      pollIntervalRef.current = null
    }
  }, [isOpen])
  
  const previewMutation = usePreviewImport()
  const executeMutation = useExecuteImport()
  
  // FIX #13: Warn user before leaving page during import
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      // Only warn if import is in progress (executing or polling)
      if (executeMutation.isPending || pollIntervalRef.current) {
        e.preventDefault()
        // Modern browsers ignore custom messages, but we still need to set returnValue
        e.returnValue = 'Import in progress. Are you sure you want to leave?'
        return e.returnValue
      }
    }
    
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload)
    }
  }, [executeMutation.isPending])

  // Handle file upload
  const handleUpload = useCallback(
    async (data: AlthistoryExport) => {
      dispatch({ type: 'SET_DATA', payload: data })
      dispatch({ type: 'SET_ERROR', payload: null })
      setRefusalErrors([])
      setLastRefusal(null)

      // Its dates are read as the mode it will be imported in reads them (a
      // new graph's own calendars, or the target's); a change of mode checks
      // them again.
      const seq = ++checkSeq.current
      try {
        const validation = resolutionDependentCheck(
          await validateMutation.mutateAsync({ data, targetGraphId: state.targetGraphId, mode: state.mode }),
          state.mode
        )
        if (seq !== checkSeq.current) return
        dispatch({ type: 'SET_VALIDATION', payload: validation })
        shownMode.current = state.mode
        dispatch({ type: 'SET_STEP', payload: 'validate' })
      } catch (error) {
        if (seq !== checkSeq.current) return
        dispatch({
          type: 'SET_ERROR',
          payload: error instanceof Error ? error.message : 'Validation failed',
        })
      }
    },
    [validateMutation, state.targetGraphId, state.mode]
  )

  // Handle validation continue
  const handleValidationContinue = useCallback(async () => {
    if (!state.data) return
    // Numbered with the checks: a preview a change of mode has overtaken is dropped.
    const seq = ++checkSeq.current

    try {
      const preview = await previewMutation.mutateAsync({
        data: state.data,
        targetGraphId: state.targetGraphId,
        mode: state.mode,
      })
      if (seq !== checkSeq.current) return
      dispatch({ type: 'SET_PREVIEW', payload: preview })
      // Conflicts are this preview's; choices made for another mode's go.
      dispatch({ type: 'SET_ALL_RESOLUTIONS', payload: {} })
      dispatch({ type: 'SET_STEP', payload: 'preview' })
    } catch (error) {
      if (seq !== checkSeq.current) return
      dispatch({
        type: 'SET_ERROR',
        payload: error instanceof Error ? error.message : 'Preview failed',
      })
    }
  }, [state.data, state.targetGraphId, state.mode, previewMutation])

  // Handle mode change (on the Validate step): check the dates in that mode.
  // Only the latest change's answer is used: a slower one for a mode since
  // left is dropped.
  const handleModeChange = useCallback(
    async (mode: ImportMode) => {
      // A check of the new mode that fails puts back the mode whose check is
      // on screen, so the import never runs in a mode that was not checked.
      dispatch({ type: 'SET_MODE', payload: mode })
      dispatch({ type: 'SET_ERROR', payload: null })
      setRefusalErrors([])
      setLastRefusal(null)

      if (!state.data) return
      const seq = ++checkSeq.current

      try {
        // Its dates read with the calendars this mode reads them with: a new
        // graph's own, or the target's. If they no longer read, say so.
        // A cause after its effect at the graph's dates waits for the
        // resolutions chosen on the Conflicts step (see resolutionDependentCheck).
        const validation = resolutionDependentCheck(
          await validateMutation.mutateAsync({ data: state.data, targetGraphId: state.targetGraphId, mode }),
          mode
        )
        if (seq !== checkSeq.current) return
        dispatch({ type: 'SET_VALIDATION', payload: validation })
        shownMode.current = mode
      } catch (error) {
        if (seq !== checkSeq.current) return
        dispatch({ type: 'SET_MODE', payload: shownMode.current })
        dispatch({
          type: 'SET_ERROR',
          payload: error instanceof Error ? error.message : 'Checking the import failed',
        })
      }
    },
    [state.data, state.targetGraphId, validateMutation]
  )

  // The conflicts there is something to choose about: a record the graph
  // already holds unchanged is kept, whatever the choice.
  const openConflicts = useMemo(
    () => (state.preview?.conflicts ?? []).filter((conflict) => !conflict.identical),
    [state.preview]
  )
  const hasConflicts = openConflicts.length > 0
  const names = useMemo(() => recordNames(state.data, state.preview?.conflicts), [state.data, state.preview])

  // Handle preview continue
  const handlePreviewContinue = useCallback(() => {
    if (hasConflicts) {
      dispatch({ type: 'SET_STEP', payload: 'conflicts' })
    } else {
      dispatch({ type: 'SET_STEP', payload: 'execute' })
    }
  }, [hasConflicts])

  // Handle conflict resolution
  // One entity can raise two conflicts (an id the graph holds, and a date
  // outside its arc), and the import settles the entity once: a choice for
  // one is the choice for every conflict of that entity, so the rows agree.
  const handleResolve = useCallback(
    (conflictId: string, resolution: ConflictResolution) => {
      // An answer still on its way is to the choices before this one.
      checkSeq.current += 1
      const conflicts = state.preview?.conflicts ?? []
      const chosen = conflicts.find((conflict) => conflict.id === conflictId)
      const sameEntity = chosen
        ? conflicts.filter((conflict) => conflict.entityType === chosen.entityType && conflict.entityId === chosen.entityId)
        : []
      if (sameEntity.length <= 1) {
        dispatch({ type: 'SET_RESOLUTION', payload: { conflictId, resolution } })
        return
      }
      for (const conflict of sameEntity) {
        dispatch({ type: 'SET_RESOLUTION', payload: { conflictId: conflict.id, resolution } })
      }
    },
    [state.preview]
  )

  // Handle resolve all
  const handleResolveAll = useCallback(
    (resolution: ConflictResolution) => {
      if (!state.preview?.conflicts) return
      checkSeq.current += 1
      const entityOf = (conflict: { entityType: string; entityId: string }) => `${conflict.entityType}:${conflict.entityId}`
      const open = new Set(openConflicts.map(entityOf))
      const resolutions: Record<string, ConflictResolution> = {}
      state.preview.conflicts.forEach((conflict) => {
        if (open.has(entityOf(conflict))) resolutions[conflict.id] = resolution
      })
      dispatch({ type: 'SET_ALL_RESOLUTIONS', payload: resolutions })
    },
    [state.preview, openConflicts]
  )

  // Handle conflicts continue: what the choices come to is worked out for the
  // last step. The import checks them again itself, so without an answer it
  // goes on, and that step says it has no counts by showing none.
  const handleConflictsContinue = useCallback(async () => {
    if (!state.data) return
    const seq = ++checkSeq.current
    setChosenPreview(null)
    try {
      const preview = await previewMutation.mutateAsync({
        data: state.data,
        targetGraphId: state.targetGraphId,
        mode: state.mode,
        manualResolutions: state.resolutions,
      })
      if (seq !== checkSeq.current) return
      setChosenPreview(preview)
    } catch {
      if (seq !== checkSeq.current) return
    }
    dispatch({ type: 'SET_STEP', payload: 'execute' })
  }, [state.data, state.targetGraphId, state.mode, state.resolutions, previewMutation])

  // Handle execute
  // FIX #2: Properly track and cleanup polling interval
  const handleExecute = useCallback(async () => {
    if (!state.data || executingRef.current) return
    executingRef.current = true
    setRefusalErrors([])
    setLastRefusal(null)

    // Clear any existing poll interval
    if (pollIntervalRef.current) {
      clearInterval(pollIntervalRef.current)
      pollIntervalRef.current = null
    }

    setExecuteProgress(0)
    setRecords(null)
    setDoing(null)
    setOpenError(null)
    setWasCancelled(false)
    setIsTooLate(false)
    // A retry starts clean: the last failure is not this attempt's, and while
    // it shows, the step offers Retry rather than reading as busy.
    dispatch({ type: 'SET_ERROR', payload: null })

    const makesNew = state.mode === 'create-new'
    if (makesNew) setSentName(newName)
    try {
      const response = await executeMutation.mutateAsync({
        // The checksum is of the records alone, so another name leaves it right.
        data:
          makesNew && newName !== state.data.metadata.graphName
            ? { ...state.data, metadata: { ...state.data.metadata, graphName: newName } }
            : state.data,
        targetGraphId: state.targetGraphId,
        mode: state.mode,
        conflictResolution:
          Object.keys(state.resolutions).length > 0 ? 'manual' : 'skip',
        manualResolutions:
          Object.keys(state.resolutions).length > 0 ? state.resolutions : undefined,
      })

      // FIX #1: Proper type checking for async vs sync response
      // Check if async import (has async: true and jobId)
      const typedResponse = response as ExecuteImportResponse
      if (typedResponse.async === true && 'jobId' in typedResponse) {
        const jobId = typedResponse.jobId
        // FIX #17: Track jobId for cancellation
        setCurrentJobId(jobId)
        pollFailuresRef.current = 0
        // Poll for progress - store interval in ref for cleanup
        pollIntervalRef.current = setInterval(async () => {
          // FIX #2: Check if component is still mounted before any state updates
          if (!isMountedRef.current) {
            if (pollIntervalRef.current) {
              clearInterval(pollIntervalRef.current)
              pollIntervalRef.current = null
            }
            return
          }
          
          try {
            // Through the API client, so the request carries the API key and
            // base URL like every other call (a bare fetch did neither).
            const job = await apiClient.import.getJob(jobId)
            
            // FIX #2: Double-check mounted state after async operation
            if (!isMountedRef.current) return
            pollFailuresRef.current = 0

            if (job.progress !== undefined) {
              setExecuteProgress(job.progress)
            }
            setRecords(job.records ?? null)
            setDoing(job.progressMessage ?? null)
            setIsTooLate(job.cancellable === false && !job.cancelling)
            if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
              // Clear interval on completion
              if (pollIntervalRef.current) {
                clearInterval(pollIntervalRef.current)
                pollIntervalRef.current = null
              }
              // FIX #17: Reset job tracking state
              setCurrentJobId(null)
              setIsCancelling(false)
              executingRef.current = false
              
              if (job.status === 'completed' && job.result) {
                dispatch({ type: 'SET_RESULT', payload: job.result as ImportResult })
              } else if (job.status === 'failed') {
                // A refused import lists why, as a refused sync import does.
                const reasons = jobRefusalErrorsOf(job)
                const message = reasons.length > 0 ? REFUSED : job.error || 'Import failed'
                setRefusalErrors(reasons)
                if (reasons.length > 0) setLastRefusal({ errors: reasons })
                dispatch({
                  type: 'SET_ERROR',
                  payload: message,
                })
              } else if (job.status === 'cancelled') {
                setWasCancelled(true)
              }
            }
          } catch (error) {
            // A passing failure is retried at the next poll. A refusal (the
            // key is not allowed to see the job) will not pass, and nor, in
            // practice, will a run of failures: polling stops, the wizard says
            // what it knows, and it can be closed again (it stayed busy, so
            // shut, for as long as the polls failed).
            if (!isMountedRef.current) return
            pollFailuresRef.current += 1
            const status = (error as { status?: unknown } | null)?.status
            const refused = status === 401 || status === 403 || status === 404
            if (!refused && pollFailuresRef.current < MAX_POLL_FAILURES) return
            if (pollIntervalRef.current) {
              clearInterval(pollIntervalRef.current)
              pollIntervalRef.current = null
            }
            setCurrentJobId(null)
            setIsCancelling(false)
            executingRef.current = false
            const reason = error instanceof Error && error.message ? ` (${error.message})` : ''
            dispatch({
              type: 'SET_ERROR',
              payload:
                `Lost track of the import${reason}. It may still be running on the server: ` +
                'look at the graph before importing again.',
            })
          }
        }, pollingIntervalMs)
      } else {
        // Sync import - result is immediate (async: false)
        // FIX #8: Don't show fake progress - sync imports complete instantly
        // Show indeterminate progress instead of fake percentages
        setExecuteProgress(-1) // -1 indicates indeterminate/sync import
        
        // FIX #1: Use type guard to safely extract ImportResult
        const syncResponse = typedResponse as SyncImportResponse
        // Extract ImportResult fields, excluding async flag
        // `_async` is bound only to exclude the key from the rest object; it is
        // deliberately never read, so discard it explicitly.
        const { async: _async, ...importResult } = syncResponse
        void _async
        
        // Small delay to show completion transition
        await new Promise(resolve => setTimeout(resolve, 150))
        if (!isMountedRef.current) return
        
        setExecuteProgress(100)
        executingRef.current = false
        dispatch({ type: 'SET_RESULT', payload: importResult as ImportResult })
      }
    } catch (error) {
      executingRef.current = false
      setCurrentJobId(null)
      // Clear interval on error
      if (pollIntervalRef.current) {
        clearInterval(pollIntervalRef.current)
        pollIntervalRef.current = null
      }
      setExecuteProgress(0)
      const reasons = refusalErrorsOf(error)
      const message = reasons.length > 0 ? REFUSED : error instanceof Error ? error.message : 'Import failed'
      setRefusalErrors(reasons)
      if (reasons.length > 0) setLastRefusal({ errors: reasons })
      dispatch({
        type: 'SET_ERROR',
        payload: message,
      })
    }
  }, [state.data, state.targetGraphId, state.mode, state.resolutions, executeMutation, pollingIntervalMs, newName])

  // Handle complete
  const handleComplete = useCallback(() => {
    if (state.result && onImportComplete) {
      onImportComplete(state.result)
    }
    onClose()
  }, [state.result, onImportComplete, onClose])

  // The graph list was read before the import, and a new graph is not in it.
  const imported = state.result?.success === true
  useEffect(() => {
    if (imported) void queryClient.invalidateQueries({ queryKey: graphKeys.lists() })
  }, [imported, queryClient])
  // Another file is another graph.
  useEffect(() => setSentName(null), [state.data])

  const handleOpenGraph = useCallback(async () => {
    if (!state.result) return
    setOpenError(null)
    try {
      await switchGraph.mutateAsync(state.result.graphId)
      handleComplete()
    } catch (error) {
      setOpenError(`Couldn’t open the imported graph: ${describeWriteFailure(error) || 'too many requests were sent; try again shortly.'}`)
    }
  }, [state.result, switchGraph, handleComplete])

  // Handle back navigation
  const handleBack = useCallback(() => {
    // The error on screen is this step's; a refusal stays as a note (lastRefusal).
    setRefusalErrors([])
    setWasCancelled(false)
    // Back through the steps the user passes: Conflicts only when the preview
    // found some (Back from Import used to land on an empty Conflicts step).
    const steps = STEP_ORDER.filter((step) => step !== 'conflicts' || hasConflicts)
    const currentIndex = steps.indexOf(state.step as WizardStep)
    if (currentIndex > 0) {
      // If going back from execute after completion, reset
      if (state.step === 'execute' && state.result) {
        dispatch({ type: 'RESET' })
        dispatch({ type: 'SET_MODE', payload: firstMode })
        setLastRefusal(null)
        shownMode.current = firstMode
        checkSeq.current += 1
        return
      }
      const prevStep = steps[currentIndex - 1]
      if (prevStep) {
        dispatch({ type: 'SET_STEP', payload: prevStep })
      }
    }
  }, [state.step, state.result, hasConflicts, firstMode])

  // Handle error
  const handleError = useCallback((message: string) => {
    dispatch({ type: 'SET_ERROR', payload: message })
  }, [])

  // FIX #17: Handle import cancellation
  const handleCancel = useCallback(async () => {
    if (!currentJobId) return
    
    setIsCancelling(true)
    try {
      await apiClient.import.cancelJob(currentJobId)
      // The polling will detect the cancelled status and update UI
    } catch (error) {
      // The import goes on: say so, and offer Cancel again (it stayed
      // "Cancelling..." for good).
      setIsCancelling(false)
      if (error instanceof APIError && error.code === 'IMPORT_NOT_CANCELLABLE') {
        // It is finishing or has finished: the polling shows how it ended.
        setIsTooLate(true)
        return
      }
      reportApiError("Couldn't cancel the import", error)
    }
  }, [currentJobId])

  // The steps the user will actually pass through: Conflicts only when the
  // preview found some. Numbering runs over these, so it never skips a number.
  const visibleSteps = STEP_ORDER.filter(
    (step) => step !== 'conflicts' || hasConflicts || state.step === 'conflicts'
  )
  const currentStepIndex = visibleSteps.indexOf(state.step)
  // While an import is running, a stray Escape or backdrop click must not
  // close the wizard and orphan the job.
  // A job being polled is running until it reaches an end, whatever an
  // earlier attempt left on screen (a retry's job ran with the last error up).
  const isBusy = executeMutation.isPending || currentJobId !== null

  // Each step replaces the last one's controls, the button just pressed among
  // them, and focus fell to <body>, outside the dialog. On a change of step
  // (or of what the import step shows) it moves to the new step's heading, or
  // to the note of the last refusal when one is shown, which is what the user
  // came back to act on.
  const stepRef = useRef<HTMLDivElement>(null)
  const noteRef = useRef<HTMLElement>(null)
  // A check that fails stays on its step, whose buttons were disabled meanwhile.
  useFocusThroughWrite(stepRef, isOpen, validateMutation.isPending || previewMutation.isPending)
  const executePhase =
    state.step !== 'execute' ? '' : state.result ? 'done' : isBusy ? 'running' : state.error ? 'failed' : wasCancelled ? 'cancelled' : 'ready'
  const focusKey = `${state.step}:${executePhase}`
  const shownFocusKey = useRef(focusKey)
  useEffect(() => {
    if (shownFocusKey.current === focusKey) return
    shownFocusKey.current = focusKey
    const target: HTMLElement | null =
      noteRef.current ?? stepRef.current?.querySelector<HTMLElement>('h2, h3') ?? stepRef.current
    if (!target) return
    if (!target.hasAttribute('tabindex')) target.tabIndex = -1
    target.focus()
  }, [focusKey])

  return (
    <ModalBase
      isOpen={isOpen}
      onClose={onClose}
      graphId={targetGraphId}
      title="Import an export file"
      size="2xl"
      busy={isBusy}
      closeLabel="Close import"
    >
      <ImportRecordNames.Provider value={names}>
      <div className="space-y-5">
        {targetGraphName && (
          <p className="text-sm text-ink-secondary">
            {/* What will happen to which graph. Until a file is read no mode has been chosen. */}
            {state.step === 'upload' ? (
              <>
                Into <span className="font-medium text-ink">{targetGraphName}</span> or as a new graph: you choose once the
                file is read.
              </>
            ) : state.mode === 'create-new' ? (
              <>
                Makes a new graph, <span className="font-medium text-ink">{quoted(newName)}</span>;{' '}
                <span className="font-medium text-ink">{targetGraphName}</span> stays as it is.
              </>
            ) : (
              <>
                {state.mode === 'replace' ? 'Replaces' : 'Imports into'}{' '}
                <span className="font-medium text-ink">{targetGraphName}</span>
              </>
            )}
          </p>
        )}

        <ol aria-label="Import steps" className="flex flex-wrap items-center gap-x-2 gap-y-2">
          {visibleSteps.map((step, index) => {
            const isActive = index === currentStepIndex
            const isCompleted = currentStepIndex > index || (step === 'execute' && Boolean(state.result))
            const stepStatus = isCompleted ? 'done' : isActive ? 'current' : 'to do'

            return (
              <li
                key={step}
                className="flex items-center gap-2"
                aria-current={isActive ? 'step' : undefined}
              >
                <span
                  className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-medium font-mono-code ${
                    isActive
                      ? 'bg-ink text-card'
                      : isCompleted
                      ? 'border border-line bg-subtle text-ink-secondary'
                      : 'border border-line text-ink-muted'
                  }`}
                  aria-hidden="true"
                >
                  {isCompleted ? (
                    <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                    </svg>
                  ) : (
                    index + 1
                  )}
                </span>
                <span className={`text-sm ${isActive ? 'font-medium text-ink' : 'text-ink-muted'}`}>
                  <span className="sr-only">{`Step ${index + 1} of ${visibleSteps.length}: `}</span>
                  <span>{STEP_LABELS[step]}</span>
                  <span className="sr-only">{` (${stepStatus})`}</span>
                </span>
                {index < visibleSteps.length - 1 && (
                  <span className="h-px w-6 bg-line" aria-hidden="true" />
                )}
              </li>
            )
          })}
        </ol>

        {state.error && (
          <div
            role="alert"
            className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800"
          >
            {state.error}
            {refusalErrors.length > 0 && (
              <div className="mt-2">
                <ProblemKinds problems={refusalErrors} label="Why the import was refused" />
              </div>
            )}
          </div>
        )}

        {lastRefusal && (state.step === 'conflicts' || state.step === 'preview') && (
          <section
            ref={noteRef}
            tabIndex={-1}
            aria-label="Why the last import was refused"
            className="rounded-md border border-line bg-subtle p-3 text-sm text-ink-secondary"
          >
            <p className="mb-2 font-medium text-ink">The last import was refused.</p>
            <ProblemKinds problems={lastRefusal.errors} />
          </section>
        )}

        <div ref={stepRef} tabIndex={-1} className="focus:outline-none">
          {state.step === 'upload' && !importing.allowed && <p className="text-sm text-ink-secondary">{importing.reason}</p>}
          {state.step === 'upload' && importing.allowed && (
            <ImportUploadStep
              onUpload={handleUpload}
              onError={handleError}
              isLoading={validateMutation.isPending}
            />
          )}

          {state.step === 'validate' && state.validation && (
            <ImportValidationStep
              validation={state.validation}
              calendar={storedCalendarSet(state.data?.metadata?.calendar)}
              onContinue={handleValidationContinue}
              onBack={handleBack}
              isLoading={previewMutation.isPending || validateMutation.isPending}
              {...(state.targetGraphId ? { mode: state.mode, onModeChange: handleModeChange } : {})}
            />
          )}

          {state.step === 'preview' && state.preview && (
            <ImportPreviewStep
              preview={state.preview}
              mode={state.mode}
              onContinue={handlePreviewContinue}
              onBack={handleBack}
              hasConflicts={hasConflicts}
              isLoading={previewMutation.isPending || validateMutation.isPending}
            />
          )}

          {state.step === 'conflicts' && state.preview && (
            <ImportConflictStep
              conflicts={openConflicts}
              resolutions={state.resolutions}
              onResolve={handleResolve}
              onResolveAll={handleResolveAll}
              onContinue={handleConflictsContinue}
              onBack={handleBack}
              isLoading={previewMutation.isPending}
            />
          )}

          {state.step === 'execute' && (
            <ImportExecuteStep
              isExecuting={isBusy}
              progress={executeProgress}
              result={state.result}
              error={state.error}
              onExecute={handleExecute}
              onBack={handleBack}
              onComplete={handleComplete}
              onCancel={currentJobId ? handleCancel : undefined}
              isCancelling={isCancelling}
              isTooLateToCancel={isTooLate}
              isCancelled={wasCancelled}
              records={records}
              doing={doing}
              newGraph={
                state.mode === 'create-new' && state.preview
                  ? { name: newName, counts: state.preview.toCreate }
                  : null
              }
              targetName={targetGraphName}
              onOpenGraph={() => void handleOpenGraph()}
              isOpening={switchGraph.isPending}
              openError={openError}
              changes={state.mode === 'create-new' ? null : hasConflicts ? chosenPreview : state.preview}
              replaces={
                state.mode === 'replace' && state.preview
                  ? {
                      graphName: targetGraphName ?? 'the open graph',
                      deletes: state.preview.toDelete,
                      currentVersion: targetGraphVersion,
                    }
                  : null
              }
            />
          )}
        </div>
      </div>
      </ImportRecordNames.Provider>
    </ModalBase>
  )
}

export default ImportWizard
