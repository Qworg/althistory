/** Forms that are open while the graph is given another calendar (#177). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { memo, useState } from 'react'
import { type WorldCalendarSet, readWorldTimestamp } from '@althistory/calendar'
import { currentAnnouncements, resetAnnouncements } from '@/components/a11y/announcer'
import { WorldCalendarBoundary } from '@/components/layout/WorldCalendarBoundary'
import { graphKeys } from '@/hooks/useGraphs'
import { useWorldCalendarSync } from '@/hooks/useWorldCalendar'
import { setTabGraphId } from '@/services/activeGraph'
import { APIError, apiClient } from '@/services/api'
import { clearMutationQueue, enqueueMutation } from '@/offline/mutationQueue'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { formatHistoricalDate } from '@/utils/historicalTime'
import type { Arc, Event, Graph } from '@/types'
import { ArcDetailPanel } from './ArcDetailPanel'
import { EventDetailModal } from './EventDetailModal'

const world = (dayLength: number): WorldCalendarSet => ({
  version: 2,
  dayLength,
  primary: 'vael',
  calendars: [
    { id: 'vael', name: 'the Reckoning', parts: ['Lowtide', 'Greywater', 'Thaw'].map((name) => ({ name, days: 30 })), epoch: 0, eras: [{ label: 'AR', from: 1 }] },
  ],
})
const OLD = world(108_000)
const NEW = world(86_400)
const iso = (set: WorldCalendarSet, text: string, edge?: 'end') => readWorldTimestamp(set, text, edge)!.iso
const graph = (calendar: WorldCalendarSet) => ({ id: 'vael', name: 'Vael', calendar, metadata: {} }) as unknown as Graph
const flood = (set: WorldCalendarSet): Event =>
  ({ id: 'e1', description: 'The flood', actor: 'a', target: 'b', timestamp: iso(set, 'Thaw 4, 312 AR'), created_at: '', updated_at: '', metadata: {} }) as Event
const salt = (set: WorldCalendarSet): Arc =>
  ({ id: 'a1', name: 'The Age of Salt', description: 'Salt', level: 0, start_time: iso(set, 'Lowtide 1, 300 AR'), end_time: iso(set, 'Thaw 10, 312 AR', 'end') }) as unknown as Arc

const Label = memo(() => <p>{`Shown: ${formatHistoricalDate(iso(NEW, 'Thaw 4, 312 AR'))}`}</p>)

describe('a graph given another calendar while a form is open', () => {
  let client: QueryClient
  beforeEach(() => {
    localStorage.clear()
    resetAnnouncements()
    setTabGraphId('vael')
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    vi.spyOn(apiClient.graphs, 'getById').mockImplementation(async () => graph(OLD))
    vi.spyOn(apiClient.events, 'getById').mockImplementation(async () => flood(OLD))
    vi.spyOn(apiClient.events, 'getAll').mockResolvedValue([])
  })
  afterEach(() => {
    cleanup()
    clearMutationQueue()
    vi.restoreAllMocks()
    useWorldCalendarStore.getState().setCalendar(null, null)
    setTabGraphId(null)
  })

  async function open(form: (close: () => void) => React.ReactNode) {
    function View() {
      const [isOpen, setOpen] = useState(false)
      return (
        <>
          <Label />
          <button onClick={() => setOpen(true)}>Open</button>
          {isOpen && form(() => setOpen(false))}
        </>
      )
    }
    function App() {
      useWorldCalendarSync()
      return (
        <main id="main-view" tabIndex={-1}>
          <WorldCalendarBoundary>
            <View />
          </WorldCalendarBoundary>
        </main>
      )
    }
    render(
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>
    )
    await waitFor(() => expect(useWorldCalendarStore.getState().set).toEqual(OLD))
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    await waitFor(() => expect(client.isFetching()).toBe(0))
  }
  /** Another tab gives the graph the new calendar and keeps its dates as written. */
  async function changeCalendar() {
    vi.mocked(apiClient.graphs.getById).mockResolvedValue(graph(NEW))
    vi.mocked(apiClient.events.getById).mockResolvedValue(flood(NEW))
    await act(() => client.invalidateQueries({ queryKey: graphKeys.detail('vael') }))
    await waitFor(() => expect(useWorldCalendarStore.getState().set).toEqual(NEW))
    // The form writes its dates again just after, and says so as it does.
    await screen.findByText(/new calendar/)
  }
  const opened = flood(OLD)
  const openEvent = (onSave: () => Promise<void>) =>
    open((close) => <EventDetailModal event={opened} isOpen graphId="vael" onClose={close} onSave={onSave} />)

  it('keeps the form and what was typed, and reads a typed date in the new calendar (M3, M4)', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    await openEvent(onSave)
    fireEvent.change(screen.getByLabelText(/description/i), { target: { value: 'The great flood' } })
    fireEvent.change(screen.getByLabelText(/^date/i), { target: { value: 'Thaw 5, 312 AR' } })
    await changeCalendar()

    expect(screen.getByLabelText(/description/i)).toHaveValue('The great flood')
    expect(screen.getByLabelText(/^date/i)).toHaveValue('Thaw 5, 312 AR')
    expect(screen.getByText(/The date you typed is kept, and is read in the new calendar/)).toBeInTheDocument()
    expect(screen.queryByTestId('changed-elsewhere-notice')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSave).toHaveBeenCalled())
    expect(onSave.mock.calls[0]![0]).toMatchObject({ description: 'The great flood', timestamp: iso(NEW, 'Thaw 5, 312 AR') })
  })

  it('shows a date that was not touched as the event has it now, and does not send it', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    await openEvent(onSave)
    fireEvent.change(screen.getByLabelText(/description/i), { target: { value: 'The great flood' } })
    await changeCalendar()
    expect(screen.getByLabelText(/^date/i)).toHaveValue('Thaw 4, 312 AR')
    const note = 'This graph has a new calendar. The date is shown in it.'
    expect(screen.getByText(note)).toBeInTheDocument()
    await waitFor(() => expect(currentAnnouncements().filter(({ text }) => text === note)).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ description: 'The great flood' }))
  })

  it('keeps the date of an event deleted meanwhile as it was written, and takes the calendar', async () => {
    await openEvent(vi.fn())
    vi.mocked(apiClient.graphs.getById).mockResolvedValue(graph(NEW))
    vi.mocked(apiClient.events.getById).mockRejectedValue(new APIError('Event not found', 404))
    await act(() => client.invalidateQueries({ queryKey: graphKeys.detail('vael') }))
    await waitFor(() => expect(useWorldCalendarStore.getState().set).toEqual(NEW))
    expect(screen.getByLabelText(/^date/i)).toHaveValue('Thaw 4, 312 AR')
    expect(screen.getByTestId('changed-elsewhere-notice')).toHaveTextContent(/deleted/)
  })

  it('draws the views anew once the form is closed, and keeps the keyboard in them', async () => {
    await openEvent(vi.fn())
    const before = screen.getByText(/^Shown:/).textContent
    await changeCalendar()
    expect(screen.getByText(/^Shown:/)).toHaveTextContent(before!)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.getByText(/^Shown:/)).toHaveTextContent('Shown: Thaw 4, 312 AR'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(document.activeElement).not.toBe(document.body)
  })

  it('says a refusal in the form, which stays (M3)', async () => {
    await openEvent(vi.fn().mockRejectedValue(new APIError('The calendars of this graph have changed.', 409, 'CALENDAR_CHANGED')))
    fireEvent.change(screen.getByLabelText(/^date/i), { target: { value: 'Thaw 5, 312 AR' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/The calendars of this graph have changed/)).toBeInTheDocument()
    await changeCalendar()
    expect(screen.getByLabelText(/^date/i)).toHaveValue('Thaw 5, 312 AR')
  })

  // The queue holds the moment the edit had in the old calendar, another date in the new one.
  it('keeps the date of an edit not sent yet as it was written', async () => {
    enqueueMutation({ method: 'PUT', url: '/events/e1', entityKey: 'event:e1', graphId: 'vael', calendar: OLD, body: { timestamp: iso(OLD, 'Thaw 6, 312 AR') } })
    await openEvent(vi.fn())
    expect(screen.getByLabelText(/^date/i)).toHaveValue('Thaw 6, 312 AR')
    await changeCalendar()
    expect(screen.getByLabelText(/^date/i)).toHaveValue('Thaw 6, 312 AR')
  })

  it('keeps the date of an arc’s edit not sent yet as it was written', async () => {
    enqueueMutation({ method: 'PUT', url: '/arcs/a1', entityKey: 'arc:a1', graphId: 'vael', calendar: OLD, body: { end_time: iso(OLD, 'Thaw 12, 312 AR', 'end') } })
    const before = salt(OLD)
    let readAgain!: () => void
    function Panel({ close }: { close: () => void }) {
      const [arcs, setArcs] = useState([before])
      readAgain = () => setArcs([salt(NEW)])
      return <ArcDetailPanel arc={before} arcs={arcs} isOpen graphId="vael" onClose={close} onSave={vi.fn()} />
    }
    await open((close) => <Panel close={close} />)
    const texts = () => [/start/i, /end/i].map((label) => (screen.getByLabelText(label) as HTMLInputElement).value)
    const written = texts()
    expect(written[1]).toContain('Thaw 12')
    // The arcs are read again before the calendar is taken.
    act(() => readAgain())
    await changeCalendar()
    expect(texts()).toEqual(written)
  })

  it('keeps the dates of an arc deleted meanwhile as they were written', async () => {
    const before = salt(OLD)
    const now = [before]
    const none: Arc[] = []
    function Panel({ close }: { close: () => void }) {
      const set = useWorldCalendarStore((state) => state.set)
      return <ArcDetailPanel arc={before} arcs={set?.dayLength === NEW.dayLength ? none : now} arcsAreLoaded isOpen graphId="vael" onClose={close} onSave={vi.fn()} />
    }
    await open((close) => <Panel close={close} />)
    const texts = () => [/start/i, /end/i].map((label) => (screen.getByLabelText(label) as HTMLInputElement).value)
    const written = texts()
    await changeCalendar()
    expect(texts()).toEqual(written)
  })

  it('does the same in the arc panel, each end by itself', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    const before = salt(OLD)
    const after = [salt(NEW)]
    const now = [before]
    function Panel({ close }: { close: () => void }) {
      const set = useWorldCalendarStore((state) => state.set)
      return <ArcDetailPanel arc={before} arcs={set?.dayLength === NEW.dayLength ? after : now} isOpen graphId="vael" onClose={close} onSave={onSave} />
    }
    await open((close) => <Panel close={close} />)
    const [start, end] = [/start/i, /end/i].map((label) => () => screen.getByLabelText(label)) as [() => HTMLElement, () => HTMLElement]
    const startText = (start() as HTMLInputElement).value
    const typed = (end() as HTMLInputElement).value.replace('Thaw 10', 'Thaw 12')
    fireEvent.change(end(), { target: { value: typed } })
    await changeCalendar()
    expect(start()).toHaveValue(startText)
    expect(end()).toHaveValue(typed)
    expect(screen.getByText(/The dates? you typed is kept/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(onSave).toHaveBeenCalled())
    const sent = onSave.mock.calls[0]![0] as { start_time?: string; end_time?: string }
    expect(sent.end_time).toBe(iso(NEW, 'Thaw 12, 312 AR', 'end'))
    expect([undefined, salt(NEW).start_time]).toContain(sent.start_time)
  })
})
