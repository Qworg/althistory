import React, { useState, useEffect, useRef } from 'react'
import { CausalRelationship, Event, CausalRelationshipData } from '@/types'
import { useGlobalStore } from '@/stores/globalStore'
import { useShallow } from 'zustand/react/shallow'
import { apiClient } from '@/services/api'
import { formatEventDate } from '@/utils/historicalTime'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { Portal } from '@/components/ui/Portal'
import { useDialog } from './useDialog'

export interface CausalRelationshipModalProps {
  relationship: CausalRelationship | null
  isOpen: boolean
  onClose: () => void
  onSave?: (relationship: CausalRelationship) => void
  onCreate?: (causeId: string, effectId: string, data: CausalRelationshipData) => Promise<void>
  onDelete?: (relationshipId: string) => void
  // For create mode - specify the cause and effect events
  causeEventId?: string
  effectEventId?: string
  /**
   * The events to resolve the cause and effect ids against: the caller's graph
   * data (the view's query, or a counterfactual branch's events in the
   * comparison view). Required: the global store's `events` it used to fall
   * back on is never filled from the server, so both ends read "Unknown
   * Event" (#95).
   */
  eventPool: readonly Event[]
  availableGraphs?: Array<{ id: string; name: string }>
  /**
   * Create mode: why the pair cannot be linked now (say, someone linked it
   * while the form was open), shown in the form with its button disabled.
   */
  cannotCreateReason?: string | null
}

