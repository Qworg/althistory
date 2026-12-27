import React, { useCallback, useState, useEffect, useRef, useMemo } from 'react'
import { SayOnce } from '@/components/a11y/AnnouncerRegions'
import { Arc, Event, UpdateArcRequest, CreateArcRequest } from '@/types'
import { formatDuration } from '../timeline/arcHierarchyUtils'
import { formatEventDate, formatHistoricalRange } from '@/utils/historicalTime'
import { DateField } from '@/components/ui/DateField'
import { describedBy } from '@/utils/aria'
import { readDateFieldValue } from '@/utils/dateField'
import { useDateFieldText } from '@/hooks/useDateFieldText'
import { compareInstants, toAxisTime, toInstant } from '@althistory/calendar'
import { describeWriteFailure } from '@/services/failureText'
import { ArcEditRefused } from './arcEditRefused'
import { outsideArcRefusal } from './eventDetailModalUtils'
import { arcSpanContains, parentArcRefusal, possibleParentArcs } from '@/components/views/timelineInteractionUtils'
import { PanelBase } from './ModalBase'
import { useBoundGraphId } from './useBoundGraphId'
import { useDiscardGuard } from './useDiscardGuard'
import { ChangedElsewhereNotice } from './ChangedElsewhereNotice'
import { QueuedEditNotice } from './QueuedEditNotice'
import { useQueuedEdits } from './useQueuedEdits'
import { changedFields, followChange, newCalendarNote, NO_CHANGE_ELSEWHERE, stillLost, withChange, withoutFields, type ElsewhereChange } from './changedElsewhere'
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
  /** Whether `arcs` has been read: the arc missing from it was then deleted, even when none is left. */
  arcsAreLoaded?: boolean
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
  /** The graph the arc is in; left out, the one the tab had open as the panel opened. */
  graphId?: string | null
  className?: string
}

const NONE_LOST: string[] = []

