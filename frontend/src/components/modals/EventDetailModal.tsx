import { useCallback, useState, useEffect, useContext, useMemo, useRef } from 'react'
import { SayOnce } from '@/components/a11y/AnnouncerRegions'
import { QueryClientContext } from '@tanstack/react-query'
import { useKeyAccess } from '@/hooks/useKeyAccess'
import { Arc, CausalRelationship, Event, type GraphCalendar } from '@/types'
import { useEvents } from '@/hooks/useAPI'
import { type DateEntryRead, type DatePrecision, dateCalendarOf, datePrecisionOf, formatDateEntry, readDateEntry, compareInstants, toAxisTime, toInstant, worldBoundExamples } from '@althistory/calendar'
import { getActiveCalendar, useCalendarSwitch, useWorldCalendar } from '@/stores/worldCalendarStore'
import { formatHistoricalDateAt, formatEventDate } from '@/utils/historicalTime'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { ModalBase } from './ModalBase'
import { useBoundGraphId } from './useBoundGraphId'
import { useDiscardGuard } from './useDiscardGuard'
import { ChangedElsewhereNotice } from './ChangedElsewhereNotice'
import { QueuedEditNotice } from './QueuedEditNotice'
import { useQueuedEdits } from './useQueuedEdits'
import { EventLiveValues } from './EventLiveValues'
import { changedFields, followChange, newCalendarNote, NO_CHANGE_ELSEWHERE, stillLost, withChange, withoutFields, type ElsewhereChange } from './changedElsewhere'
import { causalOrderRefusal, outsideArcRefusal } from './eventDetailModalUtils'
import { describeWriteFailure } from '@/services/failureText'

/** The fields checked on save, in the order they appear (and are focused). */
const VALIDATED_FIELDS = ['description', 'actor', 'target', 'timestamp', 'cause-evidence'] as const
type ValidatedField = (typeof VALIDATED_FIELDS)[number]

const PARTY_SUGGESTIONS_ID = 'event-party-suggestions'

/**
 * The actors and targets already in the graph, offered as suggestions for both
 * fields (a party that acts in one event is often acted upon in another), so
 * "Prussian General Staff" is picked rather than retyped as a near-duplicate.
 * Same query and key as the Timeline view, so it is usually cached.
 */
function PartySuggestions() {
  const { data: events } = useEvents({ limit: 1000 })
  const names = useMemo(() => {
    const set = new Set<string>()
    for (const e of events ?? []) {
      if (e.actor?.trim()) set.add(e.actor.trim())
      if (e.target?.trim()) set.add(e.target.trim())
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b))
  }, [events])
  return (
    <datalist id={PARTY_SUGGESTIONS_ID}>
      {names.map((name) => (
        <option key={name} value={name} />
      ))}
    </datalist>
  )
}

/**
 * What caused a new event: one of the graph's events, no later than the new
 * one (a cause may share its effect's moment, never follow it), and the kind
 * of link. Optional; the link is created with the event.
 */
