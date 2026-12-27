import { useCallback } from 'react'
import { useGlobalStore } from '@/stores/globalStore'

/** Whether shortcuts of one character work (Settings, on unless switched off). */
export const useSingleKeyShortcuts = (): boolean =>
  useGlobalStore((state) => state.userPreferences?.accessibility?.singleKeyShortcuts !== false)

/** A tooltip without the key in brackets at its end: "Create new event (E)" -> "Create new event". */
export const withoutShortcut = (text?: string) => text?.replace(/\s*\([^)]*\)\s*$/, '')

/** Drops the key from a tooltip while single-key shortcuts are off, so no control offers a key that does nothing. */
export function useKeyHint(): <T extends string | undefined>(tooltip: T) => T {
  const on = useSingleKeyShortcuts()
  return useCallback(<T extends string | undefined>(tooltip: T) => (on ? tooltip : (withoutShortcut(tooltip) as T)), [on])
}
