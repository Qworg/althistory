/**
 * The causal graph of a graph past the list route's thousand (#106): drawn a
 * part at a time, from the server's overview and neighbourhoods, so that it
 * reaches events the first thousand do not hold, and says that it is partial.
 */
import { useState } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { CausalGraphView } from './CausalGraphView'
import { useEvents, useCausalRelationships } from '@/hooks/useAPI'
import { apiClient, type CausalGraphPart } from '@/services/api'
import { currentAnnouncements, resetAnnouncements } from '@/components/a11y/announcer'
import { useGlobalStore } from '@/stores/globalStore'
import type { Event, CausalRelationship } from '@/types'
import type { CausalGraphComponentProps } from '@/components/causal-graph'

vi.mock('@/services/api')
vi.mock('@/hooks/useAPI', () => ({
  useEvents: vi.fn(),
  useCausalRelationships: vi.fn(),
  useDeleteCausalLink: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
  useUpdateCausalLink: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
  useDeleteEvent: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
  useRestoreEvent: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
  useCreateEvent: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
  useCreateCausalLink: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
  useUpdateEvent: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
}))
let canvases = 0
vi.mock('@/components/causal-graph', () => ({
  CausalGraphComponent: ({ events = [], causalRelationships = [], onNodeClick, persistPositions }: CausalGraphComponentProps) => (
    <div data-testid="causal-graph-component" data-graph-canvas tabIndex={0} data-canvas={useState(() => ++canvases)[0]} data-keeps-positions={String(persistPositions)}>
      <span data-testid="drawn-events">{events.map((e) => e.id).join(',')}</span>
      <span data-testid="drawn-links">{causalRelationships.length}</span>
      {events.map((e) => (
        <button key={e.id} data-testid={`node-${e.id}`} onClick={() => onNodeClick?.(e)}>
          {e.id}
        </button>
      ))}
    </div>
  ),
}))

const event = (i: number): Event => ({
  id: `ev${i}`,
  description: `Event ${i}`,
  actor: 'A',
  target: 'B',
  timestamp: new Date(Date.UTC(1800, 0, 1 + i)).toISOString(),
  created_at: '',
  updated_at: '',
})
const link = (cause: number, effect: number): CausalRelationship => ({
  id: `l${cause}-${effect}`,
  cause_event_id: `ev${cause}`,
  effect_event_id: `ev${effect}`,
  weight: 0.5,
  confidence: 0.7,
  relationship_type: 'direct',
  evidence: '',
  created_at: '',
  updated_at: '',
})
const firstThousand = Array.from({ length: 1000 }, (_, i) => event(i))

const overview: CausalGraphPart = {
  events: [event(10), event(3000), event(3001)],
  relationships: [link(10, 3000), link(10, 3001)],
  complete: true,
  linksOut: { ev10: 198, ev3000: 0, ev3001: 1 },
  totals: { events: 5000, relationships: 6000 },
}
const around3001: CausalGraphPart = {
  events: [event(10), event(3001), event(4100), event(4200)],
  relationships: [link(10, 3001), link(3001, 4100), link(4100, 4200)],
  complete: false,
  linksOut: { ev10: 198, ev4200: 3 },
  totals: { events: 5000, relationships: 6000 },
  focus: ['ev3001'],
  depth: 2,
}

function renderView(path = '/causal') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <CausalGraphView />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

const drawn = () => screen.getByTestId('drawn-events').textContent!.split(',')