function CausePicker({
  causeId,
  causeType,
  causeEvidence,
  evidenceError,
  timestampText,
  onChange,
  onEvidenceChange,
}: {
  causeId: string
  causeType: CausalLinkType
  causeEvidence: string
  evidenceError?: string
  timestampText: string
  onChange: (causeId: string, causeType: CausalLinkType) => void
  onEvidenceChange: (evidence: string) => void
}) {
  const { data: events } = useEvents({ limit: 1000 })
  const parsed = timestampText.trim() ? fromDateField(timestampText) : null
  const limit = parsed?.ok ? toAxisTime(parsed.iso) : null
  const candidates = useMemo(
    () =>
      [...(events ?? [])]
        .filter((e) => {
          if (limit === null) return true
          const at = toAxisTime(e.timestamp)
          return at !== null && at <= limit
        })
        .sort((a, b) => compareInstants(toInstant(b.timestamp), toInstant(a.timestamp))),
    [events, limit]
  )
  // A cause the new date has overtaken is no longer offered, so drop it.
  useEffect(() => {
    if (causeId && events && !candidates.some((e) => e.id === causeId)) onChange('', causeType)
  }, [causeId, candidates, events, causeType, onChange])

  return (
    <fieldset className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-x-4 gap-y-1">
      <legend className="sr-only">Cause</legend>
      <div className="min-w-0">
        <label htmlFor="cause" className="block text-sm font-medium text-ink-secondary">
          Caused by <span className="font-normal text-ink-muted">(optional)</span>
        </label>
        <select
          id="cause"
          value={causeId}
          onChange={(e) => onChange(e.target.value, causeType)}
          className="mt-1 block w-full border border-line rounded-md shadow-sm px-3 py-2 bg-card text-ink focus:outline-none focus:ring-2 focus:ring-selected focus:border-selected"
        >
          <option value="">Nothing yet</option>
          {candidates.map((e) => (
            <option key={e.id} value={e.id}>
              {formatEventDate(e)} · {e.description}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label htmlFor="cause-type" className="block text-sm font-medium text-ink-secondary">
          Link
        </label>
        <select
          id="cause-type"
          value={causeType}
          disabled={!causeId}
          onChange={(e) => onChange(causeId, e.target.value as CausalLinkType)}
          className="mt-1 block w-full border border-line rounded-md shadow-sm px-3 py-2 bg-card text-ink focus:outline-none focus:ring-2 focus:ring-selected focus:border-selected disabled:opacity-60"
        >
          <option value="direct">Direct</option>
          <option value="indirect">Indirect</option>
          <option value="contributory">Contributory</option>
        </select>
      </div>
      {causeId && (
        <div className="sm:col-span-2">
          <label htmlFor="cause-evidence" className="block text-sm font-medium text-ink-secondary">
            Evidence for the link: why it caused this <span aria-hidden="true" className="text-danger">*</span>
            <span className="sr-only"> (required)</span>
          </label>
          <textarea
            id="cause-evidence"
            rows={2}
            value={causeEvidence}
            onChange={(e) => onEvidenceChange(e.target.value)}
            required
            aria-required="true"
            aria-invalid={!!evidenceError}
            aria-describedby={evidenceError ? 'cause-evidence-error' : undefined}
            className={`mt-1 block w-full border rounded-md shadow-sm px-3 py-2 bg-card text-ink focus:outline-none focus:ring-2 focus:ring-selected focus:border-selected ${
              evidenceError ? 'border-danger' : 'border-line'
            }`}
            placeholder="The evidence that this event led to the new one..."
          />
          {evidenceError && (
            <p id="cause-evidence-error" role="alert" className="mt-1 text-sm text-danger">{evidenceError}</p>
          )}
        </div>
      )}
      <p className="sm:col-span-2 text-xs text-ink-muted">
        {limit === null
          ? 'Lists every event; give the date to list only those up to it.'
          : 'Lists the events up to this date: a cause cannot come after its effect.'}
      </p>
    </fieldset>
  )
}

/**
 * The date field, as the filter panel writes dates: year first, as precise as
 * is known (`1843`, `1843-11`, `1843-11-20`), `BCE` before 1 CE, and an
 * optional UTC time after it (`1843-11-20 14:30`); in a world, in its
 * notation ("Thaw 312 AR", "Thaw 4, 312 AR, 06:30"). A native date-time
 * picker shows the browser's locale order and cannot reach BCE at all, nor
 * any other calendar. The reading is `@althistory/calendar` (entry.ts).
 */
function toDateField(
  isoString: string,
  precision: DatePrecision = 'day',
  calendar: GraphCalendar | null = getActiveCalendar(),
  calendarId?: string
): string {
  // A month or year is written in the calendar it was given in ("Flooding 312 TC").
  return formatDateEntry(isoString, precision, calendar, 'start', calendarId)
}

function fromDateField(text: string, calendar: GraphCalendar | null = getActiveCalendar()): DateEntryRead {
  return readDateEntry(text, calendar)
}

/** What the date field's hint says before it reads as a date. */
function dateFieldHint(calendar: GraphCalendar | null): string {
  if (!calendar) {
    return 'Year first, as precise as you know: 1843, 1843-11 or 1843-11-20. Add BCE before 1 CE, and a time if it matters (1843-11-20 14:30).'
  }
  const examples = worldBoundExamples(calendar)
  return `In this world’s calendar, as precise as you know: ${examples.year}, ${examples.month} or ${examples.day}, and a time if it matters.`
}

/** The event's recorded confidence, as the field shows it ('' when none is recorded). */
function confidenceField(event: Event | null): string {
  const value = event?.metadata?.confidence
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : ''
}

/** The metadata with the edited keys put onto it. */
function withMetadataPatch(metadata: Record<string, unknown> | undefined, patch: Record<string, unknown>): Record<string, unknown> {
  const next = { ...(metadata ?? {}), ...patch }
  for (const key of Object.keys(patch)) if (patch[key] === undefined) delete next[key]
  return next
}

/** A field's stored value, short enough for a notice. */
const shorten = (value: string) => (value.length > 120 ? `${value.slice(0, 119)}…` : value)

function metadataText(event: Event | null, key: string): string {
  const value = event?.metadata?.[key]
  return typeof value === 'string' ? value : ''
}

export type CausalLinkType = 'direct' | 'indirect' | 'contributory'

/** What the form asks for beyond the event itself: the link to its cause, when one was picked. */
export interface EventSaveExtras {
  /** `evidence` is why the cause led to the new event: required, a link has none without it. */
  cause?: { eventId: string; type: CausalLinkType; evidence: string }
  /**
   * Editing: the metadata keys the person changed (`undefined` removes one).
   * The server replaces metadata whole, so the write puts these onto the
   * event's metadata as it is then, not as it was when the form opened.
   */
  metadataPatch?: Record<string, unknown>
}

interface EventDetailModalProps {
  event: Event | null
  isOpen: boolean
  onClose: () => void
  /**
   * Editing, `updates` holds only the fields that were changed. A failure is
   * thrown, not reported: the form stays open and says why itself.
   * `extras.cause` is set when the user named what caused a new event.
   */
  onSave: (updates: Partial<Event>, extras?: EventSaveExtras) => Promise<void>
  onDelete?: () => Promise<void>
  relatedArcs?: Arc[]
  causalRelationships?: CausalRelationship[]
  /**
   * ISO timestamp used to prefill the creation form when `event` is null.
   * The timeline passes the double-clicked time so a new event starts at the
   * point the user chose rather than at an empty field.
   */
  initialTimestamp?: string
  /** How precisely that point was picked: a year picked on a view of centuries reads as a year. */
  initialPrecision?: DatePrecision
  /** The graph the form writes to; left out, the one the tab had open as the form opened. */
  graphId?: string | null
  /** How many causal links go with the event if it is deleted, when the caller knows. */
  linkCount?: number
  className?: string
}

interface EventFormData {
  description: string
  actor: string
  target: string
  timestamp: string
  event_type: string
  /** '' when not stated: no claim of certainty, rather than a default of 1. */
  confidence: string
  evidence: string
  /** The event that caused this one (create only), and how. */
  causeId: string
  causeType: CausalLinkType
  /** Why that event caused this one: required once a cause is picked. */
  causeEvidence: string
}

const EMPTY_FORM: EventFormData = {
  description: '',
  actor: '',
  target: '',
  timestamp: '',
  event_type: '',
  confidence: '',
  evidence: '',
  causeId: '',
  causeType: 'direct',
  causeEvidence: '',
}

const NONE_LOST: string[] = []

/** What each field is called in the notice of a change made elsewhere. */
const FIELD_NAMES: Partial<Record<keyof EventFormData, string>> = {
  description: 'description',
  actor: 'actor',
  target: 'target',
  timestamp: 'date',
  event_type: 'event type',
  confidence: 'confidence',
  evidence: 'evidence',
}

/** The form as `event` fills it, its date written in `calendar`. */
function formOf(event: Event, calendar: GraphCalendar | null): EventFormData {
  return {
    ...EMPTY_FORM,
    description: event.description || '',
    actor: event.actor || '',
    target: event.target || '',
    timestamp: toDateField(event.timestamp || '', datePrecisionOf(event.metadata), calendar, dateCalendarOf(event.metadata)),
    // Kept in the event's metadata, where the timeline reads confidence.
    event_type: metadataText(event, 'eventType'),
    confidence: confidenceField(event),
    evidence: metadataText(event, 'evidence'),
  }
}

export function EventDetailModal({
  event,
  isOpen,
  onClose,
  onSave,
  onDelete,
  relatedArcs = [],
  causalRelationships = [],
  initialTimestamp,
  initialPrecision = 'day',
  graphId,
  linkCount,
  className = ''
}: EventDetailModalProps) {
  // A new event's cause is a link of its own.
  const linking = useKeyAccess('write:relationships')
  const openedOn = useBoundGraphId(isOpen)
  const boundGraphId = graphId ?? openedOn
  const [formData, setFormData] = useState<EventFormData>(EMPTY_FORM)
  const [isLoading, setIsLoading] = useState(false)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  // The first invalid field after a save attempt, focused once its message
  // and aria-describedby are rendered (so a screen reader reads both).
  const [pendingFocus, setPendingFocus] = useState<ValidatedField | null>(null)
  // Suggestions need the events query; a host without a query client (a
  // unit test, say) simply gets none.
  const hasQueryClient = !!useContext(QueryClientContext)
  // The date is typed in the world calendar shown, when the graph has one.
  const worldCalendar = useWorldCalendar()

  useEffect(() => {
    if (!pendingFocus) return
    document.getElementById(pendingFocus)?.focus()
    setPendingFocus(null)
  }, [pendingFocus])

  // What the form was filled with, kept in step with the event when it changes
  // elsewhere: a field that differs from it is one the person edited, and only
  // those are sent. A date left as shown is not sent at all: its text names
  // the whole day, month or year (in the calendar shown), not the instant.
  const baseForm = useRef<EventFormData>(EMPTY_FORM)
  const baseEvent = useRef<Event | null>(event)
  // The copy `baseEvent` was made from: that one has the edits queued offline laid over it.
  const readEvent = useRef<Event | null>(event)
  const unread = useRef(false)
  // The fields of an edit held that was refused or discarded: the form keeps their text, as a change not saved.
  const [lostFields, setLostFields] = useState<string[]>(NONE_LOST)
  const { opened, reread, now: withEdits, waiting: editsWaiting } = useQueuedEdits('event', boundGraphId, () => {
    if (!readEvent.current) return
    const base = baseForm.current
    baseEvent.current = withEdits(readEvent.current)
    baseForm.current = formOf(baseEvent.current, fieldCalendar.current)
    const lost = changedFields(base, baseForm.current)
    if (lost.length > 0) setLostFields((before) => [...before, ...lost])
  })
  const fieldCalendar = useRef(worldCalendar)
  const takeSwitch = useCalendarSwitch()
  /** The graph was given another calendar while the form was open. */
  const [calendarNote, setCalendarNote] = useState<string | null>(null)
  const [elsewhere, setElsewhere] = useState<ElsewhereChange>(NO_CHANGE_ELSEWHERE)

  // The date as it is now, for the switch below (read, not set, in an effect).
  // Declared before the load below: when the event and the calendar change
  // together, the switch acts on the old text, and the load then writes the
  // new event's date in the new calendar.
  const dateText = useRef(formData.timestamp)
  useEffect(() => {
    dateText.current = formData.timestamp
  }, [formData.timestamp])

  // Another calendar shown rewrites the date in it (and only the date): text
  // in the old calendar could read as another day in the new one. The new
  // text is worked out here, once; the state update only sets it (React may
  // run an updater twice). When it is the graph that was given another
  // calendar, a date typed stays as it was typed: its moment may be another day now.
  useEffect(() => {
    const switched = takeSwitch()
    if (!switched) return
    const { from: previous, redated } = switched
    fieldCalendar.current = worldCalendar
    const current = dateText.current
    let next: string | null = null
    const base = baseForm.current
    // The event as it is now: it is read again, and followed below, no later
    // than the graph's new calendar is taken (useWorldCalendarSync). One that
    // could not be read may have moved or not: its date stays as it is written.
    const known = redated && unread.current ? null : readEvent.current && withEdits(readEvent.current)
    if (known) baseEvent.current = known
    const untouched = current === base.timestamp
    if (redated) {
      setElsewhere((before) => withoutFields(before, [FIELD_NAMES.timestamp!]))
      if (current.trim()) setCalendarNote(newCalendarNote(!untouched || !known))
    }
    const stored = known && formOf(known, worldCalendar).timestamp
    if (untouched && stored !== null) {
      next = stored
    } else if (!redated) {
      const read = current.trim() ? fromDateField(current, previous) : null
      if (read?.ok) next = toDateField(read.iso, read.precision, worldCalendar, read.calendar)
    }
    if (stored !== null) baseForm.current = { ...base, timestamp: stored }
    else if (untouched && next !== null) baseForm.current = { ...base, timestamp: next }
    if (next === null) return
    const rewritten = next
    dateText.current = rewritten
    formNow.current = { ...formNow.current, timestamp: rewritten }
    setFormData((form) => ({ ...form, timestamp: rewritten }))
  }, [worldCalendar, takeSwitch, withEdits])

  const formNow = useRef(formData)
  useEffect(() => {
    formNow.current = formData
  }, [formData])

  // Fill the form when it opens, or when it is given another event.
  const eventId = event?.id ?? null
  const givenEvent = useRef(event)
  givenEvent.current = event
  useEffect(() => {
    const calendar = fieldCalendar.current
    const filledFrom = opened(givenEvent.current)
    readEvent.current = givenEvent.current
    const filled = filledFrom
      ? formOf(filledFrom, calendar)
      : { ...EMPTY_FORM, timestamp: initialTimestamp ? toDateField(initialTimestamp, initialPrecision, calendar) : '' }
    baseEvent.current = filledFrom
    baseForm.current = filled
    formNow.current = filled
    setFormData(filled)
    setElsewhere(NO_CHANGE_ELSEWHERE)
    setCalendarNote(null)
    setLostFields(NONE_LOST)
    setErrors({})
    setShowDeleteConfirm(false)
  }, [eventId, isOpen, initialTimestamp, initialPrecision, opened])

  // The event as it is now, while the form is open: the caller's copy, or one
  // read again. An untouched field follows it; an edited one is kept, and the
  // notice says what a save would replace.
  const followEvent = useCallback((read: Event) => {
    const known = readEvent.current
    if (!known || known === read || known.id !== read.id) return
    readEvent.current = read
    const now = reread(read)
    const next = formOf(now, fieldCalendar.current)
    const { form, followed, kept } = followChange(formNow.current, baseForm.current, next)
    baseEvent.current = now
    baseForm.current = next
    setLostFields((lost) => stillLost(lost, form, next))
    if (followed.length > 0) {
      formNow.current = form
      // For a calendar that comes in the same commit: the switch above then finds this text, not the one before it.
      dateText.current = form.timestamp
      setFormData(form)
    }
    if (followed.length === 0 && kept.length === 0) return
    setElsewhere((before) =>
      withChange(
        before,
        followed.map((field) => FIELD_NAMES[field] ?? field),
        kept.map((field) => ({ field: FIELD_NAMES[field] ?? field, now: shorten(next[field]) }))
      )
    )
  }, [reread])
  useEffect(() => {
    if (event) followEvent(event)
  }, [event, followEvent])
  const markUnread = useCallback((now: boolean) => {
    unread.current = now
  }, [])
  const markDeleted = useCallback(() => setElsewhere((before) => ({ ...before, deleted: true })), [])

  // Escape, ×, the backdrop and Cancel ask before dropping what was typed.
  // (The cause's kind alone, with no cause, is not input.)
  const dirtyFields = changedFields(formData, baseForm.current).filter(
    (field) => field !== 'causeType' || formData.causeId !== ''
  )
  const editsLost = lostFields.some((field) => (dirtyFields as string[]).includes(field))
  useEffect(() => {
    // Sent again, taken back, or read as saved: a later change to the form is not that edit.
    if (!editsLost) setLostFields(NONE_LOST)
  }, [editsLost, lostFields])
  const { requestClose, dialog: discardDialog } = useDiscardGuard(isOpen && dirtyFields.length > 0, onClose)

  const validateForm = (): boolean => {
    const newErrors: Record<string, string> = {}

    if (!formData.description.trim()) {
      newErrors.description = 'Describe what happened.'
    }

    if (!formData.actor.trim()) {
      newErrors.actor = 'Name who acted, e.g. a person, faction or office.'
    }

    if (!formData.target.trim()) {
      newErrors.target = 'Name who or what was acted upon.'
    }

    if (!formData.timestamp.trim()) {
      newErrors.timestamp = worldCalendar ? `Give the date it happened. ${dateFieldHint(worldCalendar)}` : 'Give the date it happened, year first: 1843, 1843-11 or 1843-11-20.'
    } else {
      const parsed = fromDateField(formData.timestamp, worldCalendar)
      if (!parsed.ok) newErrors.timestamp = parsed.error
    }

    if (formData.confidence.trim() !== '') {
      const value = Number(formData.confidence)
      if (!Number.isFinite(value) || value < 0 || value > 1) {
        newErrors.confidence = 'Give a confidence from 0 to 1, or leave it empty.'
      }
    }

    // A cause is a link, and a link says why: refused here, before the event is
    // made, so the event is never created and then its link refused.
    if (!event && linking.allowed && formData.causeId && !formData.causeEvidence.trim()) {
      newErrors['cause-evidence'] = 'Evidence is required: say why that event caused this one.'
    }

    setErrors(newErrors)
    const firstInvalid = VALIDATED_FIELDS.find((field) => newErrors[field])
    if (firstInvalid) setPendingFocus(firstInvalid)
    return Object.keys(newErrors).length === 0
  }

  const handleInputChange = (field: keyof EventFormData, value: string | number) => {
    setFormData(prev => ({
      ...prev,
      [field]: value
    }))

    // Clear error for this field
    if (errors[field]) {
      setErrors(prev => ({
        ...prev,
        [field]: ''
      }))
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()

    if (!validateForm()) {
      return
    }

    setIsLoading(true)
    try {
      const parsedDate = fromDateField(formData.timestamp, worldCalendar)
      const edited = new Set(changedFields(formData, baseForm.current))
      const typed = (field: keyof EventFormData) => !event || edited.has(field)
      // Nothing was changed: nothing to write.
      if (event && edited.size === 0) {
        onClose()
        return
      }
      // The metadata keys this form edits; an empty one is removed rather
      // than saved blank. The rest of the metadata is the event's own.
      const patch: Record<string, unknown> = {}
      if (typed('confidence')) patch.confidence = formData.confidence.trim() === '' ? undefined : Number(formData.confidence)
      if (typed('evidence')) patch.evidence = formData.evidence.trim() || undefined
      if (typed('event_type')) patch.eventType = formData.event_type.trim() || undefined
      // The field states the date's precision ("1871-03" a month).
      if (parsedDate.ok && typed('timestamp')) {
        patch.datePrecision = parsedDate.precision === 'day' ? undefined : parsedDate.precision
        patch.dateCalendar = parsedDate.precision === 'day' ? undefined : parsedDate.calendar
      }
      const metadataChanged = !event || Object.keys(patch).length > 0
      const eventData: Partial<Event> = {
        ...(typed('description') ? { description: formData.description } : {}),
        ...(typed('actor') ? { actor: formData.actor } : {}),
        ...(typed('target') ? { target: formData.target } : {}),
        ...(typed('timestamp') ? { timestamp: parsedDate.ok ? parsedDate.iso : '' } : {}),
        ...(metadataChanged ? { metadata: withMetadataPatch(baseEvent.current?.metadata, patch) } : {}),
      }
      const extras: EventSaveExtras | undefined = event
        ? metadataChanged ? { metadataPatch: patch } : undefined
        : formData.causeId && linking.allowed ? { cause: { eventId: formData.causeId, type: formData.causeType, evidence: formData.causeEvidence.trim() } } : undefined
      await (extras ? onSave(eventData, extras) : onSave(eventData))
      onClose()
    } catch (error) {
      console.error('Failed to save event:', error)
      // A date refused for the event's causal links says why, on the date field (#59).
      const refusal = causalOrderRefusal(error)
      const outside = outsideArcRefusal(error)
      const status = (error as { status?: unknown } | null)?.status
      if (event && status === 404) {
        // Its notice says so.
        markDeleted()
        setErrors({})
        return
      }
      const reason = describeWriteFailure(error)
      setErrors(
        refusal
          ? { submit: 'The event was not saved: its new date conflicts with one of its causal links.', timestamp: refusal }
          : outside
            ? { submit: 'The event was not saved: its date is outside its arc.', timestamp: outside }
            : reason
              ? { submit: `The event could not be saved: ${reason} Your changes are still here.` }
              : {}
      )
    } finally {
      setIsLoading(false)
    }
  }

  const handleDelete = async () => {
    if (!onDelete) return
    setIsLoading(true)
    try {
      await onDelete()
      onClose()
    } catch (error) {
      console.error('Failed to delete event:', error)
      const reason = describeWriteFailure(error)
      setErrors(reason ? { submit: `The event could not be deleted: ${reason}` } : {})
    } finally {
      setIsLoading(false)
      setShowDeleteConfirm(false)
    }
  }

  const linksGoing = linkCount ?? causalRelationships.length

  if (!isOpen) {
    return null
  }

  return (
    <ModalBase
      isOpen={isOpen}
      onClose={requestClose}
      title={event ? 'Edit Event' : 'Create Event'}
      titleId="event-modal-title"
      size="2xl"
      busy={isLoading}
      graphId={boundGraphId}
      className={className}
      footer={
        <div className="flex flex-wrap items-center gap-2">
          {event && !elsewhere.deleted && (
            <button
              type="button"
              onClick={() => setShowDeleteConfirm(true)}
              className="inline-flex justify-center rounded-md border border-danger/40 bg-card px-4 py-2 text-sm font-medium text-danger hover:bg-danger/10 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-danger"
            >
              Delete
            </button>
          )}
          <button
            type="button"
            onClick={requestClose}
            disabled={isLoading}
            className="ml-auto inline-flex justify-center rounded-md border border-line bg-card px-4 py-2 text-sm font-medium text-ink-secondary hover:bg-subtle focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-selected disabled:cursor-not-allowed disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            form="event-form"
            disabled={isLoading || elsewhere.deleted}
            className="inline-flex justify-center rounded-md border border-transparent bg-baseline px-4 py-2 text-sm font-medium text-on-accent hover:bg-baseline/90 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-selected disabled:cursor-not-allowed disabled:opacity-50"
          >
            {event ? (isLoading ? 'Saving…' : 'Save') : isLoading ? 'Creating…' : 'Create Event'}
          </button>
        </div>
      }
    >
      {event && hasQueryClient && boundGraphId && (
        <EventLiveValues eventId={event.id} graphId={boundGraphId} onRead={followEvent} onDeleted={markDeleted} onUnread={markUnread} />
      )}
      <QueuedEditNotice what="event" waiting={editsWaiting} lost={editsLost} />
      <ChangedElsewhereNotice what="event" change={elsewhere} />
      {/* noValidate: the browser's own "Please fill out this field."
          bubbles are replaced by the messages under each field. */}
      <form id="event-form" onSubmit={handleSubmit} noValidate>
        {errors.submit && (
          <div className="mb-4 p-3 bg-red-100 border border-red-400 text-red-700 rounded" role="alert">
            {errors.submit}
          </div>
        )}

        <div className="space-y-4">
          {/* Description */}
          <div>
            <label htmlFor="description" className="block text-sm font-medium text-ink-secondary">
              Description <span className="text-red-500">*</span>
            </label>
            <textarea
              id="description"
              rows={3}
              value={formData.description}
              onChange={(e) => handleInputChange('description', e.target.value)}
              aria-required="true"
              aria-invalid={!!errors.description}
              aria-describedby={errors.description ? 'description-error' : undefined}
              className={`mt-1 block w-full border rounded-md shadow-sm px-3 py-2 focus:outline-none focus:ring-2 focus:ring-selected focus:border-selected ${
                errors.description ? 'border-red-300' : 'border-line'
              }`}
              placeholder="What happened?"
              required
            />
            {errors.description && (
              <p id="description-error" className="mt-1 text-sm text-red-700 dark:text-red-300">{errors.description}</p>
            )}
          </div>

          {/* Actor and Target */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="actor" className="block text-sm font-medium text-ink-secondary">
                Actor <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                id="actor"
                value={formData.actor}
                onChange={(e) => handleInputChange('actor', e.target.value)}
                list={hasQueryClient ? PARTY_SUGGESTIONS_ID : undefined}
                autoComplete="off"
                aria-required="true"
                aria-invalid={!!errors.actor}
                aria-describedby={errors.actor ? 'actor-error' : undefined}
                className={`mt-1 block w-full border rounded-md shadow-sm px-3 py-2 focus:outline-none focus:ring-2 focus:ring-selected focus:border-selected ${
                  errors.actor ? 'border-red-300' : 'border-line'
                }`}
                placeholder="Who acted"
                required
              />
              {errors.actor && (
                <p id="actor-error" className="mt-1 text-sm text-red-700 dark:text-red-300">{errors.actor}</p>
              )}
            </div>

            <div>
              <label htmlFor="target" className="block text-sm font-medium text-ink-secondary">
                Target <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                id="target"
                value={formData.target}
                onChange={(e) => handleInputChange('target', e.target.value)}
                list={hasQueryClient ? PARTY_SUGGESTIONS_ID : undefined}
                autoComplete="off"
                aria-required="true"
                aria-invalid={!!errors.target}
                aria-describedby={errors.target ? 'target-error' : undefined}
                className={`mt-1 block w-full border rounded-md shadow-sm px-3 py-2 focus:outline-none focus:ring-2 focus:ring-selected focus:border-selected ${
                  errors.target ? 'border-red-300' : 'border-line'
                }`}
                placeholder="Who or what was acted upon"
                required
              />
              {hasQueryClient && <PartySuggestions />}
              {errors.target && (
                <p id="target-error" className="mt-1 text-sm text-red-700 dark:text-red-300">{errors.target}</p>
              )}
            </div>
          </div>

          {/* Timestamp and Event Type */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="timestamp" className="block text-sm font-medium text-ink-secondary">
                Date <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                id="timestamp"
                inputMode="text"
                autoComplete="off"
                spellCheck={false}
                value={formData.timestamp}
                onChange={(e) => handleInputChange('timestamp', e.target.value)}
                aria-required="true"
                aria-invalid={!!errors.timestamp}
                aria-describedby={`timestamp-hint${errors.timestamp ? ' timestamp-error' : ''}`}
                className={`mt-1 block w-full font-mono-code border rounded-md shadow-sm px-3 py-2 focus:outline-none focus:ring-2 focus:ring-selected focus:border-selected ${
                  errors.timestamp ? 'border-red-300' : 'border-line'
                }`}
                required
              />
              <p id="timestamp-hint" className="mt-1 text-xs text-ink-muted">
                {(() => {
                  const parsed = formData.timestamp.trim() ? fromDateField(formData.timestamp, worldCalendar) : null
                  return parsed?.ok
                    ? `Reads as ${formatHistoricalDateAt(parsed.iso, parsed.precision, undefined, worldCalendar, parsed.calendar)}.`
                    : dateFieldHint(worldCalendar)
                })()}
              </p>
              {calendarNote && (
                <p className="mt-1 text-sm text-ink">
                  <SayOnce text={calendarNote} />
                  {calendarNote}
                </p>
              )}
              {errors.timestamp && (
                <p id="timestamp-error" className="mt-1 text-sm text-red-700 dark:text-red-300">{errors.timestamp}</p>
              )}
            </div>

            <div>
              <label htmlFor="event_type" className="block text-sm font-medium text-ink-secondary">
                Event Type
              </label>
              <input
                type="text"
                id="event_type"
                value={formData.event_type}
                onChange={(e) => handleInputChange('event_type', e.target.value)}
                className="mt-1 block w-full border border-line rounded-md shadow-sm px-3 py-2 focus:outline-none focus:ring-2 focus:ring-selected focus:border-selected"
              />
              <p className="mt-1 text-xs text-ink-muted">Optional, e.g. treaty, battle, invention.</p>
            </div>
          </div>

          {/* Confidence: optional, so a new event makes no claim it was not given */}
          <div>
            <label htmlFor="confidence" className="block text-sm font-medium text-ink-secondary">
              Confidence <span className="font-normal text-ink-muted">(optional, 0 to 1)</span>
            </label>
            <input
              type="number"
              id="confidence"
              min={0}
              max={1}
              step={0.05}
              inputMode="decimal"
              value={formData.confidence}
              onChange={(e) => handleInputChange('confidence', e.target.value)}
              aria-invalid={!!errors.confidence}
              aria-describedby={`confidence-hint${errors.confidence ? ' confidence-error' : ''}`}
              className="mt-1 block w-32 font-mono-code border border-line rounded-md shadow-sm px-3 py-2 focus:outline-none focus:ring-2 focus:ring-selected focus:border-selected"
            />
            <p id="confidence-hint" className="mt-1 text-xs text-ink-muted">
              How sure the history is that this happened. Empty means not stated. The timeline draws
              an event below 0.75 as probable and below 0.4 as speculative.
            </p>
            {errors.confidence && (
              <p id="confidence-error" role="alert" className="mt-1 text-sm text-red-700 dark:text-red-300">{errors.confidence}</p>
            )}
          </div>

          {/* The event's own evidence, before the cause picker: once a cause
              is picked it asks for the link's evidence, and the two boxes are
              told apart by their place and their labels (#111). */}
          <div>
            <label htmlFor="evidence" className="block text-sm font-medium text-ink-secondary">
              Evidence for the event
            </label>
            <textarea
              id="evidence"
              rows={3}
              value={formData.evidence}
              onChange={(e) => handleInputChange('evidence', e.target.value)}
              aria-describedby="evidence-hint"
              className="mt-1 block w-full border border-line rounded-md shadow-sm px-3 py-2 focus:outline-none focus:ring-2 focus:ring-selected focus:border-selected"
            />
            <p id="evidence-hint" className="mt-1 text-xs text-ink-muted">Optional: the source that records this event, or the reasoning behind it.</p>
          </div>

          {/* What caused it: a new event can be linked to its cause as it is made */}
          {!event && hasQueryClient && linking.allowed && (
            <CausePicker
              causeId={formData.causeId}
              causeType={formData.causeType}
              causeEvidence={formData.causeEvidence}
              evidenceError={errors['cause-evidence'] || undefined}
              timestampText={formData.timestamp}
              onChange={(causeId, causeType) => setFormData((prev) => ({ ...prev, causeId, causeType }))}
              onEvidenceChange={(causeEvidence) => {
                setFormData((prev) => ({ ...prev, causeEvidence }))
                if (errors['cause-evidence'] && causeEvidence.trim()) setErrors((prev) => ({ ...prev, 'cause-evidence': '' }))
              }}
            />
          )}

          {/* The key lost the right to link while the form was open. */}
          {!event && !linking.allowed && formData.causeId && (
            <p role="status" className="rounded-md border border-line bg-subtle px-3 py-2 text-sm text-ink-secondary">
              The event will be saved without the cause you chose. {linking.reason}
            </p>
          )}

          {/* Related Information */}
          {event && (relatedArcs.length > 0 || causalRelationships.length > 0) && (
            <div className="border-t border-line pt-4">
              <h3 className="text-base font-semibold text-ink mb-3">Related Information</h3>
            
              {relatedArcs.length > 0 && (
                <div className="mb-3">
                  <h4 className="text-sm font-semibold text-ink-secondary mb-2">Related Arcs</h4>
                  <div className="space-y-1">
                    {relatedArcs.map((arc) => (
                      <div key={arc.id} className="text-sm text-ink-secondary bg-subtle px-2 py-1 rounded">
                        {arc.name}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {causalRelationships.length > 0 && (
                <div>
                  <h4 className="text-sm font-semibold text-ink-secondary mb-2">Causal Relationships</h4>
                  <div className="space-y-1">
                    {causalRelationships.map((rel) => (
                      <div key={rel.id} className="text-sm text-ink-secondary bg-subtle px-2 py-1 rounded">
                        {rel.relationship_type} (Weight: {rel.weight})
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </form>

      {/* Delete confirmation: a dialog of its own, on top of the form */}
      <ConfirmDialog
        isOpen={showDeleteConfirm}
        title="Delete Event"
        message={`“${event?.description ?? ''}”${
          linksGoing > 0
            ? ` and its ${linksGoing} causal ${linksGoing === 1 ? 'link' : 'links'} will be removed.`
            : ' will be removed.'
        } Version history can restore the graph to before the deletion.`}
        confirmLabel="Delete event"
        onConfirm={handleDelete}
        onCancel={() => setShowDeleteConfirm(false)}
        isLoading={isLoading}
        loadingLabel="Deleting…"
        graphId={boundGraphId}
      />
      {discardDialog}
    </ModalBase>
  )
}
