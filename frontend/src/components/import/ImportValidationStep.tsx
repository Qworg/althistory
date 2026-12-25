/**
 * ImportValidationStep Component
 * 
 * Shows validation results after parsing the import file.
 */

// React import not needed with new JSX transform
import { useImportAsNewAccess } from '@/hooks/useKeyAccess'
import { ImportValidationResult, GraphCalendar, ImportMode } from '@/types'
import { formatHistoricalDate } from '@/utils/historicalTime'
import { countNoun } from '@/components/branch/branchUi'
import { ImportErrors } from './ImportProblems'
import { ImportWarnings } from './ImportWarnings'
import { NO_NAMES, problemKinds } from './problemWords'

export interface ImportValidationStepProps {
  validation: ImportValidationResult
  onContinue: () => void
  onBack: () => void
  isLoading?: boolean
  /**
   * The incoming file's world calendar (`metadata.calendar`), or null for
   * none: the file's dates are shown in its own years, not the open graph's.
   */
  calendar?: GraphCalendar | null
  /**
   * With a graph to import into: how it is imported, and a change of it. The
   * dates are checked as that mode reads them (a new graph's own calendars,
   * or the target's), so this is where it is chosen.
   */
  mode?: ImportMode
  onModeChange?: (mode: ImportMode) => void
}

const MODE_LABELS: Record<ImportMode, string> = {
  'create-new': 'As a new graph',
  merge: 'Merged into this graph',
  replace: 'Replacing this graph',
}

const MODE_HINTS: Record<ImportMode, string> = {
  'create-new': 'Your other graphs stay as they are.',
  merge: 'Adds what the graph does not have. Where the two differ, you choose; what is the same is left alone.',
  replace: 'Makes the graph match the file. What is not in the file is deleted.',
}

