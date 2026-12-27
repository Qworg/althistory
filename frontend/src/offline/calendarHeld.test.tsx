import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { type WorldCalendarSet, calendarStamp, readWorldTimestamp } from '@althistory/calendar'
import { apiClient, APIError } from '@/services/api'
import { graphKeys } from '@/hooks/graphKeys'
import { useGlobalStore } from '@/stores/globalStore'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import type { Graph } from '@/types'
import { CalendarHeldPrompt } from './CalendarHeldPrompt'
import { DeletedGraphPrompt } from './DeletedGraphPrompt'
import * as connectivity from './connectivity'
import { clearMutationQueue, readMutationQueue } from './mutationQueue'
import { queuedEditsOf, withQueuedEdits } from './queuedEdits'
import { OfflineIndicator } from './OfflineIndicator'
import { startOfflineSync, submitMutation } from './offlineSync'

vi.mock('./connectivity', () => ({
  isOnline: vi.fn(() => true),
  subscribeConnectivity: vi.fn(() => () => {}),
}))

const world = (dayLength: number, months = ['Lowtide', 'Greywater', 'Thaw']): WorldCalendarSet => ({
  version: 2,
  dayLength,
  primary: 'vael',
  calendars: [{ id: 'vael', name: 'the Reckoning', parts: months.map((name) => ({ name, days: 30 })), epoch: 0, eras: [{ label: 'AR', from: 1 }] }],
})
const OLD = world(108_000)
const NEW = world(86_400)
const iso = (set: WorldCalendarSet, text: string, edge?: 'end') => readWorldTimestamp(set, text, edge)!.iso

/** The graph's calendars at the server, which refuses a date read with others. */
let atServer: WorldCalendarSet | null
let deleted: boolean
let saved: Array<Record<string, unknown>>

