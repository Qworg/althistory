/**
 * A pair of events can hold several links, so a change or a removal names the
 * link by its own id: the request carries it. The views then read the graph's
 * links again (they keep no copy of their own, #95).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { queryKeys, useUpdateCausalLink, useDeleteCausalLink } from './useAPI'
import { apiClient } from '@/services/api'
import type { CausalRelationship } from '@/types'

vi.mock('@/services/api')

const link = (id: string): CausalRelationship =>
  ({ id, cause_event_id: 'e1', effect_event_id: 'e2', weight: 0.5, confidence: 0.5, evidence: 'x', relationship_type: 'direct', created_at: '', updated_at: '' }) as CausalRelationship

describe('causal link hooks name the link by its id', () => {
  let queryClient: QueryClient
  const linksKey = queryKeys.causal.relationships(null)

  function wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  }

  beforeEach(() => {
    vi.clearAllMocks()
    queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    // The graph's links, as the views read them
    queryClient.setQueryData(linksKey, [link('link_old'), link('link_new')])
    vi.mocked(apiClient.causal.updateLink).mockResolvedValue(link('link_new'))
    vi.mocked(apiClient.causal.deleteLink).mockResolvedValue(undefined)
  })

  it('sends the link id on an update, and the links are read again', async () => {
    const { result } = renderHook(() => useUpdateCausalLink(), { wrapper })
    expect(queryClient.getQueryState(linksKey)?.isInvalidated).toBe(false)
    await act(async () => {
      await result.current.mutateAsync({ causeEventId: 'e1', effectEventId: 'e2', data: { evidence: 'revised' }, linkId: 'link_new' })
    })
    expect(apiClient.causal.updateLink).toHaveBeenCalledWith('e1', 'e2', { evidence: 'revised' }, 'link_new')
    expect(queryClient.getQueryState(linksKey)?.isInvalidated).toBe(true)
  })

  it('sends the link id on a delete, and the links are read again', async () => {
    const { result } = renderHook(() => useDeleteCausalLink(), { wrapper })
    await act(async () => {
      await result.current.mutateAsync({ causeEventId: 'e1', effectEventId: 'e2', linkId: 'link_new' })
    })
    expect(apiClient.causal.deleteLink).toHaveBeenCalledWith('e1', 'e2', 'link_new')
    expect(queryClient.getQueryState(linksKey)?.isInvalidated).toBe(true)
  })

  it('still works for a caller that names no link: the oldest of the pair', async () => {
    const { result } = renderHook(() => useDeleteCausalLink(), { wrapper })
    await act(async () => {
      await result.current.mutateAsync({ causeEventId: 'e1', effectEventId: 'e2' })
    })
    expect(apiClient.causal.deleteLink).toHaveBeenCalledWith('e1', 'e2', undefined)
  })
})
