import { Fragment, type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { calendarKey, useWorldCalendar, useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { CalendarHoldContext } from './calendarHold'

/**
 * Remounts its children when the active world calendar changes, so every date
 * under it -- including labels baked into memoised D3 and Cytoscape
 * calculations -- is formatted again in the new calendar. See the note in
 * stores/worldCalendarStore.ts for why a remount rather than a subscription in
 * each of the ~30 components that format dates. What a viewer is in the middle
 * of survives the remount: a view keeps its undo history (`useEditHistory`'s
 * `keepAs`) and its selection (`useKeptState`).
 *
 * A dialog open in a view does not: it would close with what was typed in it.
 * So while one is open (`useCalendarHold`, in the dialogs' bases) the remount
 * waits until it is closed. Another graph waits for nothing.
 */
export function WorldCalendarBoundary({ children }: { children: ReactNode }) {
  const key = calendarKey(useWorldCalendar())
  const owner = useWorldCalendarStore((state) => state.owner)
  const [holds, setHolds] = useState(0)
  const [shown, setShown] = useState({ key, owner })
  if ((shown.key !== key || shown.owner !== owner) && (holds === 0 || shown.owner !== owner)) setShown({ key, owner })

  const hold = useCallback(() => {
    setHolds((count) => count + 1)
    return () => setHolds((count) => count - 1)
  }, [])

  // What had the focus is gone with the views it was in: the keyboard goes on from the new ones.
  const mountedAs = useRef(shown.key)
  useEffect(() => {
    if (mountedAs.current === shown.key) return
    mountedAs.current = shown.key
    if (document.activeElement === document.body) document.getElementById('main-view')?.focus({ preventScroll: true })
  }, [shown.key])

  return (
    <CalendarHoldContext.Provider value={hold}>
      <Fragment key={shown.key}>{children}</Fragment>
    </CalendarHoldContext.Provider>
  )
}
