/**
 * ExportPanel Component
 * 
 * Panel for exporting graph data with filtering options and job management.
 */

import { useState, useCallback, useEffect, useId, useRef, memo } from 'react'
import { ActorPicker } from './ActorPicker'
import { announce } from '@/components/a11y/announcer'
import { focusWasLost } from '@/components/a11y/lostFocus'
import { ExportHistoryList } from './ExportHistoryList'
import { DocumentAdjustmentsNotice, ExportAdjustmentsNotice } from './ExportAdjustmentsNotice'
import { describeExportCounts, describeUnreadable, EXPORT_FORMATS } from './exportWords'
import { countNoun } from '@/components/branch/branchUi'
import { useDebounce } from '@/hooks/useDebounce'
import { useExportCount, useExportManagement } from '@/hooks/useExport'
import { useActiveGraphId, useActiveGraph, useGraphs } from '@/hooks/useGraphs'
import { gated, useKeyAccess } from '@/hooks/useKeyAccess'
import type { TransferProgress } from '@/services/api'
import { ExportAdjustmentCounts, ExportAdjustments, ExportFilters, ExportFormat, ExportJob } from '@/types'
import { hasActiveFilters } from '@/components/filters/filterUtils'
import { useGlobalStore } from '@/stores/globalStore'
import { DateField } from '@/components/ui/DateField'
import { useWorldCalendar } from '@/stores/worldCalendarStore'
import { dateFieldIso, dateFieldValue } from '@/utils/dateField'
import { LoadFailed } from '@/components/ui/LoadFailed'
import { describeWriteFailure } from '@/services/failureText'
import { isRefusal } from '@/services/rateLimitNotice'

/**
 * The most records the whole-graph download asks for in one request. The
 * server gives a request 2 seconds (`QUERY_TIMEOUT_MS`): on a busy machine a
 * graph of this size takes well under one, and one of 7,000 records can take
 * more than two. A larger graph is prepared by an export job, however long it
 * takes, and downloaded when it is ready.
 */
const RECORDS_IN_ONE_REQUEST = 1000

/** Said, not shown: the browser shows the file. */
const DOWNLOADED = 'The file was downloaded.'

/** A choice of the custom export. The radio in it is hidden, so its box shows the focus and, without colours, the choice. */
const choiceClass = (chosen: boolean) =>
  `block p-2 [@media(pointer:coarse)]:py-3 text-center border rounded cursor-pointer text-sm peer-focus-visible:ring-2 peer-focus-visible:ring-selected ${
    chosen ? 'border-selected bg-selected/10 text-ink font-medium' : 'border-line text-ink-secondary hover:bg-subtle'
  }`

/** Hands the browser a file to save. */
function saveFile(blob: Blob, name: string): void {
  const url = window.URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  window.URL.revokeObjectURL(url)
}

const isTimedOut = (error: unknown) => (error as { status?: unknown } | null)?.status === 408

/** "3.1 of 41.0 MB", or what has come so far when the server does not say how much there is. */
function describeTransfer({ loaded, total }: TransferProgress): string {
  const mb = (bytes: number) => (bytes / 1_000_000).toFixed(1)
  return total ? `${mb(loaded)} of ${mb(total)} MB` : `${mb(loaded)} MB`
}

function withoutAdjustments(job: ExportJob): ExportJob {
  if (!job.result?.summary) return job
  return { ...job, result: { ...job.result, summary: { ...job.result.summary, adjustments: undefined } } }
}

interface ExportPanelProps {
  className?: string
  /**
   * Whether the panel folds behind an "Export" header. Off in the Export
   * drawer, where the drawer is already the disclosure: a collapsed accordion
   * as a drawer's only content was a second click for nothing.
   */
  collapsible?: boolean
}

