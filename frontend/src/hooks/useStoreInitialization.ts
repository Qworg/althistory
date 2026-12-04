import { useEffect } from 'react'
import { useGlobalStore } from '@/stores/globalStore'

/**
 * Hook to initialize the global store with persisted data
 * Should be called once at the app root level
 */
export function useStoreInitialization() {
  const loadPreferences = useGlobalStore(state => state.loadPreferences)
  const loadSessionData = useGlobalStore(state => state.loadSessionData)

  useEffect(() => {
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
}
