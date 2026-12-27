import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '@/services/api'
import { describeWriteFailure } from '@/services/failureText'
import { useRollbackGraph, useInvalidateGraphData, useUpdateGraph } from '@/hooks/useGraphs'
import { gated, useKeyAccess } from '@/hooks/useKeyAccess'
import { ModalBase } from '@/components/modals/ModalBase'
import { Waiting } from '@/components/ui/Waiting'
import { announce } from '@/components/a11y/announcer'
import { announceLateMerge } from '@/services/bulkWrites'
import { outcomeUnknown } from '@/services/failureText'
import type {
  GraphCalendar,
  GraphMergeResponse,
  ManualResolution,
  MergedResolution,
  MergeAnomaly,
  MergeAnomalyType,
  MergeChange,
  MergeConflict,
  MergeEntityType,
} from '@/types'
import { CombineFields } from './CombineFields'
import { differingFields, namedIn, recordLabel, type MergeRecord } from './mergeFields'
import {
  PRIMARY_BUTTON,
  SECONDARY_BUTTON,
  FOOTER_ROW,
  FOOTER_ACTIONS,
  countNoun,
  joinList,
  quoted,
} from './branchUi'

/** What each graph holds, to call its records by their names. */
export interface MergeEntitySets {
  readonly events: ReadonlyArray<{ readonly id: string; readonly description?: string }>
  readonly arcs: ReadonlyArray<{ readonly id: string; readonly name?: string }>
}

export interface BranchMergeModalProps {
  readonly isOpen: boolean
  readonly onClose: () => void
  /** Graph that receives the merge (the baseline). */
  readonly targetGraphId: string
  readonly targetGraphName: string
  /** Graph being merged in (the counterfactual branch). */
  readonly sourceGraphId: string
  readonly sourceGraphName: string
  /**
   * What the two graphs hold, for the names of the events and arcs a conflict
   * mentions. What the merge changes is the preview's to say, not counted here.
   */
  readonly targetData?: MergeEntitySets
  readonly sourceData?: MergeEntitySets
  /** Each graph's world calendar, for the dates of a conflict; the open graph's when left out. */
  readonly calendars?: { readonly baseline?: GraphCalendar | null; readonly counterfactual?: GraphCalendar | null }
  readonly onMerged?: (result: GraphMergeResponse) => void
  /** Called when a merge was refused because either graph had changed since the preview. */
  readonly onStale?: () => void
  /** Called after the user restores the version the merge replaced. */
  readonly onRestored?: (version: number) => void
  /**
   * `inline` renders the flow as a step of a dialog that is already open (the
   * branch comparison), instead of stacking a second dialog on it. `onClose`
   * then means "back", and the step's own action row replaces the footer.
   */
  readonly presentation?: 'modal' | 'inline'
  /** The label of the button that leaves the flow (default "Cancel"/"Close"). */
  readonly cancelLabel?: string
  /** Told when a write starts and ends, so a host dialog can hold Escape meanwhile. */
  readonly onBusyChange?: (writing: boolean) => void
}

/** A merge refused because a new calendar moved the dates of one graph: what makes it possible. */
interface CalendarWay {
  calendarFrom: string
  giveCalendarTo: string
  keepDates: 'written' | 'moments'
}

function calendarWayOf(error: unknown): CalendarWay | null {
  const { code, details } = (typeof error === 'object' && error !== null ? error : {}) as { code?: unknown; details?: Partial<CalendarWay> }
  if (code !== 'MERGE_CALENDARS_DIFFER' || !details?.calendarFrom || !details.giveCalendarTo) return null
  return { calendarFrom: details.calendarFrom, giveCalendarTo: details.giveCalendarTo, keepDates: details.keepDates === 'moments' ? 'moments' : 'written' }
}

type Phase = 'idle' | 'analyzing' | 'review' | 'committing' | 'done'
type RestoreState = 'idle' | 'confirming' | 'restoring' | 'restored'

const NO_CALENDARS = {}

/** How long the answers stand still before the summary is read again with them. */
const SETTLE_MS = 400

/** How long to look for what became of a merge whose answer was lost, while something still runs on its target. */
const LOST_MERGE_WAIT_MS = 600_000

/** How soon to ask again when the graph is held by another change; null for any other failure. */
function secondsUntilFree(error: unknown): number | null {
  const { code, details } = (error ?? {}) as { code?: unknown; details?: { retryAfterSeconds?: unknown } }
  if (code !== 'GRAPH_BUSY') return null
  return typeof details?.retryAfterSeconds === 'number' ? details.retryAfterSeconds : 5
}

/** At most this many changes are listed. */
const MAX_LISTED = 200

const ANOMALY_LABELS: Record<MergeAnomalyType, string> = {
  causal_cycle: 'Causal loop',
  temporal_inversion: 'Effect before its cause',
  orphan_relationship: 'Link to a missing event',
  orphan_reference: 'Reference to a missing record',
  arc_cycle: 'Arcs inside each other',
  invalid_export: 'Not a valid history',
}

/** Conflicts are keyed exactly the way the merge API expects. */
function conflictKey(conflict: Pick<MergeConflict, 'entityType' | 'entityId'>): string {
  return `${conflict.entityType}:${conflict.entityId}`
}

function isMerged(resolution: ManualResolution | undefined): resolution is MergedResolution {
  return typeof resolution === 'object' && resolution !== null && resolution.strategy === 'merged'
}

function anomalyLabel(type: MergeAnomalyType | string): string {
  return ANOMALY_LABELS[type as MergeAnomalyType] ?? type.replace(/_/g, ' ')
}

