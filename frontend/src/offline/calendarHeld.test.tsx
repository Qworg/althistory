import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { type WorldCalendarSet, calendarStamp, readWorldTimestamp } from '@althistory/calendar'
import { apiClient } from '@/services/api'
import { useGlobalStore } from '@/stores/globalStore'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import type { Graph } from '@/types'
import { CalendarHeldPrompt } from './CalendarHeldPrompt'
import * as connectivity from './connectivity'
import { clearMutationQueue, readMutationQueue } from './mutationQueue'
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
let saved: Array<Record<string, unknown>>

/** Queued edits used to be sent with instants of the old calendar and land on other dates (#177, M3). */
describe('queued changes dated in a calendar the graph no longer has', () => {
  let stop: (() => void) | null = null

  beforeEach(() => {
    localStorage.clear()
    clearMutationQueue()
    saved = []
    atServer = NEW
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const stamp = (init.headers as Record<string, string>)['X-Graph-Calendar']
        if (stamp !== undefined && stamp !== calendarStamp(atServer)) {
          return new Response(JSON.stringify({ error: { code: 'CALENDAR_CHANGED', message: 'It has changed.' } }), { status: 409 })
        }
        saved.push(JSON.parse(String(init.body)) as Record<string, unknown>)
        return new Response('{}', { status: 200 })
      })
    )
    vi.spyOn(apiClient.graphs, 'getById').mockImplementation(async () => ({ id: 'vael', name: 'Vael', calendar: atServer }) as unknown as Graph)
    useGlobalStore.setState({ errors: [], isOnline: true, pendingMutationCount: 0, heldMutations: null, datedMutations: [] })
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
  async function heldEdits() {
    vi.mocked(connectivity.isOnline).mockReturnValue(false)
    await write('/events/e1', { timestamp: iso(OLD, 'Thaw 4, 312 AR'), description: 'The flood' })
    await write('/arcs/a1', { name: 'The Age of Salt', start_time: iso(OLD, '300 AR'), end_time: iso(OLD, 'Thaw 10, 312 AR', 'end') })
    await write('/events/e2', { description: 'No date' })
    vi.mocked(connectivity.isOnline).mockReturnValue(true)
    stop = startOfflineSync({ retryBaseDelayMs: 5 })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <CalendarHeldPrompt />
        <OfflineIndicator />
      </QueryClientProvider>
    )
    const prompt = await screen.findByTestId('calendar-held-prompt')
    await waitFor(() => expect(prompt).toHaveTextContent('3 changes saved on this device were not sent. “Vael” has been given a new calendar'))
    return prompt
  }

  it('wait, in order, for a decision', async () => {
    await heldEdits()
    expect(readMutationQueue().map(({ url }) => url)).toEqual(['/events/e1', '/arcs/a1', '/events/e2'])
    expect(saved).toEqual([])
    expect(screen.getByTestId('offline-indicator')).toHaveTextContent('3 changes need a decision before sending')
    expect(useGlobalStore.getState().errors).toEqual([])
    expect(useGlobalStore.getState().heldMutations).toBeNull()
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
    await heldEdits()
    fireEvent.click(screen.getByRole('button', { name: 'The dates as written' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The dates can’t be kept as they were written: the change to the event “The flood” is dated Thaw 4, 312 AR: the Reckoning has no month "Thaw". Nothing was sent.'
    )
    expect(saved).toEqual([])
    expect(readMutationQueue()).toHaveLength(3)
  })

  it('can be discarded, and are named', async () => {
    await heldEdits()
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard 3 changes?' }))
    expect(readMutationQueue()).toEqual([])
    expect(useGlobalStore.getState().errors[0]?.message).toContain('the change to the event “The flood”')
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
