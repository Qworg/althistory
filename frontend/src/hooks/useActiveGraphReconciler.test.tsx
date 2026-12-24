import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useActiveGraphReconciler, useActiveGraphId, useRollbackGraph, useSwitchGraph, graphKeys } from './useGraphs'
import { APIError, apiClient, storeApiKey } from '@/services/api'
import { getTabGraphId, isTabOwnChoice } from '@/services/activeGraph'
import { getWaitingSwitch, holdGraphSwitch } from '@/services/dialogHold'
import { useGlobalStore } from '@/stores/globalStore'
import type { Graph } from '@/types'

// The real error reading (apiAccessProblem, isRefusal); only the calls are faked.
vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  apiClient: { graphs: { getActive: vi.fn(), getById: vi.fn(), rollback: vi.fn(), switch: vi.fn() } },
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

  it('keeps the view while a dialog holds its graph, though the server has none active any more (#156)', async () => {
    localStorage.setItem('active_graph_id', 'g1')
    getActive.mockResolvedValue(graph('g1'))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const own = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const { result } = renderHook(useBoth, { wrapper: own })
    await waitFor(() => expect(getActive).toHaveBeenCalled())

    let release = () => {}
    act(() => void (release = holdGraphSwitch()))
    getActive.mockResolvedValue(null)
    await act(() => client.invalidateQueries({ queryKey: graphKeys.active() }))
    await waitFor(() => expect(getWaitingSwitch()).toEqual({ id: null, name: null }))
    // The layout replaces the view, and the form in it, when this is true.
    expect(result.current.reconcile.noActiveGraph).toBe(false)
    expect(result.current.activeGraphId).toBe('g1')

    act(() => release())
    await waitFor(() => expect(result.current.reconcile.noActiveGraph).toBe(true))
    expect(result.current.activeGraphId).toBeNull()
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

  it('does not follow an answer asked before this tab\'s own switch back to the old graph', async () => {
    localStorage.setItem('active_graph_id', 'g1')
    getActive.mockResolvedValue(graph('g1'))
    useGlobalStore.setState({ errors: [] })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const own = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const { result } = renderHook(() => ({ ...useBoth(), switchGraph: useSwitchGraph() }), { wrapper: own })
    await waitFor(() => expect(getActive).toHaveBeenCalledTimes(1))

    // A refetch of the server's active graph is in flight, asked before the switch.
    let answerLate: (value: Graph) => void = () => {}
    getActive.mockImplementationOnce(() => new Promise<Graph>((resolve) => (answerLate = resolve)))
    void client.refetchQueries({ queryKey: graphKeys.active() })
    await waitFor(() => expect(getActive).toHaveBeenCalledTimes(2))

    vi.mocked(apiClient.graphs.switch).mockResolvedValue(undefined)
    await act(() => result.current.switchGraph.mutateAsync('g2'))
    expect(result.current.activeGraphId).toBe('g2')

    // The old answer arrives after the switch: it names g1.
    await act(async () => answerLate(graph('g1')))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(result.current.activeGraphId).toBe('g2')
    expect(useGlobalStore.getState().errors.map((e) => e.message).join('\n')).not.toContain('changed outside this browser')
  })

  describe('with a key limited to some graphs, which may not activate one', () => {
    const refusal = () => new APIError('Changing the active graph affects every client', 403, 'ACTIVATION_NEEDS_ALL_GRAPHS')
    const activeOutsideScope = () =>
      new APIError('The active graph is not one this API key may access', 403, 'ACTIVE_GRAPH_OUTSIDE_KEY_SCOPE')
    const getById = vi.mocked(apiClient.graphs.getById)

    async function openOnA() {
      localStorage.setItem('active_graph_id', 'gA')
      getActive.mockResolvedValue(graph('gA'))
      useGlobalStore.setState({ errors: [] })
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const own = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
      const view = renderHook(() => ({ ...useBoth(), switchGraph: useSwitchGraph() }), { wrapper: own })
      await waitFor(() => expect(getActive).toHaveBeenCalledTimes(1))
      return { client, ...view }
    }
    const notices = () => useGlobalStore.getState().errors.map((e) => e.message).join('\n')

    it('opens the graph in this tab alone, and keeps it while the server keeps another active', async () => {
      const { client, result } = await openOnA()
      const invalidate = vi.spyOn(client, 'invalidateQueries')
      vi.mocked(apiClient.graphs.switch).mockRejectedValueOnce(refusal())

      await act(() => result.current.switchGraph.mutateAsync('gB'))
      expect(result.current.activeGraphId).toBe('gB')
      expect(isTabOwnChoice()).toBe(true)
      expect(result.current.switchGraph.error).toBeNull()
      const roots = invalidate.mock.calls.map(([filters]) => (filters?.queryKey as unknown[] | undefined)?.[0])
      expect(roots).toEqual(expect.arrayContaining(['events', 'arcs', 'causal', 'inference']))

      // The server still answers gA: the tab is not taken back to it.
      await act(() => client.refetchQueries({ queryKey: graphKeys.active() }))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(result.current.activeGraphId).toBe('gB')
      expect(notices()).not.toContain('changed outside this browser')

      // Nor by a later switch outside this browser: it moves header-less
      // clients, not this tab, whose requests name gB.
      getActive.mockResolvedValue(graph('gC'))
      await act(() => client.refetchQueries({ queryKey: graphKeys.active() }))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(result.current.activeGraphId).toBe('gB')
      expect(notices()).toBe('')
      expect(result.current.reconcile.noActiveGraph).toBe(false)
    })

    it('still has a graph open when the server has none active', async () => {
      const { client, result } = await openOnA()
      vi.mocked(apiClient.graphs.switch).mockRejectedValueOnce(refusal())
      await act(() => result.current.switchGraph.mutateAsync('gB'))

      getActive.mockResolvedValue(null)
      await act(() => client.refetchQueries({ queryKey: graphKeys.active() }))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(result.current.activeGraphId).toBe('gB')
      expect(result.current.reconcile.noActiveGraph).toBe(false)
    })

    it('follows the server again once a graph is opened by activating it', async () => {
      const { client, result } = await openOnA()
      vi.mocked(apiClient.graphs.switch).mockRejectedValueOnce(refusal())
      await act(() => result.current.switchGraph.mutateAsync('gB'))

      // One clock tick for all of it: the server's next answer lands in the
      // same millisecond as the switch's own record of the active graph.
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
      vi.mocked(apiClient.graphs.switch).mockResolvedValueOnce(undefined)
      getActive.mockResolvedValue(graph('gC'))
      await act(() => result.current.switchGraph.mutateAsync('gC'))
      expect(isTabOwnChoice()).toBe(false)

      getActive.mockResolvedValue(graph('gD'))
      await act(() => client.refetchQueries({ queryKey: graphKeys.active() }))
      await waitFor(() => expect(result.current.activeGraphId).toBe('gD'))
      expect(notices()).toContain('changed outside this browser')
      now.mockRestore()
    })

    it('fails as before for any other refusal', async () => {
      const { result } = await openOnA()
      const other = new APIError('Forbidden', 403, 'FORBIDDEN')
      vi.mocked(apiClient.graphs.switch).mockRejectedValueOnce(other)

      await act(async () => {
        await expect(result.current.switchGraph.mutateAsync('gB')).rejects.toBe(other)
      })
      expect(result.current.activeGraphId).toBe('gA')
      expect(isTabOwnChoice()).toBe(false)
    })

    it('keeps its own graph, with no key problem, when the server activates one the key may not read', async () => {
      const { client, result } = await openOnA()
      getById.mockResolvedValue(graph('gB'))
      vi.mocked(apiClient.graphs.switch).mockRejectedValueOnce(refusal())
      await act(() => result.current.switchGraph.mutateAsync('gB'))

      // The CLI activates gZ, outside this key's graphs.
      getActive.mockRejectedValue(activeOutsideScope())
      await act(async () => {
        await client.refetchQueries({ queryKey: graphKeys.active() })
      })
      await waitFor(() => expect(client.getQueryState(graphKeys.active())?.status).toBe('error'))
      expect(getActive).toHaveBeenCalledTimes(2) // refused once, not retried
      expect(result.current.reconcile.accessProblem).toBeNull()
      expect(result.current.reconcile.noActiveGraph).toBe(false)
      expect(result.current.activeGraphId).toBe('gB')
      expect(notices()).toBe('')
    })

    it('offers the graph menu, not the key panel, when the tab has nothing open and the server’s graph is hidden from the key', async () => {
      getActive.mockRejectedValue(activeOutsideScope())
      const { result } = renderHook(useBoth, { wrapper })
      await waitFor(() => expect(result.current.reconcile.noActiveGraph).toBe(true))
      expect(result.current.reconcile.accessProblem).toBeNull()

      // A 403 without the code is still a key without permission.
      getActive.mockRejectedValue(new APIError('Forbidden', 403))
      const other = renderHook(useBoth, { wrapper })
      await waitFor(() => expect(other.result.current.reconcile.accessProblem).toBe('forbidden'))
    })

    it('lets go of its own graph when that graph is deleted, and follows the server again', async () => {
      const { client, result } = await openOnA()
      getById.mockResolvedValue(graph('gB'))
      vi.mocked(apiClient.graphs.switch).mockRejectedValueOnce(refusal())
      await act(() => result.current.switchGraph.mutateAsync('gB'))
      await waitFor(() => expect(getById).toHaveBeenCalledWith('gB'))

      getById.mockRejectedValue(new APIError('Graph not found', 404, 'NOT_FOUND'))
      await act(async () => {
        await client.refetchQueries({ queryKey: graphKeys.detail('gB') })
      })
      await waitFor(() => expect(result.current.activeGraphId).toBe('gA'))
      expect(isTabOwnChoice()).toBe(false)
      expect(notices()).toContain('The graph this tab had open is no longer available')
    })

    it('closes its own graph when it is deleted and the server’s graph is hidden from the key', async () => {
      const { client, result } = await openOnA()
      getById.mockResolvedValue(graph('gB'))
      vi.mocked(apiClient.graphs.switch).mockRejectedValueOnce(refusal())
      await act(() => result.current.switchGraph.mutateAsync('gB'))
      getActive.mockRejectedValue(activeOutsideScope())
      await act(async () => {
        await client.refetchQueries({ queryKey: graphKeys.active() })
      })

      getById.mockRejectedValue(new APIError('Forbidden', 403))
      await act(async () => {
        await client.refetchQueries({ queryKey: graphKeys.detail('gB') })
      })
      await waitFor(() => expect(result.current.activeGraphId).toBeNull())
      expect(result.current.reconcile.noActiveGraph).toBe(true)
      expect(result.current.reconcile.accessProblem).toBeNull()
      expect(notices()).toContain('no longer available')
    })

    it('follows the server again after a new key is stored', async () => {
      const { result } = await openOnA()
      getById.mockResolvedValue(graph('gB'))
      vi.mocked(apiClient.graphs.switch).mockRejectedValueOnce(refusal())
      await act(() => result.current.switchGraph.mutateAsync('gB'))
      expect(result.current.activeGraphId).toBe('gB')

      act(() => storeApiKey('ak_admin'))
      await waitFor(() => expect(result.current.activeGraphId).toBe('gA'))
      expect(notices()).not.toContain('changed outside this browser')
      localStorage.removeItem('api_key')
    })

    it('says the new key, not an outside switch, moved the tab, though the server answers after the reset', async () => {
      const { client, result } = await openOnA()
      getById.mockResolvedValue(graph('gB'))
      vi.mocked(apiClient.graphs.switch).mockRejectedValueOnce(refusal())
      await act(() => result.current.switchGraph.mutateAsync('gB'))

      act(() => {
        storeApiKey('ak_admin')
        void client.resetQueries()
      })
      await waitFor(() => expect(result.current.activeGraphId).toBe('gA'))
      expect(notices()).toContain('Now showing gA, the server\'s active graph')
      expect(notices()).not.toContain('changed outside this browser')
      localStorage.removeItem('api_key')
    })

    it('keeps a graph reopened after access came back, whatever refusal was cached for it', async () => {
      const { client, result } = await openOnA()
      getById.mockResolvedValue(graph('gB'))
      vi.mocked(apiClient.graphs.switch).mockRejectedValueOnce(refusal())
      await act(() => result.current.switchGraph.mutateAsync('gB'))

      // gB is taken from the key's graphs for a while: the tab lets it go.
      getById.mockRejectedValue(new APIError('Forbidden', 403))
      await act(async () => {
        await client.refetchQueries({ queryKey: graphKeys.detail('gB') })
      })
      await waitFor(() => expect(result.current.activeGraphId).toBe('gA'))

      // Access comes back, and the user opens gB again; the refusal is still cached.
      getById.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        return graph('gB')
      })
      useGlobalStore.setState({ errors: [] })
      vi.mocked(apiClient.graphs.switch).mockRejectedValueOnce(refusal())
      await act(() => result.current.switchGraph.mutateAsync('gB'))
      await new Promise((resolve) => setTimeout(resolve, 80))
      expect(result.current.activeGraphId).toBe('gB')
      expect(isTabOwnChoice()).toBe(true)
      expect(notices()).toBe('')

      // Nor does that old loss close it later, when a new key sees no active graph it may read.
      getActive.mockRejectedValue(activeOutsideScope())
      act(() => {
        storeApiKey('ak_other')
        void client.resetQueries({ queryKey: graphKeys.active() })
      })
      await new Promise((resolve) => setTimeout(resolve, 80))
      expect(result.current.activeGraphId).toBe('gB')
      expect(result.current.reconcile.noActiveGraph).toBe(false)
      localStorage.removeItem('api_key')
    })
  })
})
