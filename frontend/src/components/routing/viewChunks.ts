// Each view is its own chunk (#103): the causal graph view brings Cytoscape
// and its layouts, about 600 kB, which the timeline does not need.
export const loadTimelineView = () => import('@/components/views/TimelineView')
export const loadCausalGraphView = () => import('@/components/views/CausalGraphView')
export const loadActorPerspectiveView = () => import('@/components/views/ActorPerspectiveView')