describe('CausalGraphView on a graph past a thousand events (#106)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useGlobalStore.getState().clearFilters()
    useGlobalStore.getState().clearSelection()
    vi.mocked(useEvents).mockReturnValue({ data: firstThousand, isLoading: false, isSuccess: true } as never)
    vi.mocked(useCausalRelationships).mockReturnValue({ data: [], isLoading: false } as never)
    vi.mocked(apiClient.causal.getOverview).mockResolvedValue(overview)
    vi.mocked(apiClient.causal.getNeighbourhood).mockResolvedValue(around3001)
  })

  it('draws the server’s overview, not the first thousand, and reads no list of every link', async () => {
    renderView()
    await waitFor(() => expect(drawn()).toEqual(['ev10', 'ev3000', 'ev3001']))
    expect(vi.mocked(useCausalRelationships).mock.calls.every(([options]) => options?.enabled === false)).toBe(true)
    expect(screen.getByTestId('causal-part-notice')).toHaveTextContent('3 most-linked of its 5,000 events')
    expect(screen.getByTestId('causal-part-notice')).toHaveTextContent('2 of them have links to events not drawn')
  })

  it('expands on demand: the neighbourhood of the selected event reaches past the first thousand', async () => {
    renderView()
    await waitFor(() => expect(drawn()).toContain('ev3001'))
    fireEvent.click(screen.getByTestId('node-ev3001'))
    fireEvent.click(screen.getByRole('button', { name: 'Show its neighbourhood' }))
    await waitFor(() => expect(drawn()).toContain('ev4200'))
    expect(apiClient.causal.getNeighbourhood).toHaveBeenCalledWith(
      expect.objectContaining({ eventIds: ['ev3001'] }),
      expect.anything()
    )
    expect(screen.getByTestId('causal-part-notice')).toHaveTextContent('those within 2 links of the event shown, as many as fit')

    // Further out from an event at the edge, then back to the overview.
    fireEvent.click(screen.getByTestId('node-ev4200'))
    fireEvent.click(screen.getByRole('button', { name: 'Expand around it' }))
    await waitFor(() =>
      expect(apiClient.causal.getNeighbourhood).toHaveBeenLastCalledWith(
        expect.objectContaining({ eventIds: ['ev3001', 'ev4200'] }),
        expect.anything()
      )
    )
    fireEvent.click(screen.getByRole('button', { name: 'Show the overview' }))
    await waitFor(() => expect(drawn()).toEqual(['ev10', 'ev3000', 'ev3001']))
  })

  // Each button goes once pressed, and each part has a canvas of its own.
  it('takes the keyboard on to the canvas of the part it asked for', async () => {
    renderView()
    await waitFor(() => expect(drawn()).toContain('ev3001'))
    const press = (name: string) => {
      const button = screen.getByRole('button', { name })
      button.focus()
      fireEvent.click(button)
    }
    const canvas = () => screen.getByTestId('causal-graph-component')
    fireEvent.click(screen.getByTestId('node-ev3001'))
    press('Show its neighbourhood')
    await waitFor(() => expect(drawn()).toContain('ev4200'))
    await waitFor(() => expect(canvas()).toHaveFocus())
    press('Show the overview')
    await waitFor(() => expect(drawn()).toEqual(['ev10', 'ev3000', 'ev3001']))
    await waitFor(() => expect(canvas()).toHaveFocus())
  })

  it('says which part is drawn once it is, not the last one’s count while the next is read', async () => {
    resetAnnouncements()
    const said = () => currentAnnouncements().map((line) => line.text)
    let answer: (part: CausalGraphPart) => void = () => {}
    vi.mocked(apiClient.causal.getNeighbourhood).mockReturnValue(new Promise((resolve) => { answer = resolve }))
    renderView()
    await waitFor(() => expect(drawn()).toContain('ev3001'))
    fireEvent.click(screen.getByTestId('node-ev3001'))
    fireEvent.click(screen.getByRole('button', { name: 'Show its neighbourhood' }))
    await waitFor(() => expect(screen.getByTestId('causal-part-notice')).toHaveTextContent('Loading more…'))
    expect(screen.getByTestId('causal-part-notice')).not.toHaveAttribute('role')
    expect(said()).toEqual([])
    await act(async () => answer(around3001))
    await waitFor(() => expect(said()).toEqual([expect.stringMatching(/^Showing 4 of the graph’s 5,000 events/)]))
  })

  it('offers it in the sheet on a phone, where the sheet covers the notice', async () => {
    const real = window.matchMedia
    window.matchMedia = ((query: string) => ({ matches: query.includes('max-width: 1023'), media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia
    try {
      renderView()
      await waitFor(() => expect(drawn()).toContain('ev3001'))
      fireEvent.click(screen.getByTestId('node-ev3001'))
      const button = screen.getByRole('button', { name: 'Show its neighbourhood' })
      expect(screen.getByTestId('causal-part-notice').parentElement).not.toContainElement(button)
      fireEvent.click(button)
      await waitFor(() => expect(drawn()).toContain('ev4200'))
    } finally {
      window.matchMedia = real
    }
  })

  // #181: the events of the neighbourhood kept the places and the zoom they
  // had among the overview's two hundred: a column of dots in one corner.
  it('draws a neighbourhood on a canvas of its own, and keeps the overview’s arrangement for the way back', async () => {
    const canvas = () => screen.getByTestId('causal-graph-component').dataset
    renderView()
    await waitFor(() => expect(drawn()).toContain('ev3001'))
    const overviewCanvas = canvas().canvas
    expect(canvas().keepsPositions).toBe('true')

    let answer: (part: CausalGraphPart) => void = () => {}
    vi.mocked(apiClient.causal.getNeighbourhood).mockReturnValue(new Promise((resolve) => { answer = resolve }))
    fireEvent.click(screen.getByTestId('node-ev3001'))
    fireEvent.click(screen.getByRole('button', { name: 'Show its neighbourhood' }))
    // The overview stays as it is while the neighbourhood loads.
    expect(canvas().canvas).toBe(overviewCanvas)
    await act(async () => answer(around3001))
    await waitFor(() => expect(drawn()).toContain('ev4200'))
    expect(canvas().canvas).not.toBe(overviewCanvas)
    expect(canvas().keepsPositions).toBe('false')

    fireEvent.click(screen.getByRole('button', { name: 'Show the overview' }))
    await waitFor(() => expect(drawn()).toEqual(['ev10', 'ev3000', 'ev3001']))
    expect(canvas().keepsPositions).toBe('true')
  })

  it('opens on the neighbourhood of an event a link names, though the first thousand do not hold it', async () => {
    renderView('/causal?event=ev3001')
    await waitFor(() => expect(drawn()).toContain('ev4100'))
    expect(useGlobalStore.getState().selectedEvents).toEqual(['ev3001'])
    expect(apiClient.causal.getOverview).not.toHaveBeenCalled()
  })

  it('opens on the neighbourhood of the event selected elsewhere', async () => {
    useGlobalStore.getState().setSelectedEvents(['ev3001'])
    renderView()
    await waitFor(() => expect(drawn()).toContain('ev4200'))
  })

  describe('with filters', () => {
    const search = (searchQuery: string) =>
      useGlobalStore.getState().setFilters({ ...useGlobalStore.getState().activeFilters, searchQuery })

    it('anchors the part on the server’s matches over the whole graph, not the overview', async () => {
      vi.mocked(apiClient.events.getPage).mockResolvedValue({ events: [event(4100)], total: 1 })
      search('Event 4100')
      renderView()
      // Not in the overview: filtering only what is drawn found nothing here.
      await waitFor(() => expect(drawn()).toEqual(['ev4100']))
      expect(apiClient.events.getPage).toHaveBeenCalledWith(
        expect.objectContaining({ q: 'Event 4100', offset: 0, limit: 50 }),
        expect.anything()
      )
      expect(apiClient.causal.getNeighbourhood).toHaveBeenCalledWith(
        expect.objectContaining({ eventIds: ['ev4100'] }),
        expect.anything()
      )
      expect(screen.getByTestId('causal-part-notice')).toHaveTextContent('The filters match one event across the graph')
      // The links of the part lead to events the filter hides: none of them is counted,
      // and none is given to the canvas, which drew each as a "Missing" node (or threw).
      expect(screen.getByText(/1 event · 0 links/)).toBeInTheDocument()
      expect(screen.getByTestId('drawn-links')).toHaveTextContent('0')
    })

    it('counts the matches drawn, those the neighbourhood holds besides the first page', async () => {
      // The first match's neighbourhood holds two more; the graph holds 120.
      vi.mocked(apiClient.events.getPage).mockResolvedValue({ events: [event(4100)], total: 120 })
      vi.mocked(apiClient.causal.getNeighbourhood).mockResolvedValue({
        events: [event(10), event(4100), event(4101), event(4102)],
        relationships: [link(10, 4100), link(4100, 4101), link(4101, 4102)],
        complete: true,
        linksOut: {},
        totals: { events: 5000, relationships: 6000 },
        focus: ['ev4100'],
        depth: 2,
      })
      search('Event 410')
      renderView()
      await waitFor(() => expect(drawn()).toEqual(['ev4100', 'ev4101', 'ev4102']))
      expect(screen.getByTestId('causal-part-notice')).toHaveTextContent(
        'The filters match 120 events across the graph: 3 of them are drawn, around the first 1, with the links between them.'
      )
      expect(screen.getByText(/3 events · 2 links/)).toBeInTheDocument()
      expect(screen.getByTestId('drawn-links')).toHaveTextContent('2')
    })

    it('does not describe the last filters’ matches while clearing them', async () => {
      vi.mocked(apiClient.events.getPage).mockResolvedValue({ events: [event(4100)], total: 1 })
      search('Event 4100')
      renderView()
      await waitFor(() => expect(screen.getByTestId('causal-part-notice')).toHaveTextContent('The filters match one event'))
      act(() => useGlobalStore.getState().clearFilters())
      expect(screen.getByTestId('causal-part-notice')).not.toHaveTextContent('The filters match')
      expect(screen.getByTestId('causal-part-notice')).toHaveTextContent('Updating the part drawn')
      await waitFor(() => expect(drawn()).toEqual(['ev10', 'ev3000', 'ev3001']))
      expect(screen.getByTestId('causal-part-notice')).toHaveTextContent('3 most-linked of its 5,000 events')
    })

    it('says nothing matches only when nothing in the graph does', async () => {
      vi.mocked(apiClient.events.getPage).mockResolvedValue({ events: [], total: 0 })
      search('Quokkafest')
      renderView()
      expect(await screen.findByTestId('empty-graph-filtered')).toBeInTheDocument()
      expect(apiClient.causal.getNeighbourhood).not.toHaveBeenCalled()
    })

    it('says it is searching while the server has not answered', async () => {
      vi.mocked(apiClient.events.getPage).mockReturnValue(new Promise(() => {}))
      search('Quokkafest')
      renderView()
      expect(await screen.findByTestId('causal-searching')).toBeInTheDocument()
      expect(screen.queryByTestId('empty-graph-filtered')).toBeNull()
    })
  })
})