const KIND_NAMES: Record<MergeEntityType, string> = {
  event: 'event',
  arc: 'arc',
  relationship: 'causal link',
  pressure: 'pressure',
}

const CHANGE_ORDER = { deleted: 0, modified: 1, added: 2 } as const
const CHANGE_WORDS = { added: 'Added', modified: 'Changed', deleted: 'Deleted' } as const

/** "2 events and 1 arc"; empty when there are none of this change. */
function countChanges(changes: readonly MergeChange[], change: MergeChange['change']): string {
  const kinds: MergeEntityType[] = ['event', 'arc', 'relationship', 'pressure']
  return joinList(
    kinds.flatMap(kind => {
      const count = changes.filter(each => each.change === change && each.entityType === kind).length
      return count > 0 ? [countNoun(count, KIND_NAMES[kind])] : []
    })
  )
}

/** "adds 2 events, changes 1 arc and deletes 1 event"; empty when nothing changes. */
function describeChanges(changes: readonly MergeChange[], verbs: readonly [string, string, string]): string {
  return joinList(
    (['added', 'modified', 'deleted'] as const).flatMap((change, index) => {
      const counted = countChanges(changes, change)
      return counted ? [`${verbs[index]} ${counted}`] : []
    })
  )
}

/** Why the merge cannot settle a record by itself. */
function reasonText({ reason, dependents = [] }: MergeConflict): string | null {
  const built = joinList(
    (['relationship', 'event', 'arc'] as const).flatMap(kind => {
      const count = dependents.filter(each => each.entityType === kind).length
      return count > 0 ? [countNoun(count, KIND_NAMES[kind])] : []
    })
  )
  switch (reason) {
    case 'both-changed':
      return 'Changed in both since they last matched.'
    case 'both-added':
      return 'Added in both, with differences.'
    case 'source-deleted':
      return built
        ? `Deleted in the branch, but the baseline has since given it ${built}.`
        : 'Deleted in the branch, but changed in the baseline since they last matched.'
    case 'target-deleted':
      return built
        ? `Deleted in the baseline, but the branch has since given it ${built}.`
        : 'Deleted in the baseline, but changed in the branch since they last matched.'
    case 'differs':
      return 'Not the same in both.'
    default:
      return null
  }
}

/** What each side means for this record. */
function sideLabels({ targetVersion, sourceVersion }: MergeConflict): [target: string, source: string] {
  if (!targetVersion) return ['Leave it deleted', 'Bring it back from the branch']
  if (!sourceVersion) return ['Keep baseline', 'Delete it, as the branch did']
  return ['Keep baseline', 'Use branch']
}

/**
 * Merge a counterfactual branch into its baseline graph, in plain terms.
 *
 * The flow is two calls to `POST /graphs/:id/merge`:
 *   1. a preview (`dryRun: true`) that reports what the merge changes, its
 *      conflicts and pre-merge anomalies, without writing;
 *   2. the merge itself, carrying one `manualResolution` per conflict (keep
 *      the baseline, use the branch, or combine fields) and the two versions
 *      the preview compared, so a graph edited meanwhile stops it.
 * The merge writes a new version of the baseline, so the version it replaced
 * can be restored from here as well as from Version history.
 */
