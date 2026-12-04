import { Suspense } from 'react'
import { Routes, Route, Navigate, useLocation } from 'react-router'
import { NotFoundView } from './NotFoundView'
import { loadActorPerspectiveView, loadCausalGraphView, loadTimelineView } from './viewChunks'
import { lazyWithRetry } from '@/utils/lazyWithRetry'

// Each view is loaded on demand (#103); see viewChunks. A view whose chunk
// fails to load is fetched again by the view boundary's "Try again".
const TimelineView = lazyWithRetry(loadTimelineView, (m) => m.TimelineView)
const CausalGraphView = lazyWithRetry(loadCausalGraphView, (m) => m.CausalGraphView)
const ActorPerspectiveView = lazyWithRetry(loadActorPerspectiveView, (m) => m.ActorPerspectiveView)

/** "/" -> "/timeline", keeping a shared link's filters (query) and fragment. */
function RootRedirect() {
  const { search, hash } = useLocation()
  return <Navigate to={{ pathname: '/timeline', search, hash }} replace />
}

/** While a view's chunk is fetched (the first visit only). */
function ViewChunkLoading() {
  return (
    <p role="status" className="py-12 text-center text-sm text-ink-secondary">
      Loading view…
    </p>
  )
}

export function AppRoutes() {
  return (
    <Suspense fallback={<ViewChunkLoading />}>
      <Routes>
        {/* One address per view: "/" is the timeline, so it goes there, and
            the navigation's Timeline item is the active one. */}
        <Route path="/" element={<RootRedirect />} />
        <Route path="/timeline" element={<TimelineView />} />
        <Route path="/causal-graph" element={<CausalGraphView />} />
        <Route path="/actor-perspective" element={<ActorPerspectiveView />} />
        {/* Any other address: say so, with a way back, not an empty page. */}
        <Route path="*" element={<NotFoundView />} />
      </Routes>
    </Suspense>
  )
}
