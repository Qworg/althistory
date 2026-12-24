import { useEffect, useRef, useSyncExternalStore } from 'react'
import { isGraphSwitchHeld, subscribeDialogHold } from '@/services/dialogHold'

/**
 * The load failure a view shows in place of itself, or null. Held back while a
 * dialog is open over content already read (`hasContent`): a refetch that
 * fails then (the graph was deleted elsewhere, say) would take the view away,
 * and the form it holds with what was typed in it.
 */
export function useShownLoadFailure<T>(failure: T | null, hasContent: boolean): T | null {
  const dialogOpen = useSyncExternalStore(subscribeDialogHold, isGraphSwitchHeld, isGraphSwitchHeld)
  // One already shown stays: a dialog opened over it holds nothing of the view's.
  const wasShown = useRef(false)
  const shown = failure !== null && !(dialogOpen && hasContent && !wasShown.current) ? failure : null
  useEffect(() => {
    wasShown.current = shown !== null
  })
  return shown
}
