import React, { useState, useEffect, useRef, useMemo } from 'react'
import { Arc, Event, UpdateArcRequest, CreateArcRequest } from '@/types'
import { formatDuration } from '../timeline/arcHierarchyUtils'
import { formatEventDate, formatHistoricalRange } from '@/utils/historicalTime'
import { Portal } from '@/components/ui/Portal'
import { DateField } from '@/components/ui/DateField'
import { describedBy } from '@/utils/aria'
import { readDateFieldValue } from '@/utils/dateField'
import { useDateFieldText } from '@/hooks/useDateFieldText'
import { compareInstants, toAxisTime, toInstant } from '@althistory/calendar'
import { ArcEditRefused } from './arcEditRefused'
import { outsideArcRefusal } from './eventDetailModalUtils'
import { arcSpanContains, parentArcRefusal, possibleParentArcs } from '@/components/views/timelineInteractionUtils'
import { useDialog } from './useDialog'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'

export interface ArcDetailPanelProps {
  arc: Arc | null
  isOpen: boolean
  onClose: () => void
  onSave: (updates: UpdateArcRequest) => Promise<void>
  onCreate?: (data: CreateArcRequest) => Promise<void>
  onDelete?: () => Promise<void>
  containedEvents?: Event[]
  childArcs?: Arc[]
  /**
   * Every arc of the graph: the parents the arc can be put under. The picker
   * offers those that can hold it (not the arc itself or one of its own
   * sub-arcs, and only one whose span holds the arc's dates); the arc's level
   * follows from the parent chosen.
   */
  arcs?: Arc[]
  /**
   * In create mode, the span to start from: a range dragged out on the
   * timeline fills both dates (each stays editable).
   */
  initialRange?: { start: Date; end: Date } | null
  /**
   * Why the arc cannot take the edges changed in the form, or null. Only the
   * changed edges are given: the caller takes the other from the arc as it is
   * now (which may have moved on since the panel opened). `parentArcId` is the
   * parent chosen in the form, which may not be the arc's own yet. Called only
   * when a date was changed. When given it is the panel's only containment
   * rule for the dates, so the panel refuses exactly what a drag on the
   * timeline refuses; without it the panel checks `containedEvents` itself.
   */
  validateTimeRange?: (changed: { start?: Date; end?: Date }, parentArcId: string | null) => string | null
  className?: string
}

