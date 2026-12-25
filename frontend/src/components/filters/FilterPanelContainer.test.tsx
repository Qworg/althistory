import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { BrowserRouter } from 'react-router'
import { FilterPanelContainer, ActiveFiltersBar } from './FilterPanelContainer'
import { useEvents } from '@/hooks/useEvents'
import { useArcs } from '@/hooks/useArcs'
import { useGlobalStore } from '@/stores/globalStore'
import { apiClient } from '@/services/api'
import type { Event, Arc, FilterState } from '@/types'

vi.mock('@/hooks/useEvents')
vi.mock('@/hooks/useArcs')

type EventsQuery = ReturnType<typeof useEvents>
type ArcsQuery = ReturnType<typeof useArcs>

const eventsResult = (fields: Pick<EventsQuery, 'data' | 'isLoading' | 'error'>): EventsQuery =>
  fields as EventsQuery
const arcsResult = (fields: Pick<ArcsQuery, 'data' | 'isLoading' | 'error'>): ArcsQuery =>
  fields as ArcsQuery

const events: Event[] = [
  {
    id: 'e1',
    description: 'Battle of Hastings',
    actor: 'William',
    target: 'Harold',
    timestamp: '1066-10-14T09:00:00.000Z',
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z'
  },
  {
    id: 'e2',
    description: 'Coronation ceremony',
    actor: 'William',
    target: 'Church',
    timestamp: '1066-12-25T12:00:00.000Z',
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z'
  }
]

const arcs: Arc[] = [
  {
    id: 'a1',
    name: 'Norman Conquest',
    description: 'William takes England',
    start_time: '1066-09-01T00:00:00.000Z',
    end_time: '1067-01-01T00:00:00.000Z',
    level: 0,
    parent_arc_id: null,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z'
  }
]

const defaultFilters: FilterState = {
  dateRange: null,
  actors: [],
  targets: [],
  eventTypes: [],
  arcLevels: [],
  causalWeightRange: [0, 1],
  confidenceThreshold: 0,
  searchQuery: ''
}

const renderHarness = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } }
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <FilterPanelContainer />
        <ActiveFiltersBar />
      </BrowserRouter>
    </QueryClientProvider>
  )
}

