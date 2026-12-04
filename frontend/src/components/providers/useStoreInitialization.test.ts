import { renderHook, act } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useStoreInitialization } from '@/hooks/useStoreInitialization'
import { useGlobalStore } from '@/stores/globalStore'
import { userPreferencesPersistence, sessionDataPersistence } from '@/utils/persistence'
import { UserPreferences } from '@/types'

const originalPreferences: UserPreferences = useGlobalStore.getState().userPreferences
const originalSessionData = useGlobalStore.getState().sessionData

describe('useStoreInitialization (mounted at the app root)', () => {
  beforeEach(() => {
    localStorage.clear()
    useGlobalStore.setState({
      userPreferences: originalPreferences,
      sessionData: originalSessionData,
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    localStorage.clear()
  })

  it('hydrates persisted preferences and session data on mount', () => {
    userPreferencesPersistence.save<UserPreferences>({ ...originalPreferences, theme: 'dark' })
    sessionDataPersistence.save({ ...originalSessionData, lastViewMode: 'causal' })

    renderHook(() => useStoreInitialization())

    expect(useGlobalStore.getState().userPreferences.theme).toBe('dark')
    expect(useGlobalStore.getState().sessionData.lastViewMode).toBe('causal')
  })

  it('persists preference changes made after mount', () => {
    vi.useFakeTimers()
    renderHook(() => useStoreInitialization())

    act(() => {
      useGlobalStore.getState().setUserPreferences({ theme: 'dark' })
    })

    act(() => {
      vi.advanceTimersByTime(600)
    })

    const persisted = userPreferencesPersistence.load<UserPreferences>()
    expect(persisted?.theme).toBe('dark')
  })

  it('writes a burst of session changes once, after they stop (#103)', () => {
    vi.useFakeTimers()
    renderHook(() => useStoreInitialization())
    const save = vi.spyOn(sessionDataPersistence, 'save')

    act(() => {
      // Changes made with setState directly, as the subscriber exists to catch.
      for (let zoom = 1; zoom <= 5; zoom++) {
        const { sessionData } = useGlobalStore.getState()
        useGlobalStore.setState({
          sessionData: { ...sessionData, viewportState: { ...sessionData.viewportState, timeline: { ...sessionData.viewportState.timeline, zoomLevel: zoom } } },
        })
        vi.advanceTimersByTime(200)
      }
    })
    expect(save).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(save).toHaveBeenCalledTimes(1)
    expect(sessionDataPersistence.load<typeof originalSessionData>()?.viewportState.timeline.zoomLevel).toBe(5)
    save.mockRestore()
  })

  it('leaves no save pending once unmounted', () => {
    vi.useFakeTimers()
    const { unmount } = renderHook(() => useStoreInitialization())
    const save = vi.spyOn(sessionDataPersistence, 'save')
    act(() => {
      useGlobalStore.setState({ sessionData: { ...useGlobalStore.getState().sessionData, recentSearches: ['x'] } })
    })
    unmount()
    vi.advanceTimersByTime(2000)
    expect(save).not.toHaveBeenCalled()
    save.mockRestore()
  })
})
