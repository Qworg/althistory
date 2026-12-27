import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactNode } from 'react'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useBranchDivergences } from './useBranchDivergences'
import { useActiveGraphId, useGraphs } from '@/hooks/useGraphs'
import { apiClient } from '@/services/api'
import type { Event, Graph } from '@/types'

vi.mock('@/hooks/useGraphs', () => ({
  useActiveGraphId: vi.fn(),
  useGraphs: vi.fn(),
}))
vi.mock('@/services/api', () => ({
  apiClient: { events: { getAll: vi.fn() }, graphs: { getEventsAt: vi.fn(), getDivergence: vi.fn() } },
}))

const graph = (id: string, name: string, extra: Partial<Graph> = {}): Graph => ({
  id,
  name,
  status: 'active',
  version: 1,
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-01T00:00:00Z',
  metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
  ...extra,
})

const event = (id: string, timestamp: string): Event => ({
  id,
  description: id,
  actor: 'A',
  target: 'B',
  timestamp,
  created_at: '',
  updated_at: '',
})

const shared = [event('design', '1834-12-15T00:00:00Z')]
// Added to the open graph after the branch was made.
const ides = event('ides', '-000043-03-15T00:00:00Z')
// The branch's own edit.
const declaration = event('declaration', '1776-07-04T00:00:00Z')

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

describe('useBranchDivergences (#111)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(useActiveGraphId).mockReturnValue('base')
    vi.mocked(useGraphs).mockReturnValue({
      data: {
        graphs: [graph('base', 'Base'), graph('branch-a', 'Base — Branch A', { parentGraphId: 'base', branchPoint: 2 })],
      },
    } as unknown as ReturnType<typeof useGraphs>)
    vi.mocked(apiClient.events.getAll).mockResolvedValue([...shared, declaration])
    vi.mocked(apiClient.graphs.getEventsAt).mockResolvedValue({ events: shared, unreadable: [] })
  })

  it('dates a branch from its own changes, measured against the open graph at its branch point', async () => {
    const { result } = renderHook(() => useBranchDivergences([ides, ...shared]), { wrapper })
    await waitFor(() => expect(result.current[0]?.point).not.toBeNull())
    expect(apiClient.graphs.getEventsAt).toHaveBeenCalledWith('base', 2)
    expect(result.current[0]?.point?.event?.id).toBe('declaration')
    expect(result.current[0]?.unreadableAtStart).toBe(0)
  })

  it('leaves out events the server could not read at the branch point, and says how many', async () => {
    vi.mocked(apiClient.graphs.getEventsAt).mockResolvedValue({ events: shared, unreadable: ['declaration'] })
    const { result } = renderHook(() => useBranchDivergences([ides, ...shared]), { wrapper })
    await waitFor(() => expect(result.current[0]?.unreadableAtStart).toBe(1))
    expect(result.current[0]?.point).toBeNull()
  })

  describe('a branch larger than a page (#171)', () => {
    const history = Array.from({ length: 1000 }, (_, i) => event(`h${i}`, new Date(Date.UTC(1200, 0, 1 + i)).toISOString()))
    beforeEach(() => {
      vi.mocked(apiClient.events.getAll).mockResolvedValue(history)
    })

    it('is compared whole by the server, so what its page leaves out is no divergence', async () => {
      // The version it started from holds more than the page.
      vi.mocked(apiClient.graphs.getEventsAt).mockResolvedValue({ events: [...history, event('h1000', '1300-01-01T00:00:00Z')], unreadable: [] })
      vi.mocked(apiClient.graphs.getDivergence).mockResolvedValue({ first: null, onlyInBranch: [], onlyInParent: [], unreadable: [] })
      const { result } = renderHook(() => useBranchDivergences(history, true), { wrapper })
      await waitFor(() => expect(apiClient.graphs.getDivergence).toHaveBeenCalled())
      expect(vi.mocked(apiClient.graphs.getDivergence).mock.calls[0]![0]).toBe('branch-a')
      // Dated as the graph on screen, the parent, writes it (#177).
      expect(vi.mocked(apiClient.graphs.getDivergence).mock.calls[0]![1]).not.toBe('branch-a')
      await waitFor(() => expect(result.current[0]?.state).toBe('known'))
      expect(result.current[0]).toMatchObject({ point: null, date: null })
      // The whole starting version is not read for it.
      expect(apiClient.graphs.getEventsAt).not.toHaveBeenCalled()
    })

    it('is dated where the server says, or not at all when it does not answer', async () => {
      const late = event('late', '1900-01-01T00:00:00Z')
      vi.mocked(apiClient.graphs.getDivergence).mockResolvedValueOnce({ first: { from: null, to: late }, onlyInBranch: ['late'], onlyInParent: [], unreadable: [] })
      const { result } = renderHook(() => useBranchDivergences(history, true), { wrapper })
      await waitFor(() => expect(result.current[0]?.point).toMatchObject({ type: 'event_added', event: { id: 'late' } }))

      vi.mocked(apiClient.graphs.getDivergence).mockRejectedValue(new Error('down'))
      const failed = renderHook(() => useBranchDivergences(history, true), { wrapper })
      await waitFor(() => expect(failed.result.current[0]?.state).toBe('failed'))
      expect(failed.result.current[0]?.date).toBeNull()
    })
  })
})
