/**
 * ImportConflictStep Component
 * 
 * Allows users to resolve conflicts before importing.
 */

import { ImportConflict, ConflictResolution } from '@/types'
import { countNoun } from '@/components/branch/branchUi'
import { ConflictResolutionRow } from './ConflictResolutionRow'

const plain = (count: number) => count.toLocaleString('en-US')

export interface ImportConflictStepProps {
  conflicts: ImportConflict[]
  resolutions: Record<string, ConflictResolution>
  onResolve: (conflictId: string, resolution: ConflictResolution) => void
  onResolveAll: (resolution: ConflictResolution) => void
  onContinue: () => void
  onBack: () => void
  isLoading?: boolean
}

export function ImportConflictStep({
  conflicts,
  resolutions,
  onResolve,
  onResolveAll,
  onContinue,
  onBack,
  isLoading = false,
}: ImportConflictStepProps) {
  const errorConflicts = conflicts.filter((c) => c.severity === 'error')
  const warningConflicts = conflicts.filter((c) => c.severity === 'warning')
  
  const resolvedCount = Object.keys(resolutions).length
  const errorResolvedCount = errorConflicts.filter((c) => resolutions[c.id]).length
  const allErrorsResolved = errorResolvedCount === errorConflicts.length
  
  const canContinue = allErrorsResolved

  // Calculate progress percentage safely
  const progressPercent = conflicts.length > 0 
    ? Math.round((resolvedCount / conflicts.length) * 100) 
    : 100

  return (
    <div className="space-y-6">
      <div className="text-center">
        <h3 className="text-lg font-medium text-ink">Resolve Conflicts</h3>
        <p className="mt-1 text-sm text-ink-muted">
          {countNoun(conflicts.length, 'record')} in the file {conflicts.length === 1 ? 'clashes' : 'clash'} with the graph. Skip
          keeps the graph’s version, Overwrite takes the file’s, Rename keeps both.
        </p>
      </div>

      {/* Progress */}
      <div className="bg-subtle rounded-lg p-4">
        <div className="flex items-center justify-between mb-2">
          <span className="text-sm font-medium text-ink-secondary">Resolution Progress</span>
          <span className="text-sm text-ink-muted">
            {plain(resolvedCount)} / {plain(conflicts.length)} resolved
          </span>
        </div>
        <div className="w-full bg-line rounded-full h-2">
          <div
            className={`h-2 rounded-full transition-all ${
              allErrorsResolved ? 'bg-success' : 'bg-baseline'
            }`}
            style={{ width: `${progressPercent}%` }}
          />
        </div>
        {!allErrorsResolved && errorConflicts.length > 0 && (
          <p className="mt-2 text-xs text-ink-secondary">
            {plain(errorConflicts.length - errorResolvedCount)} still to choose
          </p>
        )}
      </div>

      {/* Bulk Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 bg-subtle rounded-lg p-3">
        <span className="text-sm text-ink-secondary">Apply to all conflicts:</span>
        <div className="flex space-x-2">
          <button
            type="button"
            onClick={() => onResolveAll('skip')}
            disabled={isLoading}
            className="px-3 py-1 text-sm bg-subtle text-ink-secondary hover:bg-line rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Skip All
          </button>
          <button
            type="button"
            onClick={() => onResolveAll('overwrite')}
            disabled={isLoading}
            className="px-3 py-1 text-sm bg-subtle text-ink-secondary hover:bg-line rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Overwrite All
          </button>
          <button
            type="button"
            onClick={() => onResolveAll('rename')}
            disabled={isLoading}
            className="px-3 py-1 text-sm bg-subtle text-ink-secondary hover:bg-line rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Rename All
          </button>
        </div>
      </div>

      {/* Error Conflicts */}
      {errorConflicts.length > 0 && (
        <div>
          <h4 className="text-sm font-medium text-ink mb-2">
            Needs a choice ({plain(errorConflicts.length)})
          </h4>
          <div className="space-y-3 max-h-64 overflow-y-auto">
            {errorConflicts.map((conflict) => (
              <ConflictResolutionRow
                key={conflict.id}
                conflict={conflict}
                resolution={resolutions[conflict.id]}
                onResolve={(resolution) => onResolve(conflict.id, resolution)}
                disabled={isLoading}
              />
            ))}
          </div>
        </div>
      )}

      {/* Warning Conflicts */}
      {warningConflicts.length > 0 && (
        <div>
          <h4 className="text-sm font-medium text-ink mb-2">
            Optional ({plain(warningConflicts.length)})
          </h4>
          <div className="space-y-3 max-h-64 overflow-y-auto">
            {warningConflicts.map((conflict) => (
              <ConflictResolutionRow
                key={conflict.id}
                conflict={conflict}
                resolution={resolutions[conflict.id]}
                onResolve={(resolution) => onResolve(conflict.id, resolution)}
                disabled={isLoading}
              />
            ))}
          </div>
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
          disabled={!canContinue || isLoading}
          className="inline-flex items-center px-4 py-2 border border-transparent text-sm font-medium rounded-md shadow-sm text-on-accent bg-baseline hover:bg-baseline/90 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-selected disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {isLoading ? 'Loading...' : 'Continue to Import'}
        </button>
      </div>
    </div>
  )
}

export default ImportConflictStep
