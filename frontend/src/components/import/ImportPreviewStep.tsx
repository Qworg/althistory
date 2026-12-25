/**
 * ImportPreviewStep Component
 * 
 * Shows what changes will be made by the import.
 */

import { ImportPreview, ImportMode } from '@/types'
import { CountRows } from './CountRows'
import { countNoun } from '@/components/branch/branchUi'
import { ImportErrors } from './ImportProblems'
import { ImportWarnings } from './ImportWarnings'

export interface ImportPreviewStepProps {
  preview: ImportPreview
  mode: ImportMode
  onContinue: () => void
  onBack: () => void
  hasConflicts: boolean
  isLoading?: boolean
}

export function ImportPreviewStep({
  preview,
  mode,
  onContinue,
  onBack,
  hasConflicts,
  isLoading = false,
}: ImportPreviewStepProps) {
  const { toCreate, toUpdate, toDelete, toSkip, warnings, errors = [] } = preview
  const openCount = preview.conflicts.filter((conflict) => !conflict.identical).length

  return (
    <div className="space-y-6">
      <div className="text-center">
        <h3 className="text-lg font-medium text-ink">Import Preview</h3>
        <p className="mt-1 text-sm text-ink-muted">
          {mode === 'create-new' ? 'What the new graph will have. Your other graphs stay as they are.' : 'Review what changes will be made to your graph'}
        </p>
      </div>

      {/* The mode, chosen on the step before, is in the wizard's header. */}
      <div className="rounded-lg bg-subtle px-4 py-2">
        <CountRows
          rows={[
            ['To Create', toCreate],
            // A replace makes each of these again as the file has it, changed or not.
            [mode === 'replace' ? 'Already in the graph' : 'To Update', toUpdate],
            ['To Delete', toDelete],
            ['Already in the Graph, Kept', toSkip],
          ]}
        />
      </div>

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
                {countNoun(openCount, 'record')} in the file {openCount === 1 ? 'differs from the graph’s and needs' : 'differ from the graph’s and need'} your
                choice before importing. The counts above keep the graph’s version; your choices can change them.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Why it would be refused as it stands */}
      <ImportErrors
        title={hasConflicts ? 'Would be refused if every conflict is skipped' : 'This import would be refused'}
        errors={errors}
      />

      <ImportWarnings warnings={warnings} settleable={hasConflicts} />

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