/** What each field is called in the notice of a change made elsewhere. */
const FIELD_NAMES: Partial<Record<keyof UpdateArcRequest, string>> = {
  name: 'name',
  description: 'description',
  start_time: 'start',
  end_time: 'end',
  parent_arc_id: 'parent arc',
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
  arcsAreLoaded = false,
  initialRange = null,
  validateTimeRange,
  graphId,
  className = ''
}) => {
  const openedOn = useBoundGraphId(isOpen)
  const boundGraphId = graphId ?? openedOn
  const isCreateMode = !arc
  const [formData, setFormData] = useState<UpdateArcRequest>({})
  // The form as it was filled from the arc: a save sends only what differs
  // from it, so it cannot write stale values over a change made meanwhile.
  const initialForm = useRef<UpdateArcRequest>({})
  // The arc as the form last took it in (with the edits queued offline laid
  // over it), the copy that was made from, and every arc as it is now.
  const known = useRef<Arc | null>(arc)
  const readArc = useRef<Arc | null>(arc)
  const arcsNow = useRef(arcs)
  arcsNow.current = arcs
  const [elsewhere, setElsewhere] = useState<ElsewhereChange>(NO_CHANGE_ELSEWHERE)
  const [isLoading, setIsLoading] = useState(false)
  // Delete asks in the app's own dialog, over the panel (not window.confirm).
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [errors, setErrors] = useState<Record<string, string>>({})
  // The dates' fields: a UTC picker, or the world's notation (see useDateFieldText).
  const dates = useDateFieldText('datetime')
  const worldCalendar = dates.calendar
  const toField = dates.fill
  const toIso = dates.toIso
  // The fields of an edit held that was refused or discarded: the form keeps their text, as a change not saved.
  const [lostFields, setLostFields] = useState<string[]>(NONE_LOST)
  const { opened, reread, now: withEdits, waiting: editsWaiting } = useQueuedEdits('arc', boundGraphId, () => {
    const before = known.current
    if (!readArc.current || !before) return
    const now = withEdits(readArc.current)
    const base = initialForm.current
    initialForm.current = {
      name: now.name,
      description: now.description,
      start_time: toField(now.start_time, 'start'),
      end_time: toField(now.end_time, 'end'),
      parent_arc_id: now.parent_arc_id,
    }
    // The fields still show the dates of the edit: written again, so that a save sends them to the second.
    toField(before.start_time, 'start')
    toField(before.end_time, 'end')
    known.current = now
    const lost = changedFields(base, initialForm.current)
    if (lost.length > 0) setLostFields((before) => [...before, ...lost])
  })

  // The dates as they are now, for the switch below (read, not set, in an effect).
  const dateTexts = useRef({ start: formData.start_time || '', end: formData.end_time || '' })
  useEffect(() => {
    dateTexts.current = { start: formData.start_time || '', end: formData.end_time || '' }
  }, [formData.start_time, formData.end_time])

  // Another calendar shown rewrites the dates (and only the dates) in it. The
  // new text is worked out here, once; the update only sets it (React may run
  // an updater twice).
  const { takeSwitch, rewrite, keep } = dates
  /** The graph was given another calendar while the panel was open. */
  const [calendarNote, setCalendarNote] = useState<string | null>(null)
  useEffect(() => {
    const switched = takeSwitch()
    if (!switched) return
    // An untouched date is rewritten once and the result used for both the
    // field and the first-filled text, so it still reads as unchanged. (A
    // second rewrite of the same text need not agree: the first one moves the
    // field's memory of the time it shows.)
    const initial = initialForm.current
    // The arc as it is now: with the graph's dates kept as written through a
    // new calendar, it has moved. Of one that is gone that is not known: its
    // dates stay as they are written.
    const held = known.current
    const read = held && arcsNow.current.find(({ id }) => id === held.id)
    const stored = switched.redated && read ? withEdits(read) : null
    if (stored && held) known.current = { ...held, start_time: stored.start_time, end_time: stored.end_time }
    const both = (edge: 'start' | 'end') => {
      const shown = dateTexts.current[edge]
      if (switched.redated) {
        // What was typed is read in the new calendar; only what is stored is written in it.
        const first = stored ? toField(stored[`${edge}_time`], edge) : (keep(edge), initial[`${edge}_time`] || '')
        return { now: stored && shown === (initial[`${edge}_time`] || '') ? first : shown, first }
      }
      const first = initial[`${edge}_time`] || ''
      const now = rewrite(shown, edge, switched.from)
      return { now, first: first === shown ? now : rewrite(first, edge, switched.from) }
    }
    const start = both('start')
    const end = both('end')
    const start_time = start.now
    const end_time = end.now
    if (switched.redated) {
      setElsewhere((before) => withoutFields(before, [FIELD_NAMES.start_time!, FIELD_NAMES.end_time!]))
      if (start_time || end_time) setCalendarNote(newCalendarNote(!stored || start_time !== start.first || end_time !== end.first, true))
    }
    dateTexts.current = { start: start_time, end: end_time }
    formNow.current = { ...formNow.current, start_time, end_time }
    initialForm.current = { ...initial, start_time: start.first, end_time: end.first }
    setFormData((current) => ({ ...current, start_time, end_time }))
  }, [takeSwitch, rewrite, keep, toField, withEdits])

  // Update form data when arc changes or reset for create mode
  useEffect(() => {
    const shown = opened(arc)
    if (shown) {
      const filled: UpdateArcRequest = {
        name: shown.name,
        description: shown.description,
        start_time: toField(shown.start_time, 'start'),
        end_time: toField(shown.end_time, 'end'),
        parent_arc_id: shown.parent_arc_id
      }
      initialForm.current = filled
      setFormData(filled)
    } else {
      // Reset form for create mode, from the range given if there is one.
      const filled: UpdateArcRequest = {
        name: '',
        description: '',
        start_time: initialRange ? toField(initialRange.start.toISOString(), 'start') : '',
        end_time: initialRange ? toField(initialRange.end.toISOString(), 'end') : '',
        level: 0,
        parent_arc_id: null
      }
      initialForm.current = filled
      setFormData(filled)
    }
    setErrors({})
    setElsewhere(NO_CHANGE_ELSEWHERE)
    setCalendarNote(null)
    setLostFields(NONE_LOST)
    known.current = shown
    readArc.current = arc
  }, [arc, isOpen, toField, initialRange, opened])

  // The arc as it is now, while the panel is open: the caller's arcs follow
  // the live feed. A field not touched takes the new value; an edited one is
  // kept, and the notice says what a save would replace.
  const formNow = useRef(formData)
  useEffect(() => {
    formNow.current = formData
  }, [formData])
  const liveArc = arc ? arcs.find((candidate) => candidate.id === arc.id) : undefined
  const arcGone = arc !== null && (arcsAreLoaded || arcs.length > 0) && !liveArc
  const followArc = useCallback((read: Arc) => {
    const before = known.current
    if (!before || readArc.current === read || before.id !== read.id) return
    readArc.current = read
    const now = reread(read)
    // Dates are compared as stored: only one that changed is written anew.
    const base = initialForm.current
    const next: UpdateArcRequest = {
      name: now.name,
      description: now.description,
      start_time: now.start_time === before.start_time ? base.start_time : toField(now.start_time, 'start'),
      end_time: now.end_time === before.end_time ? base.end_time : toField(now.end_time, 'end'),
      parent_arc_id: now.parent_arc_id,
    }
    const { form, followed, kept } = followChange(formNow.current, base, next)
    known.current = now
    initialForm.current = next
    setLostFields((lost) => stillLost(lost, form, next))
    if (followed.length > 0) {
      formNow.current = form
      dateTexts.current = { start: form.start_time || '', end: form.end_time || '' }
      setFormData(form)
    }
    if (followed.length === 0 && kept.length === 0) return
    const nameOfArc = (id: unknown) => arcsNow.current.find((candidate) => candidate.id === id)?.name ?? ''
    setElsewhere((said) =>
      withChange(
        said,
        followed.map((field) => FIELD_NAMES[field] ?? field),
        kept.map((field) => ({
          field: FIELD_NAMES[field] ?? field,
          now: field === 'parent_arc_id' ? nameOfArc(next.parent_arc_id) : String(next[field] ?? ''),
        }))
      )
    )
  }, [toField, reread])
  useEffect(() => {
    if (isOpen && liveArc) followArc(liveArc)
  }, [isOpen, liveArc, followArc])
  const change: ElsewhereChange = arcGone ? { ...elsewhere, deleted: true } : elsewhere

  // Escape, × and Cancel ask before dropping what was typed.
  const editedFields: string[] = changedFields(formData, initialForm.current)
  const edited = isOpen && editedFields.length > 0
  const editsLost = lostFields.some((field) => editedFields.includes(field))
  useEffect(() => {
    // Sent again, taken back, or read as saved: a later change to the form is not that edit.
    if (!editsLost) setLostFields(NONE_LOST)
  }, [editsLost, lostFields])
  const { requestClose, dialog: discardDialog } = useDiscardGuard(edited, onClose)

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
      if (arc && !changed[edge]) return toInstant((known.current ?? arc)[`${edge}_time`])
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
      const startTime = changed.start || !arc ? toInstant(toIso(formData.start_time, 'start')) : toInstant((known.current ?? arc).start_time)
      const endTime = changed.end || !arc ? toInstant(toIso(formData.end_time, 'end')) : toInstant((known.current ?? arc).end_time)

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
      const reason = describeWriteFailure(error)
      setErrors(
        refused
          ? { time_range: refused }
          : reason
            ? { general: `The arc could not be ${isCreateMode ? 'created' : 'saved'}: ${reason} Your changes are still here.` }
            : {}
      )
    } finally {
      setIsLoading(false)
    }
  }

  const eventsStay =
    containedEvents.length > 0
      ? `Its ${containedEvents.length} ${containedEvents.length === 1 ? 'event stays' : 'events stay'} on the timeline.`
      : 'It holds no events.'
  const deleteMessage =
    childArcs.length > 0
      ? `${eventsStay} Its ${childArcs.length} child ${childArcs.length === 1 ? 'arc moves' : 'arcs move'} up a level, to this arc's parent.`
      : eventsStay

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
    } catch (error) {
      setConfirmingDelete(false)
      const reason = describeWriteFailure(error)
      setErrors(reason ? { general: `The arc could not be deleted: ${reason}` } : {})
    } finally {
      setIsLoading(false)
    }
  }

  if (!isOpen) return null

  const duration = arc ? formatDuration(toInstant(arc.start_time), toInstant(arc.end_time)) : null

  return (
    <>
      <PanelBase
        isOpen={isOpen}
        onClose={requestClose}
        title={isCreateMode ? 'Create Arc' : 'Arc Details'}
        titleId="arc-panel-title"
        busy={isLoading}
        graphId={boundGraphId}
        className={className}
        footer={
          <div className="flex flex-wrap items-center gap-2">
            {!isCreateMode && onDelete && !change.deleted && (
              <button
                type="button"
                onClick={handleDelete}
                disabled={isLoading}
                className="rounded-md border border-danger/40 bg-card px-4 py-2 text-sm font-medium text-danger hover:bg-danger/10 focus:outline-none focus:ring-2 focus:ring-danger focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Delete Arc
              </button>
            )}
            <button
              type="button"
              onClick={requestClose}
              disabled={isLoading}
              className="ml-auto rounded-md border border-line bg-card px-4 py-2 text-sm font-medium text-ink-secondary hover:bg-subtle focus:outline-none focus:ring-2 focus:ring-selected focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={isLoading || change.deleted}
              className="rounded-md bg-baseline px-4 py-2 text-sm font-medium text-on-accent hover:bg-baseline/90 focus:outline-none focus:ring-2 focus:ring-selected focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isLoading ? (isCreateMode ? 'Creating...' : 'Saving...') : (isCreateMode ? 'Create Arc' : 'Save Changes')}
            </button>
          </div>
        }
      >
          <div className="space-y-6">
            <QueuedEditNotice what="arc" waiting={editsWaiting} lost={editsLost} />
            <ChangedElsewhereNotice what="arc" change={change} />
            {calendarNote && (
              <p className="mb-4 rounded-md border border-line bg-subtle px-3 py-2 text-sm text-ink">
                <SayOnce text={calendarNote} />
                {calendarNote}
              </p>
            )}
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
            
              {/* One column on a phone: half of one cut a date to its year. */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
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
                <h3 id="arc-contained-events" className="text-base font-semibold text-ink">
                  Contained Events ({containedEvents.length})
                </h3>

                {containedEvents.length > 0 ? (
                  // It scrolls and holds nothing to focus: a Tab stop, so that the keyboard can scroll it.
                  <div role="group" aria-labelledby="arc-contained-events" tabIndex={0} className="space-y-2 max-h-48 overflow-y-auto rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-selected">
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
      </PanelBase>
      <ConfirmDialog
        isOpen={confirmingDelete}
        title="Delete arc"
        message={deleteMessage}
        confirmLabel="Delete arc"
        onConfirm={deleteArc}
        onCancel={() => setConfirmingDelete(false)}
        isLoading={isLoading}
        loadingLabel="Deleting…"
        graphId={boundGraphId}
      />
      {discardDialog}
    </>
  )
}

export default ArcDetailPanel
