import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactNode } from 'react'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useBaselineGhost } from './useBaselineGhost'
import { useActiveGraphId, useGraph } from '@/hooks/useGraphs'
import { apiClient } from '@/services/api'
import type { Event, Graph } from '@/types'
import { toInstant } from '@althistory/calendar'

vi.mock('@/hooks/useGraphs', () => ({
  useActiveGraphId: vi.fn(),
  useGraph: vi.fn(),
}))
vi.mock('@/services/api', () => ({
  apiClient: { events: { getAll: vi.fn(), getPeriods: vi.fn() }, graphs: { getEventsAt: vi.fn() } },
}))

function graph(id: string, name: string, parentGraphId?: string): Graph {
  return {
    id,
    name,
    status: 'active',
    version: 1,
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
    parentGraphId,
  }
}

function event(id: string, timestamp: string, description = id): Event {
  return {
    id,
    description,
    actor: 'A',
    target: 'B',
    timestamp,
    created_at: '2024-01-01T00:00:00Z',
    updated_at: '2024-01-01T00:00:00Z',
  }
}

const graphs: Record<string, Graph> = {
  engine: graph('engine', 'The Engine Age'),
  clerks: graph('clerks', 'The Engine Age — Clerks Prevail', 'engine'),
}

const shared = [event('design', '1834-12-15T00:00:00Z'), event('act', '1861-02-01T00:00:00Z')]
const ban = event('ban', '1860-07-12T00:00:00Z')

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

