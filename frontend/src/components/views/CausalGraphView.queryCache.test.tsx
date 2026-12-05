/**
 * The causal view keeps no copy of the graph's events and links (#95): it
 * draws what its queries read. A write made through the app's own paths must
 * show in it without a reload, through the query cache alone.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { CausalGraphView } from './CausalGraphView'
import { useCreateCausalLink, useCreateEvent } from '@/hooks/useAPI'
import { apiClient } from '@/services/api'
import type { CausalRelationship, Event } from '@/types'
import type { CausalGraphComponentProps } from '@/components/causal-graph'

vi.mock('@/services/api')

// The canvas, reduced to what it is given and the link it saves: as the real
// one does, it saves through useCreateCausalLink, and the view is told nothing.
function CanvasStandIn({ events, causalRelationships }: CausalGraphComponentProps) {
  const { mutateAsync: createLink } = useCreateCausalLink()
  return (
    <div>
      <span data-testid="drawn-events">{events.map((e) => e.id).join(',')}</span>
      <span data-testid="drawn-links">{causalRelationships.map((r) => r.id).join(',')}</span>
      <button
        onClick={() =>
          createLink({
            causeId: events[0]!.id,
            effectId: events[1]!.id,
            relationship: { weight: 0.5, confidence: 0.5, evidence: 'Drawn on the canvas', relationship_type: 'direct' }
          })
        }
      >
        Save drawn link
      </button>
    </div>
  )
}
vi.mock('@/components/causal-graph', () => ({ CausalGraphComponent: CanvasStandIn }))

const event = (id: string, day: number): Event => ({
  id,
  description: `Event ${id}`,
  actor: 'A',
  target: 'B',
  timestamp: `2023-01-0${day}T00:00:00.000Z`,
  created_at: '',
  updated_at: ''
})
const e1 = event('e1', 1)
const e2 = event('e2', 2)
const e3 = event('e3', 3)
const drawn: CausalRelationship = {
  id: 'drawn-link',
  cause_event_id: 'e1',
  effect_event_id: 'e2',
  weight: 0.5,
  confidence: 0.5,
  evidence: 'Drawn on the canvas',
  relationship_type: 'direct',
  created_at: '',
  updated_at: ''
}

/** Another part of the app that adds an event (the event form, an undo). */
function AddEvent() {
  const create = useCreateEvent()
  return (
    <button onClick={() => create.mutate({ description: 'Event e3', actor: 'A', target: 'B', timestamp: e3.timestamp })}>
      Add event
    </button>
  )
}

function renderView() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <CausalGraphView />
        <AddEvent />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

describe('Causal graph view shows writes through its queries alone (#95)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(apiClient.events.getAll).mockResolvedValue([e1, e2])
    vi.mocked(apiClient.causal.getRelationships).mockResolvedValue([])
  })

  it('draws a link saved on the canvas, without a reload', async () => {
    renderView()
    await waitFor(() => expect(screen.getByTestId('drawn-events')).toHaveTextContent('e1,e2'))
    expect(screen.getByTestId('drawn-links')).toHaveTextContent('')

    // The server holds the link once it is saved
    vi.mocked(apiClient.causal.createLink).mockImplementation(async () => {
      vi.mocked(apiClient.causal.getRelationships).mockResolvedValue([drawn])
      return drawn
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save drawn link' }))

    await waitFor(() => expect(screen.getByTestId('drawn-links')).toHaveTextContent('drawn-link'))
  })

  it('draws an event added elsewhere in the app, without a reload', async () => {
    renderView()
    await waitFor(() => expect(screen.getByTestId('drawn-events')).toHaveTextContent('e1,e2'))

    vi.mocked(apiClient.events.create).mockImplementation(async () => {
      vi.mocked(apiClient.events.getAll).mockResolvedValue([e1, e2, e3])
      return e3
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add event' }))

    await waitFor(() => expect(screen.getByTestId('drawn-events')).toHaveTextContent('e1,e2,e3'))
  })
})
