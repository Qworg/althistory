/** The event form while someone else changes the event it edits (#158). */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { EventDetailModal } from './EventDetailModal'
import { queryKeys } from '@/hooks/useAPI'
import { apiClient } from '@/services/api'
import { setTabGraphId } from '@/services/activeGraph'
import type { Event } from '@/types'

describe('when the event changes elsewhere while it is edited (#158)', () => {
  const base: Event = {
    id: 'live-1',
    description: 'Original event',
    actor: 'a',
    target: 'b',
    timestamp: '1850-01-01T00:00:00.000Z',
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
    metadata: {},
  }
  const open = async (onSave: () => Promise<void>) => {
    setTabGraphId('g1')
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const read = vi.spyOn(apiClient.events, 'getById').mockResolvedValue(base)
    vi.spyOn(apiClient.events, 'getAll').mockResolvedValue([])
    render(
      <QueryClientProvider client={client}>
        <EventDetailModal event={base} isOpen graphId="g1" onClose={vi.fn()} onSave={onSave} />
      </QueryClientProvider>
    )
    // The form's own first read, answered.
    await waitFor(() => expect(client.isFetching()).toBe(0))
    /** What the live feed does when another writer changes the event. */
    const changed = async () => {
      await act(async () => {
        await client.invalidateQueries({ queryKey: queryKeys.events.all })
      })
    }
    return { read, changed }
  }
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    setTabGraphId(null)
  })

  it('takes the new value of an untouched field, keeps an edited one, says both, and saves only the edit', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    const { read, changed } = await open(onSave)
    fireEvent.change(screen.getByLabelText(/^actor/i), { target: { value: 'mine' } })
    read.mockResolvedValue({ ...base, description: 'Reworded by B', actor: 'theirs' })
    await changed()

    expect(await screen.findByDisplayValue('Reworded by B')).toBeInTheDocument()
    expect(screen.getByLabelText(/^actor/i)).toHaveValue('mine')
    expect(screen.getByTestId('changed-elsewhere-notice')).toHaveTextContent('theirs')

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    expect(onSave.mock.calls[0]![0]).toEqual({ actor: 'mine' })
  })

  it('says the event was deleted, and does not offer to save it', async () => {
    const { read, changed } = await open(vi.fn())
    fireEvent.change(screen.getByLabelText(/^actor/i), { target: { value: 'mine' } })
    read.mockRejectedValue(Object.assign(new Error('Event not found'), { status: 404 }))
    await changed()
    expect(await screen.findByTestId('changed-elsewhere-notice')).toHaveTextContent(/deleted/)
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })
})
