import { useCallback, useDeferredValue, useMemo, useState } from 'react'
import type { GraphCalendar } from '@/types'
import {
  type WorldCalendarSet,
  type WorldDraft,
  type WorldDraftErrors,
  draftFromSet,
  newWorldDraft,
  readWorldDraft,
  sameCalendarSet,
  storedCalendarSet,
  worldDraftErrors,
} from '@althistory/calendar'

/** The state of a graph form's "World calendars" section (see WorldCalendarFields). */
export interface CalendarDraftState {
  enabled: boolean
  setEnabled: (enabled: boolean) => void
  draft: WorldDraft
  /** Change the draft: `change` returns the next one. */
  update: (change: (draft: WorldDraft) => WorldDraft) => void
  /** Replace the draft with a whole set (pasted as JSON, say). */
  replace: (set: WorldCalendarSet) => void
  /** Why the form cannot be sent as it stands outside the draft (JSON being typed that is not a set yet); null when it can. */
  blocked: string | null
  setBlocked: (reason: string | null) => void
  /** The problems with the draft, by field (see `draftErrorAt`); empty while the section is off. */
  errors: WorldDraftErrors
  /** True once the form tried to submit, so an empty field is shown as missing. */
  submitted: boolean
  /** How often it was refused as invalid: each time, the form leads to what is wrong. */
  refused: number
  /** Whether anything was changed since the form opened (so closing it would lose it). */
  dirty: boolean
  /** Whether the graph had a calendar when the form opened (so turning it off removes it). */
  hadCalendar: boolean
  /** Start over from a graph's calendars (or none). */
  reset: (calendar?: GraphCalendar | null) => void
  /**
   * What to send: a calendar set, `null` to remove the graph's, `undefined`
   * to leave it alone. `ok: false` (and the errors shown) when it is invalid.
   */
  resolve: () => { ok: true; calendar: WorldCalendarSet | null | undefined } | { ok: false }
}

function draftOf(calendar: GraphCalendar | null | undefined): WorldDraft {
  const set = storedCalendarSet(calendar)
  return set ? draftFromSet(set) : newWorldDraft()
}

/** `start`: open on a calendar to fill in where there is none, which is no change yet. */
export function useCalendarDraft(initial?: GraphCalendar | null, { start = false } = {}): CalendarDraftState {
  const [original, setOriginal] = useState<GraphCalendar | null>(initial ?? null)
  const [enabled, setEnabled] = useState(Boolean(initial) || start)
  const [openedOn, setOpenedOn] = useState(enabled)
  const [draft, setDraft] = useState<WorldDraft>(() => draftOf(initial))
  const [submitted, setSubmitted] = useState(false)
  const [refused, setRefused] = useState(0)
  const [blocked, setBlocked] = useState<string | null>(null)
  const [touched, setTouched] = useState(false)

  // Checked on a deferred copy, so typing never waits on a large set's check.
  const checked = useDeferredValue(draft)
  const errors = useMemo(() => (enabled ? worldDraftErrors(checked) : {}), [enabled, checked])

  const update = useCallback((change: (draft: WorldDraft) => WorldDraft) => {
    setTouched(true)
    setDraft(change)
  }, [])
  const replace = useCallback((set: WorldCalendarSet) => {
    setTouched(true)
    setDraft(draftFromSet(set))
  }, [])

  const reset = useCallback((calendar?: GraphCalendar | null) => {
    setOriginal(calendar ?? null)
    setEnabled(Boolean(calendar))
    setOpenedOn(Boolean(calendar))
    setDraft(draftOf(calendar))
    setSubmitted(false)
    setBlocked(null)
    setTouched(false)
  }, [])

  // Anything entered or switched since the form opened on `original`.
  const dirty = (enabled ? !openedOn : original !== null) || touched || blocked !== null

  const resolve = useCallback((): ReturnType<CalendarDraftState['resolve']> => {
    setSubmitted(true)
    if (!enabled) return { ok: true, calendar: original ? null : undefined }
    const read = blocked ? null : readWorldDraft(draft)
    if (!read?.ok) {
      setRefused((times) => times + 1)
      return { ok: false }
    }
    return { ok: true, calendar: original && sameCalendarSet(original, read.set) ? undefined : read.set }
  }, [enabled, draft, original, blocked])

  return { enabled, setEnabled, draft, update, replace, blocked, setBlocked, errors, submitted, refused, dirty, hadCalendar: original !== null, reset, resolve }
}
