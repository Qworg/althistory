// Each view is its own chunk (#103): the causal graph view brings Cytoscape
// and its layouts, about 600 kB, which the timeline does not need.
export const loadTimelineView = () => import('@/components/views/TimelineView')
export const loadCausalGraphView = () => import('@/components/views/CausalGraphView')
export const loadActorPerspectiveView = () => import('@/components/views/ActorPerspectiveView')

/**
 * Fetch every view's chunk, after the first one is on screen. Switching
 * views is then as quick as before the split, and the service worker caches
 * each chunk as it is fetched, so a view not yet opened still opens offline.
 * A chunk that fails to load here is left to the route, which retries.
 */
export function preloadViews(): void {
  for (const load of [loadTimelineView, loadCausalGraphView, loadActorPerspectiveView]) {
    load().catch(() => undefined)
  }
}
