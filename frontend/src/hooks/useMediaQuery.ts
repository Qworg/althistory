import { useCallback, useSyncExternalStore } from 'react'

const listOf = (query: string): MediaQueryList | null => (typeof window.matchMedia === 'function' ? window.matchMedia(query) : null)

/** Whether a media query holds now; false where the environment cannot say. */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (changed: () => void) => {
      const list = listOf(query)
      list?.addEventListener?.('change', changed)
      return () => list?.removeEventListener?.('change', changed)
    },
    [query]
  )
  return useSyncExternalStore(subscribe, () => Boolean(listOf(query)?.matches))
}

/** A phone or tablet used with a finger: what it is told is in its own words. */
export const useTouchScreen = (): boolean => useMediaQuery('(pointer: coarse)')

/** Below Tailwind's `lg` (1024 px) a selection's inspector is a sheet over the page, and covers what is under it. */
export const useInspectorIsSheet = (): boolean => useMediaQuery('(max-width: 1023.98px)')
