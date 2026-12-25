import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { setTabGraphId } from '@/services/activeGraph'
import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { memo, useRef, type ReactNode } from 'react'
import { useWorldCalendarSync } from './useWorldCalendar'
import { queryKeys } from './useAPI'
import { graphKeys } from './useGraphs'
import { useEditHistory } from './useEditHistory'
import { announceCalendarOutdated } from '@/services/graphCalendar'
import { apiClient } from '@/services/api'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { WorldCalendarBoundary } from '@/components/layout/WorldCalendarBoundary'
import { formatHistoricalDate } from '@/utils/historicalTime'
import type { Graph, GraphCalendar } from '@/types'
import { legacyCalendarSet } from '@althistory/calendar'

vi.mock('@/services/api', () => ({
  apiClient: { graphs: { getById: vi.fn() } },
}))

const getById = vi.mocked(apiClient.graphs.getById)

const AR: GraphCalendar = legacyCalendarSet({ epochYear: 1000, eraLabel: 'AR' })

const graph = (id: string, calendar?: GraphCalendar) =>
  ({ id, name: id, metadata: { eventCount: 0 }, ...(calendar ? { calendar } : {}) }) as unknown as Graph

let client: QueryClient

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

const activeCalendar = () => useWorldCalendarStore.getState().calendar

function switchTo(id: string | null) {
  setTabGraphId(id)
}

