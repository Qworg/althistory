/**
 * CreateGraphModal Component
 * 
 * A modal for creating new graphs with name and description inputs.
 * Includes validation and loading states.
 */

import { memo, useState, useCallback, useEffect, useRef } from 'react'
import { ModalBase } from '@/components/modals/ModalBase'
import { useDiscardGuard } from '@/components/modals/useDiscardGuard'
import { CreateGraphRequest } from '@/types'
import { WorldCalendarFields } from './WorldCalendarFields'
import { useCalendarDraft } from './useCalendarDraft'
import { reportApiError } from '@/services/rateLimitNotice'

interface CreateGraphModalProps {
  /** Whether the modal is open */
  isOpen: boolean
  /** Called when the modal should close */
  onClose: () => void
  /** Called when a new graph should be created */
  onCreate: (request: CreateGraphRequest) => void | Promise<void>
  /** What the name starts as. */
  initialName?: string
  /** Open with a world calendar to fill in. */
  withCalendar?: boolean
  /** Whether a create operation is in progress */
  isCreating?: boolean
}

interface FormErrors {
  name?: string
}

export const CreateGraphModal = memo(function CreateGraphModal({
  isOpen,
  onClose,
  onCreate,
  initialName = '',
  isCreating = false,
  withCalendar = false,
}: CreateGraphModalProps) {
  const [name, setName] = useState(initialName)
  const [description, setDescription] = useState('')
  const [errors, setErrors] = useState<FormErrors>({})
  const [touched, setTouched] = useState<Record<string, boolean>>({})
  const calendarDraft = useCalendarDraft()
  const { reset: resetCalendar, setEnabled: setCalendarEnabled } = calendarDraft

  // Reset form when modal opens
  useEffect(() => {
    if (isOpen) {
      setName(initialName)
      setDescription('')
      setErrors({})
      setTouched({})
      typedName.current = false
      resetCalendar(null)
      if (withCalendar) setCalendarEnabled(true)
    }
  }, [isOpen, initialName, withCalendar, resetCalendar, setCalendarEnabled])

  // Validation
  const validate = useCallback((): boolean => {
    const newErrors: FormErrors = {}

    if (!name.trim()) {
      newErrors.name = 'Name is required'
    } else if (name.trim().length < 2) {
      newErrors.name = 'Name must be at least 2 characters'
    } else if (name.trim().length > 100) {
      newErrors.name = 'Name must be less than 100 characters'
    }

    setErrors(newErrors)
    return Object.keys(newErrors).length === 0
  }, [name])

  // Handle field blur for validation
  const typedName = useRef(false)
  const handleBlur = useCallback((field: string) => {
    // A name not begun is not a mistake yet; and the message appearing as the
    // button below is pressed moved it from under the pointer, losing the click.
    if (field === 'name' && !typedName.current) return
    setTouched(prev => ({ ...prev, [field]: true }))
    validate()
  }, [validate])

  // Handle form submission
  const handleSubmit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault()
    // Enter pressed again while the first create is in flight sends nothing.
    if (isCreating) return
    
    setTouched({ name: true })
    
    const nameValid = validate()
    const calendar = calendarDraft.resolve()
    if (!nameValid || !calendar.ok) {
      return
    }

    try {
      await onCreate({
        name: name.trim(),
        description: description.trim() || undefined,
        // Only a graph that is given a calendar sends one.
        ...(calendar.calendar ? { calendar: calendar.calendar } : {}),
      })
      onClose()
    } catch (error) {
      // The form stays open with what was typed; the reason is shown.
      reportApiError('Failed to create graph', error)
    }
  }, [name, description, validate, calendarDraft, onCreate, onClose, isCreating])

  const { requestClose, dialog: discardDialog } = useDiscardGuard(
    isOpen && (name.trim() !== initialName.trim() || description.trim() !== '' || calendarDraft.dirty),
    onClose
  )

  const footer = (
    <div className="flex justify-end gap-3">
      <button
        type="button"
        onClick={requestClose}
        disabled={isCreating}
        className="px-4 py-2 text-sm text-ink-secondary hover:bg-subtle rounded transition-colors disabled:opacity-50"
      >
        Cancel
      </button>
      <button
        type="submit"
        form="create-graph-form"
        disabled={isCreating || !name.trim()}
        className="px-4 py-2 text-sm bg-baseline text-on-accent rounded hover:bg-baseline/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex items-center gap-2"
      >
        {isCreating ? (
          <>
            <svg className="animate-spin h-4 w-4" fill="none" viewBox="0 0 24 24">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
            </svg>
            Creating...
          </>
        ) : (
          'Create Graph'
        )}
      </button>
    </div>
  )

  return (
    <ModalBase
      isOpen={isOpen}
      onClose={requestClose}
      title="Create New Graph"
      size="md"
      busy={isCreating}
      footer={footer}
    >
      {discardDialog}
      <form id="create-graph-form" onSubmit={handleSubmit} className="space-y-4">
        {/* Name Input */}
        <div>
          <label htmlFor="graph-name" className="block text-sm font-medium text-ink-secondary mb-1">
            Name <span className="text-red-500">*</span>
          </label>
          <input
            id="graph-name"
            type="text"
            value={name}
            onChange={(e) => {
              typedName.current = true
              setName(e.target.value)
            }}
            onBlur={() => handleBlur('name')}
            placeholder="Enter graph name..."
            className={`
              w-full px-3 py-2 border rounded-lg text-sm
              focus:outline-none focus:ring-2 focus:ring-selected focus:border-transparent
              ${touched.name && errors.name ? 'border-red-300 bg-red-50' : 'border-line'}
            `}
            disabled={isCreating}
            // Not autoFocus: that focuses before the dialog records its
            // opener, which was then this field, and focus fell to <body>
            // on close.
            data-autofocus
          />
          {touched.name && errors.name && (
            <p className="mt-1 text-xs text-red-600">{errors.name}</p>
          )}
        </div>

        {/* Description Input */}
        <div>
          <label htmlFor="graph-description" className="block text-sm font-medium text-ink-secondary mb-1">
            Description
          </label>
          <textarea
            id="graph-description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Enter a description (optional)..."
            rows={3}
            className="w-full px-3 py-2 border border-line rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-selected focus:border-transparent resize-none"
            disabled={isCreating}
          />
          <p className="mt-1 text-xs text-ink-muted">
            Briefly describe the purpose or content of this graph.
          </p>
        </div>

        <WorldCalendarFields state={calendarDraft} idPrefix="create-graph" disabled={isCreating} />

        {/* Info Box */}
        <div className="bg-baseline/10 border border-baseline/30 rounded-lg p-3">
          <div className="flex gap-2">
            <svg className="w-5 h-5 text-baseline flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} 
                d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" 
              />
            </svg>
            <div className="text-sm text-ink">
              <p className="font-medium">Creating a new graph</p>
              <p className="text-ink-secondary mt-1">
                This will create an empty graph. You can add events, arcs, and relationships after creation.
              </p>
            </div>
          </div>
        </div>
      </form>
    </ModalBase>
  )
})

export default CreateGraphModal