export function ImportValidationStep({
  validation,
  onContinue,
  onBack,
  isLoading = false,
  calendar,
  mode,
  onModeChange,
}: ImportValidationStepProps) {
  const { valid, errors, warnings, summary } = validation
  const asNew = useImportAsNewAccess()
  const problems = problemKinds(errors, NO_NAMES).length
  const notes = problemKinds(warnings, NO_NAMES).length
  const found = [
    ...(problems > 0 ? [countNoun(problems, 'problem')] : []),
    ...(notes > 0 ? [countNoun(notes, 'warning')] : []),
  ].join(' and ')

  return (
    <div className="space-y-6">
      {mode && onModeChange && (
        // Left enabled while a check runs (a later choice replaces it), so
        // keyboard focus stays on the group.
        <fieldset className="rounded-md border border-line p-3" aria-busy={isLoading || undefined}>
          <legend className="px-1 text-sm font-medium text-ink-secondary">Import</legend>
          <div className="space-y-2">
            {(Object.keys(MODE_LABELS) as ImportMode[]).map((option) => (
              // The label reaches over the row, its hint included, for a finger.
              <div key={option} className="relative flex min-h-11 items-start gap-2 text-sm">
                <input
                  type="radio"
                  id={`validation-mode-${option}`}
                  name="validation-mode"
                  value={option}
                  checked={mode === option}
                  disabled={option === 'create-new' && !asNew.allowed}
                  onChange={() => onModeChange(option)}
                  aria-describedby={`validation-mode-${option}-hint`}
                  className="relative z-10 mt-0.5 h-4 w-4 flex-shrink-0 text-baseline border-line focus:ring-selected"
                />
                <div>
                  <label
                    htmlFor={`validation-mode-${option}`}
                    className={`font-medium before:absolute before:inset-0 before:content-[''] ${option === 'create-new' && !asNew.allowed ? 'text-ink-muted' : 'text-ink'}`}
                  >
                    {MODE_LABELS[option]}
                  </label>
                  <p id={`validation-mode-${option}-hint`} className="text-ink-muted">
                    {option === 'create-new' && !asNew.allowed ? asNew.reason : MODE_HINTS[option]}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </fieldset>
      )}
      <div className="text-center">
        <h3 className="text-lg font-medium text-ink">Validation Results</h3>
        <p className="mt-1 text-sm text-ink-muted">
          {valid
            ? 'Your import file passed validation'
            : 'There are issues with your import file'}
        </p>
      </div>

      {/* Status Banner */}
      <div
        className={`rounded-md p-4 ${
          valid ? 'bg-green-50 border border-green-200' : 'bg-red-50 border border-red-200'
        }`}
      >
        <div className="flex">
          <div className="flex-shrink-0">
            {valid ? (
              <svg className="h-5 w-5 text-green-400" fill="currentColor" viewBox="0 0 20 20">
                <path
                  fillRule="evenodd"
                  d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z"
                  clipRule="evenodd"
                />
              </svg>
            ) : (
              <svg className="h-5 w-5 text-red-400" fill="currentColor" viewBox="0 0 20 20">
                <path
                  fillRule="evenodd"
                  d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z"
                  clipRule="evenodd"
                />
              </svg>
            )}
          </div>
          <div className="ml-3">
            <h3
              className={`text-sm font-medium ${valid ? 'text-green-800' : 'text-red-800'}`}
            >
              {valid ? 'Validation Passed' : 'Validation Failed'}
            </h3>
            <p className={`mt-1 text-sm ${valid ? 'text-green-700' : 'text-red-700'}`}>
              {found ? `${found}, listed below.` : 'No problems found.'}
            </p>
          </div>
        </div>
      </div>

      {/* Summary */}
      <div className="bg-subtle rounded-lg p-4">
        <h4 className="text-sm font-medium text-ink mb-3">Import Summary</h4>
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <div>
            <dt className="text-sm text-ink-muted">Events</dt>
            <dd className="text-2xl font-semibold text-ink">{summary.eventCount.toLocaleString('en-US')}</dd>
          </div>
          <div>
            <dt className="text-sm text-ink-muted">Arcs</dt>
            <dd className="text-2xl font-semibold text-ink">{summary.arcCount.toLocaleString('en-US')}</dd>
          </div>
          <div>
            <dt className="text-sm text-ink-muted">Links</dt>
            <dd className="text-2xl font-semibold text-ink">{summary.relationshipCount.toLocaleString('en-US')}</dd>
          </div>
          <div>
            <dt className="text-sm text-ink-muted">Pressures</dt>
            <dd className="text-2xl font-semibold text-ink">{summary.pressureCount.toLocaleString('en-US')}</dd>
          </div>
          {summary.temporalRange && (
            <div className="col-span-full pt-4 border-t border-line">
              <dt className="text-sm text-ink-muted">Time Range</dt>
              <dd className="text-sm text-ink">
                {formatHistoricalDate(summary.temporalRange.start, undefined, calendar ?? null)} -{' '}
                {formatHistoricalDate(summary.temporalRange.end, undefined, calendar ?? null)}
              </dd>
            </div>
          )}
          {summary.actors.length > 0 && (
            <div className="col-span-full min-w-0">
              <dt className="text-sm text-ink-muted">Actors ({summary.actors.length.toLocaleString('en-US')})</dt>
              <dd className="text-sm text-ink truncate">
                {summary.actors.slice(0, 5).join(', ')}
                {summary.actors.length > 5 && ` and ${(summary.actors.length - 5).toLocaleString('en-US')} more`}
              </dd>
            </div>
          )}
        </dl>
      </div>

      <ImportErrors title="Why it cannot be imported" errors={errors} />

      <ImportWarnings warnings={warnings} settleable={mode === 'merge'} />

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
          disabled={!valid || isLoading}
          className="inline-flex items-center px-4 py-2 border border-transparent text-sm font-medium rounded-md shadow-sm text-on-accent bg-baseline hover:bg-baseline/90 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-selected disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {isLoading ? 'Loading...' : 'Continue to Preview'}
        </button>
      </div>
    </div>
  )
}

export default ImportValidationStep
