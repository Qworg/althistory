/**
 * A graph's events, arcs and links are cached under that graph, and asked for
 * by name (#64). Under one key for every graph, the views kept showing the old
 * graph's data after a switch until it went stale, and a refetch answered by
 * the server's active graph could be cached under the wrong graph.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { apiClient } from '@/services/api'
import { setTabGraphId } from '@/services/activeGraph'
import { useEvents } from './useEvents'
import { useArcs } from './useArcs'
import { useCausalRelationships } from './useAPI'

vi.mock('@/services/api', () => ({
  apiClient: {
    events: { getAll: vi.fn() },
    arcs: { getAll: vi.fn() },
    causal: { getRelationships: vi.fn() },
  },
  APIError: class extends Error {},
}))

const byGraph = (graph: string | null | undefined) => [{ id: `${graph}-1` }]

describe('graph-scoped queries', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.mocked(apiClient.events.getAll).mockImplementation(async (_filters, scope) => byGraph(scope?.graphId) as never)
    vi.mocked(apiClient.arcs.getAll).mockImplementation(async (_filters, scope) => byGraph(scope?.graphId) as never)
    vi.mocked(apiClient.causal.getRelationships).mockImplementation(async (_id, scope) => byGraph(scope?.graphId) as never)
  })

  it('show the graph that is opened, asking for it by name, without waiting for the old data to go stale', async () => {
    setTabGraphId('g1')
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const { result } = renderHook(
      () => ({ events: useEvents({ limit: 1000 }), arcs: useArcs(), links: useCausalRelationships() }),
      { wrapper }
    )
    await waitFor(() => expect(result.current.events.data).toEqual(byGraph('g1')))
    await waitFor(() => expect(result.current.arcs.data).toEqual(byGraph('g1')))
    await waitFor(() => expect(result.current.links.data).toEqual(byGraph('g1')))

    act(() => setTabGraphId('g2'))

    await waitFor(() => expect(result.current.events.data).toEqual(byGraph('g2')))
    await waitFor(() => expect(result.current.arcs.data).toEqual(byGraph('g2')))
    await waitFor(() => expect(result.current.links.data).toEqual(byGraph('g2')))
    expect(apiClient.events.getAll).toHaveBeenLastCalledWith({ limit: 1000 }, { graphId: 'g2' })
    expect(apiClient.arcs.getAll).toHaveBeenLastCalledWith(undefined, { graphId: 'g2' })
  })
})
