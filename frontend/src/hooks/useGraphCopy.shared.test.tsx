import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { COPY_GONE_MESSAGE, resumeCopyPolling, useGraphCopy } from './useGraphCopy'
import { useCopyStore } from '@/stores/copyStore'
import { apiClient } from '@/services/api'
import { CopyOperation, CopyResult } from '@/types'

vi.mock('@/services/api', () => ({
  apiClient: {
    graph: {
      copyFull: vi.fn(),
      copyByTimeRange: vi.fn(),
      copyByFilter: vi.fn(),
      getCopyStatus: vi.fn(),
      cancelCopy: vi.fn(),
    },
  },
}))

const { addError } = vi.hoisted(() => ({ addError: vi.fn() }))

vi.mock('@/stores/globalStore', () => ({
  useGlobalStore: () => ({
    addError,
    addLoadingOperation: vi.fn(),
    removeLoadingOperation: vi.fn(),
  }),
}))

const createWrapper = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
}

const copyResult = (id: string, name: string): CopyResult => ({
  id,
  name,
  status: 'pending',
  progress: 0,
  created_at: '2024-01-01T00:00:00Z',
})

describe('the shared copy state', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // The polling intervals are real timers; the store is reset between tests,
    // so the ones a previous test started have to be released or they keep
    // running for the rest of the file.
    useCopyStore.getState().stopAllPolling()
    useCopyStore.setState({
      activeOperations: [],
      completedOperations: [],
      pollingIntervals: new Map(),
    })
  })

  afterEach(() => {
    useCopyStore.getState().stopAllPolling()
  })

  it('shows one hook instance the copy another instance started', async () => {
    // The whole point: the modal starts the copy, the progress panel and the
    // history panel have to see it. Before the state was shared, each
    // instance of the hook had its own.
    vi.mocked(apiClient.graph.copyFull).mockResolvedValue(copyResult('copy-1', 'Copy One'))

    const first = renderHook(() => useGraphCopy(), { wrapper: createWrapper() })
    const second = renderHook(() => useGraphCopy(), { wrapper: createWrapper() })

    // A copy needs a name; without one the hook refuses to start it.
    act(() => {
      first.result.current.setCopyName('Copy One')
    })

    await act(async () => {
      await first.result.current.createFullCopy()
    })

    await waitFor(() => {
      expect(second.result.current.copyState.activeOperations).toHaveLength(1)
    })

    expect(second.result.current.copyState.activeOperations[0]?.id).toBe('copy-1')
    expect(useCopyStore.getState().activeOperations).toHaveLength(1)
  })

  it('moves a finished copy to the completed list for every instance', async () => {

    vi.mocked(apiClient.graph.copyFull).mockResolvedValue(copyResult('copy-2', 'Copy Two'))
    vi.mocked(apiClient.graph.getCopyStatus).mockResolvedValue({
      id: 'copy-2',
      name: 'Copy Two',
      status: 'completed',
      progress: 100,
      created_at: '2024-01-01T00:00:00Z',
      completed_at: '2024-01-01T00:01:00Z',
    })

    const first = renderHook(() => useGraphCopy(), { wrapper: createWrapper() })
    const second = renderHook(() => useGraphCopy(), { wrapper: createWrapper() })

    act(() => {
      first.result.current.setCopyName('Copy Two')
    })

    await act(async () => {
      await first.result.current.createFullCopy()
    })

    // The poll itself is covered elsewhere; what matters here is that the
    // finished copy is shared, so the store is updated the way the poll does.
    act(() => {
      useCopyStore.getState().updateOperation('copy-2', {
        status: 'completed',
        progress: 100,
      })
    })

    await waitFor(() => {
      expect(useCopyStore.getState().completedOperations).toHaveLength(1)
    })

    await waitFor(() => {
      expect(second.result.current.copyState.completedOperations).toHaveLength(1)
    })
    expect(second.result.current.copyState.completedOperations[0]?.id).toBe('copy-2')
  })

  it('polls the copy and stops when it finishes', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(apiClient.graph.copyFull).mockResolvedValue(copyResult('copy-4', 'Copy Four'))
      vi.mocked(apiClient.graph.getCopyStatus).mockResolvedValue({
        id: 'copy-4',
        name: 'Copy Four',
        status: 'completed',
        progress: 100,
        created_at: '2024-01-01T00:00:00Z',
        completed_at: '2024-01-01T00:01:00Z',
      })

      const { result } = renderHook(() => useGraphCopy(), { wrapper: createWrapper() })

      act(() => {
        result.current.setCopyName('Copy Four')
      })

      await act(async () => {
        await result.current.createFullCopy()
      })

      // The poll runs every two seconds.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000)
      })

      // The store is read directly: `waitFor` uses real timers, which the
      // fake clock has replaced.
      expect(useCopyStore.getState().completedOperations).toHaveLength(1)
      expect(vi.mocked(apiClient.graph.getCopyStatus)).toHaveBeenCalledWith('copy-4')

      // And it stops: a finished copy is not polled again.
      const callsAfterFinish = vi.mocked(apiClient.graph.getCopyStatus).mock.calls.length
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000)
      })
      expect(vi.mocked(apiClient.graph.getCopyStatus).mock.calls.length).toBe(callsAfterFinish)
    } finally {
      vi.useRealTimers()
    }
  })

  it('polls a copy once even when two instances watch it', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(apiClient.graph.copyFull).mockResolvedValue(copyResult('copy-5', 'Copy Five'))
      vi.mocked(apiClient.graph.getCopyStatus).mockResolvedValue({
        id: 'copy-5',
        name: 'Copy Five',
        status: 'in_progress',
        progress: 50,
        created_at: '2024-01-01T00:00:00Z',
      })

      const first = renderHook(() => useGraphCopy(), { wrapper: createWrapper() })
      const second = renderHook(() => useGraphCopy(), { wrapper: createWrapper() })

      act(() => {
        first.result.current.setCopyName('Copy Five')
      })

      await act(async () => {
        await first.result.current.createFullCopy()
      })

      // The second instance asks for the same copy to be watched.
      act(() => {
        second.result.current.refreshCopyStatus('copy-5')
      })

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000)
      })

      // One interval, so one request per tick -- not one per instance.
      expect(vi.mocked(apiClient.graph.getCopyStatus).mock.calls.length).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('releases a duplicate interval for a copy that is already watched', () => {
    // The store is the last line of defence: if a caller hands over an
    // interval for a copy that is already watched, the new one would never be
    // cleared.
    const first = setInterval(() => {}, 10_000)
    const second = setInterval(() => {}, 10_000)

    useCopyStore.getState().startPolling('copy-6', first)
    useCopyStore.getState().startPolling('copy-6', second)

    // The second interval was released, so only the first is still registered.
    expect(useCopyStore.getState().pollingIntervals.size).toBe(1)
    expect(useCopyStore.getState().pollingIntervals.get('copy-6')).toBe(first)
  })

  it('keeps checking a copy that cannot be reached, less and less often, without failing it (#47)', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(apiClient.graph.copyFull).mockResolvedValue(copyResult('copy-7', 'Copy Seven'))
      vi.mocked(apiClient.graph.getCopyStatus).mockRejectedValue(new Error('network down'))

      const { result } = renderHook(() => useGraphCopy(), { wrapper: createWrapper() })

      act(() => {
        result.current.setCopyName('Copy Seven')
      })

      await act(async () => {
        await result.current.createFullCopy()
      })

      // A minute of outage: every 2 s at first, then less often.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000)
      })
      const checks = vi.mocked(apiClient.graph.getCopyStatus).mock.calls.length
      expect(checks).toBeGreaterThan(5)
      expect(checks).toBeLessThan(30)

      // Still watched: a server that restarts marks the copy failed, and the app must hear it.
      expect(useCopyStore.getState().pollingIntervals.size).toBe(1)
      const operation = useCopyStore.getState().activeOperations.find((candidate) => candidate.id === 'copy-7')
      expect(operation).toBeDefined()
      expect(operation?.status).not.toBe('failed')

      // The server answers again, with the copy failed by its restart.
      vi.mocked(apiClient.graph.getCopyStatus).mockResolvedValue({
        ...copyResult('copy-7', 'Copy Seven'),
        status: 'failed',
        error_message: 'The server stopped during the copy, so its partial graph was removed. Copy the graph again.',
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000)
      })
      expect(useCopyStore.getState().pollingIntervals.size).toBe(0)
      expect(useCopyStore.getState().completedOperations.find((candidate) => candidate.id === 'copy-7')).toMatchObject({
        status: 'failed',
        error_message: expect.stringContaining('server stopped'),
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops checking a copy whose status this key may not read (403), and never runs two checks at once (#47)', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(apiClient.graph.copyFull).mockResolvedValue(copyResult('copy-9', 'Copy Nine'))
      // The first check hangs for 7 s, then the key is refused.
      vi.mocked(apiClient.graph.getCopyStatus).mockImplementation(
        () => new Promise((_resolve, reject) => setTimeout(() => reject(Object.assign(new Error('Forbidden'), { status: 403 })), 7_000))
      )
      const { result } = renderHook(() => useGraphCopy(), { wrapper: createWrapper() })
      act(() => {
        result.current.setCopyName('Copy Nine')
      })
      await act(async () => {
        await result.current.createFullCopy()
      })
      // The first check starts at 2 s and is refused at 9 s.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000)
      })
      // One check, not one every 2 s while it hung; then no more.
      expect(vi.mocked(apiClient.graph.getCopyStatus)).toHaveBeenCalledTimes(1)
      expect(useCopyStore.getState().pollingIntervals.size).toBe(0)
      // Nor is it kept, to read "Copying" after every reload.
      expect(useCopyStore.getState().activeOperations.find((op) => op.id === 'copy-9')).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a copy the server no longer knows (404) as failed, and stops checking it (#47)', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(apiClient.graph.copyFull).mockResolvedValue(copyResult('copy-8', 'Copy Eight'))
      vi.mocked(apiClient.graph.getCopyStatus).mockRejectedValue(Object.assign(new Error('Graph not found'), { status: 404 }))

      const { result } = renderHook(() => useGraphCopy(), { wrapper: createWrapper() })
      act(() => {
        result.current.setCopyName('Copy Eight')
      })
      await act(async () => {
        await result.current.createFullCopy()
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000)
      })

      expect(useCopyStore.getState().pollingIntervals.size).toBe(0)
      expect(useCopyStore.getState().completedOperations.find((candidate) => candidate.id === 'copy-8')).toMatchObject({
        status: 'failed',
        error_message: COPY_GONE_MESSAGE,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels a copy: it reads cancelling until the server says it stopped, then cancelled (#47)', async () => {
    vi.useFakeTimers()
    try {
      useCopyStore.setState({
        activeOperations: [{ id: 'copy-c', name: 'Copy C', type: 'full', status: 'in_progress', progress: 20, created_at: '2024-01-01T00:00:00Z', parameters: {} }],
      })
      vi.mocked(apiClient.graph.cancelCopy).mockResolvedValue({ accepted: true, copy: { ...copyResult('copy-c', 'Copy C'), status: 'in_progress', cancelling: true } })
      // A check already under way when the cancel went answers without the mark: it is kept.
      vi.mocked(apiClient.graph.getCopyStatus).mockResolvedValueOnce({ ...copyResult('copy-c', 'Copy C'), status: 'in_progress', progress: 25 })
      const { result } = renderHook(() => useGraphCopy(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.cancelCopy('copy-c')
      })
      expect(apiClient.graph.cancelCopy).toHaveBeenCalledWith('copy-c')
      expect(useCopyStore.getState().activeOperations[0]).toMatchObject({ cancelling: true })
      expect(useCopyStore.getState().pollingIntervals.has('copy-c')).toBe(true)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000)
      })
      expect(useCopyStore.getState().activeOperations[0]).toMatchObject({ cancelling: true, progress: 25 })

      vi.mocked(apiClient.graph.getCopyStatus).mockResolvedValue({ ...copyResult('copy-c', 'Copy C'), status: 'cancelled', progress: 25 })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000)
      })
      expect(useCopyStore.getState().activeOperations).toEqual([])
      expect(useCopyStore.getState().completedOperations.find((op) => op.id === 'copy-c')).toMatchObject({ status: 'cancelled' })
      expect(useCopyStore.getState().pollingIntervals.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('says so when the copy finished before the cancel arrived (409), and does not leave it cancelling (#47)', async () => {
    useCopyStore.setState({
      activeOperations: [{ id: 'copy-f', name: 'Copy F', type: 'full', status: 'in_progress', progress: 99, created_at: '2024-01-01T00:00:00Z', parameters: {} }],
    })
    vi.mocked(apiClient.graph.cancelCopy).mockResolvedValue({ accepted: false, copy: { ...copyResult('copy-f', 'Copy F'), status: 'completed' } })
    const { result } = renderHook(() => useGraphCopy(), { wrapper: createWrapper() })
    await act(async () => {
      await result.current.cancelCopy('copy-f')
    })
    expect(useCopyStore.getState().activeOperations[0]!.cancelling).toBeUndefined()
    expect(addError).toHaveBeenCalledWith(expect.objectContaining({ type: 'info', message: expect.stringContaining('already finished') }))
  })

  it('says nothing when a second cancel finds the copy already cancelled, and sends one request for two clicks (#47)', async () => {
    useCopyStore.setState({
      activeOperations: [{ id: 'copy-d', name: 'Copy D', type: 'full', status: 'in_progress', progress: 10, created_at: '2024-01-01T00:00:00Z', parameters: {} }],
    })
    let answer!: (value: { accepted: boolean; copy?: CopyResult }) => void
    vi.mocked(apiClient.graph.cancelCopy).mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { result } = renderHook(() => useGraphCopy(), { wrapper: createWrapper() })
    let first!: Promise<void>
    act(() => {
      first = result.current.cancelCopy('copy-d')
    })
    await act(async () => {
      await result.current.cancelCopy('copy-d')
    })
    expect(apiClient.graph.cancelCopy).toHaveBeenCalledTimes(1)
    expect(useCopyStore.getState().activeOperations[0]).toMatchObject({ cancelling: true })
    await act(async () => {
      answer({ accepted: false, copy: { ...copyResult('copy-d', 'Copy D'), status: 'cancelled' } })
      await first
    })
    expect(addError).not.toHaveBeenCalled()
  })

  it('watches again, after a reload, the copies that were running (#47)', async () => {
    vi.useFakeTimers()
    try {
      // As the store reads them back from storage: running, and watched by nobody yet.
      useCopyStore.setState({
        activeOperations: [{ id: 'copy-r', name: 'Copy R', type: 'full', status: 'in_progress', progress: 10, created_at: '2024-01-01T00:00:00Z', parameters: {} }],
      })
      vi.mocked(apiClient.graph.getCopyStatus).mockResolvedValue({ ...copyResult('copy-r', 'Copy R'), status: 'completed', progress: 100 })
      resumeCopyPolling()
      resumeCopyPolling()
      expect(useCopyStore.getState().pollingIntervals.size).toBe(1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000)
      })
      expect(apiClient.graph.getCopyStatus).toHaveBeenCalledTimes(1)
      expect(useCopyStore.getState().completedOperations.find((op) => op.id === 'copy-r')).toMatchObject({ status: 'completed' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears the completed list for every instance', async () => {
    const operation: CopyOperation = {
      id: 'copy-3',
      name: 'Copy Three',
      type: 'full',
      status: 'completed',
      progress: 100,
      created_at: '2024-01-01T00:00:00Z',
      parameters: {},
    }
    useCopyStore.setState({ completedOperations: [operation] })

    const { result } = renderHook(() => useGraphCopy(), { wrapper: createWrapper() })

    act(() => {
      result.current.clearCompletedOperations()
    })

    await waitFor(() => {
      expect(useCopyStore.getState().completedOperations).toHaveLength(0)
    })
  })
})
