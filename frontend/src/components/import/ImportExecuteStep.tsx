/**
 * ImportExecuteStep Component
 * 
 * Executes the import and shows progress/results.
 */

// React import not needed with new JSX transform
import { ImportResult, EntityCounts } from '@/types'
import { ImportWarnings } from './ImportWarnings'
import { NoCausesHint } from './NoCausesHint'
import { RestoreReplaced } from './RestoreReplaced'

export interface ImportExecuteStepProps {
  isExecuting: boolean
  progress: number
  result: ImportResult | null
  error: string | null
  onExecute: () => void
  onBack: () => void
  onComplete: () => void
  /** FIX #17: Optional cancel handler for async imports */
  onCancel?: () => void
  /** FIX #17: Whether cancellation is in progress */
  isCancelling?: boolean
  /** The import is saving its result and will finish: Cancel is no longer offered. */
  isTooLateToCancel?: boolean
  /** The last attempt was cancelled, and imported nothing. */
  isCancelled?: boolean
  /** While the records are being written: how many of them are. */
  records?: { done: number; total: number } | null
  /** What the import is doing, in the server's words, when it is not counting records. */
  doing?: string | null
  /** Set when the import makes a new graph: what it will be called, and hold. */
  newGraph?: { name: string; counts: EntityCounts } | null
  /** The graph it is merged into, or replaces. */
  targetName?: string
  /** Opens the graph the import made. */
  onOpenGraph?: () => void
  isOpening?: boolean
  /** Why the imported graph could not be opened. */
  openError?: string | null
  /** Set when the import replaces a graph: the last step then says what that deletes, and where the current state is kept. */
  replaces?: { graphName: string; deletes: EntityCounts; currentVersion: number | null } | null
}

