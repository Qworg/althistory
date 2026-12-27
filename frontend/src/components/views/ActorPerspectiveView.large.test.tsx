/**
 * The actor perspective of a graph past the list route's thousand (#106):
 * its actors come from the server's summary of every event, and an actor's
 * events are read by its name a page at a time, so it reaches the events the
 * first thousand do not hold, and says when it shows only some of them.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { ActorPerspectiveView, type ActorEventData } from './ActorPerspectiveView'
import { useEvents } from '@/hooks/useEvents'
import { useArcs } from '@/hooks/useArcs'
import { apiClient, type EventPageQuery } from '@/services/api'
import { matchesEventFilter } from '@/services/eventFilter'
import { resetTabGraphForTests, setTabGraphId } from '@/services/activeGraph'
import { useGlobalStore } from '@/stores/globalStore'
import type { Event } from '@/types'
import type { ActorTimelineProps } from '@/components/timeline/ActorTimeline'
import type { ActorSelectorProps } from '@/components/actor/ActorSelector'
import type { ActorStatsProps } from '@/components/actor/ActorStats'

vi.mock('@/services/api')
vi.mock('@/hooks/useEvents', () => ({ useEvents: vi.fn(), VIEW_EVENT_LIMIT: 1000 }))
vi.mock('@/hooks/useArcs')
vi.mock('@/components/timeline/ActorTimeline', () => ({
  ActorTimeline: ({ events }: ActorTimelineProps) => (
    <div data-testid="actor-timeline">{events.map((e: ActorEventData) => e.id).join(',')}</div>
  ),
}))
vi.mock('@/components/actor/ActorSelector', () => ({
  ActorSelector: ({ actors }: ActorSelectorProps) => <div data-testid="actor-picker">{actors.join('|')}</div>,
}))
vi.mock('@/components/actor/ActorStats', () => ({
  ActorStats: ({ stats }: ActorStatsProps) => (
    <div data-testid="actor-stats">
      {[
        stats.eventCount,
        stats.relationshipMetrics.asActor,
        stats.relationshipMetrics.asTarget,
        stats.timeSpan ? `${stats.timeSpan.start.toISOString()}–${stats.timeSpan.end.toISOString()}` : '',
        stats.note ?? '',
      ].join(' | ')}
    </div>
  ),
}))

const DAY = 86_400_000
// Five thousand events, a day apart; "Late Comer" acts only in 1,200 of them, all after the first thousand.
const all: Event[] = Array.from({ length: 5000 }, (_, i) => ({
  id: `ev${i}`,
  description: `Event ${i}`,
  actor: i >= 3000 && i < 4200 ? 'Late Comer' : `Actor ${i % 7}`,
  target: 'Someone',
  timestamp: new Date(Date.UTC(1800, 0, 1) + i * DAY).toISOString(),
  created_at: '',
  updated_at: '',
}))

function renderView(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <ActorPerspectiveView />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

describe('ActorPerspectiveView on a graph past a thousand events (#106)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetTabGraphForTests()
    setTabGraphId('g1')
    useGlobalStore.getState().clearFilters()
    useGlobalStore.getState().clearSelection()
    vi.mocked(useEvents).mockReturnValue({ data: all.slice(0, 1000), isLoading: false, error: null } as never)
    vi.mocked(useArcs).mockReturnValue({ data: [], isLoading: false, error: null } as never)
    vi.mocked(apiClient.events.getActors).mockResolvedValue({
      actors: [
        { name: 'Someone', events: 5000, asActor: 0, asTarget: 5000, first: all[0]!.timestamp, last: all[4999]!.timestamp },
        { name: 'Late Comer', events: 1200, asActor: 1200, asTarget: 0, first: all[3000]!.timestamp, last: all[4199]!.timestamp },
      ],
      total: 9,
    })
    vi.mocked(apiClient.events.getPage).mockImplementation(async (query: EventPageQuery) => {
      const inside = all.filter((e) => matchesEventFilter(e, query))
      return { events: inside.slice(query.offset, query.offset + query.limit), total: inside.length }
    })
  })

  it('lists the actors of every event, not only of the first thousand', async () => {
    renderView('/actors')
    await waitFor(() => expect(screen.getByRole('button', { name: /Late Comer/ })).toBeInTheDocument())
    expect(screen.getByTestId('actor-picker')).toHaveTextContent('Late Comer|Someone')
    expect(screen.getByRole('button', { name: /Late Comer/ })).toHaveTextContent('1200 events')
  })

  it('reads an actor’s events by its name, a page at a time, and says when it shows only some', async () => {
    renderView('/actors?actor=Late%20Comer')
    await waitFor(() => expect(screen.getByTestId('actor-timeline').textContent).toContain('ev3000'))
    expect(screen.getByTestId('actor-timeline').textContent!.split(',')).toHaveLength(500)
    expect(screen.getByTestId('actor-partial-notice')).toHaveTextContent('The 500 earliest of Late Comer’s 1,200 events')
    expect(apiClient.events.getPage).toHaveBeenCalledWith(
      expect.objectContaining({ involving: ['Late Comer'], offset: 0 }),
      expect.anything()
    )

    fireEvent.click(screen.getByRole('button', { name: 'Load later events' }))
    await waitFor(() => expect(screen.getByTestId('actor-timeline').textContent!.split(',')).toHaveLength(1000))
    fireEvent.click(screen.getByRole('button', { name: 'Load later events' }))
    await waitFor(() => expect(screen.getByTestId('actor-timeline').textContent).toContain('ev4199'))
    expect(screen.queryByTestId('actor-partial-notice')).toBeNull()
  })

  // Each button goes with the last of what it shows, or is past all it has shown.
  it('takes the keyboard to what more was shown, and to the heading once all is loaded', async () => {
    renderView('/actors?actor=Late%20Comer')
    const load = await screen.findByRole('button', { name: 'Load later events' })
    load.focus()
    fireEvent.click(load)
    await waitFor(() => expect(screen.getByTestId('actor-timeline').textContent!.split(',')).toHaveLength(1000))
    expect(load).toHaveFocus()
    fireEvent.click(load)
    await waitFor(() => expect(screen.queryByTestId('actor-partial-notice')).toBeNull())
    await waitFor(() => expect(screen.getByRole('heading', { name: /Late Comer/ })).toHaveFocus())

    const details = screen.getByText('Read the events in order').closest('details')!
    details.open = true
    fireEvent(details, new Event('toggle'))
    fireEvent.click(await screen.findByRole('button', { name: /^Show more of the/ }))
    const items = within(screen.getByRole('list', { name: 'Late Comer’s events in order' })).getAllByRole('button')
    expect(items).toHaveLength(200)
    expect(items[100]).toHaveFocus()
  })

  it('asks the server for the actor’s events under the filters', async () => {
    useGlobalStore.getState().setFilters({ ...useGlobalStore.getState().activeFilters, searchQuery: 'Event 41' })
    renderView('/actors?actor=Late%20Comer')
    await waitFor(() =>
      expect(apiClient.events.getPage).toHaveBeenCalledWith(
        expect.objectContaining({ involving: ['Late Comer'], q: 'Event 41' }),
        expect.anything()
      )
    )
    await waitFor(() => expect(screen.getByTestId('actor-timeline').textContent).toContain('ev4100'))
  })

  it('takes the actor’s totals, sides and span from the server, not from the page loaded', async () => {
    renderView('/actors?actor=Late%20Comer')
    await waitFor(() => expect(screen.getByTestId('actor-partial-notice')).toBeInTheDocument())
    const stats = screen.getByTestId('actor-stats').textContent!.split(' | ')
    expect(stats.slice(0, 4)).toEqual(['1200', '1200', '0', `${all[3000]!.timestamp}–${all[4199]!.timestamp}`])
    expect(stats[4]).toMatch(/counted in the 500 earliest events loaded/)
    expect(screen.getByText(/1,200 events \(500 loaded\)/)).toHaveTextContent('1,200 events (500 loaded) · 1,200 as actor')
  })

  it('keeps the server’s totals under a filter that narrows no event (link strength, confidence)', async () => {
    useGlobalStore.getState().setFilters({ ...useGlobalStore.getState().activeFilters, confidenceThreshold: 0.6 })
    renderView('/actors?actor=Late%20Comer')
    await waitFor(() => expect(screen.getByTestId('actor-partial-notice')).toBeInTheDocument())
    const stats = screen.getByTestId('actor-stats').textContent!.split(' | ')
    expect(stats.slice(0, 3)).toEqual(['1200', '1200', '0'])
    expect(screen.getByText(/1,200 events \(500 loaded\)/)).toBeInTheDocument()
  })

  it('under a filter, heads the view with the actor’s matches, not the page loaded', async () => {
    // "Event 3" matches Late Comer's events 3000 to 3999: a thousand, two pages.
    useGlobalStore.getState().setFilters({ ...useGlobalStore.getState().activeFilters, searchQuery: 'Event 3' })
    renderView('/actors?actor=Late%20Comer')
    await waitFor(() => expect(screen.getByTestId('actor-partial-notice')).toHaveTextContent('1,000 events that match the filters'))
    // The sides and span after the count are the page's, and say so.
    expect(screen.getByText(/1,000 events · of the 500 loaded:/)).toHaveTextContent(
      '1,000 events · of the 500 loaded: 500 as actor · 0 as target'
    )
    expect(screen.getByTestId('actor-stats').textContent).toMatch(/counted in the 500 earliest of the 1,000 events that match the filters/i)
    // The summary counts every event, so under a filter it is not asked for by name.
    expect(apiClient.events.getActors).not.toHaveBeenCalledWith(expect.objectContaining({ name: expect.anything() }), expect.anything())
  })

  it('says the totals are being read while the lookup by name is pending, and when it fails', async () => {
    let fail: (error: Error) => void = () => {}
    vi.mocked(apiClient.events.getActors).mockImplementation((query) =>
      query.name
        ? new Promise((_, reject) => {
            fail = reject
          })
        : Promise.resolve({ actors: [], total: 1800 })
    )
    renderView('/actors?actor=Late%20Comer')
    await waitFor(() => expect(screen.getByTestId('actor-stats').textContent).toMatch(/while the totals over the whole graph are read/))
    expect(screen.getByText(/1,200 events · of the 500 loaded: 500 as actor/)).toBeInTheDocument()
    expect(screen.getByTestId('actor-stats').textContent).not.toMatch(/match the filters/)

    fail(new Error('down'))
    await waitFor(() => expect(screen.getByTestId('actor-stats').textContent).toMatch(/the totals over the whole graph could not be read/))
  })

  it('asks for an unlisted actor’s totals only when its events are more than a page', async () => {
    vi.mocked(apiClient.events.getActors).mockResolvedValue({ actors: [], total: 1800 })
    const first = renderView('/actors?actor=Actor%203')
    await waitFor(() => expect(screen.getByTestId('actor-partial-notice')).toBeInTheDocument())
    await waitFor(() => expect(apiClient.events.getActors).toHaveBeenCalledWith(expect.objectContaining({ name: ['Actor 3'] }), expect.anything()))
    first.unmount()

    vi.mocked(apiClient.events.getActors).mockClear()
    renderView('/actors?actor=Someone%20Else')
    await waitFor(() => expect(apiClient.events.getPage).toHaveBeenCalledWith(expect.objectContaining({ involving: ['Someone Else'] }), expect.anything()))
    await waitFor(() => expect(apiClient.events.getActors).toHaveBeenCalled())
    // Time for a lookup by name to be sent, were it to be.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(apiClient.events.getActors).not.toHaveBeenCalledWith(expect.objectContaining({ name: expect.anything() }), expect.anything())
  })

  it('looks up an actor the summary does not list by its exact name', async () => {
    vi.mocked(apiClient.events.getActors).mockImplementation(async (query) =>
      query.name
        ? {
            actors: [
              { name: 'Late Comer', events: 1200, asActor: 1150, asTarget: 50, first: all[3000]!.timestamp, last: all[4199]!.timestamp },
            ],
            total: 1,
          }
        : { actors: [], total: 1800 }
    )
    renderView('/actors?actor=Late%20Comer')
    await waitFor(() => expect(screen.getByTestId('actor-stats').textContent).toMatch(/^1200 \| 1150 \| 50/))
    expect(apiClient.events.getActors).toHaveBeenCalledWith(
      expect.objectContaining({ name: ['Late Comer'], limit: 1 }),
      expect.anything()
    )
    // The picker holds the most involved only, and says so.
    expect(screen.getByTestId('actor-picker-limit')).toHaveTextContent('1,000 most involved of the graph’s 1,800')
  })

  it('asks the server whether an actor the filters hide is in the graph at all (#181)', async () => {
    useGlobalStore.getState().setFilters({ ...useGlobalStore.getState().activeFilters, searchQuery: 'nothing like this' })
    vi.mocked(apiClient.events.getActors).mockImplementation(async (query) => ({
      actors: query?.name?.[0] === 'Quiet One' ? [{ name: 'Quiet One', events: 3, asActor: 3, asTarget: 0, first: all[0]!.timestamp, last: all[2]!.timestamp }] : [],
      total: 9,
    }))
    const { unmount } = renderView('/actors?actor=Quiet%20One')
    await waitFor(() => expect(screen.getByTestId('empty-graph-filtered')).toHaveTextContent('No events of Quiet One match the filters'))
    unmount()
    renderView('/actors?actor=No%20One')
    await waitFor(() => expect(screen.getByTestId('unknown-actor')).toHaveTextContent('No one is called “No One”'))
  })
})
