import { useCallback, useEffect, useRef } from 'react'
import { useLocation } from 'react-router'
import { useGlobalStore } from '@/stores/globalStore'
import { useShallow } from 'zustand/react/shallow'
import { ViewMode, FilterState } from '@/types'
import { viewModeForPath } from '@/hooks/useViewShortcuts'
import { instantOfMs, toInstant } from '@althistory/calendar'

interface ViewState {
  selectedEvents: string[]
  selectedArcs: string[]
  filters: FilterState
  scrollPosition: { x: number; y: number }
  zoomLevel: number
  centerPoint: { x: number; y: number } | null
  timestamp: number
}

interface ViewStateMap {
  timeline: ViewState | null
  causal: ViewState | null
  'actor-perspective': ViewState | null
}

const STATE_EXPIRY_TIME = 30 * 60 * 1000 // 30 minutes

/**
 * Keeps the store's `viewMode` equal to the view the route shows.
 *
 * The route is the source of truth: the sidebar's links, the top-bar view
 * switcher, the mobile bar and the Alt+1/2/3 shortcuts all just navigate. This
 * runs from `useViewStateManager`, which `MainLayout` calls in every layout
 * mode, so the toolbar shows the actions of the view on screen whichever
 * navigation was used. (It used to run only inside the top-bar view switcher,
 * so in sidebar mode the toolbar stayed on the timeline's actions.)
 */
export function useRouteViewModeSync() {
  const { pathname } = useLocation()
  const { viewMode, setViewMode } = useGlobalStore(useShallow((state) => ({ viewMode: state.viewMode, setViewMode: state.setViewMode })))
  const routeViewMode = viewModeForPath(pathname)

  useEffect(() => {
    if (routeViewMode !== viewMode) {
      setViewMode(routeViewMode)
    }
  }, [routeViewMode, viewMode, setViewMode])

  return routeViewMode
}

