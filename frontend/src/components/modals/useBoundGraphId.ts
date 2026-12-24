import { useRef } from 'react'
import { getTabGraphId } from '@/services/activeGraph'

/**
 * The graph a dialog was opened on: what its writes name, whatever the tab
 * opens meanwhile. Taken as it opens, and again each time it does.
 */
export function useBoundGraphId(isOpen: boolean): string | null {
  const bound = useRef<string | null>(null)
  const wasOpen = useRef(false)
  if (isOpen && !wasOpen.current) bound.current = getTabGraphId()
  wasOpen.current = isOpen
  return bound.current
}
