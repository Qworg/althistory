/** The event form while someone else changes the event it edits (#158). */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { EventDetailModal } from './EventDetailModal'
import { queryKeys } from '@/hooks/useAPI'
import { apiClient, APIError } from '@/services/api'
import { refusalStem } from '@/services/rateLimitNotice'
import { clearMutationQueue, enqueueMutation, MUTATION_QUEUE_ENTRY_PREFIX, removeMutation } from '@/offline/mutationQueue'
import { HttpMutationError, replayMutationQueue } from '@/offline/mutationReplay'
import { toMetadataPatch } from '@/offline/metadataPatch'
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
    clearMutationQueue()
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

  it('shows an edit made offline when it is opened again, and sends only what is edited next', async () => {
    const queue = (body: object, patch: object) =>
      enqueueMutation({ method: 'PUT', url: '/events/live-1', body, metadataPatch: toMetadataPatch({ ...patch }), entityKey: 'event:live-1', graphId: 'g1' })
    const queued = [
      queue({ actor: 'first' }, { confidence: 0.4 }),
      queue({ actor: 'second', timestamp: '1851-03-01T00:00:00.000Z' }, { datePrecision: 'month', dateCalendar: undefined }),
    ]
    // Another graph's edit of an event with this id is not this one's.
    enqueueMutation({ method: 'PUT', url: '/events/live-1', body: { target: 'elsewhere' }, entityKey: 'event:live-1', graphId: 'g2' })
    const onSave = vi.fn().mockResolvedValue(undefined)
    const { read, changed } = await open(onSave)
    expect(screen.getByLabelText(/^actor/i)).toHaveValue('second')
    expect(screen.getByLabelText(/^target/i)).toHaveValue('b')
    expect(screen.getByLabelText(/^confidence/i)).toHaveValue(0.4)
    expect(screen.getByLabelText(/^date/i)).toHaveValue('1851-03')
    expect(screen.getByTestId('queued-edit-notice')).toHaveTextContent(/not sent yet/)
    // The server's copy, read again as the form opened, is still the old one.
    expect(screen.queryByTestId('changed-elsewhere-notice')).not.toBeInTheDocument()

    // Sent, and read again: nothing changed elsewhere.
    act(() => queued.forEach(({ id }) => removeMutation(id, { sent: true })))
    expect(screen.queryByTestId('queued-edit-notice')).not.toBeInTheDocument()
    read.mockResolvedValue({
      ...base, actor: 'second', timestamp: '1851-03-01T00:00:00.000Z', metadata: { confidence: 0.4, datePrecision: 'month' },
    })
    await changed()
    expect(screen.queryByTestId('changed-elsewhere-notice')).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText(/^description/i), { target: { value: 'Reworded' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ description: 'Reworded' }))
  })

  /** What another tab does with a queued write: its `storage` events, once the entry is gone. */
  const inAnotherTab = (id: string, sent: boolean) => {
    const key = `${MUTATION_QUEUE_ENTRY_PREFIX}${id}`
    const oldValue = localStorage.getItem(key)
    if (sent) window.dispatchEvent(new StorageEvent('storage', { key: 'althistory.offline-mutation-sent.v1', newValue: id }))
    localStorage.removeItem(key)
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue: null }))
  }
  const refuse = () => replayMutationQueue(() => Promise.reject(new HttpMutationError(400, 'no')))
  it.each<[string, (id: string) => unknown]>([
    ['refused by the server', refuse],
    ['discarded', (id) => removeMutation(id)],
    ['discarded in another tab', (id) => inAnotherTab(id, false)],
  ])('keeps the text of an edit made offline that was %s, unsaved, so that Save sends it', async (_how, drop) => {
    const queued = enqueueMutation({
      method: 'PUT', url: '/events/live-1', entityKey: 'event:live-1', graphId: 'g1',
      body: { description: 'Made offline', timestamp: '1851-03-01T00:00:00.000Z' }, metadataPatch: toMetadataPatch({ datePrecision: 'month', confidence: 0.4 }),
    })
    const onSave = vi.fn().mockResolvedValue(undefined)
    const { changed } = await open(onSave)
    fireEvent.change(screen.getByLabelText(/^actor/i), { target: { value: 'typed after' } })
    await act(async () => { await drop(queued.id) })
    // Nobody changed the event: reading it again says nothing of the kind.
    await changed()
    expect(screen.queryByTestId('changed-elsewhere-notice')).not.toBeInTheDocument()
    expect(screen.getByLabelText(/^description/i)).toHaveValue('Made offline')
    expect(screen.getByTestId('queued-edit-notice')).toHaveTextContent(/were not saved/)

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    expect(onSave.mock.calls[0]![0]).toMatchObject({ actor: 'typed after', description: 'Made offline', timestamp: '1851-03-01T00:00:00.000Z' })
    expect(onSave.mock.calls[0]![1]).toEqual({ metadataPatch: { confidence: 0.4, datePrecision: 'month', dateCalendar: undefined } })
  })

  it('does not call what is typed later an edit made offline that was lost', async () => {
    const queued = enqueueMutation({ method: 'PUT', url: '/events/live-1', entityKey: 'event:live-1', graphId: 'g1', body: { description: 'Made offline' } })
    const { read, changed } = await open(vi.fn())
    const type = (field: RegExp, value: string) => fireEvent.change(screen.getByLabelText(field), { target: { value } })
    type(/^actor/i, 'mine')
    act(() => removeMutation(queued.id))
    expect(screen.getByTestId('queued-edit-notice')).toHaveTextContent(/were not saved/)
    // The text is saved after all, from another window; the actor is still an edit of this form.
    read.mockResolvedValue({ ...base, description: 'Made offline' })
    await changed()
    await waitFor(() => expect(screen.queryByTestId('queued-edit-notice')).not.toBeInTheDocument())
    type(/^description/i, 'Another text')
    expect(screen.queryByTestId('queued-edit-notice')).not.toBeInTheDocument()
  })

  it('takes an edit sent in another tab for saved', async () => {
    const queued = enqueueMutation({ method: 'PUT', url: '/events/live-1', entityKey: 'event:live-1', graphId: 'g1', body: { description: 'Made offline' } })
    const onSave = vi.fn().mockResolvedValue(undefined)
    await open(onSave)
    act(() => inAnotherTab(queued.id, true))
    expect(screen.queryByTestId('queued-edit-notice')).not.toBeInTheDocument()
    expect(screen.getByLabelText(/^description/i)).toHaveValue('Made offline')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
    expect(onSave).not.toHaveBeenCalled()
  })

  it('says that the event was not saved when reading it first was refused for load', async () => {
    const refused = new APIError('Loading data was refused.', 429, undefined, undefined, refusalStem({ method: 'get' }))
    await open(vi.fn().mockRejectedValue(refused))
    fireEvent.change(screen.getByLabelText(/^actor/i), { target: { value: 'mine' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/^The event could not be saved: Too many requests/)
    expect(screen.getByLabelText(/^actor/i)).toHaveValue('mine')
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