export const CausalRelationshipModal: React.FC<CausalRelationshipModalProps> = ({
  relationship,
  isOpen,
  onClose,
  onSave,
  onCreate,
  onDelete,
  causeEventId,
  effectEventId,
  eventPool,
  availableGraphs,
  cannotCreateReason = null
}) => {
  const isCreateMode = !relationship && !!causeEventId && !!effectEventId
  const [formData, setFormData] = useState<CausalRelationshipData>({
    weight: 0.5,
    evidence: '',
    confidence: 0.7,
    relationship_type: 'direct',
    isCrossGraph: false,
    effectGraphId: undefined
  })
  const [graphsList, setGraphsList] = useState<Array<{ id: string; name: string }>>(availableGraphs || [])
  const [isLoading, setIsLoading] = useState(false)
  // Evidence is required: shown inline, under the field, once a save was tried
  // without it, and cleared as soon as the person types some.
  const [evidenceError, setEvidenceError] = useState<string | null>(null)
  const evidenceRef = useRef<HTMLTextAreaElement>(null)
  const [causeEvent, setCauseEvent] = useState<Event | null>(null)
  const [effectEvent, setEffectEvent] = useState<Event | null>(null)

  const {
    updateCausalRelationship,
    deleteCausalRelationship,
    addError
  } = useGlobalStore(useShallow((state) => ({ updateCausalRelationship: state.updateCausalRelationship, deleteCausalRelationship: state.deleteCausalRelationship, addError: state.addError })))

  const findEvent = React.useCallback(
    (id: string) => eventPool.find(e => e.id === id),
    [eventPool]
  )

  // Load available graphs for cross-graph reference selection
  useEffect(() => {
    if (availableGraphs && availableGraphs.length > 0) {
      setGraphsList(availableGraphs)
      return
    }
    if (isOpen && typeof apiClient.graphs?.getAll === 'function') {
      const result = apiClient.graphs.getAll()
      if (result && typeof result.then === 'function') {
        result
          .then(res => {
            if (res?.graphs) {
              setGraphsList(res.graphs.map(g => ({ id: g.id, name: g.name })))
            }
          })
          .catch(() => {
            // Gracefully continue with local-only if graphs endpoint unavailable
          })
      }
    }
  }, [isOpen, availableGraphs])

  // The form is filled when it opens (edit mode) or reset for a new pair
  // (create mode) -- not when the events are refetched, which used to wipe
  // what the person had typed. The events are looked up by the effect below.
  useEffect(() => {
    if (isOpen) {
      if (relationship) {
        // Edit mode
        setFormData({
          weight: relationship.weight,
          evidence: relationship.evidence,
          confidence: relationship.confidence,
          relationship_type: relationship.relationship_type,
          isCrossGraph: Boolean(relationship.isCrossGraph || relationship.effectGraphId || relationship.causeGraphId),
          effectGraphId: relationship.effectGraphId,
          causeGraphId: relationship.causeGraphId
        })
      } else if (causeEventId && effectEventId) {
        // Reset form data for new relationship
        setFormData({
          weight: 0.5,
          evidence: '',
          confidence: 0.7,
          relationship_type: 'direct',
          isCrossGraph: false,
          effectGraphId: undefined,
          causeGraphId: undefined
        })
      }
    }
  }, [relationship, isOpen, causeEventId, effectEventId])

  // The cause and effect shown, kept current as the events change.
  useEffect(() => {
    if (!isOpen) return
    const causeId = relationship ? relationship.cause_event_id : causeEventId
    const effectId = relationship ? relationship.effect_event_id : effectEventId
    if (!causeId || !effectId) return
    setCauseEvent(findEvent(causeId) || null)
    setEffectEvent(findEvent(effectId) || null)
  }, [relationship, isOpen, findEvent, causeEventId, effectEventId])

  // Reset form when modal closes
  useEffect(() => {
    if (!isOpen) {
      setEvidenceError(null)
      setFormData({
        weight: 0.5,
        evidence: '',
        confidence: 0.7,
        relationship_type: 'direct',
        isCrossGraph: false,
        effectGraphId: undefined,
        causeGraphId: undefined
      })
      setCauseEvent(null)
      setEffectEvent(null)
    }
  }, [isOpen])

  const handleSave = async () => {
    // Every link says why. Refused here, before any request, with the reason
    // beside the field (the server refuses it too).
    if (!formData.evidence.trim()) {
      setEvidenceError('Evidence is required: say why the cause led to the effect.')
      // Move to the field the error is about, so it is announced and typed into.
      evidenceRef.current?.focus()
      return
    }
    setEvidenceError(null)

    try {
      setIsLoading(true)

      // Validate form data
      if (formData.weight < 0 || formData.weight > 1) {
        addError({
          message: 'Weight must be between 0 and 1',
          type: 'validation'
        })
        return
      }

      if (formData.confidence < 0 || formData.confidence > 1) {
        addError({
          message: 'Confidence must be between 0 and 1',
          type: 'validation'
        })
        return
      }

      const payload: CausalRelationshipData = {
        weight: formData.weight,
        evidence: formData.evidence.trim(),
        confidence: formData.confidence,
        relationship_type: formData.relationship_type,
        ...(formData.isCrossGraph ? { isCrossGraph: true } : {}),
        ...(formData.effectGraphId ? { effectGraphId: formData.effectGraphId } : {}),
        ...(formData.causeGraphId ? { causeGraphId: formData.causeGraphId } : {})
      }

      if (isCreateMode && onCreate && causeEventId && effectEventId) {
        // Create mode
        await onCreate(causeEventId, effectEventId, payload)
        onClose()
      } else if (relationship) {
        // Update via API
        const updatedRelationship = await apiClient.causal.updateLink(
          relationship.cause_event_id,
          relationship.effect_event_id,
          payload,
          relationship.id
        )

        // Update global state
        updateCausalRelationship(relationship.id, payload)

        // Notify parent
        onSave?.(updatedRelationship)

        onClose()
      }
    } catch (error) {
      // A failure its thrower already reported (say, why the pair cannot be
      // linked) is not reported a second time as a generic one.
      if ((error as { reported?: boolean } | null)?.reported) return
      console.error(`Failed to ${isCreateMode ? 'create' : 'update'} causal relationship:`, error)
      addError({
        message: `Failed to ${isCreateMode ? 'create' : 'update'} causal relationship`,
        type: 'network'
      })
    } finally {
      setIsLoading(false)
    }
  }

  // Delete asks in the app's own dialog, over this one (not window.confirm).
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const handleDelete = () => {
    if (relationship) setConfirmingDelete(true)
  }

  const deleteRelationship = async () => {
    if (!relationship) return

    try {
      setIsLoading(true)

      // Delete via API
      await apiClient.causal.deleteLink(relationship.cause_event_id, relationship.effect_event_id, relationship.id)
      
      // Update global state
      deleteCausalRelationship(relationship.id)
      
      // Notify parent
      setConfirmingDelete(false)
      onDelete?.(relationship.id)
      
      onClose()
    } catch (error) {
      console.error('Failed to delete causal relationship:', error)
      setConfirmingDelete(false)
      addError({
        message: 'Failed to delete causal relationship',
        type: 'network'
      })
    } finally {
      setIsLoading(false)
    }
  }

  /**
   * Typed per-field setter: `value` is constrained to the declared type of the
   * field being written, so callers cannot store a number in `evidence` etc.
   */
  function handleInputChange<K extends keyof CausalRelationshipData>(
    field: K,
    value: CausalRelationshipData[K]
  ) {
    setFormData(prev => ({ ...prev, [field]: value }))
  }

  // Show modal if open and either in edit mode (has relationship) or create mode (has both event IDs)
  const shown = isOpen && (Boolean(relationship) || isCreateMode)
  // Focus in and back to the opener, Tab kept inside, Escape closing only
  // the topmost dialog (held while a save or delete is in flight).
  const dialogRef = useDialog(shown, onClose, { closeOnEscape: !isLoading })
  if (!shown) return null

  return (
    <Portal>
      <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
        <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={isCreateMode ? 'Create Causal Relationship' : 'Edit Causal Relationship'} className="bg-card rounded-lg shadow-xl max-w-2xl w-full mx-4 max-h-[90vh] overflow-y-auto">
          {/* Header */}
          <div className="flex items-center justify-between p-6 border-b border-line">
            <h2 className="text-xl font-semibold text-ink">
              {isCreateMode ? 'Create Causal Relationship' : 'Edit Causal Relationship'}
            </h2>
            <button
              type="button"
              onClick={onClose}
              className="text-ink-muted hover:text-ink-secondary transition-colors"
              disabled={isLoading}
              aria-label="Close modal"
              data-modal-close
            >
              <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          {/* Content */}
          <div className="p-6 space-y-6">
            {/* Event Information */}
            <div className="bg-subtle rounded-lg p-4">
              <h3 className="text-sm font-medium text-ink mb-3">Relationship</h3>
              <div className="space-y-2">
                <div className="flex items-center space-x-2">
                  <div className="flex-1 bg-card rounded px-3 py-2 border">
                    <div className="text-sm font-medium text-ink">
                      {causeEvent ? `${causeEvent.actor} → ${causeEvent.target}` : 'Unknown Event'}
                    </div>
                    <div className="text-xs text-ink-muted">
                      {causeEvent ? formatEventDate(causeEvent) : 'N/A'}
                    </div>
                  </div>
                  <div className="text-ink-muted">
                    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 8l4 4m0 0l-4 4m4-4H3" />
                    </svg>
                  </div>
                  <div className="flex-1 bg-card rounded px-3 py-2 border">
                    <div className="text-sm font-medium text-ink">
                      {effectEvent ? `${effectEvent.actor} → ${effectEvent.target}` : 'Unknown Event'}
                    </div>
                    <div className="text-xs text-ink-muted">
                      {effectEvent ? formatEventDate(effectEvent) : 'N/A'}
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* Form Fields */}
            <div className="space-y-4">
              {/* Weight */}
              <div>
                <label htmlFor="causal-weight" className="block text-sm font-medium text-ink-secondary mb-2">
                  Weight ({formData.weight.toFixed(2)})
                </label>
                <input
                  id="causal-weight"
                  type="range"
                  min="0"
                  max="1"
                  step="0.01"
                  value={formData.weight}
                  onChange={(e) => handleInputChange('weight', parseFloat(e.target.value))}
                  className="w-full h-2 bg-line rounded-lg appearance-none cursor-pointer"
                  disabled={isLoading}
                />
                <div className="flex justify-between text-xs text-ink-muted mt-1">
                  <span>Weak (0.0)</span>
                  <span>Strong (1.0)</span>
                </div>
              </div>

              {/* Confidence */}
              <div>
                <label htmlFor="causal-confidence" className="block text-sm font-medium text-ink-secondary mb-2">
                  Confidence ({formData.confidence.toFixed(2)})
                </label>
                <input
                  id="causal-confidence"
                  type="range"
                  min="0"
                  max="1"
                  step="0.01"
                  value={formData.confidence}
                  onChange={(e) => handleInputChange('confidence', parseFloat(e.target.value))}
                  className="w-full h-2 bg-line rounded-lg appearance-none cursor-pointer"
                  disabled={isLoading}
                />
                <div className="flex justify-between text-xs text-ink-muted mt-1">
                  <span>Low (0.0)</span>
                  <span>High (1.0)</span>
                </div>
              </div>

              {/* Relationship Type */}
              <div>
                <label htmlFor="relationship-type-select" className="block text-sm font-medium text-ink-secondary mb-2">
                  Relationship Type
                </label>
                <select
                  id="relationship-type-select"
                  aria-label="Relationship Type"
                  value={formData.relationship_type}
                  onChange={(e) => handleInputChange('relationship_type', e.target.value as CausalRelationshipData['relationship_type'])}
                  className="w-full px-3 py-2 border border-line rounded-md focus:outline-none focus:ring-2 focus:ring-selected focus:border-transparent"
                  disabled={isLoading}
                >
                  <option value="direct">Direct</option>
                  <option value="indirect">Indirect</option>
                  <option value="contributory">Contributory</option>
                </select>
              </div>

              {/* Target Graph / Cross-Graph Reference */}
              <div>
                <label htmlFor="target-graph-select" className="block text-sm font-medium text-ink-secondary mb-2">
                  Target Graph (Cross-Graph Reference)
                </label>
                <select
                  id="target-graph-select"
                  aria-label="Target Graph"
                  value={formData.effectGraphId || ''}
                  onChange={(e) => {
                    const targetId = e.target.value
                    if (targetId) {
                      setFormData(prev => ({
                        ...prev,
                        effectGraphId: targetId,
                        isCrossGraph: true
                      }))
                    } else {
                      setFormData(prev => ({
                        ...prev,
                        effectGraphId: undefined,
                        isCrossGraph: false
                      }))
                    }
                  }}
                  className="w-full px-3 py-2 border border-line rounded-md focus:outline-none focus:ring-2 focus:ring-selected focus:border-transparent text-sm"
                  disabled={isLoading}
                >
                  <option value="">Current Graph (Local Link)</option>
                  {graphsList.map((graph) => (
                    <option key={graph.id} value={graph.id}>
                      {graph.name} (Cross-Graph)
                    </option>
                  ))}
                </select>
                {formData.isCrossGraph && (
                  <div className="mt-2 flex items-center gap-2 p-2 bg-purple-50 border border-purple-200 rounded-md text-xs text-purple-700" role="status">
                    <span className="font-semibold">⚡ Cross-Graph Reference:</span>
                    <span>This link connects across timeline boundaries to target graph {formData.effectGraphId}.</span>
                  </div>
                )}
              </div>

              {/* Evidence */}
              <div>
                <label htmlFor="relationship-evidence" className="block text-sm font-medium text-ink-secondary mb-2">
                  Evidence <span aria-hidden="true" className="text-danger">*</span>
                  <span className="sr-only"> (required)</span>
                </label>
                <textarea
                  id="relationship-evidence"
                  ref={evidenceRef}
                  value={formData.evidence}
                  onChange={(e) => {
                    handleInputChange('evidence', e.target.value)
                    if (evidenceError && e.target.value.trim()) setEvidenceError(null)
                  }}
                  rows={4}
                  required
                  aria-required="true"
                  aria-invalid={evidenceError !== null}
                  aria-describedby={evidenceError ? 'relationship-evidence-error' : undefined}
                  className={`w-full px-3 py-2 border rounded-md focus:outline-none focus:ring-2 focus:ring-selected focus:border-transparent ${
                    evidenceError ? 'border-danger' : 'border-line'
                  }`}
                  placeholder="Describe the evidence supporting this causal relationship..."
                  disabled={isLoading}
                />
                {evidenceError && (
                  <p id="relationship-evidence-error" role="alert" className="mt-1 text-sm text-danger">
                    {evidenceError}
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Footer */}
          <div className="flex items-center justify-between p-6 border-t border-line">
            {!isCreateMode ? (
              <button
                onClick={handleDelete}
                className="px-4 py-2 text-sm font-medium text-red-600 bg-red-50 border border-red-200 rounded-md hover:bg-red-100 focus:outline-none focus:ring-2 focus:ring-danger focus:ring-offset-2 transition-colors"
                disabled={isLoading}
              >
                Delete Relationship
              </button>
            ) : (
              <div />
            )}

            <div className="flex items-center space-x-3">
              {isCreateMode && cannotCreateReason && (
                <p id="relationship-cannot-create" role="alert" className="text-sm text-danger">
                  {cannotCreateReason}
                </p>
              )}
              <button
                onClick={onClose}
                className="px-4 py-2 text-sm font-medium text-ink-secondary bg-card border border-line rounded-md hover:bg-subtle focus:outline-none focus:ring-2 focus:ring-selected focus:ring-offset-2 transition-colors"
                disabled={isLoading}
              >
                Cancel
              </button>
              <button
                onClick={handleSave}
                className="px-4 py-2 text-sm font-medium text-on-accent bg-baseline border border-transparent rounded-md hover:bg-baseline/90 focus:outline-none focus:ring-2 focus:ring-selected focus:ring-offset-2 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                disabled={isLoading || (isCreateMode && Boolean(cannotCreateReason))}
                aria-describedby={isCreateMode && cannotCreateReason ? 'relationship-cannot-create' : undefined}
              >
                {isLoading ? (isCreateMode ? 'Creating...' : 'Saving...') : (isCreateMode ? 'Create Relationship' : 'Save Changes')}
              </button>
            </div>
          </div>
        </div>
      </div>
      <ConfirmDialog
        isOpen={confirmingDelete}
        title="Delete link"
        message="Are you sure you want to delete this causal relationship? Version history keeps the graph as it was, so you can restore it from Versions."
        confirmLabel="Delete link"
        onConfirm={deleteRelationship}
        onCancel={() => setConfirmingDelete(false)}
        isLoading={isLoading}
        loadingLabel="Deleting…"
      />
    </Portal>
  )
}

export default CausalRelationshipModal