export const ArcDetailPanel: React.FC<ArcDetailPanelProps> = ({
  arc,
  isOpen,
  onClose,
  onSave,
  onCreate,
  onDelete,
  containedEvents = [],
  childArcs = [],
  arcs = [],
  initialRange = null,
  validateTimeRange,
  className = ''
}) => {
  const isCreateMode = !arc
  const [formData, setFormData] = useState<UpdateArcRequest>({})
  // The form as it was filled from the arc: a save sends only what differs
  // from it, so it cannot write stale values over a change made meanwhile.
  const initialForm = useRef<UpdateArcRequest>({})
  const [isLoading, setIsLoading] = useState(false)
  // Delete asks in the app's own dialog, over the panel (not window.confirm).
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [errors, setErrors] = useState<Record<string, string>>({})
  // The dates' fields: a UTC picker, or the world's notation (see useDateFieldText).
  const dates = useDateFieldText('datetime')
  const worldCalendar = dates.calendar
  const toField = dates.fill
  const toIso = dates.toIso

  // The dates as they are now, for the switch below (read, not set, in an effect).
  const dateTexts = useRef({ start: formData.start_time || '', end: formData.end_time || '' })
  useEffect(() => {
    dateTexts.current = { start: formData.start_time || '', end: formData.end_time || '' }
  }, [formData.start_time, formData.end_time])

  // Another calendar shown rewrites the dates (and only the dates) in it. The
  // new text is worked out here, once; the update only sets it (React may run
  // an updater twice).
  const { takeSwitch, rewrite } = dates
  useEffect(() => {
    const switched = takeSwitch()
    if (!switched) return
    // An untouched date is rewritten once and the result used for both the
    // field and the first-filled text, so it still reads as unchanged. (A
    // second rewrite of the same text need not agree: the first one moves the
    // field's memory of the time it shows.)
    const initial = initialForm.current
    const both = (edge: 'start' | 'end') => {
      const shown = dateTexts.current[edge]
      const first = initial[`${edge}_time`] || ''
      const now = rewrite(shown, edge, switched.from)
      return { now, first: first === shown ? now : rewrite(first, edge, switched.from) }
    }
    const start = both('start')
    const end = both('end')
    const start_time = start.now
    const end_time = end.now
    dateTexts.current = { start: start_time, end: end_time }
    initialForm.current = { ...initial, start_time: start.first, end_time: end.first }
    setFormData((current) => ({ ...current, start_time, end_time }))
  }, [takeSwitch, rewrite])

  // Update form data when arc changes or reset for create mode
  useEffect(() => {
    if (arc) {
      const filled: UpdateArcRequest = {
        name: arc.name,
        description: arc.description,
        start_time: toField(arc.start_time, 'start'),
        end_time: toField(arc.end_time, 'end'),
        parent_arc_id: arc.parent_arc_id
      }
      initialForm.current = filled
      setFormData(filled)
    } else {
      // Reset form for create mode, from the range given if there is one.
      setFormData({
        name: '',
        description: '',
        start_time: initialRange ? toField(initialRange.start.toISOString(), 'start') : '',
        end_time: initialRange ? toField(initialRange.end.toISOString(), 'end') : '',
        level: 0,
        parent_arc_id: null
      })
    }
    setErrors({})
  }, [arc, isOpen, toField, initialRange])

  // Focus in and back to the opener, Tab kept inside, Escape closing only
  // the topmost dialog. A side panel leaves the page scrollable.
  const dialogRef = useDialog(isOpen, onClose, { lockScroll: false })

  const handleInputChange = (field: keyof UpdateArcRequest, value: string | null) => {
    setFormData(prev => ({ ...prev, [field]: value }))
    // Clear error when user starts typing
    if (errors[field]) {
      setErrors(prev => ({ ...prev, [field]: '' }))
    }
  }

  // Which dates were changed in the form. An unchanged one keeps the arc's own
  // time (the field's text can be coarser than it): it is judged as stored, and not sent.
  const datesChanged = () => ({
    start: isCreateMode || formData.start_time !== initialForm.current.start_time,
    end: isCreateMode || formData.end_time !== initialForm.current.end_time,
  })

  // The span the form names now, or null while a date is missing or cannot be
  // read: an edge left as it was keeps the arc's own time.
  const formSpan = (): { start: Date; end: Date } | null => {
    const changed = datesChanged()
    const edgeTime = (edge: 'start' | 'end'): Date | null => {
      if (arc && !changed[edge]) return toInstant(arc[`${edge}_time`])
      const value = formData[`${edge}_time`]
      if (!value || !readDateFieldValue(value, { calendar: worldCalendar, edge }).ok) return null
      return toInstant(toIso(value, edge))
    }
    const start = edgeTime('start')
    const end = edgeTime('end')
    if (!start || !end || toAxisTime(start) === null || toAxisTime(end) === null) return null
    return { start, end }
  }
  const span = formSpan()
  const spanKey = span ? `${toAxisTime(span.start)}/${toAxisTime(span.end)}` : ''

  // The parents the picker offers: by structure (not the arc, not under it),
  // then, once the dates can be read, only those whose span holds them. The
  // parent chosen stays listed whatever its span, so it is never silently
  // dropped; a save then says why it cannot hold the arc.
  const arcId = arc?.id ?? null
  const chosenParentId = formData.parent_arc_id ?? null
  const parentChoices = useMemo(() => {
    const possible = possibleParentArcs(arcId, arcs)
    const fits = span ? possible.filter((candidate) => arcSpanContains(candidate, span)) : possible
    const chosen = chosenParentId ? possible.find((candidate) => candidate.id === chosenParentId) : undefined
    const listed = chosen && !fits.includes(chosen) ? [...fits, chosen] : fits
    return [...listed].sort(
      (a, b) => compareInstants(toInstant(a.start_time), toInstant(b.start_time)) || a.level - b.level || a.name.localeCompare(b.name)
    )
    // `span` is read through its key: a new object on each render, the same span.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [arcId, arcs, spanKey, chosenParentId])
  const chosenParent = chosenParentId ? arcs.find((candidate) => candidate.id === chosenParentId) ?? null : null
  // The arc names a parent the graph no longer has: shown as it is, not as
  // "None" over an id the form still holds (the arcs, once read, hold this one).
  const missingParentId = chosenParentId && !chosenParent && arcs.length > 0 ? chosenParentId : null

  const validateForm = (): boolean => {
    const newErrors: Record<string, string> = {}

    if (!formData.name?.trim()) {
      newErrors.name = 'Name is required'
    }

    if (!formData.description?.trim()) {
      newErrors.description = 'Description is required'
    }

    if (!formData.start_time) {
      newErrors.start_time = 'Start time is required'
    }

    if (!formData.end_time) {
      newErrors.end_time = 'End time is required'
    }

    // A date the field cannot read says why (in a world, typed in its notation).
    for (const edge of ['start', 'end'] as const) {
      const value = formData[`${edge}_time`]
      const read = value ? readDateFieldValue(value, { calendar: worldCalendar, edge }) : null
      if (read && !read.ok) newErrors[`${edge}_time`] = read.error
    }

    const changed = datesChanged()
    const readable = !newErrors.start_time && !newErrors.end_time
    // With the caller's rule, an unchanged range is not judged at all: the
    // arc may have moved on since the panel opened, and the caller judges
    // against the arc as it is now.
    const judged = !validateTimeRange || changed.start || changed.end
    if (formData.start_time && formData.end_time && readable && judged) {
      const startTime = changed.start || !arc ? toInstant(toIso(formData.start_time, 'start')) : toInstant(arc.start_time)
      const endTime = changed.end || !arc ? toInstant(toIso(formData.end_time, 'end')) : toInstant(arc.end_time)

      if ((changed.start && changed.end || !validateTimeRange) && compareInstants(startTime, endTime) >= 0) {
        newErrors.end_time = 'End time must be after start time'
      } else if (validateTimeRange) {
        const reason = validateTimeRange({
          ...(changed.start ? { start: startTime } : {}),
          ...(changed.end ? { end: endTime } : {}),
        }, formData.parent_arc_id ?? null)
        if (reason) newErrors.time_range = `This range cannot be saved: ${reason}.`
      } else {
        // Check if any contained events would be outside the new time range
        const eventsOutsideRange = containedEvents.filter(event => {
          const eventTime = toInstant(event.timestamp)
          return compareInstants(eventTime, startTime) < 0 || compareInstants(eventTime, endTime) > 0
        })

        if (eventsOutsideRange.length > 0) {
          newErrors.time_range = `${eventsOutsideRange.length} contained events would be outside the new time range`
        }
      }
    }

    // A parent chosen in the form must be able to hold the arc: the rule a drag
    // keeps, judged here because a drag never changes a parent. (A parent kept
    // as it was is judged with the dates, by the rule above.)
    const parentChanged = isCreateMode || (formData.parent_arc_id ?? null) !== (initialForm.current.parent_arc_id ?? null)
    if (parentChanged && span && !newErrors.end_time && !newErrors.time_range) {
      const reason = parentArcRefusal(arc?.id ?? null, formData.parent_arc_id, span, arcs)
      if (reason) newErrors.parent_arc_id = `This parent cannot hold the arc: ${reason}.`
    }

    setErrors(newErrors)
    return Object.keys(newErrors).length === 0
  }

  const handleSave = async () => {
    if (!validateForm()) return

    setIsLoading(true)
    try {
      // Convert datetime-local format to ISO strings for API
      const start_time = toIso(formData.start_time || '', 'start')
      const end_time = toIso(formData.end_time || '', 'end')

      if (isCreateMode && onCreate) {
        // Create mode - ensure all required fields are present. The level
        // follows from the parent: one below it, or 0 for a top-level arc.
        const level = chosenParent ? chosenParent.level + 1 : 0
        const createData: CreateArcRequest = {
          name: formData.name || '',
          description: formData.description || '',
          start_time,
          end_time,
          level,
          parent_arc_id: chosenParent ? chosenParent.id : null
        }
        await onCreate(createData)
      } else {
        // Only what was changed: the rest may have moved on since the panel
        // opened (a drag, another writer), and sending it would undo that.
        const initial = initialForm.current
        const changed = datesChanged()
        const updates: UpdateArcRequest = {}
        if (formData.name !== initial.name) updates.name = formData.name
        if (formData.description !== initial.description) updates.description = formData.description
        if (changed.start) updates.start_time = start_time
        if (changed.end) updates.end_time = end_time
        if (formData.parent_arc_id !== initial.parent_arc_id) updates.parent_arc_id = formData.parent_arc_id
        if (Object.keys(updates).length > 0) await onSave(updates)
      }
      onClose()
    } catch (error) {
      // A refusal says why, where the range is edited; a retry would not help.
      const refused = error instanceof ArcEditRefused ? error.message : outsideArcRefusal(error)
      setErrors(
        refused
          ? { time_range: refused }
          : { general: `Failed to ${isCreateMode ? 'create' : 'save'} arc. Please try again.` }
      )
    } finally {
      setIsLoading(false)
    }
  }

  const deleteMessage = childArcs.length > 0
    ? `This arc has ${childArcs.length} child arcs. Deleting it keeps them: they move up a level, to this arc's parent. Its events stay, without the arc. Are you sure?`
    : 'Are you sure you want to delete this arc?'

  const handleDelete = () => {
    if (onDelete) setConfirmingDelete(true)
  }

  const deleteArc = async () => {
    if (!onDelete) return
    setIsLoading(true)
    try {
      await onDelete()
      setConfirmingDelete(false)
      onClose()
    } catch {
      setConfirmingDelete(false)
      setErrors({ general: 'Failed to delete arc. Please try again.' })
    } finally {
      setIsLoading(false)
    }
  }

  if (!isOpen) return null

  const duration = arc ? formatDuration(toInstant(arc.start_time), toInstant(arc.end_time)) : null

  return (
    <Portal>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="arc-panel-title"
        className={`fixed inset-y-0 right-0 w-96 max-w-full bg-card shadow-xl border-l border-line transform transition-transform duration-300 ease-in-out z-50 ${className}`}
      >
        <div className="flex flex-col h-full">
          {/* Header */}
          <div className="flex items-center justify-between p-4 border-b border-line">
            <h2 id="arc-panel-title" className="font-display text-xl font-semibold text-ink">
              {isCreateMode ? 'Create Arc' : 'Arc Details'}
            </h2>
            <button
              type="button"
              onClick={onClose}
              className="p-2 hover:bg-subtle rounded-md transition-colors"
              aria-label="Close panel"
              data-modal-close
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          {/* Content */}
          <div className="flex-1 overflow-y-auto p-4 space-y-6">
            {/* General Error */}
            {errors.general && (
              <div className="bg-red-50 border border-red-200 rounded-md p-3" role="alert">
                <p className="text-sm text-red-600">{errors.general}</p>
              </div>
            )}

            {/* Basic Information */}
            <div className="space-y-4">
              <h3 className="text-base font-semibold text-ink">Basic Information</h3>
            
              <div>
                <label htmlFor="arc-name" className="block text-sm font-medium text-ink-secondary mb-1">
                  Name <span className="text-red-500">*</span>
                </label>
                <input
                  id="arc-name"
                  type="text"
                  value={formData.name || ''}
                  onChange={(e) => handleInputChange('name', e.target.value)}
                  aria-required="true"
                  aria-invalid={!!errors.name}
                  aria-describedby={errors.name ? 'arc-name-error' : undefined}
                  className={`w-full px-3 py-2 border rounded-md shadow-sm focus:outline-none focus:ring-2 focus:ring-selected focus:border-selected ${
                    errors.name ? 'border-red-300' : 'border-line'
                  }`}
                  placeholder="Enter arc name"
                />
                {errors.name && <p id="arc-name-error" role="alert" className="mt-1 text-sm text-red-600">{errors.name}</p>}
              </div>

              <div>
                <label htmlFor="arc-description" className="block text-sm font-medium text-ink-secondary mb-1">
                  Description <span className="text-red-500">*</span>
                </label>
                <textarea
                  id="arc-description"
                  value={formData.description || ''}
                  onChange={(e) => handleInputChange('description', e.target.value)}
                  rows={3}
                  aria-required="true"
                  aria-invalid={!!errors.description}
                  aria-describedby={errors.description ? 'arc-description-error' : undefined}
                  className={`w-full px-3 py-2 border rounded-md shadow-sm focus:outline-none focus:ring-2 focus:ring-selected focus:border-selected ${
                    errors.description ? 'border-red-300' : 'border-line'
                  }`}
                  placeholder="Enter arc description"
                />
                {errors.description && <p id="arc-description-error" role="alert" className="mt-1 text-sm text-red-600">{errors.description}</p>}
              </div>
            </div>

            {/* Time Range */}
            <div className="space-y-4">
              <h3 className="text-base font-semibold text-ink">Time Range</h3>
            
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label htmlFor="arc-start-time" className="block text-sm font-medium text-ink-secondary mb-1">
                    Start Time <span className="text-red-500">*</span>
                  </label>
                  <DateField
                    id="arc-start-time"
                    kind="datetime"
                    edge="start"
                    value={formData.start_time || ''}
                    onChange={(value) => handleInputChange('start_time', value)}
                    aria-required="true"
                    aria-invalid={!!errors.start_time}
                    aria-describedby={describedBy(errors.start_time && 'arc-start-time-error')}
                    className={`w-full px-3 py-2 border rounded-md shadow-sm focus:outline-none focus:ring-2 focus:ring-selected focus:border-selected ${
                      errors.start_time ? 'border-red-300' : 'border-line'
                    }`}
                  />
                  {errors.start_time && <p id="arc-start-time-error" role="alert" className="mt-1 text-sm text-red-600">{errors.start_time}</p>}
                </div>

                <div>
                  <label htmlFor="arc-end-time" className="block text-sm font-medium text-ink-secondary mb-1">
                    End Time <span className="text-red-500">*</span>
                  </label>
                  <DateField
                    id="arc-end-time"
                    kind="datetime"
                    edge="end"
                    value={formData.end_time || ''}
                    onChange={(value) => handleInputChange('end_time', value)}
                    aria-required="true"
                    aria-invalid={!!errors.end_time}
                    aria-describedby={describedBy(errors.end_time && 'arc-end-time-error')}
                    className={`w-full px-3 py-2 border rounded-md shadow-sm focus:outline-none focus:ring-2 focus:ring-selected focus:border-selected ${
                      errors.end_time ? 'border-red-300' : 'border-line'
                    }`}
                  />
                  {errors.end_time && <p id="arc-end-time-error" role="alert" className="mt-1 text-sm text-red-600">{errors.end_time}</p>}
                </div>
              </div>

              {errors.time_range && (
                <div className="bg-warning/10 border border-warning/30 rounded-md p-3" role="alert">
                  <p className="text-sm text-warning">{errors.time_range}</p>
                </div>
              )}

              {duration && (
                <div className="text-sm text-ink-muted">
                  Duration: {duration}
                </div>
              )}
            </div>

            {/* Hierarchy: the parent the arc sits under (a sub-arc of it, one
                level below), and in edit mode its own sub-arcs. */}
            <div className="space-y-4">
              <h3 className="text-base font-semibold text-ink">Hierarchy</h3>

              <div>
                <label htmlFor="arc-parent" className="block text-sm font-medium text-ink-secondary mb-1">
                  Parent arc
                </label>
                <select
                  id="arc-parent"
                  value={chosenParentId ?? ''}
                  onChange={(e) => handleInputChange('parent_arc_id', e.target.value === '' ? null : e.target.value)}
                  aria-invalid={!!errors.parent_arc_id}
                  aria-describedby={describedBy('arc-parent-hint', errors.parent_arc_id && 'arc-parent-error')}
                  className={`w-full px-3 py-2 border rounded-md shadow-sm bg-card text-ink focus:outline-none focus:ring-2 focus:ring-selected focus:border-selected ${
                    errors.parent_arc_id ? 'border-red-300' : 'border-line'
                  }`}
                >
                  <option value="">None (a top-level arc)</option>
                  {missingParentId && <option value={missingParentId}>(missing arc {missingParentId})</option>}
                  {parentChoices.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {'\u00a0\u00a0'.repeat(Math.max(0, candidate.level))}
                      {candidate.name} ({formatHistoricalRange(candidate.start_time, candidate.end_time)})
                    </option>
                  ))}
                </select>
                <p id="arc-parent-hint" className="mt-1 text-xs text-ink-muted">
                  {chosenParent
                    ? `A sub-arc of “${chosenParent.name}”, at level ${chosenParent.level + 1}.`
                    : missingParentId
                    ? 'Its parent is no longer an arc of this graph. Choose another, or None.'
                    : span
                      ? 'Only arcs whose span holds these dates are listed.'
                      : 'Give the dates to list only the arcs that can hold them.'}
                </p>
                {errors.parent_arc_id && <p id="arc-parent-error" role="alert" className="mt-1 text-sm text-red-600">{errors.parent_arc_id}</p>}
              </div>

              {!isCreateMode && childArcs.length > 0 && (
                <div className="bg-subtle rounded-md p-3">
                  <p className="text-sm text-ink-secondary mb-2">
                    <span className="font-medium">Child Arcs ({childArcs.length}):</span>
                  </p>
                  <ul className="space-y-1">
                    {childArcs.map(child => (
                      <li key={child.id} className="text-sm text-ink-muted pl-2">
                        • {child.name}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            {/* Contained Events - only show in edit mode */}
            {!isCreateMode && (
              <div className="space-y-4">
                <h3 className="text-base font-semibold text-ink">
                  Contained Events ({containedEvents.length})
                </h3>

                {containedEvents.length > 0 ? (
                  <div className="space-y-2 max-h-48 overflow-y-auto">
                    {containedEvents.map(event => (
                      <div key={event.id} className="bg-subtle rounded-md p-3">
                        <p className="text-sm font-medium text-ink">{event.description}</p>
                        <p className="text-xs text-ink-muted">
                          {event.actor} → {event.target} • <span className="font-mono-code">{formatEventDate(event)}</span>
                        </p>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-ink-muted italic">No events contained in this arc</p>
                )}
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="border-t border-line p-4 space-y-3">
            <div className="flex space-x-3">
              <button
                onClick={handleSave}
                disabled={isLoading}
                className="flex-1 bg-baseline text-on-accent px-4 py-2 rounded-md hover:bg-baseline/90 focus:outline-none focus:ring-2 focus:ring-selected focus:ring-offset-2 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                {isLoading ? (isCreateMode ? 'Creating...' : 'Saving...') : (isCreateMode ? 'Create Arc' : 'Save Changes')}
              </button>
              <button
                onClick={onClose}
                disabled={isLoading}
                className="px-4 py-2 border border-line rounded-md text-ink-secondary hover:bg-subtle focus:outline-none focus:ring-2 focus:ring-selected focus:ring-offset-2 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                Cancel
              </button>
            </div>

            {!isCreateMode && onDelete && (
              <button
                onClick={handleDelete}
                disabled={isLoading}
                className="w-full bg-danger text-on-accent px-4 py-2 rounded-md hover:bg-danger/90 focus:outline-none focus:ring-2 focus:ring-danger focus:ring-offset-2 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                {isLoading ? 'Deleting...' : 'Delete Arc'}
              </button>
            )}
          </div>
        </div>
      </div>
      <ConfirmDialog
        isOpen={confirmingDelete}
        title="Delete arc"
        message={deleteMessage}
        confirmLabel="Delete arc"
        onConfirm={deleteArc}
        onCancel={() => setConfirmingDelete(false)}
        isLoading={isLoading}
        loadingLabel="Deleting…"
      />
    </Portal>
  )
}

export default ArcDetailPanel