describe('useBaselineGhost', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(useGraph).mockImplementation(
      (id) => ({ data: id ? graphs[id] : undefined }) as ReturnType<typeof useGraph>
    )
    vi.mocked(apiClient.events.getAll).mockResolvedValue(shared)
  })

  it('on a branch, fetches the parent graph\'s events by X-Graph-Id and finds the divergence', async () => {
    vi.mocked(useActiveGraphId).mockReturnValue('clerks')
    const branchEvents = [...shared, ban]
    const { result } = renderHook(() => useBaselineGhost(branchEvents), { wrapper })

    await waitFor(() => expect(result.current.ghost).toBeDefined())
    expect(apiClient.events.getAll).toHaveBeenCalledWith({ limit: 1000 }, { graphId: 'engine' })
    expect(result.current.branch?.id).toBe('clerks')
    expect(result.current.baseline?.id).toBe('engine')
    // The same analysis the comparison modal runs: the first added event.
    expect(result.current.pointOfDivergence?.event?.id).toBe('ban')
    expect(result.current.ghost).toEqual({
      label: 'The Engine Age',
      events: shared,
      divergence: new Date('1860-07-12T00:00:00Z'),
      // The event the point of divergence names: the timeline protects its label.
      divergenceEventId: 'ban',
      counts: null,
      partial: null,
    })
  })

  it('reports no divergence while the branch matches its baseline', async () => {
    vi.mocked(useActiveGraphId).mockReturnValue('clerks')
    const { result } = renderHook(() => useBaselineGhost(shared), { wrapper })
    await waitFor(() => expect(result.current.ghost).toBeDefined())
    expect(result.current.pointOfDivergence).toBeNull()
    expect(result.current.ghost?.divergence).toBeNull()
    expect(result.current.ghost?.divergenceEventId).toBeNull()
  })

  it('asks nothing of a baseline that was deleted, and still says the graph is a branch (#167)', () => {
    vi.mocked(useActiveGraphId).mockReturnValue('clerks')
    const orphan = { ...graphs.clerks!, deletedParent: { id: 'engine', name: 'The Engine Age', restorable: true } }
    vi.mocked(useGraph).mockImplementation((id) => ({ data: id === 'clerks' ? orphan : undefined }) as ReturnType<typeof useGraph>)
    const { result } = renderHook(() => useBaselineGhost(shared), { wrapper })
    expect(result.current.branch).toBe(orphan)
    expect(result.current.ghost).toBeUndefined()
    expect(apiClient.events.getAll).not.toHaveBeenCalled()
  })

  describe('measured from the branch point (#111)', () => {
    // The baseline gained a 44 BC event after the branch was made; the branch's
    // own edit is in 1776. The branch departs in 1776, not 44 BC.
    const ides = event('ides', '-000043-03-15T00:00:00Z')
    const declaration = event('declaration', '1776-07-04T00:00:00Z')
    const forkedAt: Record<string, Graph> = {
      ...graphs,
      clerks: { ...graphs.clerks!, branchPoint: 3 },
    }

    beforeEach(() => {
      vi.mocked(useActiveGraphId).mockReturnValue('clerks')
      vi.mocked(useGraph).mockImplementation(
        (id) => ({ data: id ? forkedAt[id] : undefined }) as ReturnType<typeof useGraph>
      )
      vi.mocked(apiClient.events.getAll).mockResolvedValue([ides, ...shared])
    })

    it('takes the divergence from the branch\'s own changes, not from what the baseline gained since', async () => {
      vi.mocked(apiClient.graphs.getEventsAt).mockResolvedValue({ events: shared, unreadable: [] })
      const { result } = renderHook(() => useBaselineGhost([...shared, declaration]), { wrapper })

      await waitFor(() => expect(result.current.pointOfDivergence).not.toBeNull())
      expect(apiClient.graphs.getEventsAt).toHaveBeenCalledWith('engine', 3)
      expect(result.current.pointOfDivergence?.event?.id).toBe('declaration')
      // The ghost still draws the baseline as it is now.
      expect(result.current.ghost?.events).toEqual([ides, ...shared])
    })

    it('does not take an event the server could not read at the branch point for one the branch added', async () => {
      const early = event('early', '1700-01-01T00:00:00Z')
      vi.mocked(apiClient.graphs.getEventsAt).mockResolvedValue({ events: shared, unreadable: ['early', 'gone'] })
      const { result } = renderHook(() => useBaselineGhost([early, ...shared, declaration]), { wrapper })

      await waitFor(() => expect(result.current.unreadableAtStart).toBe(2))
      expect(result.current.pointOfDivergence?.event?.id).toBe('declaration')
    })

    it('falls back to the baseline as it is now when the branch point cannot be read', async () => {
      vi.mocked(apiClient.graphs.getEventsAt).mockRejectedValue(Object.assign(new Error('no'), { status: 405 }))
      const { result } = renderHook(() => useBaselineGhost([...shared, declaration]), { wrapper })

      await waitFor(() => expect(result.current.pointOfDivergence).not.toBeNull())
      expect(result.current.pointOfDivergence?.event?.id).toBe('ides')
    })
  })

  it('does nothing on a graph that is not a branch', async () => {
    vi.mocked(useActiveGraphId).mockReturnValue('engine')
    const { result } = renderHook(() => useBaselineGhost(shared), { wrapper })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(apiClient.events.getAll).not.toHaveBeenCalled()
    expect(result.current).toMatchObject({ branch: null, baseline: null, ghost: undefined, pointOfDivergence: null })
  })

  it('finds no divergence in events of a large branch that are only not loaded, and counts a large baseline (#171)', async () => {
    vi.mocked(useActiveGraphId).mockReturnValue('clerks')
    const history = Array.from({ length: 3000 }, (_, i) => event(`h${i}`, new Date(Date.UTC(1200, 0, 1 + i)).toISOString()))
    vi.mocked(apiClient.events.getAll).mockResolvedValue(history.slice(0, 1000))
    vi.mocked(apiClient.graphs.getEventsAt).mockResolvedValue({ events: history, unreadable: [] })
    const counts = { total: 3000, first: history[0]!.timestamp, last: history[2999]!.timestamp, periods: [] }
    vi.mocked(apiClient.events.getPeriods).mockResolvedValue(counts)
    vi.mocked(useGraph).mockImplementation(
      (id) => ({ data: id === 'clerks' ? { ...graphs.clerks!, branchPoint: 4 } : id ? graphs[id] : undefined }) as ReturnType<typeof useGraph>
    )
    const loadedUntil = toInstant(history[999]!.timestamp)
    // The first page, and every tenth of the rest.
    const loaded = history.filter((_, i) => i < 1000 || i % 10 === 0)
    const { result, rerender } = renderHook(({ events }) => useBaselineGhost(events, { loadedUntil, filter: null }), {
      wrapper,
      initialProps: { events: loaded },
    })
    await waitFor(() => expect(result.current.ghost?.counts).toEqual(counts))
    expect(vi.mocked(apiClient.events.getPeriods).mock.calls[0]![1]).toMatchObject({ graphId: 'engine' })
    await waitFor(() => expect(result.current.ghost?.partial?.start).toHaveLength(3000))
    expect(result.current.pointOfDivergence).toBeNull()

    // One taken out of what is loaded whole is a change.
    rerender({ events: loaded.filter((e) => e.id !== 'h400') })
    await waitFor(() => expect(result.current.pointOfDivergence?.event?.id).toBe('h400'))
  })

  it('compares no further than a large baseline’s first page when the version it started from cannot be read (#171)', async () => {
    vi.mocked(useActiveGraphId).mockReturnValue('clerks')
    const history = Array.from({ length: 1500 }, (_, i) => event(`h${i}`, new Date(Date.UTC(1200, 0, 1 + i)).toISOString()))
    vi.mocked(apiClient.events.getAll).mockResolvedValue(history.slice(0, 1000))
    vi.mocked(apiClient.events.getPeriods).mockResolvedValue({ total: 1500, first: null, last: null, periods: [] })
    const { result, rerender } = renderHook(({ events }) => useBaselineGhost(events), { wrapper, initialProps: { events: history } })
    await waitFor(() => expect(result.current.ghost?.partial).toEqual({ start: null, until: toInstant(history[999]!.timestamp) }))
    expect(result.current.pointOfDivergence).toBeNull()
    rerender({ events: [...history.slice(0, 500), ...history.slice(501)] })
    await waitFor(() => expect(result.current.pointOfDivergence?.event?.id).toBe('h500'))
  })
})