/** Queued edits used to be sent with instants of the old calendar and land on other dates (#177, M3). */
describe('queued changes dated in a calendar the graph no longer has', () => {
  let stop: (() => void) | null = null

  beforeEach(() => {
    localStorage.clear()
    clearMutationQueue()
    saved = []
    atServer = NEW
    deleted = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        if (url.includes('/graphs?status=deleted')) return new Response(JSON.stringify({ data: deleted ? [{ id: 'vael', name: 'Vael' }] : [] }))
        if (deleted) return new Response('{}', { status: 404 })
        const stamp = (init.headers as Record<string, string>)['X-Graph-Calendar']
        if (stamp !== undefined && stamp !== calendarStamp(atServer)) {
          return new Response(JSON.stringify({ error: { code: 'CALENDAR_CHANGED', message: 'It has changed.' } }), { status: 409 })
        }
        saved.push(JSON.parse(String(init.body)) as Record<string, unknown>)
        return new Response('{}', { status: 200 })
      })
    )
    vi.spyOn(apiClient.graphs, 'getById').mockImplementation(async () => {
      if (deleted) throw new APIError('Graph not found', 404)
      return { id: 'vael', name: 'Vael', calendar: atServer } as unknown as Graph
    })
    vi.spyOn(apiClient.graphs, 'restore').mockImplementation(async () => {
      deleted = false
      return { id: 'vael' } as Graph
    })
    useGlobalStore.setState({ errors: [], isOnline: true, pendingMutationCount: 0, heldMutations: null, datedMutations: [], deletedGraphMutations: [] })
    useWorldCalendarStore.getState().setCalendar(OLD, 'vael')
  })
  afterEach(() => {
    stop?.()
    stop = null
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    useWorldCalendarStore.getState().setCalendar(null, null)
    localStorage.clear()
  })

  const write = (url: string, body: object) =>
    submitMutation({ method: 'PUT', url, body, graphId: 'vael' }, { send: vi.fn(), notify: false })

  /** Made offline in the old calendar; then the connection returns. */
  async function heldEdits(because = 'has been given a new calendar') {
    await openedWithEdits()
    const prompt = await screen.findByTestId('calendar-held-prompt')
    await waitFor(() => expect(prompt).toHaveTextContent(`3 changes saved on this device were not sent. “Vael” ${because}`))
    return prompt
  }
  async function openedWithEdits(lastRead?: WorldCalendarSet) {
    vi.mocked(connectivity.isOnline).mockReturnValue(false)
    await write('/events/e1', { timestamp: iso(OLD, 'Thaw 4, 312 AR'), description: 'The flood' })
    await write('/arcs/a1', { name: 'The Age of Salt', start_time: iso(OLD, '300 AR'), end_time: iso(OLD, 'Thaw 10, 312 AR', 'end') })
    await write('/events/e2', { description: 'No date' })
    vi.mocked(connectivity.isOnline).mockReturnValue(true)
    stop = startOfflineSync({ retryBaseDelayMs: 5 })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } })
    if (lastRead) client.setQueryData(graphKeys.detail('vael'), { id: 'vael', name: 'Vael', calendar: lastRead })
    render(
      <QueryClientProvider client={client}>
        <CalendarHeldPrompt />
        <DeletedGraphPrompt />
        <OfflineIndicator />
      </QueryClientProvider>
    )
  }

  it('wait, in order, for a decision', async () => {
    await heldEdits()
    expect(readMutationQueue().map(({ url }) => url)).toEqual(['/events/e1', '/arcs/a1', '/events/e2'])
    expect(saved).toEqual([])
    expect(screen.getByTestId('offline-indicator')).toHaveTextContent('3 changes need a decision before sending')
    expect(useGlobalStore.getState().errors).toEqual([])
    expect(useGlobalStore.getState().heldMutations).toBeNull()
  })

  it('are asked about once, when the graph has been read again: not first as it was last read (#170)', async () => {
    atServer = world(86_400, ['Lowtide', 'Greywater', 'Melt'])
    const said: string[] = []
    const watch = new MutationObserver(() => {
      const text = screen.queryByTestId('calendar-held-prompt')?.querySelector('p')?.textContent
      if (text && text !== said[said.length - 1]) said.push(text)
    })
    watch.observe(document.body, { childList: true, subtree: true, characterData: true })
    await openedWithEdits(OLD)
    await screen.findByTestId('calendar-held-prompt')
    await waitFor(() => expect(said).toHaveLength(1))
    expect(said[0]).toContain('The dates can’t be kept as they were written')
    watch.disconnect()
  })

  it('are sent with their dates as written, moved to the new calendar', async () => {
    await heldEdits()
    fireEvent.click(screen.getByRole('button', { name: 'The dates as written' }))
    await waitFor(() => expect(saved).toHaveLength(3))
    expect(saved).toEqual([
      { timestamp: iso(NEW, 'Thaw 4, 312 AR'), description: 'The flood' },
      { name: 'The Age of Salt', start_time: iso(NEW, '300 AR'), end_time: iso(NEW, 'Thaw 10, 312 AR', 'end') },
      { description: 'No date' },
    ])
    expect(readMutationQueue()).toEqual([])
    await waitFor(() => expect(screen.queryByTestId('calendar-held-prompt')).not.toBeInTheDocument())
  })

  it('are sent as they are when their place on the timeline is kept', async () => {
    await heldEdits()
    fireEvent.click(screen.getByRole('button', { name: 'The place on the timeline' }))
    await waitFor(() => expect(saved).toHaveLength(3))
    expect(saved[0]).toEqual({ timestamp: iso(OLD, 'Thaw 4, 312 AR'), description: 'The flood' })
  })

  it('say why a date cannot be kept, and send nothing', async () => {
    atServer = world(86_400, ['Lowtide', 'Greywater', 'Melt'])
    const prompt = await heldEdits()
    await waitFor(() =>
      expect(prompt).toHaveTextContent(
        'The dates can’t be kept as they were written: the change to the event “The flood” is dated Thaw 4, 312 AR: the Reckoning has no month "Thaw".'
      )
    )
    // The choice that cannot be made is not offered; the other one is the main button.
    expect(screen.queryByRole('button', { name: 'The dates as written' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Keep the place on the timeline' })).toHaveClass('bg-ink')
    expect(saved).toEqual([])
    expect(readMutationQueue()).toHaveLength(3)
  })

  it('can be discarded, and are named; an edit without a date is sent (#177, L6)', async () => {
    const prompt = await heldEdits()
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    expect(prompt).toHaveTextContent('The other change gives no date and is sent.')
    fireEvent.click(screen.getByRole('button', { name: 'Discard 2 changes?' }))
    await waitFor(() => expect(readMutationQueue()).toEqual([]))
    expect(saved).toEqual([{ description: 'No date' }])
    const { message } = useGlobalStore.getState().errors[0]!
    expect(message).toContain('Discarded 2 changes')
    expect(message).toContain('the change to the event “The flood”')
  })

  it('say that the graph has no calendar any more, and offer their place (#177, L5)', async () => {
    atServer = null
    const prompt = await heldEdits('no longer has the calendar it had')
    expect(prompt).not.toHaveTextContent('new calendar')
    fireEvent.click(screen.getByRole('button', { name: 'Keep the place on the timeline' }))
    await waitFor(() => expect(saved).toHaveLength(3))
    expect(saved[0]).toMatchObject({ timestamp: iso(OLD, 'Thaw 4, 312 AR') })
  })

  it('keep the keyboard in the prompt while a discard is confirmed (#177, L7)', async () => {
    await heldEdits()
    const discard = screen.getByRole('button', { name: 'Discard' })
    discard.focus()
    fireEvent.click(discard)
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('button', { name: 'Discard' })).toHaveFocus()
  })

  it('keep the focus on the choice that was made when it could not be done (#170)', async () => {
    await heldEdits()
    vi.mocked(apiClient.graphs.getById).mockRejectedValueOnce(new Error('No answer'))
    const choice = screen.getByRole('button', { name: 'The dates as written' })
    choice.focus()
    fireEvent.click(choice)
    // Not `disabled`: the browser would take the focus from it.
    expect(choice).toBeEnabled()
    expect(choice).toHaveAttribute('aria-disabled', 'true')
    const problem = await screen.findByText(/^Nothing was sent\./)
    expect(problem).not.toHaveAttribute('role')
    expect(choice).toHaveFocus()
    expect(choice).not.toHaveAttribute('aria-disabled')
  })

  it('wait first for a graph deleted too, then for the decision about its dates', async () => {
    deleted = true
    await openedWithEdits()
    fireEvent.click(await screen.findByRole('button', { name: 'Restore the graph' }))
    // One question at a time: the dates are asked about once there is a graph to put them in.
    await screen.findByTestId('calendar-held-prompt')
    expect(screen.queryByTestId('deleted-graph-prompt')).not.toBeInTheDocument()
    expect(readMutationQueue()).toHaveLength(3)
    fireEvent.click(screen.getByRole('button', { name: 'The dates as written' }))
    await waitFor(() => expect(saved).toHaveLength(3))
    expect(saved[0]).toMatchObject({ timestamp: iso(NEW, 'Thaw 4, 312 AR') })
  })

  it('wait for its restore when the graph is deleted while they wait for a decision', async () => {
    await heldEdits()
    deleted = true
    fireEvent.click(screen.getByRole('button', { name: 'The dates as written' }))
    expect(await screen.findByTestId('deleted-graph-prompt')).toHaveTextContent('3 changes saved on this device were made in “Vael”')
    expect(screen.queryByTestId('calendar-held-prompt')).not.toBeInTheDocument()
    expect(readMutationQueue().map(({ body }) => (body as { timestamp?: string }).timestamp)[0]).toBe(iso(OLD, 'Thaw 4, 312 AR'))
    fireEvent.click(screen.getByRole('button', { name: 'Restore the graph' }))
    await screen.findByTestId('calendar-held-prompt')
    expect(saved).toEqual([])
  })

  it('read in a form as they were written, until it is decided what they keep', async () => {
    vi.mocked(connectivity.isOnline).mockReturnValue(false)
    await submitMutation(
      { method: 'PUT', url: '/events/e1', entityKey: 'event:e1', graphId: 'vael', body: { timestamp: iso(OLD, 'Thaw 4, 312 AR') } },
      { send: vi.fn(), notify: false }
    )
    const event: { id: string; timestamp: string; metadata?: unknown } = { id: 'e1', timestamp: iso(NEW, 'Lowtide 1, 300 AR') }
    const shown = () => withQueuedEdits(event, queuedEditsOf('event:e1', 'vael')).timestamp
    expect(shown()).toBe(iso(OLD, 'Thaw 4, 312 AR'))
    useWorldCalendarStore.getState().setCalendar(NEW, 'vael')
    expect(shown()).toBe(iso(NEW, 'Thaw 4, 312 AR'))
    // A date the new calendar lacks stays where it was.
    useWorldCalendarStore.getState().setCalendar(world(86_400, ['Lowtide', 'Greywater', 'Melt']), 'vael')
    expect(shown()).toBe(iso(OLD, 'Thaw 4, 312 AR'))
  })

  it('go at once when the calendar is the one they were made with', async () => {
    atServer = OLD
    vi.mocked(connectivity.isOnline).mockReturnValue(false)
    await write('/events/e1', { timestamp: iso(OLD, 'Thaw 4, 312 AR') })
    vi.mocked(connectivity.isOnline).mockReturnValue(true)
    await act(async () => {
      stop = startOfflineSync({ retryBaseDelayMs: 5 })
    })
    await waitFor(() => expect(saved).toHaveLength(1))
  })
})
