/**
 * ExportHistoryList Component
 * 
 * A list component showing export job history with status, progress,
 * and action buttons for each job.
 */

import { memo, useCallback, useId, useState } from 'react'
import { useFocusRevealed } from '@/components/a11y/useFocusRevealed'
import { ExportJob, ExportJobStatus, Graph } from '@/types'
import { countNoun, quoted } from '@/components/branch/branchUi'
import { gated, type KeyAccess } from '@/hooks/useKeyAccess'
import { DocumentAdjustmentsNotice, ExportAdjustmentsNotice } from './ExportAdjustmentsNotice'
import { describeExportCounts, describeExportFilters, describeSize, EXPORT_FORMATS } from './exportWords'

interface ExportHistoryListProps {
  /** List of export jobs to display */
  jobs: ExportJob[]
  /** Every graph there is, to say which each file is of; undefined until they are known. */
  graphs?: readonly Graph[]
  /** Whether the key may download. */
  access?: KeyAccess
  /** Called when download button is clicked */
  onDownload?: (jobId: string) => void
  /** Called when delete/cancel button is clicked */
  onDelete?: (jobId: string) => void
  /** Called when retry button is clicked for failed jobs */
  onRetry?: (jobId: string) => void
  /** Whether a download operation is in progress */
  isDownloading?: boolean
  /** Additional CSS classes */
  className?: string
  /** How many jobs to show before the rest are asked for */
  maxItems?: number
}

/** The graph a file is of: by the name in the file, and what became of it since. */
function graphOf(job: ExportJob, graphs: readonly Graph[] | undefined): { name: string; since?: string; graph?: Graph } {
  const { graphId, graphName } = job.result?.summary ?? {}
  const graph = graphs?.find(({ id }) => id === graphId)
  const name = graphName ?? graph?.name
  if (name === undefined) return { name: 'An earlier export', since: graphs && graphId ? 'its graph was deleted' : undefined }
  if (graph && graph.name !== name) return { name: quoted(name), since: `now ${quoted(graph.name)}`, graph }
  return { name: quoted(name), since: graphs && !graph ? 'the graph was deleted since' : undefined, graph }
}

const statusConfig: Record<ExportJobStatus, { 
  icon: React.ReactNode
  bg: string
  text: string
  label: string 
}> = {
  pending: {
    icon: (
      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} 
          d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" 
        />
      </svg>
    ),
    bg: 'bg-subtle',
    text: 'text-ink-secondary',
    label: 'Pending',
  },
  processing: {
    icon: (
      <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24">
        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
      </svg>
    ),
    bg: 'bg-baseline/10',
    text: 'text-baseline',
    label: 'Processing',
  },
  completed: {
    icon: (
      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
      </svg>
    ),
    bg: 'bg-success/10',
    text: 'text-success',
    label: 'Completed',
  },
  failed: {
    icon: (
      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
      </svg>
    ),
    bg: 'bg-danger/10',
    text: 'text-danger',
    label: 'Failed',
  },
  cancelled: {
    icon: (
      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} 
          d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636" 
        />
      </svg>
    ),
    bg: 'bg-subtle',
    text: 'text-ink-muted',
    label: 'Cancelled',
  },
}