describe('useWorldCalendarSync', () => {
  beforeEach(() => {
    localStorage.clear()
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    getById.mockReset()
    getById.mockImplementation(async (id: string) => {
      if (id === 'vael') return graph('vael', AR)
      if (id === 'earth') return graph('earth')
      throw new Error('not found')
    })
    useWorldCalendarStore.getState().setCalendar(null, null)
  })

  afterEach(() => {
    useWorldCalendarStore.getState().setCalendar(null, null)
  })

  it("takes the selected graph's calendar", async () => {
    localStorage.setItem('active_graph_id', 'vael')
    renderHook(() => useWorldCalendarSync(), { wrapper })
    await waitFor(() => expect(activeCalendar()).toEqual(AR))
  })

  it('follows a switch to a graph without one, and back', async () => {
    localStorage.setItem('active_graph_id', 'vael')
    renderHook(() => useWorldCalendarSync(), { wrapper })
    await waitFor(() => expect(activeCalendar()).toEqual(AR))

    act(() => switchTo('earth'))
    await waitFor(() => expect(activeCalendar()).toBeNull())

    act(() => switchTo('vael'))
    await waitFor(() => expect(activeCalendar()).toEqual(AR))

    act(() => switchTo(null))
    await waitFor(() => expect(activeCalendar()).toBeNull())
  })

  it('forgets the edits made before the open graph got another calendar, and says so', async () => {
    localStorage.setItem('active_graph_id', 'vael')
    renderHook(() => useWorldCalendarSync(), { wrapper })
    await waitFor(() => expect(activeCalendar()).toEqual(AR))
    const { result } = renderHook(() => useEditHistory({ resetKey: 'vael', keepAs: 'timeline' }))
    const undo = vi.fn(async () => true)
    act(() => result.current.record({ description: 'Moved “Hastings”', undo, redo: undo }))
    expect(result.current.canUndo).toBe(true)

    // The same calendar read again is no change.
    act(() => void client.setQueryData(graphKeys.detail('vael'), graph('vael', { ...AR })))
    expect(result.current.canUndo).toBe(true)

    act(() => void client.setQueryData(graphKeys.detail('vael'), graph('vael', { ...AR, dayLength: 100_000 })))
    await waitFor(() => expect(result.current.canUndo).toBe(false))
    expect(result.current.lastMessage).toMatch(/^This graph has a new calendar.*open Versions/)
    await act(() => result.current.undo())
    expect(undo).not.toHaveBeenCalled()
  })

  it('keeps an undo when only the names of the calendar changed (#177)', async () => {
    localStorage.setItem('active_graph_id', 'vael')
    renderHook(() => useWorldCalendarSync(), { wrapper })
    await waitFor(() => expect(activeCalendar()).toEqual(AR))
    const { result } = renderHook(() => useEditHistory({ resetKey: 'vael', keepAs: 'timeline' }))
    act(() => result.current.record({ description: 'Moved “Hastings”', undo: async () => true, redo: async () => true }))
    const renamed = { ...AR, calendars: AR.calendars.map((calendar) => ({ ...calendar, name: 'Another name' })) }
    act(() => void client.setQueryData(graphKeys.detail('vael'), graph('vael', renamed)))
    await waitFor(() => expect(activeCalendar()?.calendars[0]?.name).toBe('Another name'))
    expect(result.current.canUndo).toBe(true)
    act(() => result.current.clear())
  })

  it('takes a new calendar only once the events have been read again (#177, L4)', async () => {
    localStorage.setItem('active_graph_id', 'vael')
    const answers: Array<(events: string) => void> = []
    const read = vi.fn(() => new Promise<string>((resolve) => answers.push(resolve)))
    renderHook(
      () => {
        useWorldCalendarSync()
        return useQuery({ queryKey: queryKeys.events.all, queryFn: read })
      },
      { wrapper }
    )
    await waitFor(() => expect(activeCalendar()).toEqual(AR))
    act(() => answers.shift()!('old'))
    await waitFor(() => expect(client.getQueryData(queryKeys.events.all)).toBe('old'))

    act(() => void client.setQueryData(graphKeys.detail('vael'), graph('vael', { ...AR, dayLength: 100_000 })))
    await waitFor(() => expect(answers).toHaveLength(1))
    // Until then a write says that its dates were read with the old one.
    expect(activeCalendar()).toEqual(AR)
    act(() => answers.shift()!('new'))
    await waitFor(() => expect(activeCalendar()?.dayLength).toBe(100_000))
    expect(client.getQueryData(queryKeys.events.all)).toBe('new')
  })

  it('reads the events again until it can, before it takes a new calendar (#177, L4)', async () => {
    localStorage.setItem('active_graph_id', 'vael')
    const read = vi.fn(async () => 'events')
    renderHook(
      () => {
        useWorldCalendarSync()
        return useQuery({ queryKey: queryKeys.events.all, queryFn: read })
      },
      { wrapper }
    )
    await waitFor(() => expect(client.getQueryData(queryKeys.events.all)).toBe('events'))
    read.mockRejectedValueOnce(new Error('Service unavailable'))
    act(() => void client.setQueryData(graphKeys.detail('vael'), graph('vael', { ...AR, dayLength: 100_000 })))
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    expect(activeCalendar()).toEqual(AR)
    await waitFor(() => expect(activeCalendar()?.dayLength).toBe(100_000), { timeout: 4000 })
  })

  describe('with several reads on screen (#177)', () => {
    const NEXT = { ...AR, dayLength: 100_000 }
    const refused = (status: number) => Object.assign(new Error(`Refused ${status}`), { status })
    const eventKey = queryKeys.events.detail('vael', 'e1')
    type Read = ReturnType<typeof vi.fn<() => Promise<string>>>
    let reads: Record<'events' | 'arcs' | 'links' | 'event', Read>
    /** Each thing on screen, with the days of the calendar it was drawn in. */
    let drawn: string[]

    async function open() {
      localStorage.setItem('active_graph_id', 'vael')
      const read = () => vi.fn<() => Promise<string>>(async () => 'old')
      reads = { events: read(), arcs: read(), links: read(), event: read() }
      drawn = []
      renderHook(
        () => {
          useWorldCalendarSync()
          const calendar = useWorldCalendarStore((state) => state.calendar)
          const events = useQuery({ queryKey: queryKeys.events.all, queryFn: reads.events })
          const arcs = useQuery({ queryKey: queryKeys.arcs.all, queryFn: reads.arcs })
          const links = useQuery({ queryKey: queryKeys.causal.all, queryFn: reads.links })
          const event = useQuery({ queryKey: eventKey, queryFn: reads.event })
          drawn.push([calendar?.dayLength, events.data, arcs.data, links.data, event.data].join(' '))
        },
        { wrapper }
      )
      await waitFor(() => expect(activeCalendar()).toEqual(AR))
      await waitFor(() => expect(client.isFetching()).toBe(0))
      drawn = []
    }
    const giveCalendar = () => act(() => void client.setQueryData(graphKeys.detail('vael'), graph('vael', NEXT)))
    const taken = (options?: { timeout: number }) => waitFor(() => expect(activeCalendar()?.dayLength).toBe(100_000), options)
    const OLD = `${AR.dayLength} old old old old`

    it('counts an answer that will not change as read: an event deleted, links the key may not read', async () => {
      await open()
      for (const read of [reads.events, reads.arcs]) read.mockResolvedValue('new')
      reads.event.mockRejectedValue(refused(404))
      reads.links.mockRejectedValue(refused(403))
      giveCalendar()
      await taken()
      // What they showed was of the old calendar: it is not written in the new one.
      expect([...new Set(drawn)]).toEqual([OLD, '100000 new new  '])
      expect(client.getQueryState(eventKey)).toMatchObject({ status: 'error', error: { status: 404 } })
      for (const read of Object.values(reads)) expect(read).toHaveBeenCalledTimes(2)
    })

    it.each([
      ['pressures', queryKeys.inference.pressures('vael')],
      ['findings of an open check', ['history-check', 'vael']],
    ])('waits for the %s too: they name dates', async (_, key) => {
      await open()
      for (const read of Object.values(reads)) read.mockResolvedValue('new')
      let answer!: (read: string) => void
      const pressures = vi.fn<() => Promise<string>>(async () => 'old')
      renderHook(() => useQuery({ queryKey: key, queryFn: pressures }), { wrapper })
      await waitFor(() => expect(client.getQueryData(key)).toBe('old'))
      pressures.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
      giveCalendar()
      await waitFor(() => expect(pressures).toHaveBeenCalledTimes(2))
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
      expect(activeCalendar()).toEqual(AR)
      act(() => answer('new'))
      await taken()
      expect(client.getQueryData(key)).toBe('new')
    })

    it.each([0, 408, 429, 500, 503])('asks again after a %s, that read alone, and shows nothing new meanwhile', async (status) => {
      await open()
      for (const read of Object.values(reads)) read.mockResolvedValue('new')
      reads.arcs.mockRejectedValueOnce(refused(status))
      giveCalendar()
      await waitFor(() => expect(reads.arcs).toHaveBeenCalledTimes(2))
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
      expect([...new Set(drawn)]).toEqual([OLD])
      await taken({ timeout: 4000 })
      expect([...new Set(drawn)]).toEqual([OLD, '100000 new new new new'])
      expect(reads.arcs).toHaveBeenCalledTimes(3)
      expect(reads.events).toHaveBeenCalledTimes(2)
    })

    it('calls off a read begun meanwhile, and makes it once the calendar is taken', async () => {
      await open()
      let answer!: (arcs: string) => void
      reads.arcs.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
      reads.events.mockResolvedValue('new')
      reads.links.mockResolvedValue('new')
      reads.event.mockResolvedValue('new')
      giveCalendar()
      await waitFor(() => expect(reads.arcs).toHaveBeenCalledTimes(2))
      // The live feed tells of an event added since.
      reads.events.mockResolvedValue('newer')
      await act(() => client.invalidateQueries({ queryKey: queryKeys.events.all, exact: true }))
      expect([...new Set(drawn)]).toEqual([OLD])
      act(() => answer('new'))
      await taken()
      await waitFor(() => expect(client.getQueryData(queryKeys.events.all)).toBe('newer'))
      expect([...new Set(drawn)]).toEqual([OLD, '100000 new new new new', '100000 newer new new new'])
    })

    it('goes on as usual when the graph gets its old calendar back meanwhile', async () => {
      await open()
      reads.arcs.mockReturnValueOnce(new Promise(() => {}))
      giveCalendar()
      await waitFor(() => expect(reads.arcs).toHaveBeenCalledTimes(2))
      reads.events.mockResolvedValue('back')
      await act(() => client.invalidateQueries({ queryKey: queryKeys.events.all, exact: true }))
      expect(client.getQueryData(queryKeys.events.all)).toBe('old')
      act(() => void client.setQueryData(graphKeys.detail('vael'), graph('vael', { ...AR })))
      await waitFor(() => expect(client.getQueryData(queryKeys.events.all)).toBe('back'))
      expect(activeCalendar()).toEqual(AR)
    })
  })

  it('reads the graph again when the server says its calendars are others', async () => {
    localStorage.setItem('active_graph_id', 'vael')
    renderHook(() => useWorldCalendarSync(), { wrapper })
    await waitFor(() => expect(activeCalendar()).toEqual(AR))
    getById.mockResolvedValue(graph('vael', { ...AR, dayLength: 100_000 }))
    act(() => announceCalendarOutdated('vael'))
    await waitFor(() => expect(activeCalendar()?.dayLength).toBe(100_000))
  })

  it('follows an edit to the open graph (the update writes the detail query)', async () => {
    localStorage.setItem('active_graph_id', 'earth')
    renderHook(() => useWorldCalendarSync(), { wrapper })
    await waitFor(() => expect(getById).toHaveBeenCalledWith('earth'))
    expect(activeCalendar()).toBeNull()

    act(() => client.setQueryData(graphKeys.detail('earth'), graph('earth', legacyCalendarSet({ epochYear: 1200, eraLabel: 'NE' }))))
    await waitFor(() => expect(activeCalendar()).toEqual(legacyCalendarSet({ epochYear: 1200, eraLabel: 'NE' })))

    // Removing it (PUT with calendar: null) returns the graph without one.
    act(() => client.setQueryData(graphKeys.detail('earth'), graph('earth')))
    await waitFor(() => expect(activeCalendar()).toBeNull())
  })

  it('keeps the calendar, and the views mounted, when a background refetch fails', async () => {
    localStorage.setItem('active_graph_id', 'vael')
    const mounts = vi.fn()
    function View() {
      const counted = useRef(false)
      if (!counted.current) {
        counted.current = true
        mounts()
      }
      return null
    }
    function App() {
      useWorldCalendarSync()
      return (
        <WorldCalendarBoundary>
          <View />
        </WorldCalendarBoundary>
      )
    }
    render(<App />, { wrapper })
    await waitFor(() => expect(activeCalendar()).toEqual(AR))
    const mountsBefore = mounts.mock.calls.length

    getById.mockRejectedValue(Object.assign(new Error('Service unavailable'), { status: 503 }))
    await act(async () => {
      await client.refetchQueries({ queryKey: graphKeys.detail('vael') })
    })
    expect(client.getQueryState(graphKeys.detail('vael'))?.status).toBe('error')
    expect(activeCalendar()).toEqual(AR)
    expect(mounts.mock.calls.length).toBe(mountsBefore)
  })

  it('drops the calendar when a refetch finds the graph gone (404)', async () => {
    localStorage.setItem('active_graph_id', 'vael')
    renderHook(() => useWorldCalendarSync(), { wrapper })
    await waitFor(() => expect(activeCalendar()).toEqual(AR))

    getById.mockRejectedValue(Object.assign(new Error('Graph not found'), { status: 404 }))
    await act(async () => {
      await client.refetchQueries({ queryKey: graphKeys.detail('vael') })
    })
    await waitFor(() => expect(activeCalendar()).toBeNull())
  })

  it('has no calendar for a graph that cannot be loaded', async () => {
    useWorldCalendarStore.getState().setCalendar(AR)
    localStorage.setItem('active_graph_id', 'missing')
    renderHook(() => useWorldCalendarSync(), { wrapper })
    await waitFor(() => expect(activeCalendar()).toBeNull())
  })
})

