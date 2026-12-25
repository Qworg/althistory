import { useEffect, useLayoutEffect } from 'react'
import { useGlobalStore } from '@/stores/globalStore'
import { sessionDataPersistence } from '@/utils/persistence'

/**
 * Hook to initialize the global store with persisted data
 * Should be called once at the app root level
 */
export function useStoreInitialization() {
  const loadPreferences = useGlobalStore(state => state.loadPreferences)
  const loadSessionData = useGlobalStore(state => state.loadSessionData)

  // A layout effect, so what was saved is in the store before any effect of
  // the views runs: a link's filters are read over the saved ones, not under.
  useLayoutEffect(() => {
    // Load persisted preferences and session data on app initialization
    loadPreferences()
    loadSessionData()
  }, [loadPreferences, loadSessionData])

  // Save again once changes stop: the store's actions already save as they
  // change, so this catches a change made with `setState` directly. One
  // timer for each record, cleared on the next change, so a burst of changes
  // (a drag's every position) writes once. (It used to return the cleanup
  // from inside the listener, which zustand ignores: every change wrote.)
  useEffect(() => {
    let preferencesTimer: ReturnType<typeof setTimeout> | undefined
    let sessionTimer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = useGlobalStore.subscribe((state, prevState) => {
      if (state.userPreferences !== prevState.userPreferences) {
        clearTimeout(preferencesTimer)
        preferencesTimer = setTimeout(() => useGlobalStore.getState().savePreferences(), 500)
      }
      if (state.sessionData !== prevState.sessionData) {
        clearTimeout(sessionTimer)
        sessionTimer = setTimeout(() => useGlobalStore.getState().saveSessionData(), 1000)
      }
    })

    return () => {
      unsubscribe()
      clearTimeout(preferencesTimer)
      clearTimeout(sessionTimer)
    }
  }, [])

  // Another tab saved the session: take its changes in now (#126), so this
  // tab shows them (a graph arranged there opens arranged here) and its own
  // next save starts from them. The save merges too, for a write that lands
  // before this event arrives.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === sessionDataPersistence.key) useGlobalStore.getState().syncSessionFromStorage()
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])
}
