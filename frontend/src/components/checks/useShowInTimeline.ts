import { useCallback } from 'react'
import { useNavigate } from 'react-router'
import { hasActiveFilters } from '@/components/filters/filterUtils'
import { useGlobalStore } from '@/stores/globalStore'
import { focusTimelineMark } from '@/components/a11y/focusTimelineMark'

/**
 * Opens the timeline on one event or arc, selected and in view: the whole
 * history is fitted to the canvas, and filters that might hide it are cleared,
 * with a word about it. The focus follows, once the caller's panel has closed.
 */
export function useShowInTimeline(): (ref: { type: 'event' | 'arc'; id: string; name?: string }) => void {
  const navigate = useNavigate()
  return useCallback(
    ({ type, id, name }) => {
      const store = useGlobalStore.getState()
      if (hasActiveFilters(store.activeFilters)) {
        store.clearFilters()
        store.addError({ type: 'info', message: `The filters were cleared, to show the ${type}.` })
      }
      const { viewportState } = store.sessionData
      store.updateSessionData({
        viewportState: {
          ...viewportState,
          timeline: {
            ...viewportState.timeline,
            zoomLevel: 1,
            centerTime: null,
            fitToViewTrigger: (viewportState.timeline.fitToViewTrigger || 0) + 1,
          },
        },
      })
      store.setSelectedArcs(type === 'arc' ? [id] : [])
      store.setSelectedEvents(type === 'event' ? [id] : [])
      navigate('/timeline')
      focusTimelineMark(`${type}:${id}`, `Showing ${name ? `“${name}”` : `the ${type}`} on the timeline`)
    },
    [navigate]
  )
}
