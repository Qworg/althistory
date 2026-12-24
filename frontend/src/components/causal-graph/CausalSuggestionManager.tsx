import { gated, useKeyAccess } from '@/hooks/useKeyAccess'
import React, { useState, useCallback, useMemo, useRef, useEffect } from 'react'
import { DialogNotices } from '@/components/modals/DialogNotices'
import { Portal } from '@/components/ui/Portal'
import { useDialog } from '@/components/modals/useDialog'
import { Event, CausalSuggestion } from '@/types'
import { SuggestionWithState, SuggestionFeedback } from '@/hooks/useCausalSuggestions'
import {
  getConfidenceStyle,
  getFeedbackRatingStyle,
  formatRatingForDisplay,
  createInitialFeedback,
  FEEDBACK_RATING_OPTIONS
} from '@/utils/suggestionManagerUtils'
import { formatEventDate } from '@/utils/historicalTime'

/**
 * The Suggest Links panel: it shows the suggestions it is given and says what
 * the person chose. It neither loads nor saves anything; `useCausalSuggestions`
 * does, once. (It used to load its own copy and create the link itself, then
 * hand the suggestion on to the hook, which created it a second time.)
 */
export interface CausalSuggestionManagerProps {
  className?: string
  /** The suggestions to list: hidden ones are counted, not listed. */
  suggestions: SuggestionWithState[]
  /**
   * The graph's events, to describe each end of a suggested link (the view's
   * query data; the global store holds no events, #95).
   */
  events: readonly Event[]
  /** May return a promise; a failure is the caller's to report. */
  onSuggestionAccept?: (suggestion: CausalSuggestion) => unknown
  onSuggestionReject?: (suggestion: CausalSuggestion) => void
  onSuggestionFeedback?: (suggestion: CausalSuggestion, feedback: SuggestionFeedback) => void
  onSuggestionHide?: (suggestion: CausalSuggestion) => void
  onShowAllSuggestions?: () => void
  /** The suggestion rejected last, offered to be taken back. */
  recentlyRejected?: CausalSuggestion | null
  /**
   * Take the rejection back. May return a promise of whether it was; a
   * failure is the caller's to report, and leaves Undo offered.
   */
  onUndoReject?: (suggestion: CausalSuggestion) => unknown
}

/** The longest comment or note the server keeps (its own limit). */
const SUGGESTION_FEEDBACK_TEXT_LIMIT = 500

const TYPE_LABELS: Record<CausalSuggestion['relationship_type'], string> = {
  direct: 'Direct',
  indirect: 'Indirect',
  contributory: 'Contributory'
}

