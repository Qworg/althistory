/**
 * The arc *queries*.
 *
 * The arc mutations live in `@/hooks/useAPI`, which is what the app imports;
 * they are the offline-aware ones. A second copy used to live here and was
 * never imported.
 */

import { useQuery } from '@tanstack/react-query'
import { apiClient } from '@/services/api'
import { ArcFilters } from '@/types'
import { queryKeys } from './useAPI'
import { useActiveGraphId } from './useGraphs'

/** The open graph's arcs, under `useAPI`'s key (with the graph in it). */
export function useArcs(filters?: ArcFilters) {
  const graphId = useActiveGraphId()
  return useQuery({
    queryKey: queryKeys.arcs.list(graphId, filters),
    queryFn: () => apiClient.arcs.getAll(filters, { graphId }),
  })
}

export function useArc(id: string) {
  const graphId = useActiveGraphId()
  return useQuery({
    queryKey: queryKeys.arcs.detail(graphId, id),
    queryFn: () => apiClient.arcs.getById(id, { graphId }),
    enabled: !!id,
  })
}