describe('WorldCalendarBoundary', () => {
  afterEach(() => {
    useWorldCalendarStore.getState().setCalendar(null)
  })

  it('re-renders memoised dates under it when the calendar changes', () => {
    const mounts = vi.fn()
    // Memoised and prop-less: only a remount can make it format again.
    const Dated = memo(function Dated() {
      const counted = useRef(false)
      if (!counted.current) {
        counted.current = true
        mounts()
      }
      return <p>{formatHistoricalDate('1311-03-04T00:00:00Z', 'en-US')}</p>
    })

    render(
      <WorldCalendarBoundary>
        <Dated />
      </WorldCalendarBoundary>
    )
    expect(screen.getByText('Mar 4, 1311')).toBeInTheDocument()

    act(() => useWorldCalendarStore.getState().setCalendar(AR))
    expect(screen.getByText('Mar 4, 312 AR')).toBeInTheDocument()
    expect(mounts).toHaveBeenCalledTimes(2)

    // The same calendar again (a refetch) does not remount.
    act(() => useWorldCalendarStore.getState().setCalendar({ ...AR }))
    expect(mounts).toHaveBeenCalledTimes(2)

    act(() => useWorldCalendarStore.getState().setCalendar(null))
    expect(screen.getByText('Mar 4, 1311')).toBeInTheDocument()
  })
})
