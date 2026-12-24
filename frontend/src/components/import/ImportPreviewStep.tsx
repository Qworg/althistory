/**
 * ImportPreviewStep Component
 * 
 * Shows what changes will be made by the import.
 */

import { useId } from 'react'
import { useImportAsNewAccess } from '@/hooks/useKeyAccess'
import { ImportPreview, ImportMode, EntityCounts } from '@/types'

export interface ImportPreviewStepProps {
  preview: ImportPreview
  mode: ImportMode
  onModeChange: (mode: ImportMode) => void
  onContinue: () => void
  onBack: () => void
  hasConflicts: boolean
  isLoading?: boolean
}

function CountCard({
  title,
  counts,
  colorClass,
}: {
  title: string
  counts: EntityCounts
  colorClass: string
}) {
  const total = counts.events + counts.arcs + counts.relationships + counts.pressures
  if (total === 0) return null

  return (
    <div className={`rounded-lg p-4 ${colorClass}`}>
      <h4 className="text-sm font-medium mb-2">{title}</h4>
      <div className="grid grid-cols-2 gap-2 text-sm">
        {counts.events > 0 && (
          <div>
            <span className="font-medium">{counts.events}</span> events
          </div>
        )}
        {counts.arcs > 0 && (
          <div>
            <span className="font-medium">{counts.arcs}</span> arcs
          </div>
        )}
        {counts.relationships > 0 && (
          <div>
            <span className="font-medium">{counts.relationships}</span> relationships
          </div>
        )}
        {counts.pressures > 0 && (
          <div>
            <span className="font-medium">{counts.pressures}</span> pressures
          </div>
        )}
      </div>
    </div>
  )
}

const MODE_OPTIONS: ReadonlyArray<{ value: ImportMode; label: string; hint: string }> = [
  { value: 'create-new', label: 'Create New Graph', hint: 'Import into a brand new graph (no conflicts possible)' },
  { value: 'merge', label: 'Merge into Current Graph', hint: 'Add new entities, skip existing ones with same IDs' },
  { value: 'replace', label: 'Replace Current Graph', hint: 'Make this graph match the file. Anything not in the file is deleted.' },
]

/** The keys that move between (and select) radios in a group. */
const ARROW_KEYS: ReadonlySet<string> = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'])