/** "19 events, 4 arcs and 26 links", leaving out what there is none of; null when there is nothing. */
function listed({ events, arcs, relationships, pressures }: EntityCounts): string | null {
  const parts = (
    [
      [events, 'event', 'events'],
      [arcs, 'arc', 'arcs'],
      [relationships, 'link', 'links'],
      [pressures, 'pressure', 'pressures'],
    ] as const
  )
    .filter(([count]) => count > 0)
    .map(([count, one, many]) => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`)
  if (parts.length === 0) return null
  return parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]!}`
}

/** What replacing a graph does to it, said before it is done. */
function ReplaceWarning({ graphName, deletes, currentVersion }: NonNullable<ImportExecuteStepProps['replaces']>) {
  const going = listed(deletes)
  const count = deletes.events + deletes.arcs + deletes.relationships + deletes.pressures
  return (
    <div className="rounded-lg border border-danger/40 bg-danger/10 p-4 text-sm text-ink">
      <p className="font-medium">
        {going
          ? `This deletes ${going} that ${count === 1 ? 'is' : 'are'} not in the file.`
          : 'Nothing is deleted: everything in the graph is in the file too.'}
      </p>
      <p className="mt-1 text-ink-secondary">
        What the file and “{graphName}” both hold is made as the file has it. The current state stays in Version history
        {currentVersion !== null ? ` (version ${currentVersion})` : ''}.
      </p>
    </div>
  )
}

function CountSummary({ title, counts }: { title: string; counts: EntityCounts }) {
  const total = counts.events + counts.arcs + counts.relationships + counts.pressures
  if (total === 0) return null

  return (
    <div className="flex justify-between items-center py-2">
      <span className="text-sm text-ink-secondary">{title}</span>
      <div className="flex space-x-3 text-sm">
        {counts.events > 0 && (
          <span>
            <span className="font-medium">{counts.events}</span> events
          </span>
        )}
        {counts.arcs > 0 && (
          <span>
            <span className="font-medium">{counts.arcs}</span> arcs
          </span>
        )}
        {counts.relationships > 0 && (
          <span>
            <span className="font-medium">{counts.relationships}</span> relationships
          </span>
        )}
        {counts.pressures > 0 && (
          <span>
            <span className="font-medium">{counts.pressures}</span> pressures
          </span>
        )}
      </div>
    </div>
  )
}

export function ImportExecuteStep({
  isExecuting,
  progress,
  result,
  error,
  onExecute,
  onBack,
  onComplete,
  onCancel,
  isCancelling = false,
  replaces = null,
  isTooLateToCancel = false,
  isCancelled = false,
  records = null,
  doing = null,
  newGraph = null,
  targetName,
  onOpenGraph,
  isOpening = false,
  openError = null,
}: ImportExecuteStepProps) {
  const hasStarted = isExecuting || result !== null || error !== null
  const isSuccess = result?.success === true
  const isFailed = result?.success === false || error !== null
  const opens = isSuccess && newGraph !== null && onOpenGraph !== undefined
  const target = targetName ? `“${targetName}”` : 'the open graph'

  return (
    <div className="space-y-6">
      <div className="text-center">
        <h3 className="text-lg font-medium text-ink">
          {!hasStarted &&
            (isCancelled ? 'Import Cancelled' : replaces ? `Replace “${replaces.graphName}”?` : 'Ready to Import')}
          {isExecuting && 'Importing...'}
          {isSuccess && 'Import Complete'}
          {isFailed && 'Import Failed'}
        </h3>
        <p className="mt-1 text-sm text-ink-muted">
          {!hasStarted &&
            (isCancelled
              ? 'Nothing was imported. Your graphs are as they were.'
              : !replaces && 'Click the button below to start the import process')}
          {isExecuting && 'Please wait while your data is being imported'}
          {isSuccess && 'Your data has been successfully imported'}
          {isFailed && 'There was an error during the import process'}
        </p>
      </div>

      {/* Progress Bar (during execution) */}
      {isExecuting && (
        <div className="space-y-2">
          {/* FIX #8: Handle indeterminate progress (-1) for sync imports */}
          {progress === -1 ? (
            <>
              <div className="flex justify-between gap-3 text-sm text-ink-secondary">
                <span>Processing...</span>
              </div>
              <div className="w-full bg-line rounded-full h-3 overflow-hidden" role="progressbar" aria-label="Import in progress">
                <div
                  className="bg-baseline h-3 rounded-full animate-pulse"
                  style={{ width: '100%' }}
                />
              </div>
              <p className="text-sm text-ink-muted text-center">
                Importing data...
              </p>
            </>
          ) : (
            <>
              <div className="flex justify-between gap-3 text-sm text-ink-secondary">
                <span>Progress</span>
                <span>{progress}%</span>
              </div>
              <div className="w-full bg-line rounded-full h-3" role="progressbar" aria-label="Import in progress" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
                <div
                  className="bg-baseline h-3 rounded-full transition-all duration-300"
                  style={{ width: `${progress}%` }}
                />
              </div>
              <p className="text-sm text-ink-muted text-center">
                {isCancelling
                  ? 'Cancelling import...'
                  : isTooLateToCancel
                  ? 'Too late to cancel: the import is being saved and will finish.'
                  : records
                  ? `${records.done.toLocaleString('en-US')} of ${records.total.toLocaleString('en-US')} records`
                  : (doing ?? 'Processing entities...')}
              </p>
              {/* FIX #17: Cancel button for async imports */}
              {onCancel && !isCancelling && !isTooLateToCancel && (
                <div className="flex justify-center mt-2">
                  <button
                    type="button"
                    onClick={onCancel}
                    className="inline-flex items-center px-3 py-1 border border-red-300 text-sm font-medium rounded-md text-red-700 bg-card hover:bg-red-50 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-danger"
                  >
                    Cancel Import
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Success State */}
      {isSuccess && result && (
        <div className="space-y-4">
          <div className="bg-green-50 border border-green-200 rounded-lg p-4">
            <div className="flex">
              <svg
                className="h-5 w-5 text-green-400"
                fill="currentColor"
                viewBox="0 0 20 20"
              >
                <path
                  fillRule="evenodd"
                  d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z"
                  clipRule="evenodd"
                />
              </svg>
              <div className="ml-3">
                <h3 className="text-sm font-medium text-green-800">
                  Import Successful
                </h3>
                <p className="mt-1 text-sm text-green-700">
                  {newGraph
                    ? `The new graph “${newGraph.name}” is ready. It is not open yet.`
                    : `Saved as version ${result.graphVersion} of ${target}. The state before it stays in Version history.`}
                </p>
              </div>
            </div>
          </div>

          {/* Import Summary */}
          <div className="bg-subtle rounded-lg p-4">
            <h4 className="text-sm font-medium text-ink mb-3">Import Summary</h4>
            <div className="divide-y divide-line">
              <CountSummary title="Imported" counts={result.imported} />
              <CountSummary title="Skipped" counts={result.skipped} />
              {result.deleted && <CountSummary title="Deleted" counts={result.deleted} />}
            </div>
            <NoCausesHint imported={result.imported} skipped={result.skipped} />
          </div>

          {/* A replace can be taken back: the graph as it was is the version before. */}
          {replaces && <RestoreReplaced graphId={result.graphId} version={result.graphVersion - 1} />}

          <ImportWarnings warnings={result.warnings} />
        </div>
      )}

      {/* Error State */}
      {isFailed && (
        <div className="space-y-4">
          <div className="bg-red-50 border border-red-200 rounded-lg p-4">
            <div className="flex">
              <svg
                className="h-5 w-5 text-red-400"
                fill="currentColor"
                viewBox="0 0 20 20"
              >
                <path
                  fillRule="evenodd"
                  d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z"
                  clipRule="evenodd"
                />
              </svg>
              <div className="ml-3">
                <h3 className="text-sm font-medium text-red-800">Import Failed</h3>
                {error && (
                  <p className="mt-1 text-sm text-red-700">{error}</p>
                )}
              </div>
            </div>
          </div>

          {/* Detailed Errors */}
          {result?.errors && result.errors.length > 0 && (
            <div className="bg-red-50 rounded-lg p-4">
              <h4 className="text-sm font-medium text-red-800 mb-2">
                Errors ({result.errors.length})
              </h4>
              <ul className="space-y-2 text-sm text-red-700 max-h-48 overflow-y-auto">
                {result.errors.map((err, index) => (
                  <li key={index} className="flex items-start space-x-2">
                    <span className="font-medium">{err.code}:</span>
                    <span>{err.message}</span>
                    <span className="text-red-500 text-xs">{err.path}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* Pre-execute State */}
      {/* Also after a cancelled attempt: the button below replaces the graph all the same. */}
      {!hasStarted && replaces && <ReplaceWarning {...replaces} />}
      {!hasStarted && !replaces && !isCancelled && (
        <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
          <div className="flex">
            <svg
              className="h-5 w-5 text-blue-400"
              fill="currentColor"
              viewBox="0 0 20 20"
            >
              <path
                fillRule="evenodd"
                d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z"
                clipRule="evenodd"
              />
            </svg>
            <div className="ml-3">
              <h3 className="text-sm font-medium text-blue-800">Ready to Import</h3>
              <p className="mt-1 text-sm text-blue-700">
                {newGraph
                  ? `This makes a new graph, “${newGraph.name}”${listed(newGraph.counts) ? `, with ${listed(newGraph.counts)}` : ''}. Your other graphs stay as they are.`
                  : `This brings the file into ${target} and saves it as a new version. The current state stays in Version history.`}
              </p>
            </div>
          </div>
        </div>
      )}

      {openError && (
        <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-ink">
          {openError}
        </p>
      )}

      {/* Actions */}
      <div className="flex flex-wrap justify-between gap-3 pt-4 border-t border-line">
        <button
          type="button"
          onClick={onBack}
          disabled={isExecuting || isOpening}
          className="inline-flex items-center px-4 py-2 border border-line text-sm font-medium rounded-md text-ink-secondary bg-card hover:bg-subtle focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-selected disabled:opacity-50"
        >
          {/* It goes back one step: after a failure, to the choices that made it. */}
          {isSuccess ? 'Start Over' : 'Back'}
        </button>

        {!hasStarted && (
          <button
            type="button"
            onClick={onExecute}
            className={`inline-flex items-center px-4 py-2 border border-transparent text-sm font-medium rounded-md shadow-sm text-on-accent focus:outline-none focus:ring-2 focus:ring-offset-2 ${
              replaces ? 'bg-danger hover:bg-danger/90 focus:ring-danger' : 'bg-success hover:bg-success/90 focus:ring-green-500'
            }`}
          >
            {replaces ? 'Replace graph' : isCancelled ? 'Import Again' : 'Start Import'}
          </button>
        )}

        {opens && (
          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              onClick={onComplete}
              disabled={isOpening}
              className="inline-flex items-center px-4 py-2 border border-line text-sm font-medium rounded-md text-ink-secondary bg-card hover:bg-subtle focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-selected disabled:opacity-50"
            >
              Not now
            </button>
            <button
              type="button"
              onClick={onOpenGraph}
              disabled={isOpening}
              className="inline-flex items-center px-4 py-2 border border-transparent text-sm font-medium rounded-md shadow-sm text-on-accent bg-baseline hover:bg-baseline/90 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-selected disabled:opacity-50"
            >
              {isOpening ? 'Opening…' : 'Open the imported graph'}
            </button>
          </div>
        )}

        {isSuccess && !opens && (
          <button
            type="button"
            onClick={onComplete}
            className="inline-flex items-center px-4 py-2 border border-transparent text-sm font-medium rounded-md shadow-sm text-on-accent bg-baseline hover:bg-baseline/90 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-selected"
          >
            Done
          </button>
        )}

        {isFailed && (
          <button
            type="button"
            onClick={onExecute}
            disabled={isExecuting}
            className="inline-flex items-center px-4 py-2 border border-transparent text-sm font-medium rounded-md shadow-sm text-on-accent bg-baseline hover:bg-baseline/90 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-selected disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Retry Import
          </button>
        )}
      </div>
    </div>
  )
}

export default ImportExecuteStep
