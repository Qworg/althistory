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
  apiClient: { events: { getAll: vi.fn() }, graphs: { getEventsAt: vi.fn() } },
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
})
