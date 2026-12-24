import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import React from 'react'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query'
import { useGlobalStore } from '@/stores/globalStore'
import { apiClient } from '@/services/api'
import {
  clearMutationQueue,
  readMutationQueue,
  MUTATION_QUEUE_ENTRY_PREFIX,
} from './mutationQueue'
import type { OfflineWriteOutcome } from './offlineSync'
import { queryKeys, useCreateCausalLink, useCreateEvent, useUpdateEvent } from '@/hooks/useAPI'
import { queryClient as appQueryClient } from '@/components/providers/queryClient'

/**
 * These tests are the evidence that the production write path is wired to the
 * offline queue: they render the real mutation hooks and assert that an offline
 * write ends up in the durable queue INSTEAD of being lost. Without the
 * `submitMutation` call in `@/hooks/useAPI.ts` they fail (the API client is
 * called and the queue stays empty).
 */

vi.mock('@/services/api', () => ({
  apiClient: {
    events: {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    arcs: {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    causal: {
      createLink: vi.fn(),
    },
  },
  APIError: class APIError extends Error {
    constructor(
      message: string,
      public status: number,
    ) {
      super(message)
    }
  },
}))

/**
 * Go offline (or back online) as the browser does: `navigator.onLine` changes
 * AND the window event fires. React Query's `onlineManager` listens for the
 * event; setting only the flag let these tests pass while the real app paused
 * every offline write before it reached the queue (#62).
 */
function setNavigatorOnline(value: boolean): void {
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => value })
  window.dispatchEvent(new globalThis.Event(value ? 'online' : 'offline'))
}

/** Offline, once the hook's query client is mounted (its `onlineManager` listens from then on). */
function goOffline(): void {
  setNavigatorOnline(false)
  expect(onlineManager.isOnline()).toBe(false)
}

const createData = {
  description: 'Offline create',
  actor: 'a',
  target: 'b',
  timestamp: '2024-01-01T00:00:00Z',
}

describe('offline write wiring through the mutation hooks', () => {
  let queryClient: QueryClient
  // The open graph's event list, as the views read it (no graph is open here)
  const eventListKey = queryKeys.events.list(null, undefined)

  beforeEach(() => {
    localStorage.clear()
    clearMutationQueue()
    vi.clearAllMocks()
    setNavigatorOnline(true)
    useGlobalStore.setState({ errors: [], isOnline: true, pendingMutationCount: 0 })
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    queryClient.setQueryData(eventListKey, [])
  })

  afterEach(() => {
    queryClient.clear()
    setNavigatorOnline(true)
    onlineManager.setOnline(true)
    vi.restoreAllMocks()
  })

  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )

  it('queues an event create made offline instead of losing it', async () => {
    const { result } = renderHook(() => useCreateEvent(), { wrapper })
    goOffline()

    const outcome = await result.current.mutateAsync(createData)

    expect(outcome.delivery).toBe('queued')
    // The write never reached the API client...
    expect(apiClient.events.create).not.toHaveBeenCalled()
    // ...it is on this device, with the payload the API would have received.
    const queued = readMutationQueue()
    expect(queued).toHaveLength(1)
    expect(queued[0]).toMatchObject({ method: 'POST', url: '/events', body: createData })
    // Stored, not just in memory.
    expect(localStorage.getItem(`${MUTATION_QUEUE_ENTRY_PREFIX}${queued[0]?.id}`)).toContain(
      'Offline create',
    )
    // And it is not reported as accepted: the views' event list is left as it was.
    expect(queryClient.getQueryState(eventListKey)?.isInvalidated).toBe(false)
    expect(queryClient.getQueryData(eventListKey)).toEqual([])
    // The user is told where it went.
    expect(
      useGlobalStore
        .getState()
        .errors.some((error) => error.message.includes('saved on this device')),
    ).toBe(true)
  })

  it('sends the create when online and leaves the queue empty', async () => {
    const created = { id: 'e1', ...createData, created_at: 'now', updated_at: 'now' }
    vi.mocked(apiClient.events.create).mockResolvedValue(created)
    const { result } = renderHook(() => useCreateEvent(), { wrapper })

    const outcome = await result.current.mutateAsync(createData)

    expect(outcome.delivery).toBe('sent')
    expect(apiClient.events.create).toHaveBeenCalledWith(createData)
    expect(readMutationQueue()).toHaveLength(0)
    // The views' event list is read again, and so takes in the new event
    await waitFor(() => expect(queryClient.getQueryState(eventListKey)?.isInvalidated).toBe(true))
  })

  it('queues an event update against the same entity key it will be replayed with', async () => {
    const { result } = renderHook(() => useUpdateEvent(), { wrapper })
    goOffline()

    const outcome: OfflineWriteOutcome<unknown> = await result.current.mutateAsync({
      id: 'e1',
      data: { description: 'edited offline' },
    })

    expect(outcome.delivery).toBe('queued')
    expect(apiClient.events.update).not.toHaveBeenCalled()
    expect(readMutationQueue()[0]).toMatchObject({
      method: 'PUT',
      url: '/events/e1',
      body: { description: 'edited offline' },
      entityKey: 'event:e1',
    })
  })

  it('queues the metadata keys an edit changed, not the whole metadata the form held (#158)', async () => {
    const { result } = renderHook(() => useUpdateEvent(), { wrapper })
    goOffline()

    await result.current.mutateAsync({
      id: 'e1',
      data: { metadata: { evidence: 'as the form opened', confidence: 0.9 } },
      metadataPatch: { confidence: 0.9, note: undefined },
    })

    // As stored: JSON keeps the removed key only because it is named.
    const stored = JSON.parse(localStorage.getItem(`${MUTATION_QUEUE_ENTRY_PREFIX}${readMutationQueue()[0]?.id}`)!)
    expect(stored.metadataPatch).toEqual({ set: { confidence: 0.9 }, remove: ['note'] })
    expect(stored.body).toEqual({})
  })

  it('still surfaces a failure that happens while online', async () => {
    vi.mocked(apiClient.events.create).mockRejectedValue(new Error('server exploded'))
    const { result } = renderHook(() => useCreateEvent(), { wrapper })

    await expect(result.current.mutateAsync(createData)).rejects.toThrow('server exploded')
    expect(readMutationQueue()).toHaveLength(0)
  })

  it('fails a causal-link write made offline instead of leaving it paused (#62)', async () => {
    vi.mocked(apiClient.causal.createLink).mockRejectedValue(new Error('Network error'))
    const { result } = renderHook(() => useCreateCausalLink(), { wrapper })
    goOffline()

    await expect(
      result.current.mutateAsync({
        causeId: 'e1',
        effectId: 'e2',
        relationship: { weight: 0.5, confidence: 0.5, evidence: 'x', relationship_type: 'direct' },
      }),
    ).rejects.toThrow('Network error')
    expect(readMutationQueue()).toHaveLength(0)
  })

  it('runs every mutation of the app client whatever the connection', () => {
    expect(appQueryClient.getDefaultOptions().mutations?.networkMode).toBe('always')
  })
})