export const CausalSuggestionManager: React.FC<CausalSuggestionManagerProps> = ({
  className = '',
  suggestions,
  events,
  onSuggestionAccept,
  onSuggestionReject,
  onSuggestionFeedback,
  onSuggestionHide,
  onShowAllSuggestions,
  recentlyRejected = null,
  onUndoReject
}) => {
  const linking = useKeyAccess('write:relationships')
  const [selectedSuggestion, setSelectedSuggestion] = useState<SuggestionWithState | null>(null)
  const [showFeedbackModal, setShowFeedbackModal] = useState(false)
  const [feedbackForm, setFeedbackForm] = useState<SuggestionFeedback>(createInitialFeedback())

  const eventsById = useMemo(() => {
    const index = new Map<string, Event>()
    for (const event of events) index.set(event.id, event)
    return index
  }, [events])

  const acceptSuggestion = useCallback((suggestion: SuggestionWithState) => {
    // The hook reports a failure itself; it is not left unhandled here.
    void Promise.resolve(onSuggestionAccept?.(suggestion)).catch(() => undefined)
  }, [onSuggestionAccept])

  // The suggestion whose rejection could not be taken back (Undo stays).
  const [undoFailedFor, setUndoFailedFor] = useState<string | null>(null)
  // The suggestion an undo brought back, to move the focus to once it is listed.
  const [focusAfterUndo, setFocusAfterUndo] = useState<string | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  // An undo on its way: another click waits for it rather than failing.
  const undoingRef = useRef(false)
  const [undoing, setUndoing] = useState(false)

  const undoReject = useCallback((suggestion: CausalSuggestion) => {
    if (undoingRef.current) return
    undoingRef.current = true
    setUndoing(true)
    setUndoFailedFor(null)
    void Promise.resolve(onUndoReject?.(suggestion))
      .then(undone => {
        if (undone === false) setUndoFailedFor(suggestion.id)
        else setFocusAfterUndo(suggestion.id)
      })
      .catch(() => setUndoFailedFor(suggestion.id))
      .finally(() => {
        undoingRef.current = false
        setUndoing(false)
      })
  }, [onUndoReject])

  // The Undo button goes once it has worked: the focus goes to the suggestion
  // it brought back, or to the panel, not to the page.
  useEffect(() => {
    if (!focusAfterUndo) return
    const row = rowRefs.current.get(focusAfterUndo)
    ;(row ?? panelRef.current)?.focus()
    setFocusAfterUndo(null)
  }, [focusAfterUndo, suggestions])

  // Show feedback modal for a suggestion
  const showFeedbackForSuggestion = useCallback((suggestion: SuggestionWithState) => {
    setSelectedSuggestion(suggestion)
    setFeedbackForm(createInitialFeedback())
    setShowFeedbackModal(true)
  }, [])

  // Submit feedback for a suggestion
  const submitFeedback = useCallback(() => {
    if (!selectedSuggestion) return
    onSuggestionFeedback?.(selectedSuggestion, feedbackForm)
    setShowFeedbackModal(false)
    setSelectedSuggestion(null)
  }, [selectedSuggestion, feedbackForm, onSuggestionFeedback])

  const closeFeedback = useCallback(() => {
    setShowFeedbackModal(false)
    setSelectedSuggestion(null)
  }, [])
  // Focus in and back to the Feedback button, Tab kept inside, Escape closes.
  const feedbackDialogRef = useDialog(showFeedbackModal && !!selectedSuggestion, closeFeedback)

  // Filter visible suggestions
  const visibleSuggestions = suggestions.filter(s => s.isVisible)
  const hiddenSuggestions = suggestions.filter(s => !s.isVisible)

  if (suggestions.length === 0 && !recentlyRejected) {
    return null
  }

  return (
    <div className={`causal-suggestion-manager ${className}`}>
      {/* Suggestions Panel */}
      <div
        ref={panelRef}
        tabIndex={-1}
        aria-label="Suggested links"
        className="bg-card border border-line rounded-lg shadow-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
      >
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b border-line">
          <div className="flex items-center space-x-3">
            <div className="w-3 h-3 bg-selected rounded-full animate-pulse"></div>
            <h3 className="font-display text-xl font-semibold text-ink">AI Suggestions</h3>
          </div>
          <div className="flex items-center space-x-2 text-sm text-ink-secondary">
            <span>{visibleSuggestions.length} {visibleSuggestions.length === 1 ? 'suggestion' : 'suggestions'}</span>
            {hiddenSuggestions.length > 0 && (
              <button
                onClick={onShowAllSuggestions}
                className="text-ink-secondary hover:text-ink underline focus:outline-none focus-visible:ring-2 focus-visible:ring-selected rounded"
              >
                Show {hiddenSuggestions.length} hidden
              </button>
            )}
          </div>
        </div>

        {/* What was just rejected, and the way back. Always mounted, so a
            screen reader hears it arrive. */}
        <div role="status" aria-live="polite">
          {onUndoReject && recentlyRejected && (
            <div className="flex items-center gap-2 px-4 py-2 border-b border-line bg-subtle text-sm text-ink-secondary">
              <span>Rejected</span>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                aria-disabled={undoing || undefined}
                onClick={() => undoReject(recentlyRejected)}
                className="font-medium text-ink underline hover:no-underline focus:outline-none focus-visible:ring-2 focus-visible:ring-selected rounded"
              >
                Undo
              </button>
              {undoFailedFor === recentlyRejected.id && (
                <span className="text-danger">Could not undo. Try again.</span>
              )}
            </div>
          )}
        </div>

        {/* Suggestions List */}
        <div className="max-h-96 overflow-y-auto">
          {visibleSuggestions.map((suggestion) => {
            const causeEvent = eventsById.get(suggestion.cause_event_id)
            const effectEvent = eventsById.get(suggestion.effect_event_id)

            if (!causeEvent || !effectEvent) return null

            return (
              <div
                key={suggestion.id}
                ref={element => {
                  if (element) rowRefs.current.set(suggestion.id, element)
                  else rowRefs.current.delete(suggestion.id)
                }}
                tabIndex={-1}
                data-suggestion-id={suggestion.id}
                className="p-4 border-b border-line hover:bg-subtle transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-selected"
              >
                {/* Suggestion Header */}
                <div className="flex items-start justify-between mb-3">
                  <div className="flex-grow">
                    <div className="flex items-center space-x-2 mb-1">
                      <span className="text-sm font-medium text-ink">
                        Suggested Causal Link
                      </span>
                      <div className="flex items-center space-x-1">
                        <div className="w-2 h-2 bg-selected rounded-full" aria-hidden="true"></div>
                        <span className="text-xs text-ink-muted">AI Generated</span>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2 text-xs text-ink-muted">
                      <span>Confidence: {(suggestion.confidence * 100).toFixed(0)}%</span>
                      <span>Weight: {suggestion.suggested_weight.toFixed(2)}</span>
                      <span>Type: {TYPE_LABELS[suggestion.relationship_type] ?? suggestion.relationship_type}</span>
                    </div>
                  </div>
                  <div className="flex items-center space-x-1">
                    <button
                      onClick={() => onSuggestionHide?.(suggestion)}
                      className="p-1 text-ink-muted hover:text-ink transition-colors"
                      title="Hide suggestion"
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                      </svg>
                    </button>
                  </div>
                </div>

                {/* Causal Relationship Visualization */}
                <div className="mb-3">
                  <div className="flex items-center space-x-3">
                    {/* Cause Event */}
                    <div className="flex-1 min-w-0 p-2 bg-subtle rounded-lg border border-line border-l-4 border-l-baseline">
                      <div className="text-xs text-ink-muted">Cause</div>
                      <div className="text-sm font-medium text-ink">
                        {causeEvent.actor} → {causeEvent.target}
                      </div>
                      <div className="text-xs text-ink-secondary truncate">
                        {causeEvent.description}
                      </div>
                      <div className="text-xs text-ink-muted font-mono-code mt-1">
                        {formatEventDate(causeEvent)}
                      </div>
                    </div>

                    {/* Arrow */}
                    <div className="flex-shrink-0 text-ink-muted" aria-hidden="true">
                      <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 7l5 5m0 0l-5 5m5-5H6" />
                      </svg>
                    </div>

                    {/* Effect Event */}
                    <div className="flex-1 min-w-0 p-2 bg-subtle rounded-lg border border-line border-l-4 border-l-divergence">
                      <div className="text-xs text-ink-muted">Effect</div>
                      <div className="text-sm font-medium text-ink">
                        {effectEvent.actor} → {effectEvent.target}
                      </div>
                      <div className="text-xs text-ink-secondary truncate">
                        {effectEvent.description}
                      </div>
                      <div className="text-xs text-ink-muted font-mono-code mt-1">
                        {formatEventDate(effectEvent)}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Reasoning */}
                <div className="mb-3 p-3 bg-subtle rounded-lg">
                  <div className="text-xs font-medium text-ink-secondary mb-1">AI Reasoning:</div>
                  <div className="text-sm text-ink-secondary italic">
                    "{suggestion.reasoning}"
                  </div>
                </div>

                {/* Confidence Indicator */}
                <div className="mb-3">
                  <div className="flex items-center justify-between text-xs text-ink-secondary mb-1">
                    <span>Confidence Level</span>
                    <span>{(suggestion.confidence * 100).toFixed(0)}%</span>
                  </div>
                  <div className="w-full bg-line rounded-full h-2">
                    <div
                      className={`h-2 rounded-full transition-all duration-300 ${getConfidenceStyle(suggestion.confidence).progressBarColor}`}
                      style={{ width: `${suggestion.confidence * 100}%` }}
                    />
                  </div>
                </div>

                {/* Action Buttons */}
                <div className="flex items-center justify-between">
                  <div className="flex items-center space-x-2">
                    <button
                      onClick={() => acceptSuggestion(suggestion)}
                      disabled={suggestion.isProcessing}
                      {...gated(linking)}
                      className="px-3 py-1 bg-success text-on-accent text-sm rounded-md hover:bg-success/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    >
                      {suggestion.isProcessing ? 'Creating...' : 'Accept'}
                    </button>
                    <button
                      onClick={() => onSuggestionReject?.(suggestion)}
                      disabled={suggestion.isProcessing}
                      {...gated(linking)}
                      className="px-3 py-1 bg-danger text-on-accent text-sm rounded-md hover:bg-danger/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    >
                      Reject
                    </button>
                  </div>
                  <button
                    onClick={() => showFeedbackForSuggestion(suggestion)}
                    className="px-3 py-1 text-ink-secondary text-sm border border-line rounded-md hover:bg-subtle transition-colors"
                  >
                    Feedback
                  </button>
                </div>

                {/* User Feedback Display */}
                {suggestion.userFeedback && (
                  <div className="mt-3 p-2 bg-subtle rounded-lg border border-line">
                    <div className="flex items-center space-x-2 mb-1">
                      <span className="text-xs font-medium text-ink-secondary">Your Feedback:</span>
                      <span className={`text-xs px-2 py-1 rounded-full ${getFeedbackRatingStyle(suggestion.userFeedback.rating).bgColor} ${getFeedbackRatingStyle(suggestion.userFeedback.rating).textColor}`}>
                        {formatRatingForDisplay(suggestion.userFeedback.rating)}
                      </span>
                    </div>
                    {suggestion.userFeedback.comment && (
                      <div className="text-xs text-ink-secondary">
                        "{suggestion.userFeedback.comment}"
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>

        {/* Empty State */}
        {visibleSuggestions.length === 0 && (
          <div className="p-8 text-center text-ink-muted">
            <svg className="w-12 h-12 mx-auto mb-4 text-ink-muted" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z" />
            </svg>
            <p className="text-lg font-medium mb-2">No suggestions available</p>
            <p className="text-sm">
              The AI couldn't find any potential causal relationships for this event.
            </p>
          </div>
        )}
      </div>

      {/* Feedback Modal */}
      {showFeedbackModal && selectedSuggestion && (
        <Portal>
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
            <div ref={feedbackDialogRef} role="dialog" aria-modal="true" aria-label="Provide Feedback" className="bg-card rounded-lg shadow-xl max-w-md w-full mx-4">
              <div className="p-6">
                <h3 className="font-display text-xl font-semibold text-ink mb-4">
                  Provide Feedback
                </h3>
                <DialogNotices className="mb-4" />
              
                <div className="space-y-4">
                  {/* Rating */}
                  <div>
                    <span id="suggestion-feedback-rating" className="block text-sm font-medium text-ink-secondary mb-2">
                      How helpful was this suggestion?
                    </span>
                    <div role="radiogroup" aria-labelledby="suggestion-feedback-rating" className="space-y-2">
                      {FEEDBACK_RATING_OPTIONS.map(option => (
                        <label key={option.value} className="flex items-center">
                          <input
                            type="radio"
                            name="rating"
                            value={option.value}
                            checked={feedbackForm.rating === option.value}
                            onChange={(e) => setFeedbackForm(prev => ({
                              ...prev,
                              rating: e.target.value as SuggestionFeedback['rating']
                            }))}
                            className="mr-2"
                          />
                          <span className="text-sm text-ink-secondary">{option.label}</span>
                        </label>
                      ))}
                    </div>
                  </div>

                  {/* Comment */}
                  <div>
                    <label htmlFor="suggestion-feedback-comment" className="block text-sm font-medium text-ink-secondary mb-2">
                      Additional comments (optional)
                    </label>
                    <textarea
                      id="suggestion-feedback-comment"
                      value={feedbackForm.comment}
                      onChange={(e) => setFeedbackForm(prev => ({
                        ...prev,
                        comment: e.target.value
                      }))}
                      className="w-full px-3 py-2 border border-line rounded-md focus:outline-none focus:ring-2 focus:ring-selected"
                      rows={3}
                      maxLength={SUGGESTION_FEEDBACK_TEXT_LIMIT}
                      placeholder="Tell us more about your experience with this suggestion..."
                    />
                  </div>

                  {/* Improvement Suggestion */}
                  <div>
                    <label htmlFor="suggestion-feedback-improvement" className="block text-sm font-medium text-ink-secondary mb-2">
                      How could we improve? (optional)
                    </label>
                    <textarea
                      id="suggestion-feedback-improvement"
                      value={feedbackForm.improvementSuggestion}
                      onChange={(e) => setFeedbackForm(prev => ({
                        ...prev,
                        improvementSuggestion: e.target.value
                      }))}
                      className="w-full px-3 py-2 border border-line rounded-md focus:outline-none focus:ring-2 focus:ring-selected"
                      rows={2}
                      maxLength={SUGGESTION_FEEDBACK_TEXT_LIMIT}
                      placeholder="Suggest improvements for future AI suggestions..."
                    />
                  </div>
                </div>

                {/* Modal Actions */}
                <div className="flex items-center justify-end space-x-3 mt-6">
                  <button
                    type="button"
                    onClick={closeFeedback}
                    className="px-4 py-2 text-ink-secondary border border-line rounded-md hover:bg-subtle transition-colors"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={submitFeedback}
                    className="px-4 py-2 bg-selected text-on-accent rounded-md hover:bg-selected/90 transition-colors"
                  >
                    Submit Feedback
                  </button>
                </div>
              </div>
            </div>
          </div>
        </Portal>
      )}
    </div>
  )
}

export default CausalSuggestionManager