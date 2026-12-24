import { describe, it, expect, beforeEach, vi, afterEach, type Mock } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import React from 'react'
import { useEvents, useCreateEvent, useUpdateEvent, useDeleteEvent, useArcs, useCreateArc, useUpdateArc, useDeleteArc } from '@/hooks/useAPI'
import { apiClient } from '@/services/api'
import { useGlobalStore } from '@/stores/globalStore'
import { Arc, Event } from '@/types'

// Mock the API client
vi.mock('@/services/api', () => ({
  apiClient: {
    events: {
      getAll: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    arcs: {
      getAll: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
  },
  APIError: class APIError extends Error {
    constructor(message: string, public status: number) {
      super(message)
    }
  }
}))

// Mock the global store
vi.mock('@/stores/globalStore', () => ({
  useGlobalStore: vi.fn()
}))

const mockDeselectEvent = vi.fn()
const mockDeselectArc = vi.fn()
const mockAddError = vi.fn()

// Setup mock store. It holds no events or arcs (#95): a write shows in the
// views through the queries alone, which these tests read alongside it.
const mockStore = {
  deselectEvent: mockDeselectEvent,
  deselectArc: mockDeselectArc,
  addError: mockAddError,
}

/**
 * The store double only carries the actions these hooks select. `GlobalState`
 * is derived from the hook itself (it is not exported from the store module).
 */
type GlobalStoreState = ReturnType<typeof useGlobalStore>

/**
 * `useGlobalStore` is a bound Zustand store: its type demands the whole store
 * API as the return value, while the hooks under test only use the selector
 * form. This handle restates that single overload so the mock below stays typed.
 */
type SelectorOnlyStoreHook = <T>(selector: (state: GlobalStoreState) => T) => T

const mockUseGlobalStore = vi.mocked(useGlobalStore) as unknown as Mock<SelectorOnlyStoreHook>

const selectFromMockStore = <T,>(selector: (state: GlobalStoreState) => T): T =>
  selector(mockStore as GlobalStoreState)

describe('useAPI hooks', () => {
  let queryClient: QueryClient

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    })
    
    mockUseGlobalStore.mockImplementation(selectFromMockStore)
    
    vi.clearAllMocks()
  })

  afterEach(() => {
    queryClient.clear()
  })

  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      {children}
    </QueryClientProvider>
  )

  describe('useEvents', () => {
    it('should fetch events successfully', async () => {
      const mockEvents: Event[] = [
        {
          id: '1',
          description: 'Test event',
          actor: 'Test actor',
          target: 'Test target',
          timestamp: '2024-01-01T00:00:00Z',
          created_at: '2024-01-01T00:00:00Z',
          updated_at: '2024-01-01T00:00:00Z',
        }
      ]

      vi.mocked(apiClient.events.getAll).mockResolvedValue(mockEvents)

      const { result } = renderHook(() => useEvents(), { wrapper })

      await waitFor(() => {
        expect(result.current.isSuccess).toBe(true)
      })

      expect(result.current.data).toEqual(mockEvents)
      expect(apiClient.events.getAll).toHaveBeenCalledWith(undefined, { graphId: null })
    })

    it('should fetch events with filters', async () => {
      const mockEvents: Event[] = []
      const filters = { actor: 'Test actor' }

      vi.mocked(apiClient.events.getAll).mockResolvedValue(mockEvents)

      const { result } = renderHook(() => useEvents(filters), { wrapper })

      await waitFor(() => {
        expect(result.current.isSuccess).toBe(true)
      })

      expect(apiClient.events.getAll).toHaveBeenCalledWith(filters, { graphId: null })
    })

    it('should handle fetch errors', async () => {
      const error = new Error('Network error')
      vi.mocked(apiClient.events.getAll).mockRejectedValue(error)

      const { result } = renderHook(() => useEvents(), { wrapper })

      await waitFor(() => {
        expect(result.current.isError).toBe(true)
      })

      expect(result.current.error).toEqual(error)
    })
  })

  describe('useCreateEvent', () => {
    it('should create event successfully', async () => {
      const newEvent: Event = {
        id: '1',
        description: 'New event',
        actor: 'Test actor',
        target: 'Test target',
        timestamp: '2024-01-01T00:00:00Z',
        created_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-01-01T00:00:00Z',
      }

      const createData = {
        description: 'New event',
        actor: 'Test actor',
        target: 'Test target',
        timestamp: '2024-01-01T00:00:00Z',
      }

      vi.mocked(apiClient.events.create).mockResolvedValue(newEvent)
      // The list as the view first reads it, then as the server holds it after
      vi.mocked(apiClient.events.getAll).mockResolvedValueOnce([]).mockResolvedValue([newEvent])

      const { result } = renderHook(() => ({ list: useEvents(), create: useCreateEvent() }), { wrapper })
      await waitFor(() => expect(result.current.list.data).toEqual([]))

      result.current.create.mutate(createData)

      await waitFor(() => {
        expect(result.current.create.isSuccess).toBe(true)
      })

      expect(apiClient.events.create).toHaveBeenCalledWith(createData)
      // The new event shows in the view's list, read again, without a reload
      await waitFor(() => expect(result.current.list.data).toEqual([newEvent]))
    })

    it('should handle create errors', async () => {
      const error = new Error('Validation error')
      vi.mocked(apiClient.events.create).mockRejectedValue(error)

      const createData = {
        description: 'New event',
        actor: 'Test actor',
        target: 'Test target',
        timestamp: '2024-01-01T00:00:00Z',
      }

      const { result } = renderHook(() => useCreateEvent(), { wrapper })

      result.current.mutate(createData)

      await waitFor(() => {
        expect(result.current.isError).toBe(true)
      })

      expect(result.current.error).toEqual(error)
    })
  })

  describe('useUpdateEvent', () => {
    it('should update event successfully', async () => {
      const updatedEvent: Event = {
        id: '1',
        description: 'Updated event',
        actor: 'Test actor',
        target: 'Test target',
        timestamp: '2024-01-01T00:00:00Z',
        created_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-01-01T00:00:00Z',
      }

      const updateData = { description: 'Updated event' }

      vi.mocked(apiClient.events.update).mockResolvedValue(updatedEvent)
      const before: Event = { ...updatedEvent, description: 'Old event' }
      vi.mocked(apiClient.events.getAll).mockResolvedValueOnce([before]).mockResolvedValue([updatedEvent])

      const { result } = renderHook(() => ({ list: useEvents(), update: useUpdateEvent() }), { wrapper })
      await waitFor(() => expect(result.current.list.data).toEqual([before]))

      result.current.update.mutate({ id: '1', data: updateData })

      await waitFor(() => {
        expect(result.current.update.isSuccess).toBe(true)
      })

      expect(apiClient.events.update).toHaveBeenCalledWith('1', updateData)
      await waitFor(() => expect(result.current.list.data).toEqual([updatedEvent]))
    })
  })

  describe('useDeleteEvent', () => {
    it('should delete event successfully', async () => {
      vi.mocked(apiClient.events.delete).mockResolvedValue(undefined)
      const held: Event = {
        id: '1',
        description: 'Doomed event',
        actor: 'Test actor',
        target: 'Test target',
        timestamp: '2024-01-01T00:00:00Z',
        created_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-01-01T00:00:00Z',
      }
      vi.mocked(apiClient.events.getAll).mockResolvedValueOnce([held]).mockResolvedValue([])

      const { result } = renderHook(() => ({ list: useEvents(), remove: useDeleteEvent() }), { wrapper })
      await waitFor(() => expect(result.current.list.data).toEqual([held]))

      result.current.remove.mutate('1')

      await waitFor(() => {
        expect(result.current.remove.isSuccess).toBe(true)
      })

      expect(apiClient.events.delete).toHaveBeenCalledWith('1')
      // Gone from the view's list, and from the selection
      await waitFor(() => expect(result.current.list.data).toEqual([]))
      expect(mockDeselectEvent).toHaveBeenCalledWith('1')
    })

    it('should handle delete errors', async () => {
      const error = new Error('Delete failed')
      vi.mocked(apiClient.events.delete).mockRejectedValue(error)

      const { result } = renderHook(() => useDeleteEvent(), { wrapper })

      result.current.mutate('1')

      await waitFor(() => {
        expect(result.current.isError).toBe(true)
      })

      expect(result.current.error).toEqual(error)
    })
  })

  describe('arc writes show through the arc queries alone (#95)', () => {
    const arc = (overrides: Partial<Arc> = {}): Arc => ({
      id: 'a1',
      name: 'Norman Conquest',
      description: 'From landing to coronation',
      start_time: '1066-09-28T00:00:00Z',
      end_time: '1066-12-25T00:00:00Z',
      level: 0,
      parent_arc_id: null,
      created_at: '',
      updated_at: '',
      ...overrides,
    })

    it('shows a created arc in the list, without a reload', async () => {
      const made = arc()
      vi.mocked(apiClient.arcs.create).mockResolvedValue(made)
      vi.mocked(apiClient.arcs.getAll).mockResolvedValueOnce([]).mockResolvedValue([made])

      const { result } = renderHook(() => ({ list: useArcs(), create: useCreateArc() }), { wrapper })
      await waitFor(() => expect(result.current.list.data).toEqual([]))

      result.current.create.mutate({ name: made.name, description: made.description, start_time: made.start_time, end_time: made.end_time, level: 0 })

      await waitFor(() => expect(result.current.list.data).toEqual([made]))
    })

    it('shows an edited arc in the list, without a reload', async () => {
      const edited = arc({ name: 'The Conquest' })
      vi.mocked(apiClient.arcs.update).mockResolvedValue(edited)
      vi.mocked(apiClient.arcs.getAll).mockResolvedValueOnce([arc()]).mockResolvedValue([edited])

      const { result } = renderHook(() => ({ list: useArcs(), update: useUpdateArc() }), { wrapper })
      await waitFor(() => expect(result.current.list.data).toEqual([arc()]))

      result.current.update.mutate({ id: 'a1', data: { name: 'The Conquest' } })

      await waitFor(() => expect(result.current.list.data).toEqual([edited]))
    })

    it('drops a deleted arc from the list and from the selection, without a reload', async () => {
      vi.mocked(apiClient.arcs.delete).mockResolvedValue({ movedChildArcs: [], unassignedEvents: [] })
      vi.mocked(apiClient.arcs.getAll).mockResolvedValueOnce([arc()]).mockResolvedValue([])

      const { result } = renderHook(() => ({ list: useArcs(), remove: useDeleteArc() }), { wrapper })
      await waitFor(() => expect(result.current.list.data).toEqual([arc()]))

      result.current.remove.mutate('a1')

      await waitFor(() => expect(result.current.list.data).toEqual([]))
      expect(mockDeselectArc).toHaveBeenCalledWith('a1')
    })
  })
})
