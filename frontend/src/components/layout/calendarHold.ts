import { createContext, useContext, useEffect } from 'react'

/** Keeps the views as they are while something in them is open: `hold()` until what it returns is called. */
export const CalendarHoldContext = createContext<(() => () => void) | null>(null)

/** While `open`, a change of calendar does not remount the views this is in (see WorldCalendarBoundary). */
export function useCalendarHold(open: boolean): void {
  const hold = useContext(CalendarHoldContext)
  useEffect(() => (open && hold ? hold() : undefined), [open, hold])
}