export function ImportPreviewStep({
  preview,
  mode,
  onModeChange,
  onContinue,
  onBack,
  hasConflicts,
  isLoading = false,
}: ImportPreviewStepProps) {
  const { toCreate, toUpdate, toDelete, toSkip, warnings, errors = [] } = preview
  const openCount = preview.conflicts.filter((conflict) => !conflict.identical).length
  const modeHeadingId = useId()
  const asNew = useImportAsNewAccess()

  return (
    <div className="space-y-6">
      <div className="text-center">
        <h3 className="text-lg font-medium text-ink">Import Preview</h3>
        <p className="mt-1 text-sm text-ink-muted">
          Review what changes will be made to your graph
        </p>
      </div>

      {/* Import Mode Selection. While a check of a mode runs the radios are
          busy (aria-disabled), not disabled: a disabled radio drops the
          keyboard focus it holds to the page. A change made meanwhile is
          refused here instead. */}
      <div className="bg-subtle rounded-lg p-4">
        <h4 id={modeHeadingId} className="text-sm font-medium text-ink mb-3">Import Mode</h4>
        <div
          className="space-y-3"
          role="radiogroup"
          aria-labelledby={modeHeadingId}
          aria-busy={isLoading || undefined}
          onKeyDown={(event) => {
            if (isLoading && ARROW_KEYS.has(event.key)) event.preventDefault()
          }}
        >
          {MODE_OPTIONS.map((option) => {
            const withheld = option.value === 'create-new' && !asNew.allowed
            return (
            <label
              key={option.value}
              className={`flex items-start space-x-3 ${isLoading ? 'cursor-wait opacity-60' : withheld ? 'cursor-not-allowed' : 'cursor-pointer'}`}
            >
              <input
                type="radio"
                name="mode"
                value={option.value}
                checked={mode === option.value}
                disabled={withheld}
                onChange={() => {
                  if (!isLoading) onModeChange(option.value)
                }}
                onClick={(event) => {
                  if (isLoading) event.preventDefault()
                }}
                className="mt-1 h-4 w-4 text-baseline border-line focus:ring-selected"
                aria-disabled={isLoading || undefined}
              />
              <div>
                <span className={`block text-sm font-medium ${withheld ? 'text-ink-muted' : 'text-ink'}`}>{option.label}</span>
                <span className="block text-sm text-ink-muted">{withheld ? asNew.reason : option.hint}</span>
              </div>
            </label>
            )
          })}
        </div>
      </div>

      {/* Change Summary */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <CountCard
          title="To Create"
          counts={toCreate}
          colorClass="bg-green-50 text-green-800"
        />
        <CountCard
          // A replace makes each of these again as the file has it, changed or not.
          title={mode === 'replace' ? 'Already in the graph' : 'To Update'}
          counts={toUpdate}
          colorClass="bg-blue-50 text-blue-800"
        />
        <CountCard
          title="To Delete"
          counts={toDelete}
          colorClass="bg-red-50 text-red-800"
        />
        {toSkip && (
          <CountCard
            title="Already in the Graph, Kept"
            counts={toSkip}
            colorClass="bg-subtle text-ink-secondary"
          />
        )}
      </div>

      {/* No Changes Message */}
      {toCreate.events + toCreate.arcs + toCreate.relationships + toCreate.pressures === 0 &&
        toUpdate.events + toUpdate.arcs + toUpdate.relationships + toUpdate.pressures === 0 &&
        toDelete.events + toDelete.arcs + toDelete.relationships + toDelete.pressures === 0 && (
          <div className="bg-subtle rounded-lg p-4 text-center text-ink-muted">
            No changes will be made with current settings
          </div>
        )}

      {/* Conflicts Warning */}
      {hasConflicts && (
        <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-4">
          <div className="flex">
            <svg
              className="h-5 w-5 text-yellow-400"
              fill="currentColor"
              viewBox="0 0 20 20"
            >
              <path
                fillRule="evenodd"
                d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z"
                clipRule="evenodd"
              />
            </svg>
            <div className="ml-3">
              <h3 className="text-sm font-medium text-yellow-800">
                Conflicts Detected
              </h3>
              <p className="mt-1 text-sm text-yellow-700">
                There are {openCount} conflict(s) that need to be resolved before importing.
                The counts above keep the graph's version of each; your choices can change them.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Why it would be refused as it stands */}
      {errors.length > 0 && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-4">
          <h4 className="text-sm font-medium text-red-800 mb-2">
            {hasConflicts ? 'Would be refused if every conflict is skipped' : 'This import would be refused'}
          </h4>
          <ul className="space-y-1 text-sm text-red-700 max-h-32 overflow-y-auto">
            {errors.slice(0, 5).map((error, index) => (
              <li key={index}>{error.message}</li>
            ))}
            {errors.length > 5 && <li>And {errors.length - 5} more</li>}
          </ul>
        </div>
      )}

      {/* Warnings */}
      {warnings.length > 0 && (
        <div className="bg-yellow-50 rounded-lg p-4">
          <h4 className="text-sm font-medium text-yellow-800 mb-2">
            Warnings ({warnings.length})
          </h4>
          <ul className="space-y-1 text-sm text-yellow-700 max-h-32 overflow-y-auto">
            {warnings.slice(0, 5).map((warning, index) => (
              <li key={index}>
                {warning.code}: {warning.message}
              </li>
            ))}
            {warnings.length > 5 && (
              <li className="text-yellow-600">
                And {warnings.length - 5} more warnings...
              </li>
            )}
          </ul>
        </div>
      )}

      {/* Actions */}
      <div className="flex justify-between pt-4 border-t border-line">
        <button
          type="button"
          onClick={onBack}
          disabled={isLoading}
          className="inline-flex items-center px-4 py-2 border border-line text-sm font-medium rounded-md text-ink-secondary bg-card hover:bg-subtle focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-selected disabled:opacity-50"
        >
          Back
        </button>
        <button
          type="button"
          onClick={onContinue}
          disabled={isLoading}
          className="inline-flex items-center px-4 py-2 border border-transparent text-sm font-medium rounded-md shadow-sm text-on-accent bg-baseline hover:bg-baseline/90 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-selected disabled:opacity-50"
        >
          {isLoading ? 'Loading...' : hasConflicts ? 'Resolve Conflicts' : 'Continue to Import'}
        </button>
      </div>
    </div>
  )
}

export default ImportPreviewStep