describe('FilterPanelContainer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useGlobalStore.setState({
      activeFilters: { ...defaultFilters },
      uiState: { ...useGlobalStore.getState().uiState, filterPanelOpen: true }
    })
    vi.mocked(useEvents).mockReturnValue(eventsResult({ data: events, isLoading: false, error: null }))
    vi.mocked(useArcs).mockReturnValue(arcsResult({ data: arcs, isLoading: false, error: null }))
  })

  it('renders the filter panel and search interface when the toolbar toggle is open', () => {
    renderHarness()

    expect(screen.getByRole('heading', { name: 'Filters' })).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Search events, arcs, or actors...')).toBeInTheDocument()
    expect(screen.getByText('Actors (0 selected)')).toBeInTheDocument()
  })

  it('closes through the same store flag as the toolbar toggle, at every breakpoint', () => {
    renderHarness()

    // No responsive class hides the dismiss control on large screens.
    const close = screen.getByRole('button', { name: 'Close filter panel' })
    expect(close.className).not.toMatch(/lg:hidden/)
    expect(close.closest('.lg\\:hidden')).toBeNull()

    fireEvent.click(close)

    expect(useGlobalStore.getState().uiState.filterPanelOpen).toBe(false)
  })

  it('writes a selected actor into the store and surfaces it as an active filter', async () => {
    renderHarness()

    fireEvent.click(screen.getByLabelText('William'))

    await waitFor(() => {
      expect(useGlobalStore.getState().activeFilters.actors).toEqual(['William'])
    })
    expect(screen.getByText('Active filters:')).toBeInTheDocument()
    expect(screen.getByText('Actor: William')).toBeInTheDocument()
  })

  it('writes the search query into the store', async () => {
    renderHarness()

    fireEvent.change(screen.getByPlaceholderText('Search events, arcs, or actors...'), {
      target: { value: 'hastings' }
    })

    await waitFor(() => {
      expect(useGlobalStore.getState().activeFilters.searchQuery).toBe('hastings')
    })
    expect(screen.getByText('Search: "hastings"')).toBeInTheDocument()
  })

  it('removes a single active filter value', async () => {
    useGlobalStore.setState({ activeFilters: { ...defaultFilters, actors: ['William'] } })
    renderHarness()

    fireEvent.click(screen.getByLabelText('Remove filter: Actor: William'))

    await waitFor(() => {
      expect(useGlobalStore.getState().activeFilters.actors).toEqual([])
    })
  })

  it('clears all filters from the active-filter strip', async () => {
    useGlobalStore.setState({ activeFilters: { ...defaultFilters, searchQuery: 'hastings' } })
    renderHarness()

    fireEvent.click(screen.getByText('Clear all'))

    await waitFor(() => {
      expect(useGlobalStore.getState().activeFilters).toEqual(defaultFilters)
    })
  })

  it('opens on a graph with a date beyond a Date\'s range', () => {
    const deep: Event = {
      id: 'deep',
      description: 'The last city falls',
      actor: 'Ash',
      target: 'City',
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
      timestamp: '+300000-01-01T00:00:00.000Z'
    }
    vi.mocked(useEvents).mockReturnValue(eventsResult({ data: [...events, deep], isLoading: false, error: null }))

    expect(() => renderHarness()).not.toThrow()
    expect(screen.getByRole('heading', { name: 'Filters' })).toBeInTheDocument()
  })

  it('past a thousand events, offers the actors of every event, from the server’s summary (#106)', async () => {
    const firstPage = Array.from({ length: 1000 }, (_, i) => ({ ...events[0]!, id: `p${i}` }))
    vi.mocked(useEvents).mockReturnValue(eventsResult({ data: firstPage, isLoading: false, error: null }))
    const getActors = vi.spyOn(apiClient.events, 'getActors').mockResolvedValue({
      actors: [
        { name: 'Late Comer', events: 40, asActor: 40, asTarget: 0, first: '1900-01-01T00:00:00.000Z', last: '1950-01-01T00:00:00.000Z' },
        { name: 'Far Shore', events: 3, asActor: 0, asTarget: 3, first: '1920-01-01T00:00:00.000Z', last: '1921-01-01T00:00:00.000Z' },
      ],
      total: 2,
    })

    renderHarness()

    expect(await screen.findByLabelText('Late Comer')).toBeInTheDocument()
    expect(getActors).toHaveBeenCalled()
    // All of them fit the lists: nothing to say.
    expect(screen.queryByTestId('filter-names-limit')).toBeNull()
    getActors.mockRestore()
  })

  it('says when the lists hold only the most involved of the names (#106)', async () => {
    const firstPage = Array.from({ length: 1000 }, (_, i) => ({ ...events[0]!, id: `p${i}` }))
    vi.mocked(useEvents).mockReturnValue(eventsResult({ data: firstPage, isLoading: false, error: null }))
    const getActors = vi.spyOn(apiClient.events, 'getActors').mockResolvedValue({
      actors: [{ name: 'Late Comer', events: 40, asActor: 40, asTarget: 0, first: '1900-01-01T00:00:00.000Z', last: '1950-01-01T00:00:00.000Z' }],
      total: 2400,
    })

    renderHarness()

    expect(await screen.findByTestId('filter-names-limit')).toHaveTextContent(
      'The actor and target lists hold the 1,000 most involved of the graph’s 2,400 names. The search finds any of them.'
    )
    getActors.mockRestore()
  })

  describe('the events a search finds (#171)', () => {
    const type = (text: string) => {
      const field = screen.getByRole('combobox')
      fireEvent.focus(field)
      fireEvent.change(field, { target: { value: text } })
      return field
    }
    beforeEach(() => useGlobalStore.setState({ selectedEvents: [], selectedArcs: ['a1'] }))

    it('past a thousand, are the server’s: dated, with how many there are, one opened from the keyboard though it is not loaded', async () => {
      const firstPage = Array.from({ length: 1000 }, (_, i) => ({ ...events[0]!, id: `p${i}` }))
      vi.mocked(useEvents).mockReturnValue(eventsResult({ data: firstPage, isLoading: false, error: null }))
      const loans = ['1492', '1777'].map((year) => ({
        ...events[0]!, id: `loan-${year}`, actor: 'Bank of Lune', target: 'House of Arden', description: 'A loan is made', timestamp: `${year}-05-01T00:00:00.000Z`,
      }))
      const getPage = vi.spyOn(apiClient.events, 'getPage').mockResolvedValue({ events: loans, total: 12 })
      vi.spyOn(apiClient.events, 'getActors').mockResolvedValue({ actors: [], total: 0 })
      renderHarness()

      const field = type('lune')
      expect(await screen.findByTestId('search-matches')).toHaveTextContent('12 matches, the first 2 by date')
      expect(getPage.mock.calls.map(([query]) => query)).toEqual([{ limit: 10, offset: 0, q: 'lune' }])
      const list = screen.getByRole('listbox', { name: 'Search suggestions, 12 matches' })
      expect(list.querySelectorAll('[role="option"]')[1]).toHaveTextContent(/A loan is made.*May 1, 1777.*Bank of Lune → House of Arden/)

      fireEvent.keyDown(field, { key: 'ArrowDown' })
      fireEvent.keyDown(field, { key: 'ArrowDown' })
      expect(document.getElementById(field.getAttribute('aria-activedescendant')!)).toHaveTextContent('1777')
      fireEvent.keyDown(field, { key: 'Enter' })
      expect(useGlobalStore.getState()).toMatchObject({ selectedEvents: ['loan-1777'], selectedArcs: [] })
      // What was typed is still searched for.
      expect(field).toHaveValue('lune')
      expect(useGlobalStore.getState().activeFilters.searchQuery).toBe('lune')
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
      getPage.mockRestore()
    })

    it('are those loaded when the server does not answer, and say so, with a way to try again', async () => {
      const firstPage = Array.from({ length: 1000 }, (_, i) => ({ ...events[0]!, id: `p${i}`, actor: i === 3 ? 'Bank of Lune' : 'A' }))
      vi.mocked(useEvents).mockReturnValue(eventsResult({ data: firstPage, isLoading: false, error: null }))
      const getPage = vi.spyOn(apiClient.events, 'getPage').mockRejectedValue(new Error('down'))
      vi.spyOn(apiClient.events, 'getActors').mockResolvedValue({ actors: [], total: 0 })
      renderHarness()

      const field = type('lune')
      expect(await screen.findByTestId('not-searched')).toHaveTextContent('The whole graph could not be searched. These are the matches among the events loaded.')
      expect(screen.getByTestId('search-matches')).toHaveTextContent('1 match')
      // The list stays for its button.
      const again = screen.getByRole('button', { name: 'Try again' })
      act(() => { field.focus(); again.focus() })
      await act(() => new Promise((resolve) => setTimeout(resolve, 200)))
      expect(again).toBeInTheDocument()

      getPage.mockResolvedValue({ events: [events[0]!], total: 12 })
      fireEvent.click(again)
      expect(await screen.findByRole('listbox', { name: 'Search suggestions, 12 matches' })).toBeInTheDocument()
      expect(screen.queryByTestId('not-searched')).toBeNull()
      expect(field).toHaveFocus()
      getPage.mockRestore()
    })

    it('are the loaded ones where that is the graph, found by actor too, and asks the server nothing', async () => {
      const getPage = vi.spyOn(apiClient.events, 'getPage')
      renderHarness()
      type('harold')
      expect(await screen.findByTestId('search-matches')).toHaveTextContent(/^1 match$/)
      expect(screen.getByRole('listbox')).toHaveTextContent(/Battle of Hastings.*Oct 14, 1066/)
      expect(getPage).not.toHaveBeenCalled()
      getPage.mockRestore()
    })
  })
})
