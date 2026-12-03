import type { ReactElement } from 'react'

/**
 * The extraction's `llmError` (the server's `ExtractionResult.llmError`): why
 * the configured language model's reading is missing from the review, or only
 * part of it is there -- a refused key, a retired model, an answer cut off at
 * its token limit. Absent when the model answered, or when none is configured.
 */
export type ModelErrorField = { llmError?: string }

/**
 * Says the language model was not used, and why, above the review. Without it
 * a pattern-only reading looked the same as the model's.
 */
export function ModelErrorNotice({ reason }: { reason: string }): ReactElement {
  return (
    <div className="mb-4 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-ink" role="status" data-testid="model-error-notice">
      <h3 className="font-medium">The language model&apos;s reading is missing, or only partly here</h3>
      <p className="mt-1 text-ink-secondary">What the model could not give was read by pattern instead, or left out. The reason:</p>
      <p className="mt-1 break-words font-mono-code text-xs text-ink-secondary">{reason}</p>
    </div>
  )
}