export const ExportPanel = memo(function ExportPanel({
  className = '',
  collapsible = true,
}: ExportPanelProps) {
  const [isExpandedState, setIsExpanded] = useState(false)
  const isExpanded = !collapsible || isExpandedState
  const [scope, setScope] = useState<'full' | 'filtered'>('full')
  const [includeProvenance, setIncludeProvenance] = useState(false)
  const [filters, setFilters] = useState<ExportFilters>({})
  const filtered = useGlobalStore((state) => hasActiveFilters(state.activeFilters))
  const [showFilters, setShowFilters] = useState(false)
  const [format, setFormat] = useState<ExportFormat>('json')
  // The range as typed: a date picker's value, or in a world its notation.
  // What is sent is the instant each names (an end, the end of its day,
  // month or year in a world).
  const worldCalendar = useWorldCalendar()
  const [rangeText, setRangeText] = useState({ start: '', end: '' })

  const rangeId = useId()
  const access = useKeyAccess('export')
  const activeGraphId = useActiveGraphId()
  const { data: activeGraph } = useActiveGraph()
  const { data: graphList } = useGraphs()
  // What was picked is of the graph it was picked in.
  const [pickedIn, setPickedIn] = useState(activeGraphId)
  if (pickedIn !== activeGraphId) {
    setPickedIn(activeGraphId)
    setFilters({})
    setRangeText({ start: '', end: '' })
  }

  const {
    activeJob,
    stats,
    isCreating,
    isDownloading,
    downloadProgress,
    isSyncExporting,
    createExport,
    syncExport,
    syncDocument,
    downloadExport,
    cancelExport,
    hasActiveJobs,
    completedJobs,
    jobsError,
    reloadJobs,
    isReloadingJobs,
  } = useExportManagement(activeGraphId || undefined)

  /** What went wrong, shown here beside what was asked for. */
  const [failure, setFailure] = useState<string | null>(null)
  const report = useCallback((what: string, error: unknown) => {
    const why = isRefusal(error) ? (error as Error).message : describeWriteFailure(error)
    setFailure(`${what}${why ? `: ${why}` : '.'}`)
  }, [])
  /** The job that prepares the whole graph, whose file is downloaded as soon as it is ready. */
  const [awaited, setAwaited] = useState<{ jobId: string; graphId: string; graphName: string | undefined; name: string; format: ExportFormat } | null>(null)

  // Handlers
  const handleExport = useCallback(async () => {
    setFailure(null)
    // The job shown from now on is this one; the file waited for appears under Recent exports.
    setAwaited(null)
    try {
      await createExport({
        scope,
        filters: scope === 'filtered' ? filters : undefined,
        // Where each record came from is kept by the JSON alone.
        includeProvenance: format === 'json' && includeProvenance,
        ...(format === 'json' ? {} : { format }),
      })
    } catch (error) {
      report('The export was not made', error)
    }
  }, [createExport, scope, filters, includeProvenance, format, report])

  const counts = activeGraph?.metadata
  const records = counts ? counts.eventCount + counts.arcCount + counts.relationshipCount + counts.pressureCount : 0

  // What the file last downloaded here changed, by the graph it is of.
  const [adjusted, setAdjusted] = useState<{ graphId: string; counts: ExportAdjustmentCounts; records?: ExportAdjustments; jobId?: string; format: ExportFormat } | null>(null)

  /** A download was asked for and is not yet under way; the second click of a double one is let go. */
  const starting = useRef(false)
  const handleWholeGraph = useCallback(async (format: ExportFormat) => {
    if (!activeGraphId || starting.current) return
    starting.current = true
    setFailure(null)
    setAdjusted(null)
    const whole = { scope: 'full', includeProvenance: false } as const
    const { extension, mime } = EXPORT_FORMATS[format]
    const name = `${activeGraph?.name || 'export'}_${Date.now()}.${extension}`
    try {
      if (records <= RECORDS_IN_ONE_REQUEST) {
        try {
          if (format !== 'json') {
            const { content, adjustments } = await syncDocument(format)
            saveFile(new Blob([content], { type: mime }), name)
            announce(DOWNLOADED)
            if (adjustments) setAdjusted({ graphId: activeGraphId, counts: adjustments, format })
            return
          }
          const result = await syncExport(whole)
          saveFile(new Blob([JSON.stringify(result.export, null, 2)], { type: mime }), name)
          announce(DOWNLOADED)
          const { adjustments, graphId } = result.export.metadata
          if (adjustments) setAdjusted({ graphId, counts: adjustments.counts, records: adjustments, format })
          return
        } catch (error) {
          // Too much for one request after all (a busy server): prepared as a large graph is.
          if (!isTimedOut(error)) throw error
        }
      }
      const { jobId } = await createExport(format === 'json' ? whole : { ...whole, format })
      setAwaited({ jobId, graphId: activeGraphId, graphName: activeGraph?.name, name, format })
    } catch (error) {
      report('The graph was not downloaded', error)
    } finally {
      starting.current = false
    }
  }, [syncExport, syncDocument, createExport, activeGraph, activeGraphId, records, report])

  const handleDownload = useCallback(async (jobId: string, name?: string) => {
    setFailure(null)
    setAdjusted(null)
    // One listed below: named after the graph it is of, which need not be the one open.
    const listed = completedJobs.find(({ id }) => id === jobId)?.result?.summary
    const { extension } = EXPORT_FORMATS[listed?.format ?? 'json']
    const of = listed?.graphName ?? (listed?.graphId === undefined || listed.graphId === activeGraphId ? activeGraph?.name : undefined)
    try {
      await downloadExport(jobId, name ?? `${of || 'export'}_${jobId}.${extension}`)
      announce(DOWNLOADED)
    } catch (error) {
      report('The file was not downloaded', error)
    }
  }, [downloadExport, completedJobs, activeGraph, activeGraphId, report])

  const handleCancel = useCallback(async (jobId: string) => {
    setFailure(null)
    try {
      await cancelExport(jobId)
      setAwaited(null)
    } catch (error) {
      report('The export was not cancelled', error)
    }
  }, [cancelExport, report])

  // The job shown ended: its file is downloaded when it was waited for, and a failure is said either way.
  const endedJob = activeJob && activeJob.status !== 'pending' && activeJob.status !== 'processing' ? activeJob : null
  const settledJob = useRef<string | null>(null)
  useEffect(() => {
    if (!endedJob || settledJob.current === endedJob.id) return
    settledJob.current = endedJob.id
    const waitedFor = awaited?.jobId === endedJob.id ? awaited : null
    if (endedJob.status === 'failed') {
      setFailure(`The export failed: ${endedJob.error ?? 'the server did not say why.'}`)
    } else if (endedJob.status === 'completed' && waitedFor) {
      void handleDownload(waitedFor.jobId, waitedFor.name).finally(() => setAwaited(null))
      const counts = endedJob.result?.summary?.adjustments
      if (counts) setAdjusted({ graphId: waitedFor.graphId, counts, jobId: waitedFor.jobId, format: waitedFor.format })
      return
    }
    if (waitedFor) setAwaited(null)
  }, [endedJob, awaited, handleDownload])

  // How a job that ran while this was open ended, said once (a failure is an
  // alert, a file waited for is said when it has come). Its Cancel goes with
  // it, and the focus then has a place to go to.
  const recent = useRef<HTMLHeadingElement>(null)
  const prepare = useRef<HTMLButtonElement>(null)
  const ran = useRef<{ id: string; awaited: boolean } | null>(null)
  const runningId = activeJob && !endedJob ? activeJob.id : null
  const endedStatus = endedJob?.status
  useEffect(() => {
    if (runningId !== null) {
      ran.current = { id: runningId, awaited: awaited?.jobId === runningId }
      return
    }
    const was = ran.current
    if (!was) return
    ran.current = null
    const ready = endedStatus === 'completed'
    if (ready && !was.awaited) announce('The export is ready, under Recent exports.')
    else if (!ready && endedStatus !== 'failed') announce('The export was cancelled.')
    if (focusWasLost()) (ready ? recent.current ?? prepare.current : prepare.current)?.focus()
  }, [runningId, endedStatus, awaited])

  const handleFilterChange = useCallback(<K extends keyof ExportFilters>(key: K, value: ExportFilters[K]) => {
    setFilters(prev => ({ ...prev, [key]: value }))
  }, [])

  // The two time-range bounds are edited independently, and either may stand alone.
  const handleTimeRangeChange = useCallback((bound: 'start' | 'end', value: string) => {
    setRangeText(prev => ({ ...prev, [bound]: value }))
    // Text that names no date sends nothing (the field says why, and the export waits).
    const instant = value.trim() === '' ? '' : dateFieldIso(value, { calendar: worldCalendar, edge: bound })
    setFilters(prev => {
      // An end left empty is open; with both empty there is no range.
      const { timeRange: previous, ...rest } = prev
      const start = bound === 'start' ? instant : previous?.start
      const end = bound === 'end' ? instant : previous?.end
      if (!start && !end) return rest
      return { ...rest, timeRange: { ...(start ? { start } : {}), ...(end ? { end } : {}) } }
    })
  }, [worldCalendar])

  // Another calendar shown rewrites the range in it, from the instants it names.
  const rangeCalendar = useRef(worldCalendar)
  useEffect(() => {
    if (rangeCalendar.current === worldCalendar) return
    rangeCalendar.current = worldCalendar
    setRangeText((prev) => ({
      start: filters.timeRange?.start ? dateFieldValue(filters.timeRange.start, 'date', { calendar: worldCalendar, edge: 'start' }) : prev.start,
      end: filters.timeRange?.end ? dateFieldValue(filters.timeRange.end, 'date', { calendar: worldCalendar, edge: 'end' }) : prev.end,
    }))
  }, [worldCalendar, filters.timeRange])

  // A bound typed but not read: the export would get no range, or half of one.
  const rangeUnread =
    scope === 'filtered' &&
    ((rangeText.start.trim() !== '' && !filters.timeRange?.start) || (rangeText.end.trim() !== '' && !filters.timeRange?.end))

  // `isCreating` too: a large graph's file is asked for before there is a job to wait for.
  const busy = isSyncExporting || isCreating || awaited !== null

  // With nothing chosen, "only some events" would be all of them.
  const filtersEmpty = scope === 'filtered' && !rangeUnread && !filters.timeRange && !filters.actors?.length

  // What the file would hold, counted by the server as it would make it.
  // The whole of a large graph is not read for that: what the graph lists is said.
  const wanted = scope === 'full' ? (records > 0 && records <= RECORDS_IN_ONE_REQUEST ? 'all' : null) : rangeUnread || filtersEmpty ? null : filters
  const chosen = isExpanded && access.allowed ? wanted : null
  const settled = useDebounce(chosen, 300)
  const counted = useExportCount(activeGraphId, settled)
  const matching = settled === chosen && chosen ? counted.data : undefined
  const nothingMatches =
    scope === 'filtered' && matching !== undefined && matching.events + matching.arcs + matching.relationships + matching.pressures === 0
  const uncounted = settled === chosen && counted.isError
  const counting = scope === 'filtered' && chosen !== null && !matching && !uncounted
  const contains =
    scope === 'full'
      ? matching
        ? `The file will have ${describeExportCounts(matching)}.`
        : counts && records > 0 && (!chosen || uncounted)
          ? `The graph has ${describeExportCounts({ events: counts.eventCount, arcs: counts.arcCount, relationships: counts.relationshipCount, pressures: counts.pressureCount })}.`
          : ''
      : !chosen
        ? ''
        : matching
          ? nothingMatches
            ? 'Nothing in this graph matches, so there is nothing to export.'
            : matching.events === 0
              ? `No events match. The file will have only ${describeExportCounts(matching)}.`
              : `The file will have ${describeExportCounts(matching)}.`
          : uncounted
            ? 'What matches could not be counted. You can export it all the same.'
            : 'Counting what matches…'
  const contents = matching?.unreadable
    ? `${contains} ${describeUnreadable(matching.unreadable)} The file will not have ${matching.unreadable === 1 ? 'it' : 'them'}.`
    : contains

  if (!activeGraphId) {
    return (
      <div className={`p-4 ${className}`}>
        <div className="text-ink-muted text-sm">Choose a graph from the header to export it.</div>
      </div>
    )
  }

  return (
    <div className={collapsible ? `bg-card border border-line rounded-lg overflow-hidden ${className}` : className}>
      {/* Header */}
      {collapsible && (
      <button
        type="button"
        onClick={() => setIsExpanded(!isExpanded)}
        aria-expanded={isExpanded}
        className="w-full px-4 py-3 flex items-center justify-between bg-subtle hover:bg-subtle transition-colors"
      >
        <div className="flex items-center gap-2">
          <svg className="w-5 h-5 text-ink-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} 
              d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" 
            />
          </svg>
          <span className="font-medium text-ink-secondary">Export</span>
        </div>
        <div className="flex items-center gap-2">
          {hasActiveJobs && (
            <span className="text-xs bg-baseline/15 text-ink px-2 py-0.5 rounded animate-pulse">
              Preparing…
            </span>
          )}
          <svg 
            className={`w-4 h-4 text-ink-muted transition-transform ${isExpanded ? 'rotate-180' : ''}`}
            fill="none" viewBox="0 0 24 24" stroke="currentColor"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        </div>
      </button>
      )}

      {/* Content */}
      {isExpanded && (
        <div className={collapsible ? 'p-4 space-y-4' : 'space-y-4'}>
          {!access.allowed && <p className="text-sm text-ink-secondary">{access.reason}</p>}
          {filtered && (
            <p className="rounded-md bg-subtle px-3 py-2 text-sm text-ink-secondary">
              Your on-screen filters are not applied. To export part of the graph, pick “Only some events” below.
            </p>
          )}

          {/* Quick Export */}
          <div>
          <div className="flex gap-2">
            <button
              type="button"
              // Not `disabled` while it works: the focus would go with it.
              onClick={() => !busy && void handleWholeGraph('json')}
              aria-disabled={busy || undefined}
              className="flex-1 px-4 py-2 bg-baseline text-on-accent rounded-lg hover:bg-baseline/90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 flex items-center justify-center gap-2"
              {...gated(access)}
            >
              {busy ? (
                <>
                  <svg className="animate-spin h-4 w-4" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                  </svg>
                  {isSyncExporting || isDownloading ? 'Downloading…' : 'Preparing the file…'}
                </>
              ) : (
                <>
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                  </svg>
                  Download the whole graph (.json)
                </>
              )}
            </button>
          </div>
          <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
            {(['readable', 'html'] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                onClick={() => !busy && void handleWholeGraph(kind)}
                aria-disabled={busy || undefined}
                className="px-3 py-2 border border-line bg-card text-ink rounded-md hover:bg-subtle disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 text-sm font-medium"
                {...gated(access)}
              >
                {EXPORT_FORMATS[kind].label}
              </button>
            ))}
          </div>
          <p className="mt-2 text-xs text-ink-muted">
            Keep the .json as your backup: only it can be imported again. The other two are for reading.
          </p>
          {isDownloading && downloadProgress && (
            <p className="pt-2 text-xs text-ink-secondary">
              <span className="font-mono-code">{describeTransfer(downloadProgress)}</span> downloaded
            </p>
          )}
          {/* There before it has anything to say, so that a screen reader reads it out. */}
          <div role="status">
            {adjusted && adjusted.graphId === activeGraphId && (
              <div className="pt-3">
                {adjusted.format === 'json' ? (
                  <ExportAdjustmentsNotice counts={adjusted.counts} records={adjusted.records} />
                ) : (
                  <DocumentAdjustmentsNotice counts={adjusted.counts} className="text-sm text-ink-secondary" />
                )}
              </div>
            )}
          </div>
          </div>

          {failure && (
            <p role="alert" className="rounded border border-danger/40 bg-danger/10 p-2 text-sm text-ink">
              {failure}
            </p>
          )}

          {/* Export Options */}
          <div className="border border-line rounded-lg p-3 space-y-3">
            <h3 className="text-sm font-semibold text-ink">A custom export</h3>
            <p className="-mt-2 text-xs text-ink-muted">Prepared in the background; the file appears under Recent exports when it is ready.</p>
            
            {/* Scope Selection */}
            <div role="radiogroup" aria-label="What to export" className="flex gap-2">
              <label className="flex-1">
                <input
                  type="radio"
                  name="scope"
                  value="full"
                  checked={scope === 'full'}
                  onChange={() => setScope('full')}
                  className="peer sr-only"
                />
                <span data-chosen={scope === 'full' || undefined} className={choiceClass(scope === 'full')}>
                  Everything
                </span>
              </label>
              <label className="flex-1">
                <input
                  type="radio"
                  name="scope"
                  value="filtered"
                  checked={scope === 'filtered'}
                  onChange={() => setScope('filtered')}
                  className="peer sr-only"
                />
                <span data-chosen={scope === 'filtered' || undefined} className={choiceClass(scope === 'filtered')}>
                  Only some events
                </span>
              </label>
            </div>

            {/* Filters (when filtered) */}
            {scope === 'filtered' && (
              <div className="space-y-2 pt-2 border-t border-line">
                <button
                  type="button"
                  onClick={() => setShowFilters(!showFilters)}
                  aria-expanded={showFilters}
                  className="flex items-center gap-1 text-sm text-baseline hover:underline"
                >
                  <svg className={`w-4 h-4 transition-transform ${showFilters ? 'rotate-90' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                  </svg>
                  Choose which events
                </button>
                
                {showFilters && (
                  <div className="space-y-2 ml-5">
                    {/* Time Range */}
                    <div role="group" aria-labelledby={rangeId}>
                      <span id={rangeId} className="text-xs text-ink-muted">Between</span>
                      <div className="flex gap-2">
                        <div className="flex-1 min-w-0">
                          <DateField
                            kind="date"
                            edge="start"
                            aria-label="Export from"
                            value={rangeText.start}
                            onChange={(value) => handleTimeRangeChange('start', value)}
                            className="w-full px-2 py-1 [@media(pointer:coarse)]:min-h-11 border border-line bg-card text-ink rounded text-sm"
                          />
                        </div>
                        <div className="flex-1 min-w-0">
                          <DateField
                            kind="date"
                            edge="end"
                            aria-label="Export until"
                            value={rangeText.end}
                            onChange={(value) => handleTimeRangeChange('end', value)}
                            className="w-full px-2 py-1 [@media(pointer:coarse)]:min-h-11 border border-line bg-card text-ink rounded text-sm"
                          />
                        </div>
                      </div>
                    </div>

                    {/* Actors */}
                    <ActorPicker picked={filters.actors ?? []} onChange={(actors) => handleFilterChange('actors', actors)} />
                  </div>
                )}
              </div>
            )}

            <label className="block text-sm text-ink">
              File
              <select
                value={format}
                onChange={(e) => setFormat(e.target.value as ExportFormat)}
                className="mt-1 block w-full px-2 py-1.5 [@media(pointer:coarse)]:min-h-11 border border-line bg-card text-ink rounded text-sm"
              >
                {Object.entries(EXPORT_FORMATS).map(([kind, { label }]) => (
                  <option key={kind} value={kind}>
                    {label}
                  </option>
                ))}
              </select>
            </label>

            {/* Include Provenance */}
            {format === 'json' && (
              <label className="flex items-center gap-2 text-sm [@media(pointer:coarse)]:min-h-11">
                <input
                  type="checkbox"
                  checked={includeProvenance}
                  onChange={(e) => setIncludeProvenance(e.target.checked)}
                  className="rounded"
                />
                <span>Include where each record came from (its source and how it was extracted)</span>
              </label>
            )}

            {/* Start Export Button */}
            {/* One place says what the choice made comes to, there before it has
                anything to say. What everything comes to, and that it is being
                counted, are only shown. */}
            <div aria-live="polite" className="text-xs empty:hidden">
              {rangeUnread ? (
                <p className="text-red-700 dark:text-red-300">
                  A date in the range is not one this graph can read: fix it, or clear it, to export.
                </p>
              ) : filtersEmpty ? (
                <p className="text-ink-muted">Choose a date or an actor to export only some events.</p>
              ) : scope === 'filtered' && !counting && contents ? (
                <p className="text-ink-secondary">{contents}</p>
              ) : null}
            </div>
            {(scope === 'full' || counting) && contents && <p className="text-xs text-ink-secondary">{contents}</p>}
            <button
              ref={prepare}
              type="button"
              onClick={() => !isCreating && void handleExport()}
              disabled={rangeUnread || filtersEmpty || nothingMatches}
              aria-disabled={isCreating || undefined}
              className="w-full px-4 py-2 border border-line bg-card text-ink rounded-md hover:bg-subtle disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 text-sm font-medium"
              {...gated(access)}
            >
              {isCreating ? 'Preparing…' : 'Prepare export file'}
            </button>
          </div>

          {/* Active Job Progress */}
          {activeJob && (activeJob.status === 'pending' || activeJob.status === 'processing') && (
            <div className="border border-line rounded-lg p-3 bg-baseline/10">
              <div className="flex items-center justify-between mb-2">
                <span className="text-sm font-medium text-ink">Preparing the export…</span>
                <button
                  type="button"
                  onClick={() => void handleCancel(activeJob.id)}
                  className="rounded text-xs text-danger hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
                >
                  Cancel
                </button>
              </div>
              <div
                role="progressbar"
                aria-label="Preparing the export"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={activeJob.progress}
                className="h-2 bg-baseline/20 rounded-full overflow-hidden"
              >
                <div 
                  className="h-full bg-baseline transition-all duration-300"
                  style={{ width: `${activeJob.progress}%` }}
                />
              </div>
              <div className="text-xs text-ink-secondary font-mono-code mt-1">{activeJob.progress}%</div>
              {awaited?.jobId === activeJob.id && (
                <p className="mt-1 text-xs text-ink-secondary">
                  {awaited.graphName ? `“${awaited.graphName}”` : 'The graph'} is large, so its file is prepared first. It downloads by itself
                  while this stays open; after that it is under Recent exports.
                </p>
              )}
            </div>
          )}

          {jobsError && access.allowed && (
            <LoadFailed what="your recent exports" error={jobsError} onRetry={() => reloadJobs()} isRetrying={isReloadingJobs} />
          )}

          {/* Completed Exports */}
          {completedJobs.length > 0 && (
            <div className="space-y-2">
              <h3 ref={recent} tabIndex={-1} className="rounded-sm text-sm font-medium text-ink-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-selected">
                Recent exports
              </h3>
              <ExportHistoryList
                // Said above already, of the file just downloaded.
                jobs={completedJobs.map((job) => (job.id === adjusted?.jobId ? withoutAdjustments(job) : job))}
                graphs={graphList && graphList.graphs.length >= graphList.total ? graphList.graphs : undefined}
                access={access}
                maxItems={3}
                onDownload={handleDownload}
                isDownloading={isDownloading}
              />
            </div>
          )}

          {/* Checking a file before importing it is the import flow's first step
              (Bring in history → Import an export file), which validates before
              anything is written; a second validator here reported by alert(). */}
          <p className="border-t border-line pt-4 text-xs text-ink-muted">
            To check a file before importing it, use Bring in history → Import an export file: it validates the file before anything is written.
          </p>

          {/* Stats */}
          {stats && stats.total > 0 && (
            <div className="text-xs text-ink-muted pt-2 border-t border-line">
              {countNoun(stats.total, 'export')} so far, {stats.completed === stats.total ? 'all ready' : `${stats.completed.toLocaleString('en-US')} ready`}
            </div>
          )}
        </div>
      )}
    </div>
  )
})

export default ExportPanel