export const ExportHistoryList = memo(function ExportHistoryList({
  jobs,
  graphs,
  access = { allowed: true },
  onDownload,
  onDelete,
  onRetry,
  isDownloading = false,
  className = '',
  maxItems,
}: ExportHistoryListProps) {
  const [showAll, setShowAll] = useState(false)
  const { list, reveal } = useFocusRevealed<HTMLUListElement>()
  const listId = useId()
  const displayedJobs = maxItems && !showAll ? jobs.slice(0, maxItems) : jobs

  const handleDownload = useCallback((jobId: string) => {
    onDownload?.(jobId)
  }, [onDownload])

  const handleDelete = useCallback((jobId: string) => {
    onDelete?.(jobId)
  }, [onDelete])

  const handleRetry = useCallback((jobId: string) => {
    onRetry?.(jobId)
  }, [onRetry])

  if (displayedJobs.length === 0) {
    return (
      <div className={`text-center py-8 text-ink-muted ${className}`}>
        <svg className="w-12 h-12 mx-auto mb-3 text-ink-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} 
            d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" 
          />
        </svg>
        <p className="text-sm">No export history</p>
        <p className="text-xs text-ink-muted mt-1">Export jobs will appear here</p>
      </div>
    )
  }

  return (
    <div className={`space-y-2 ${className}`}>
      <ul ref={list} className="space-y-2">
      {displayedJobs.map(job => {
        const status = statusConfig[job.status]
        const isActive = job.status === 'pending' || job.status === 'processing'
        const summary = job.result?.summary
        const { name, since, graph } = graphOf(job, graphs)
        const format = summary?.format ?? 'json'
        // Said in the calendar the file is in. A job from before that was kept is said in
        // the graph's, and a graph that is gone took it along.
        const what = summary?.filters
          ? describeExportFilters(summary.filters, summary.calendar !== undefined ? summary.calendar : graph ? (graph.calendar ?? null) : undefined)
          : summary?.scope === 'filtered'
            ? 'Only some events'
            : 'Everything'

        return (
          <li
            key={job.id}
            className={`
              border rounded-lg p-3 transition-all
              ${isActive ? 'border-baseline/40 bg-baseline/10' : 'border-line'}
            `}
          >
            {/* Header Row */}
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                {/* Status Icon */}
                <span className={`flex-shrink-0 p-1 rounded ${status.bg} ${status.text}`}>
                  {status.icon}
                </span>
                
                <div className="min-w-0">
                  <div id={`${listId}-${job.id}`} className="text-sm font-medium text-ink break-words">{name}</div>
                  {since && <div className="text-xs text-ink-muted break-words">{since}</div>}
                  <div className="text-xs text-ink-muted">
                    <time id={`${listId}-${job.id}-at`} dateTime={job.completedAt ?? job.createdAt}>
                      {new Date(job.completedAt ?? job.createdAt).toLocaleString()}
                    </time>
                  </div>
                </div>
              </div>

              {/* Status Label */}
              <span className={`flex-shrink-0 text-xs px-2 py-0.5 rounded ${status.bg} ${status.text}`}>
                {status.label}
              </span>
            </div>

            {/* Progress Bar (for pending/processing) */}
            {isActive && (
              <div className="mt-3">
                <div className="flex items-center justify-between text-xs text-ink-muted mb-1">
                  <span>Progress</span>
                  <span>{job.progress}%</span>
                </div>
                <div className="h-2 bg-line rounded-full overflow-hidden">
                  <div 
                    className="h-full bg-baseline transition-all duration-300"
                    style={{ width: `${job.progress}%` }}
                  />
                </div>
              </div>
            )}

            {/* Error Message (for failed jobs) */}
            {job.status === 'failed' && job.error && (
              <div className="mt-2 text-xs text-ink bg-danger/10 border border-danger/40 rounded p-2">
                <span className="font-medium">Error:</span> {job.error}
              </div>
            )}

            {/* What the file is and holds */}
            {job.status === 'completed' && summary && (
              <div className="mt-2 text-xs text-ink-secondary">
                <p className="break-words">{what}</p>
                <p>
                  {[
                    EXPORT_FORMATS[format].label,
                    summary.counts && describeExportCounts(summary.counts),
                    summary.size !== undefined && describeSize(summary.size),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              </div>
            )}

            {job.status === 'completed' && summary?.adjustments && (
              <div className="mt-2">
                {format === 'json' ? (
                  <ExportAdjustmentsNotice counts={summary.adjustments} />
                ) : (
                  <DocumentAdjustmentsNotice counts={summary.adjustments} className="text-xs text-ink-secondary" />
                )}
              </div>
            )}

            {/* Warnings (for completed jobs) */}
            {job.status === 'completed' && job.result?.warnings && job.result.warnings.length > 0 && (
              <div className="mt-2 text-xs text-warning">
                {job.result.warnings.length} warning{job.result.warnings.length !== 1 ? 's' : ''}
              </div>
            )}

            {/* Action Buttons */}
            <div className="flex items-center gap-2 mt-3 pt-2 border-t border-line">
              {/* Download button for completed jobs */}
              {job.status === 'completed' && onDownload && (
                <button
                  type="button"
                  // Not `disabled`: the focus would go with it.
                  onClick={() => !isDownloading && handleDownload(job.id)}
                  aria-disabled={isDownloading || undefined}
                  aria-describedby={`${listId}-${job.id} ${listId}-${job.id}-at`}
                  className="px-3 py-1.5 text-xs border border-line bg-card text-ink rounded hover:bg-subtle disabled:opacity-50 aria-disabled:opacity-50 transition-colors flex items-center gap-1"
                  {...gated(access)}
                >
                  <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} 
                      d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" 
                    />
                  </svg>
                  {isDownloading ? 'Downloading...' : 'Download'}
                </button>
              )}

              {/* Retry button for failed jobs */}
              {job.status === 'failed' && onRetry && (
                <button
                  onClick={() => handleRetry(job.id)}
                  className="px-3 py-1.5 text-xs border border-line bg-card text-ink rounded hover:bg-subtle transition-colors flex items-center gap-1"
                >
                  <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} 
                      d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" 
                    />
                  </svg>
                  Retry
                </button>
              )}

              {/* Cancel button for active jobs */}
              {isActive && onDelete && (
                <button
                  onClick={() => handleDelete(job.id)}
                  className="px-3 py-1.5 text-xs text-danger border border-danger/40 rounded hover:bg-danger/10 transition-colors"
                >
                  Cancel
                </button>
              )}

              {/* Delete button for completed/failed/cancelled jobs */}
              {!isActive && onDelete && (
                <button
                  onClick={() => handleDelete(job.id)}
                  className="px-3 py-1.5 text-xs text-ink-muted border border-line rounded hover:bg-subtle transition-colors"
                >
                  Delete
                </button>
              )}
            </div>
          </li>
        )
      })}
      </ul>

      {maxItems && jobs.length > maxItems && (
        <button
          type="button"
          onClick={() => {
            if (!showAll) reveal(maxItems)
            setShowAll(!showAll)
          }}
          aria-expanded={showAll}
          className="w-full rounded py-2 text-center text-xs text-baseline hover:underline"
        >
          {showAll ? 'Show fewer' : `Show ${countNoun(jobs.length - maxItems, 'more export')}`}
        </button>
      )}
    </div>
  )
})

export default ExportHistoryList
