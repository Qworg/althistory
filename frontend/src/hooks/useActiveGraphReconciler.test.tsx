import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useActiveGraphReconciler, useActiveGraphId, useRollbackGraph } from './useGraphs'
import { apiClient } from '@/services/api'
import { getTabGraphId } from '@/services/activeGraph'
import { useGlobalStore } from '@/stores/globalStore'
import type { Graph } from '@/types'

vi.mock('@/services/api', () => ({
  apiClient: { graphs: { getActive: vi.fn(), rollback: vi.fn() } },
  apiAccessProblem: () => null,
}))

const getActive = vi.mocked(apiClient.graphs.getActive)

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

const graph = (id: string) => ({ id, name: id }) as unknown as Graph

function useBoth() {
  return { reconcile: useActiveGraphReconciler(), activeGraphId: useActiveGraphId() }
}

describe('useActiveGraphReconciler', () => {
  beforeEach(() => {
    localStorage.clear()
    getActive.mockReset()
  })

  it('adopts the server’s active graph when the remembered one is stale', async () => {
    localStorage.setItem('active_graph_id', 'graph-deleted')
    getActive.mockResolvedValue(graph('graph-live'))

    const { result } = renderHook(useBoth, { wrapper })

    await waitFor(() => expect(result.current.activeGraphId).toBe('graph-live'))
    expect(localStorage.getItem('active_graph_id')).toBe('graph-live')
    expect(result.current.reconcile.noActiveGraph).toBe(false)
  })

  it('forgets the remembered graph when the server has none active', async () => {
    localStorage.setItem('active_graph_id', 'graph-deleted')
    getActive.mockResolvedValue(null)

    const { result } = renderHook(useBoth, { wrapper })

    await waitFor(() => expect(result.current.reconcile.noActiveGraph).toBe(true))
    expect(result.current.activeGraphId).toBeNull()
    expect(localStorage.getItem('active_graph_id')).toBeNull()
  })

  it('leaves an agreeing id alone', async () => {
    localStorage.setItem('active_graph_id', 'graph-live')
    getActive.mockResolvedValue(graph('graph-live'))
    const listener = vi.fn()
    window.addEventListener('graph-switched', listener)

    const { result } = renderHook(useBoth, { wrapper })

    await waitFor(() => expect(getActive).toHaveBeenCalled())
    expect(result.current.activeGraphId).toBe('graph-live')
    expect(listener).not.toHaveBeenCalled()
    window.removeEventListener('graph-switched', listener)
  })

  it('follows a switch made in another tab, which had already written the remembered graph (#64)', async () => {
    localStorage.setItem('active_graph_id', 'g1')
    getActive.mockResolvedValue(graph('g1'))
    useGlobalStore.setState({ errors: [] })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const own = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const { result } = renderHook(useBoth, { wrapper: own })
    await waitFor(() => expect(getActive).toHaveBeenCalledTimes(1))
    expect(result.current.activeGraphId).toBe('g1')

    // Another tab opens g2: the server's active graph and localStorage both say g2.
    getActive.mockResolvedValue(graph('g2'))
    localStorage.setItem('active_graph_id', 'g2')
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'active_graph_id', oldValue: 'g1', newValue: 'g2' }))
    })

    // The storage event asks the server again, and the answer is followed.
    await waitFor(() => expect(result.current.activeGraphId).toBe('g2'))
    expect(getTabGraphId()).toBe('g2')
    expect(useGlobalStore.getState().errors.map((e) => e.message).join('\n')).toContain('changed outside this browser')
    // The views' data is refetched for the graph now shown, pressures included.
    const roots = invalidate.mock.calls.map(([filters]) => (filters?.queryKey as unknown[] | undefined)?.[0])
    expect(roots).toEqual(expect.arrayContaining(['events', 'arcs', 'causal', 'inference']))
  })

  it('refreshes the inferred pressures after a rollback (#64)', async () => {
    vi.mocked(apiClient.graphs.rollback).mockResolvedValue(graph('g1') as never)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const own = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const { result } = renderHook(() => useRollbackGraph(), { wrapper: own })
    await act(() => result.current.mutateAsync({ id: 'g1', version: 3 }))
    const roots = invalidate.mock.calls.map(([filters]) => (filters?.queryKey as unknown[] | undefined)?.[0])
    expect(roots).toEqual(expect.arrayContaining(['events', 'arcs', 'causal', 'inference']))
  })
})