export const BranchMergeModal = React.memo(function BranchMergeModal({
  isOpen,
  onClose,
  targetGraphId,
  targetGraphName,
  sourceGraphId,
  sourceGraphName,
  targetData,
  sourceData,
  calendars = NO_CALENDARS,
  onMerged,
  onStale,
  onRestored,
  presentation = 'modal',
  cancelLabel,
  onBusyChange,
}: BranchMergeModalProps) {
  const rollback = useRollbackGraph()
  const invalidateGraphData = useInvalidateGraphData()

  const [phase, setPhase] = useState<Phase>('idle')
  const [conflicts, setConflicts] = useState<MergeConflict[]>([])
  const [anomalies, setAnomalies] = useState<MergeAnomaly[]>([])
  const [resolutions, setResolutions] = useState<Record<string, ManualResolution>>({})
  /** The preview the choices are made on: what it changes, and the versions it compared. */
  const [preview, setPreview] = useState<GraphMergeResponse | null>(null)
  /** Records being combined whose fields hold a value that cannot be used yet. */
  const [unfinished, setUnfinished] = useState<ReadonlySet<string>>(new Set())
  /**
   * Change one conflict's resolution.
   *
   * Going through one function means the anomalies detected for the previous
   * resolutions are cleared whenever a resolution changes. They described the
   * graph that was about to be committed; once the user changes an answer,
   * they are stale, and leaving them in place blocked the commit button with
   * no way to clear them.
   */
  const setResolution = useCallback((key: string, resolution: ManualResolution) => {
    setResolutions(prev => ({ ...prev, [key]: resolution }))
    setAnomalies([])
    setUnfinished(prev => (prev.has(key) ? new Set([...prev].filter(each => each !== key)) : prev))
  }, [])
  /** The combined record, or null while one of its values cannot be used. */
  const setCombined = useCallback((key: string, value: MergeRecord | null) => {
    if (value) setResolution(key, { strategy: 'merged', value })
    else setUnfinished(prev => new Set(prev).add(key))
  }, [setResolution])
  /**
   * What the merge would do with a full set of answers. Without `changes` that
   * could not be found out: a graph moved on (`stale`), or the request failed.
   */
  const [settled, setSettled] = useState<{ answers: string; changes: MergeChange[] | null; stale?: boolean } | null>(null)
  /** Counts the times the user asked for that again. */
  const [settleAttempt, setSettleAttempt] = useState(0)
  /**
   * What became of a merge that has had no preview since: `refused` because a
   * graph had changed, or `lost`: no answer came, so it may have been made.
   */
  const [unsettled, setUnsettled] = useState<'refused' | 'lost' | null>(null)
  /** The version the last merge asked for was to change, to tell afterwards whether anything did. */
  const sentVersion = useRef<number | null | undefined>(undefined)
  /** The preview found that a merge nobody heard back from was made. */
  const [lateMerge, setLateMerge] = useState(false)
  const [result, setResult] = useState<GraphMergeResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** What to do first, when the calendars stand in the way of the merge; `giving` while it is done. */
  const [calendarWay, setCalendarWay] = useState<CalendarWay | null>(null)
  const [giving, setGiving] = useState(false)
  const updateGraph = useUpdateGraph()
  const [restoreState, setRestoreState] = useState<RestoreState>('idle')
  // The version the rollback was saved as (a rollback commits a new version)
  const [restoredAsVersion, setRestoredAsVersion] = useState<number | null>(null)
  const [restoreError, setRestoreError] = useState<string | null>(null)

  /**
   * Identifies the current preview. A preview is read-only, so the dialog may
   * be closed while one runs; a response that arrives after the dialog was
   * closed (or a newer preview started) is dropped rather than shown.
   */
  const previewRunRef = useRef(0)

  // Nobody waits any more for what became of a merge.
  useEffect(
    () => () => {
      previewRunRef.current++
    },
    []
  )

  // A fresh pair of graphs means a fresh merge: drop the previous analysis.
  useEffect(() => {
    previewRunRef.current++
    if (isOpen) {
      setPhase('idle')
      setConflicts([])
      setAnomalies([])
      setResolutions({})
      setPreview(null)
      setUnfinished(new Set())
      setSettled(null)
      setUnsettled(null)
      setResult(null)
      setError(null)
      setCalendarWay(null)
      setRestoreState('idle')
      setRestoreError(null)
      setRestoredAsVersion(null)
    }
  }, [isOpen, targetGraphId, sourceGraphId])

  const names = useMemo(() => {
    const known = new Map<string, string>()
    // The baseline's names win: it is what the merge changes.
    for (const data of [sourceData, targetData]) {
      for (const event of data?.events ?? []) if (event.description) known.set(event.id, event.description)
      for (const arc of data?.arcs ?? []) if (arc.name) known.set(arc.id, arc.name)
    }
    return known
  }, [sourceData, targetData])

  /** Show a preview: every conflict open, but for those already answered that are still the same. */
  const showPreview = useCallback((next: GraphMergeResponse, keep: Record<string, ManualResolution> = {}, before: readonly MergeConflict[] = []) => {
    const found = next.success ? [] : (next.conflicts ?? [])
    const answered = new Map(before.map(conflict => [conflictKey(conflict), JSON.stringify(conflict)]))
    setPreview(next)
    setLateMerge(false)
    // It was worked out for the preview before this one.
    setSettled(null)
    setAnomalies(next.anomalies ?? [])
    // Conflicts start unresolved on purpose: pre-selecting a side would let a
    // merge go through without the caller ever seeing which records were going
    // to be overwritten.
    setConflicts(found)
    setUnfinished(new Set())
    setResolutions(
      Object.fromEntries(
        found.flatMap(conflict => {
          const key = conflictKey(conflict)
          const choice = keep[key]
          return choice && answered.get(key) === JSON.stringify(conflict) ? [[key, choice]] : []
        })
      )
    )
    setPhase('review')
  }, [])

  /** What the merge would do now, with no answers: those already given say nothing about the graphs. */
  const readPreview = useCallback(
    (afterWrites = false) =>
      apiClient.graphs.mergeDetailed(targetGraphId, {
        sourceGraphId,
        conflictResolution: 'manual',
        dryRun: true,
        ...(afterWrites ? { afterWrites } : {}),
      }),
    [targetGraphId, sourceGraphId]
  )

  /** Preview, keeping the answers that still hold. `after` says what became of the merge that was just tried. */
  const takePreview = useCallback(async (after: 'refused' | 'lost' | null) => {
    const run = ++previewRunRef.current
    const whatHappened =
      after === 'lost'
        ? 'The server didn’t answer, so it is not known yet whether the merge was made.'
        : `Nothing was merged: ${quoted(targetGraphName)} or ${quoted(sourceGraphName)} changed since the preview.`
    setPhase('analyzing')
    setError(after ? whatHappened : null)
    setCalendarWay(null)

    try {
      let next: GraphMergeResponse | null = null
      const giveUpAt = Date.now() + LOST_MERGE_WAIT_MS
      while (!next) {
        try {
          // The merge may still be running: only a look that waits for it can say that it was not made.
          next = await readPreview(after === 'lost')
          if (!next) throw new Error('The server’s answer was empty')
        } catch (err) {
          const seconds = after === 'lost' ? secondsUntilFree(err) : null
          if (seconds === null || run !== previewRunRef.current) throw err
          if (Date.now() >= giveUpAt) throw new Error(`a change to ${quoted(targetGraphName)} is still running`)
          setError(`The server didn’t answer, and a change to ${quoted(targetGraphName)} is still running: it may be the merge.`)
          await new Promise(resolve => setTimeout(resolve, seconds * 1000))
          if (run !== previewRunRef.current) return
        }
      }
      if (run !== previewRunRef.current) return
      showPreview(next, resolutions, conflicts)
      setUnsettled(null)
      if (after === 'lost') {
        // A merge records the version it took in, so one that was made leaves nothing to merge.
        const made = next.upToDate === true
        const unmoved = next.targetVersion !== undefined && next.targetVersion === sentVersion.current
        setError(
          made
            ? null
            : `${
                unmoved
                  ? 'The server didn’t answer, and the merge has not been made.'
                  : `The server didn’t answer, and ${quoted(targetGraphName)} has changed since: Version history says whether by the merge.`
              } This is the merge as it would be now; check it before you merge again.`
        )
        setLateMerge(made)
        if (made) {
          announceLateMerge(targetGraphId)
          invalidateGraphData(targetGraphId)
          onMerged?.(next)
        }
      } else if (after) {
        setError(`${whatHappened} This is the merge as it would be now; check it and merge again.`)
      }
    } catch (err) {
      if (run !== previewRunRef.current) return
      const why = err instanceof Error ? err.message : 'Could not preview the merge'
      // The preview before this one no longer says what a merge would do.
      setPreview(null)
      setSettled(null)
      const way = calendarWayOf(err)
      setCalendarWay(way)
      setError(
        way
          ? why
          : after === 'lost'
          ? `${whatHappened} Looking did not tell either (${why}). Check again before you merge once more.`
          : after
          ? `${whatHappened} The merge as it would be now could not be loaded (${why}).${Object.keys(resolutions).length > 0 ? ' Your choices are kept.' : ''}`
          : why
      )
      setPhase('idle')
    }
  }, [targetGraphId, targetGraphName, sourceGraphName, readPreview, showPreview, resolutions, conflicts, invalidateGraphData, onMerged])

  const analyze = useCallback(async () => {
    if (!targetGraphId || !sourceGraphId || phase === 'analyzing') return
    await takePreview(unsettled)
  }, [phase, targetGraphId, sourceGraphId, takePreview, unsettled])

  /** Give the other graph the calendar that moved this one's dates, and preview again. */
  const giveCalendar = useCallback(async () => {
    if (!calendarWay || giving) return
    setGiving(true)
    announce('Changing the calendar…')
    setError(null)
    try {
      const { calendar } = await apiClient.graphs.getById(calendarWay.calendarFrom)
      await updateGraph.mutateAsync({
        id: calendarWay.giveCalendarTo,
        data: { calendar: calendar ?? null, ...(calendarWay.keepDates === 'written' ? { keepDates: 'written' as const } : { confirmDateChanges: true }) },
      })
      // What the comparison shows of that graph is older than this.
      onStale?.()
      await takePreview(null)
    } catch (err) {
      setError(describeWriteFailure(err) || 'The calendar was not changed.')
    } finally {
      setGiving(false)
    }
  }, [calendarWay, giving, updateGraph, takePreview, onStale])

  const resolveAll = useCallback(
    (resolution: ManualResolution) => {
      setResolutions(
        Object.fromEntries(conflicts.map(conflict => [conflictKey(conflict), resolution]))
      )
      // As for one choice: what was found described the answers before these.
      setAnomalies([])
      setUnfinished(new Set())
    },
    [conflicts]
  )

  const unresolvedCount = useMemo(
    () =>
      conflicts.filter(conflict => {
        const key = conflictKey(conflict)
        return !resolutions[key] || unfinished.has(key)
      }).length,
    [conflicts, resolutions, unfinished]
  )

  // Once every difference has an answer, what the merge does follows from them
  // too: the summary is read again with them. Not for each on the way there.
  const answers = conflicts.length > 0 && unresolvedCount === 0 ? JSON.stringify(resolutions) : null
  useEffect(() => {
    if (phase !== 'review' || answers === null || !preview) return
    const run = previewRunRef.current
    let current = true
    const timer = setTimeout(async () => {
      try {
        const next = await apiClient.graphs.mergeDetailed(targetGraphId, {
          sourceGraphId,
          conflictResolution: 'manual',
          manualResolutions: JSON.parse(answers) as Record<string, ManualResolution>,
          dryRun: true,
          ...(preview.targetVersion !== undefined ? { expectedTargetVersion: preview.targetVersion } : {}),
          ...(preview.sourceVersion !== undefined ? { expectedSourceVersion: preview.sourceVersion } : {}),
        })
        if (!current || run !== previewRunRef.current) return
        if (next.stale) {
          setSettled({ answers, changes: null, stale: true })
          return
        }
        const found = next.anomalies ?? []
        // Without the changes, what is wrong with the merge says enough.
        setSettled(next.changes || found.length === 0 ? { answers, changes: next.changes ?? null } : null)
        setAnomalies(found)
      } catch {
        // The merge can still be tried: it is checked again and says what is wrong.
        if (current && run === previewRunRef.current) setSettled({ answers, changes: null })
      }
    }, SETTLE_MS)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [phase, answers, preview, settleAttempt, targetGraphId, sourceGraphId])

  const commit = useCallback(async () => {
    if (!targetGraphId || !sourceGraphId) return
    if (unresolvedCount > 0 || anomalies.length > 0) return

    setPhase('committing')
    setError(null)
    sentVersion.current = preview?.targetVersion

    try {
      const merged = await apiClient.graphs.mergeDetailed(targetGraphId, {
        sourceGraphId,
        conflictResolution: 'manual',
        manualResolutions: resolutions,
        ...(preview?.targetVersion !== undefined ? { expectedTargetVersion: preview.targetVersion } : {}),
        ...(preview?.sourceVersion !== undefined ? { expectedSourceVersion: preview.sourceVersion } : {}),
      })

      if (!merged.success) {
        if (merged.stale) {
          // The refusal is worked out with the answers sent, which may not
          // hold any more: what is shown is a preview without them.
          setUnsettled('refused')
          onStale?.()
          await takePreview('refused')
          return
        }
        // Anomalies may be blocking, or a conflict was left without an answer.
        setConflicts(merged.conflicts ?? [])
        setAnomalies(merged.anomalies ?? [])
        setPhase('review')
        setError(
          merged.anomalies && merged.anomalies.length > 0
            ? `The merge was refused: ${namedIn(merged.anomalies[0]?.message ?? 'the merged graph is not consistent', names)}`
            : `The merge was refused because ${quoted(targetGraphName)} changed since the preview. Review the differences again.`
        )
        return
      }

      setResult(merged)
      setPhase('done')
      invalidateGraphData(targetGraphId)
      onMerged?.(merged)
    } catch (err) {
      if (outcomeUnknown(err)) {
        // The server may have made it, or be making it: look, rather than say either.
        setUnsettled('lost')
        await takePreview('lost')
        return
      }
      const way = calendarWayOf(err)
      setCalendarWay(way)
      setError(err instanceof Error ? namedIn(err.message, names) : 'The merge failed')
      setPhase(way ? 'idle' : 'review')
    }
  }, [targetGraphId, sourceGraphId, targetGraphName, resolutions, unresolvedCount, anomalies, preview, names, takePreview, onMerged, onStale, invalidateGraphData])

  // The button that asked is gone once its answer is there: the answer takes
  // the focus, so a keyboard or a screen reader goes on from it.
  const answerRef = useRef<HTMLElement | null>(null)
  const stepHeadingRef = useRef<HTMLHeadingElement>(null)
  // As a step of another dialog it replaces what held the focus.
  useEffect(() => {
    if (isOpen && presentation === 'inline') stepHeadingRef.current?.focus()
  }, [isOpen, presentation])
  const answerShown = phase === 'review' || phase === 'done' ? phase : null
  const shownPreview = answerShown === 'review' ? preview : null
  const undone = restoreState === 'restored'
  useEffect(() => {
    if (answerShown) answerRef.current?.focus()
  }, [answerShown, shownPreview, undone])
  // Without a preview to show, the button that asks for it is the way on.
  const previewButtonRef = useRef<HTMLButtonElement>(null)
  const previewFailed = phase === 'idle' && error !== null
  useEffect(() => {
    if (previewFailed) previewButtonRef.current?.focus()
  }, [previewFailed])
  // Asking to restore, and deciding not to, each remove the button pressed.
  const restoreButtonRef = useRef<HTMLButtonElement>(null)
  const restoreQuestionRef = useRef<HTMLDivElement>(null)
  const restoreAsked = useRef(false)
  useEffect(() => {
    if (restoreState === 'confirming' || restoreState === 'restoring') {
      restoreAsked.current = true
      restoreQuestionRef.current?.focus()
    } else {
      if (restoreState === 'idle' && restoreAsked.current) restoreButtonRef.current?.focus()
      restoreAsked.current = false
    }
  }, [restoreState])

  const newVersion = result?.newVersion ?? null
  // Versions are numbered per graph, one after another, and the merge's first
  // parent is the head it diffed, so the version it replaced is the one before.
  const replacedVersion = newVersion !== null && newVersion > 0 ? newVersion - 1 : null

  const restore = useCallback(async () => {
    if (replacedVersion === null) return
    setRestoreState('restoring')
    setRestoreError(null)
    try {
      const restored = await rollback.mutateAsync({ id: targetGraphId, version: replacedVersion })
      setRestoredAsVersion(typeof restored?.restoredAsVersion === 'number' ? restored.restoredAsVersion : null)
      setRestoreState('restored')
      onRestored?.(replacedVersion)
    } catch (err) {
      setRestoreError(
        `Could not restore version ${replacedVersion}: ${err instanceof Error ? err.message : 'the request failed'}`
      )
      setRestoreState('confirming')
    }
  }, [replacedVersion, rollback, targetGraphId, onRestored])

  // The server asks this of a preview too.
  const merging = useKeyAccess('write:graphs')
  const busy = phase === 'analyzing' || phase === 'committing' || restoreState === 'restoring' || giving
  // A preview writes nothing, so it can be walked away from; a merge or a
  // restore in flight cannot, or its outcome would never be shown.
  const writing = phase === 'committing' || restoreState === 'restoring' || giving

  useEffect(() => {
    onBusyChange?.(writing)
  }, [writing, onBusyChange])

  if (!isOpen) return null

  const target = quoted(targetGraphName)
  const source = quoted(sourceGraphName)
  const settledNow = settled !== null && settled.answers === answers ? settled : null
  const withAnswers = settledNow?.changes ?? null
  const counting = phase === 'review' && answers !== null && settledNow === null && anomalies.length === 0
  const changes = withAnswers ?? preview?.changes
  const headVersion = preview?.targetVersion ?? null
  const willDo = changes ? describeChanges(changes, ['adds', 'changes', 'deletes']) : null
  // As the merge itself reports it: with every conflict settled, that is all of it.
  const done = result?.changes ? describeChanges(result.changes, ['added', 'changed', 'deleted']) : ''
  const notShown = result?.rebuild?.skipped ?? []
  const nothingToMerge = preview?.upToDate === true && preview.changes?.length === 0 && conflicts.length === 0
  const eachInBoth = conflicts.every(conflict => conflict.targetVersion && conflict.sourceVersion)
  const blockedWithoutConflicts = anomalies.length > 0 && conflicts.length === 0

  const given = calendarWay ? (calendarWay.giveCalendarTo === targetGraphId ? target : source) : ''
  let footerPrimary: React.ReactNode = null
  if (calendarWay && phase === 'idle') {
    footerPrimary = (
      // Not `disabled` while it works, nor is the next: the focus stays on it until there is an answer.
      <button ref={previewButtonRef} type="button" onClick={giveCalendar} aria-disabled={busy || undefined} className={PRIMARY_BUTTON} {...gated(merging)}>
        {giving ? 'Changing the calendar…' : 'Change its calendar and preview'}
      </button>
    )
  } else if (phase === 'idle' || phase === 'analyzing') {
    footerPrimary = (
      <button
        ref={previewButtonRef}
        type="button"
        onClick={analyze}
        disabled={!targetGraphId || !sourceGraphId}
        aria-disabled={busy || undefined}
        className={PRIMARY_BUTTON}
        {...gated(merging)}
      >
        {phase === 'analyzing' ? 'Previewing…' : unsettled === 'lost' ? 'Check again' : unsettled ? 'Try again' : 'Preview merge'}
      </button>
    )
  } else if (phase === 'review' && blockedWithoutConflicts) {
    footerPrimary = (
      <button type="button" onClick={analyze} className={PRIMARY_BUTTON} {...gated(merging)}>
        Preview again
      </button>
    )
  } else if ((phase === 'review' && !nothingToMerge && !lateMerge) || phase === 'committing') {
    footerPrimary = (
      <button
        type="button"
        onClick={commit}
        disabled={unresolvedCount > 0 || busy || anomalies.length > 0}
        className={PRIMARY_BUTTON}
        {...gated(merging)}
      >
        {phase === 'committing' ? 'Merging…' : 'Merge branch'}
      </button>
    )
  }

  const footer = (
    <div className={FOOTER_ROW}>
      {/* Kept mounted (it is a live region) but empty, and out of sight, when idle. */}
      <span className="text-sm text-ink-secondary empty:sr-only" aria-live="polite">
        {phase === 'review' && conflicts.length > 0
          ? `${conflicts.length - unresolvedCount} of ${conflicts.length} resolved`
          : ''}
      </span>
      <div className={FOOTER_ACTIONS}>
        <button
          type="button"
          onClick={onClose}
          disabled={writing}
          className={SECONDARY_BUTTON}
        >
          {cancelLabel ?? (phase === 'done' ? 'Close' : 'Cancel')}
        </button>
        {footerPrimary}
      </div>
    </div>
  )

  const body = (
      <div className="space-y-4 text-sm text-ink">
        <p className="text-ink-secondary">
          From <span className="font-semibold text-ink">{source}</span> (branch) into{' '}
          <span className="font-semibold text-ink">{target}</span> (baseline).
        </p>

        {error && (
          <p role="alert" className="text-sm text-red-800 bg-red-50 border border-red-200 rounded-md p-3">
            {error}
          </p>
        )}

        {calendarWay && phase === 'idle' && (
          <p className="text-ink-secondary [overflow-wrap:anywhere]">
            {calendarWay.keepDates === 'written'
              ? `You can do that here: ${given} gets the same calendar, its dates read as they do now, and its events move on the timeline.`
              : `You can do that here: ${given} loses its calendar, and its events stay where they are.`}{' '}
            It is saved as one version of {given}, which can be restored.
          </p>
        )}

        {phase === 'idle' && !calendarWay && (
          <p className="text-ink-secondary">
            Preview the merge to see what it adds, changes and deletes, and where the two histories disagree.
            Nothing is written until you merge, and the merge can be undone afterwards.
          </p>
        )}

        {phase === 'analyzing' && (
          unsettled === 'lost' ? (
            <Waiting late="A merge of large graphs can take some minutes.">Finding out whether the merge was made…</Waiting>
          ) : (
            <Waiting late="Large graphs can take a minute. Nothing is changed by a preview.">
              Checking what the merge would change…
            </Waiting>
          )
        )}

        {(phase === 'review' || phase === 'committing' || (phase !== 'done' && conflicts.length > 0)) && (
          // Kept while the merge or another preview runs, and when that fails:
          // the answers, and the fields being combined, are still there after it.
          <div hidden={phase !== 'review'} className={phase === 'review' ? 'space-y-4' : undefined}>
            <h3
              ref={(element) => {
                if (element) answerRef.current = element
              }}
              tabIndex={-1}
              className="font-display text-xl font-semibold focus:outline-none"
            >
              {lateMerge ? 'Merged' : 'What the merge does'}
            </h3>
            <div data-testid="merge-summary" role="status" className="space-y-1.5">
              {lateMerge ? (
                <p>
                  The merge was made: everything in {source} is in {target} now. The version it replaced is in
                  Version history and can be restored.
                </p>
              ) : nothingToMerge ? (
                <p>
                  Everything in {source} is already in {target}, so there is nothing to merge.
                </p>
              ) : (
                <>
                  <p>
                    {withAnswers !== null
                      ? willDo
                        ? `With your choices, merging ${willDo} in ${target}.`
                        : `With your choices, merging changes nothing in ${target}, and records the two as merged.`
                      : willDo === null
                      ? `Merging brings what changed in ${source} into ${target}.`
                      : willDo.length > 0
                        ? `Merging ${willDo} in ${target}.`
                        : conflicts.length === 0
                          ? `${source} has no change that ${target} lacks, so merging changes nothing.`
                          : `Nothing changes in ${target} but what you choose below.`}{' '}
                    {conflicts.length > 0 &&
                      withAnswers === null &&
                      !counting &&
                      (eachInBoth
                        ? `${conflicts.length === 1 ? '1 record exists in both and differs' : `${conflicts.length} records exist in both and differ`}; choose below which version to keep.`
                        : `${conflicts.length === 1 ? '1 record needs' : `${conflicts.length} records need`} a choice; choose below what happens to ${conflicts.length === 1 ? 'it' : 'each'}.`)}
                  </p>
                  <p className="text-ink-secondary">
                    {headVersion !== null
                      ? `This creates version ${headVersion + 1}; version ${headVersion} stays in Version history and can be restored.`
                      : 'This creates a new version; the current one stays in Version history and can be restored.'}
                  </p>
                  {counting && <p className="text-ink-secondary">Counting your choices…</p>}
                  {settledNow !== null && withAnswers === null && (
                    <div className="flex flex-wrap items-center gap-3 pt-1">
                      <p>
                        {settledNow.stale
                          ? `${target} or ${source} changed since this preview, so it does not count your choices.`
                          : 'What the merge does with your choices could not be loaded. This is the merge without them.'}
                      </p>
                      <button
                        type="button"
                        onClick={
                          settledNow.stale
                            ? analyze
                            : () => {
                                setSettleAttempt(count => count + 1)
                                // The button goes when the answer comes.
                                answerRef.current?.focus()
                              }
                        }
                        className={SECONDARY_BUTTON}
                      >
                        {settledNow.stale ? 'Preview again' : 'Try again'}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>

            {(preview?.warnings ?? []).map(warning => (
              <p key={warning.code} role="note" className="rounded-md border border-line bg-subtle p-3 text-ink">
                {warning.message}
              </p>
            ))}

            {changes && changes.length > 0 && (
              // Open when something is deleted: that is not to be found out later.
              <details open={changes.some(change => change.change === 'deleted')} className="border-y border-line py-2">
                <summary className="cursor-pointer font-medium text-ink">
                  {countNoun(changes.length, 'change')} to {target}
                </summary>
                <ul data-testid="merge-changes" className="mt-2 max-h-60 space-y-1 overflow-y-auto">
                  {[...changes]
                    .sort((a, b) => CHANGE_ORDER[a.change] - CHANGE_ORDER[b.change])
                    .slice(0, MAX_LISTED)
                    .map(change => (
                      <li key={`${change.entityType}:${change.entityId}`} className="flex gap-2">
                        <span className="w-16 shrink-0 text-ink-secondary">{CHANGE_WORDS[change.change]}</span>
                        <span className="min-w-0 break-words">
                          {change.label} <span className="text-ink-muted">({KIND_NAMES[change.entityType]})</span>
                        </span>
                      </li>
                    ))}
                </ul>
                {changes.length > MAX_LISTED && (
                  <p className="mt-1 text-ink-muted">And {changes.length - MAX_LISTED} more.</p>
                )}
              </details>
            )}

            {anomalies.length > 0 && (
              <div role="alert" className="bg-amber-50 border border-amber-300 rounded-md p-3 space-y-2 text-amber-900">
                <p className="font-semibold">
                  This merge would leave the history inconsistent ({anomalies.length})
                </p>
                <ul className="space-y-1">
                  {anomalies.map((anomaly, idx) => (
                    <li key={idx}>
                      <span className="font-semibold">{anomalyLabel(anomaly.type)}:</span> {namedIn(anomaly.message, names)}
                    </li>
                  ))}
                </ul>
                <p>
                  {conflicts.length > 0
                    ? 'Change how a difference is resolved and merge again; the merge is checked again before anything is written.'
                    : 'Fix this in either graph, then preview the merge again.'}
                </p>
              </div>
            )}

            {conflicts.length > 0 && (
              <section aria-labelledby="merge-conflicts-heading">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 id="merge-conflicts-heading" className="font-display text-xl font-semibold">
                    {countNoun(conflicts.length, 'difference')} to resolve
                  </h3>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => resolveAll('keep-target')}
                      className="text-xs px-2.5 py-1 rounded-full font-medium border border-line bg-card text-ink hover:bg-subtle"
                    >
                      Keep baseline for all
                    </button>
                    <button
                      type="button"
                      onClick={() => resolveAll('keep-source')}
                      className="text-xs px-2.5 py-1 rounded-full font-medium border border-line bg-card text-ink hover:bg-subtle"
                    >
                      Use branch for all
                    </button>
                  </div>
                </div>

                {/* One rule-separated list, not a stack of cards inside the dialog. */}
                <ul className="mt-3 divide-y divide-line border-y border-line">
                  {conflicts.map(conflict => {
                    const key = conflictKey(conflict)
                    const differing = differingFields(conflict)
                    const conflictResolution = resolutions[key]
                    const combining = isMerged(conflictResolution) || unfinished.has(key)
                    const label = recordLabel(conflict, names)
                    const reason = reasonText(conflict)
                    const [targetLabel, sourceLabel] = sideLabels(conflict)
                    return (
                      <li
                        key={key}
                        className="py-4"
                        data-testid={`merge-conflict-${key}`}
                      >
                        <div className="flex items-start gap-2 min-w-0">
                          <span className="shrink-0 text-xs font-medium text-ink-secondary border border-line rounded-full px-2 py-0.5 first-letter:uppercase">
                            {KIND_NAMES[conflict.entityType]}
                          </span>
                          <span className="min-w-0 break-words font-semibold text-ink">{label}</span>
                        </div>

                        {reason && <p className="text-xs text-ink-secondary mt-1.5">{reason}</p>}
                        {differing.length > 0 && (
                          <p className="text-xs text-ink-secondary mt-1.5">
                            Differs on: {differing.map(field => field.label).join(', ')}
                          </p>
                        )}

                        <fieldset className="mt-3">
                          <legend className="sr-only">Which version of {label} to keep</legend>
                          <div className="flex flex-wrap items-center gap-4">
                            {([
                              ['keep-target', targetLabel],
                              ['keep-source', sourceLabel],
                            ] as const).map(([side, text]) => (
                              <label key={side} className="flex items-center gap-1.5 text-sm text-ink">
                                <input
                                  type="radio"
                                  name={`resolution-${key}`}
                                  checked={!combining && conflictResolution === side}
                                  onChange={() => setResolution(key, side)}
                                />
                                {text}
                              </label>
                            ))}
                            {conflict.targetVersion && conflict.sourceVersion && (
                              <label className="flex items-center gap-1.5 text-sm text-ink">
                                <input
                                  type="radio"
                                  name={`resolution-${key}`}
                                  checked={combining}
                                  // The fields start on the side that changed each.
                                  onChange={() => setCombined(key, null)}
                                />
                                Combine fields
                              </label>
                            )}
                          </div>
                        </fieldset>

                        {combining && (
                          <CombineFields
                            conflict={conflict}
                            names={names}
                            calendars={calendars}
                            onChange={value => setCombined(key, value)}
                          />
                        )}
                      </li>
                    )
                  })}
                </ul>
              </section>
            )}
          </div>
        )}

        {phase === 'committing' && (
          <Waiting late="Large graphs can take a minute. Keep this open to see the result.">
            Merging {source} into {target}…
          </Waiting>
        )}

        {phase === 'done' && result && (
          <section aria-labelledby="merge-outcome-heading" className="space-y-3">
            <h3
              id="merge-outcome-heading"
              ref={(element) => {
                if (element) answerRef.current = element
              }}
              tabIndex={-1}
              className="font-display text-xl font-semibold focus:outline-none"
            >
              {restoreState === 'restored' ? 'Merge undone' : 'Merged'}
            </h3>

            {restoreState === 'restored' && replacedVersion !== null ? (
              <p role="status">
                {target} has the content of version {replacedVersion} again
                {restoredAsVersion !== null ? `, saved as version ${restoredAsVersion}` : ', saved as a new version'}
                . The merged version {newVersion} is still in Version history if you want it again.
              </p>
            ) : (
              <>
                <p data-testid="merge-outcome">
                  {source} is merged into {target}.{' '}
                  {done ? `The merge ${done}. ` : ''}
                  {conflicts.length > 0
                    ? `${countNoun(conflicts.length, 'difference')} resolved as you chose. `
                    : ''}
                  {newVersion !== null && `${target} is now at version ${newVersion}.`}
                </p>

                {notShown.length > 0 && (
                  <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-amber-900">
                    <p>
                      {countNoun(notShown.length, 'record')} of the merged version cannot be shown in the app:
                    </p>
                    <ul className="mt-1 list-disc pl-5">
                      {notShown.slice(0, 10).map(each => (
                        <li key={`${each.type}:${each.id}`}>
                          {names.get(each.id) ?? each.id}: {namedIn(each.reason, names)}
                        </li>
                      ))}
                    </ul>
                    {notShown.length > 10 && <p>And {notShown.length - 10} more.</p>}
                  </div>
                )}

                {replacedVersion !== null && restoreState === 'idle' && (
                  <div className="flex flex-wrap items-center gap-3">
                    <p className="text-ink-secondary">
                      Version {replacedVersion}, from before the merge, is kept in Version history.
                    </p>
                    <button
                      ref={restoreButtonRef}
                      type="button"
                      onClick={() => setRestoreState('confirming')}
                      className={SECONDARY_BUTTON}
                      {...gated(merging)}
                    >
                      Restore version {replacedVersion}
                    </button>
                  </div>
                )}

                {replacedVersion !== null &&
                  (restoreState === 'confirming' || restoreState === 'restoring') && (
                    <div
                      ref={restoreQuestionRef}
                      role="group"
                      aria-labelledby="merge-restore-question"
                      tabIndex={-1}
                      className="rounded-md border border-line bg-subtle p-3 space-y-3 focus:outline-none"
                    >
                      <p id="merge-restore-question">
                        Restore {target} to version {replacedVersion}? This undoes the merge. Version{' '}
                        {newVersion} stays in Version history, so you can return to it.
                      </p>
                      {restoreError && (
                        <p role="alert" className="text-sm text-red-800 bg-red-50 border border-red-200 rounded-md p-2">
                          {restoreError}
                        </p>
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={restore}
                          disabled={restoreState === 'restoring'}
                          className={PRIMARY_BUTTON}
                          {...gated(merging)}
                        >
                          {restoreState === 'restoring'
                            ? 'Restoring…'
                            : `Yes, restore version ${replacedVersion}`}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setRestoreState('idle')
                            setRestoreError(null)
                          }}
                          disabled={restoreState === 'restoring'}
                          className={SECONDARY_BUTTON}
                        >
                          Keep the merge
                        </button>
                      </div>
                    </div>
                  )}
              </>
            )}
          </section>
        )}
      </div>
  )

  if (presentation === 'inline') {
    return (
      <section aria-labelledby="merge-step-heading" data-testid="merge-step">
        <h3
          id="merge-step-heading"
          ref={stepHeadingRef}
          tabIndex={-1}
          className="mb-3 text-base font-semibold text-ink focus:outline-none"
        >
          Merge branch
        </h3>
        {body}
        {/* The step's action row stays in reach while its body scrolls. */}
        <div className="sticky -bottom-4 -mx-1 mt-6 border-t border-line bg-card px-1 pt-3 pb-1">{footer}</div>
      </section>
    )
  }

  return (
    <ModalBase
      isOpen={isOpen}
      onClose={onClose}
      title="Merge branch"
      size="3xl"
      closeOnEscape={!writing}
      closeOnBackdrop={false}
      showCloseButton={!writing}
      footer={footer}
    >
      {body}
    </ModalBase>
  )
})