export function useViewStateManager() {
  // Derive the view mode from the route first, so the save/restore effect
  // below sees the view that is actually on screen.
  useRouteViewModeSync()
  const {
    viewMode,
    selectedEvents,
    selectedArcs,
    activeFilters,
    sessionData,
    updateSessionData,
    setSelectedEvents,
    setSelectedArcs,
    setFilters
  } = useGlobalStore(useShallow((state) => ({ viewMode: state.viewMode, selectedEvents: state.selectedEvents, selectedArcs: state.selectedArcs, activeFilters: state.activeFilters, sessionData: state.sessionData, updateSessionData: state.updateSessionData, setSelectedEvents: state.setSelectedEvents, setSelectedArcs: state.setSelectedArcs, setFilters: state.setFilters })))

  const previousViewMode = useRef<ViewMode | null>(null)
  const scrollRestoreTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (scrollRestoreTimerRef.current !== null) clearTimeout(scrollRestoreTimerRef.current)
  }, [])
  const stateMap = useRef<ViewStateMap>({
    timeline: null,
    causal: null,
    'actor-perspective': null
  })

  // Get current scroll position
  const getCurrentScrollPosition = useCallback((): { x: number; y: number } => {
    const mainElement = document.querySelector('main')
    return {
      x: mainElement?.scrollLeft || 0,
      y: mainElement?.scrollTop || 0
    }
  }, [])

  // Set scroll position
  const setScrollPosition = useCallback((position: { x: number; y: number }) => {
    // Runs from a deferred timer, which can outlive the DOM (a torn-down test
    // environment, a server render): there is nothing to scroll then.
    if (typeof document === 'undefined') return
    const mainElement = document.querySelector('main')
    if (mainElement) {
      mainElement.scrollLeft = position.x
      mainElement.scrollTop = position.y
    }
  }, [])

  // Get current zoom level from session data
  const getCurrentZoomLevel = useCallback((mode: ViewMode = viewMode): number => {
    switch (mode) {
      case 'timeline':
        return sessionData.viewportState.timeline.zoomLevel
      case 'causal':
        // For causal graph, we might track zoom differently
        return 1
      case 'actor-perspective':
        return 1
      default:
        return 1
    }
  }, [viewMode, sessionData])

  // Get current center point from session data
  const getCurrentCenterPoint = useCallback((mode: ViewMode = viewMode): { x: number; y: number } | null => {
    switch (mode) {
      case 'timeline': {
        const centerTime = sessionData.viewportState.timeline.centerTime
        return centerTime ? { x: toInstant(centerTime).getTime(), y: 0 } : null
      }
      case 'causal':
        // For causal graph, center point might be different
        return null
      case 'actor-perspective':
        return null
      default:
        return null
    }
  }, [viewMode, sessionData])

  // Save current view state
  const saveCurrentViewState = useCallback(() => {
    const targetMode = previousViewMode.current ?? viewMode
    if (!targetMode) return

    const currentState: ViewState = {
      selectedEvents: [...selectedEvents],
      selectedArcs: [...selectedArcs],
      filters: { ...activeFilters },
      scrollPosition: getCurrentScrollPosition(),
      zoomLevel: getCurrentZoomLevel(targetMode),
      centerPoint: getCurrentCenterPoint(targetMode),
      timestamp: Date.now()
    }

    // Save to memory
    stateMap.current[targetMode] = currentState

    // Save to session storage for persistence across page reloads
    const stateKey = `viewState_${targetMode}`
    try {
      sessionStorage.setItem(stateKey, JSON.stringify(currentState))
    } catch (error) {
      console.warn('Failed to save view state to session storage:', error)
    }

    console.log(`Saved state for ${targetMode}:`, currentState)
  }, [
    viewMode,
    selectedEvents,
    selectedArcs,
    activeFilters,
    getCurrentScrollPosition,
    getCurrentZoomLevel,
    getCurrentCenterPoint
  ])

  // Restore view state
  const restoreViewState = useCallback((
    targetViewMode: ViewMode,
    options?: { preserveCurrentFilters?: boolean; preserveCurrentSelection?: boolean }
  ) => {
    // Try to get from memory first
    let savedState = stateMap.current[targetViewMode]

    // If not in memory, try session storage
    if (!savedState) {
      const stateKey = `viewState_${targetViewMode}`
      try {
        const storedState = sessionStorage.getItem(stateKey)
        if (storedState) {
          savedState = JSON.parse(storedState)
        }
      } catch (error) {
        console.warn('Failed to load view state from session storage:', error)
      }
    }

    // Check if state is still valid (not expired)
    if (savedState && Date.now() - savedState.timestamp < STATE_EXPIRY_TIME) {
      console.log(`Restoring state for ${targetViewMode}:`, savedState)

      // Restore selections, unless the selection is to carry over as it is
      if (!options?.preserveCurrentSelection) {
        setSelectedEvents(savedState.selectedEvents)
        setSelectedArcs(savedState.selectedArcs)
      }

      // Restore filters unless switching between views that share activeFilters
      if (!options?.preserveCurrentFilters) {
        setFilters(savedState.filters)
      }

      // Restore scroll position (with a small delay to ensure DOM is ready).
      // Tracked so it is cancelled on unmount instead of firing afterwards.
      if (scrollRestoreTimerRef.current !== null) clearTimeout(scrollRestoreTimerRef.current)
      scrollRestoreTimerRef.current = setTimeout(() => {
        scrollRestoreTimerRef.current = null
        setScrollPosition(savedState.scrollPosition)
      }, 100)

      // Restore zoom and center point through session data
      if (savedState.zoomLevel !== 1 || savedState.centerPoint) {
        const newViewportState = { ...sessionData.viewportState }
        
        switch (targetViewMode) {
          case 'timeline':
            newViewportState.timeline = {
              ...newViewportState.timeline,
              zoomLevel: savedState.zoomLevel,
              centerTime: savedState.centerPoint ? instantOfMs(savedState.centerPoint.x).toISOString() : null
            }
            break
          case 'causal':
            // Handle causal graph viewport state if needed
            break
          case 'actor-perspective':
            // Handle actor perspective viewport state if needed
            break
        }

        updateSessionData({ viewportState: newViewportState })
      }

      return true
    } else {
      // Clear expired state
      if (savedState) {
        stateMap.current[targetViewMode] = null
        const stateKey = `viewState_${targetViewMode}`
        try {
          sessionStorage.removeItem(stateKey)
        } catch (error) {
          console.warn('Failed to remove expired view state:', error)
        }
      }
      return false
    }
  }, [
    setSelectedEvents,
    setSelectedArcs,
    setFilters,
    setScrollPosition,
    sessionData,
    updateSessionData
  ])

  // Clear all saved states
  const clearAllViewStates = useCallback(() => {
    stateMap.current = {
      timeline: null,
      causal: null,
      'actor-perspective': null
    }

    // Clear from session storage
    const viewModes: ViewMode[] = ['timeline', 'causal', 'actor-perspective']
    viewModes.forEach(mode => {
      const stateKey = `viewState_${mode}`
      try {
        sessionStorage.removeItem(stateKey)
      } catch (error) {
        console.warn('Failed to remove view state from session storage:', error)
      }
    })
  }, [])

  // Clear state for specific view
  const clearViewState = useCallback((targetViewMode: ViewMode) => {
    stateMap.current[targetViewMode] = null
    const stateKey = `viewState_${targetViewMode}`
    try {
      sessionStorage.removeItem(stateKey)
    } catch (error) {
      console.warn('Failed to remove view state from session storage:', error)
    }
  }, [])

  // Handle view mode changes
  useEffect(() => {
    // Save state when leaving a view
    if (previousViewMode.current && previousViewMode.current !== viewMode) {
      saveCurrentViewState()
    }

    // Restore state when entering a view
    if (viewMode && viewMode !== previousViewMode.current) {
      // Small delay to ensure the new view is mounted
      // The filters and the selection are shared by every view, so a switch
      // keeps them: an event selected on the timeline is still selected in
      // the causal graph (Req 13.2), rather than replaced by what that view
      // had selected last time.
      setTimeout(() => {
        restoreViewState(viewMode, { preserveCurrentFilters: true, preserveCurrentSelection: true })
      }, 150)
    }

    previousViewMode.current = viewMode
  }, [viewMode, saveCurrentViewState, restoreViewState])

  // Save state before page unload
  useEffect(() => {
    const handleBeforeUnload = () => {
      if (previousViewMode.current) {
        saveCurrentViewState()
      }
    }

    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [saveCurrentViewState])

  // Clean up expired states periodically
  useEffect(() => {
    const cleanupInterval = setInterval(() => {
      const now = Date.now()
      const viewModes: ViewMode[] = ['timeline', 'causal', 'actor-perspective']
      
      viewModes.forEach(mode => {
        const state = stateMap.current[mode]
        if (state && now - state.timestamp > STATE_EXPIRY_TIME) {
          clearViewState(mode)
        }
      })
    }, 5 * 60 * 1000) // Check every 5 minutes

    return () => clearInterval(cleanupInterval)
  }, [clearViewState])

  return {
    saveCurrentViewState,
    restoreViewState,
    clearAllViewStates,
    clearViewState,
    hasStateFor: (viewMode: ViewMode) => {
      const state = stateMap.current[viewMode]
      return state !== null && Date.now() - state.timestamp < STATE_EXPIRY_TIME
    }
  }
}