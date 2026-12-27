import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import userEvent from '@testing-library/user-event'
import { CausalGraphView } from '@/components/views/CausalGraphView'
import { useEvents, useCausalRelationships, useDeleteCausalLink, useUpdateCausalLink } from '@/hooks/useAPI'
import { apiClient } from '@/services/api'
import type { Event, CausalRelationship } from '@/types'
import { stubPhone } from '@/test/touchScreen'
import type { CausalGraphComponentProps } from '@/components/causal-graph'

const updateMutate = vi.fn().mockResolvedValue({})
const deleteMutate = vi.fn().mockResolvedValue(undefined)
vi.mock('@/hooks/useAPI', () => ({
  useEvents: vi.fn(),
  useCausalRelationships: vi.fn(),
  useDeleteCausalLink: vi.fn(),
  useUpdateCausalLink: vi.fn(),
  useDeleteEvent: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
  useRestoreEvent: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
  useCreateEvent: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
  useCreateCausalLink: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
  useUpdateEvent: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
}))
vi.mock('@/services/api')
vi.mock('@/components/causal-graph', () => ({
  CausalGraphComponent: ({ events, causalRelationships, onRelationshipContextMenu, onEdgeClick, onNodeClick }: CausalGraphComponentProps) => (
    <div>
      {causalRelationships?.map((r) => (
        <button key={r.id} data-testid={`ctx-${r.id}`} onClick={() => onRelationshipContextMenu?.(r, { x: 1, y: 1 })}>menu</button>
      ))}
      {causalRelationships?.map((r) => (
        <button key={`pick-${r.id}`} data-testid={`pick-${r.id}`} onClick={() => onEdgeClick?.(r)}>pick</button>
      ))}
      {events?.map((e) => (
        <button key={`node-${e.id}`} data-testid={`node-${e.id}`} onClick={() => onNodeClick?.(e)}>node</button>
      ))}
    </div>
  ),
}))

const events: Event[] = [
  { id: 'e1', description: 'One', actor: 'A', target: 'B', timestamp: '2023-01-01T00:00:00.000Z', created_at: '', updated_at: '' },
  { id: 'e2', description: 'Two', actor: 'A', target: 'B', timestamp: '2023-01-02T00:00:00.000Z', created_at: '', updated_at: '' },
] as Event[]
// Two links on one pair: the oldest (link_old) and the one the user picks (link_new).
const rels: CausalRelationship[] = [
  { id: 'link_old', cause_event_id: 'e1', effect_event_id: 'e2', weight: 0.5, confidence: 0.5, relationship_type: 'direct', evidence: 'OLD', created_at: '', updated_at: '' },
  { id: 'link_new', cause_event_id: 'e1', effect_event_id: 'e2', weight: 0.9, confidence: 0.9, relationship_type: 'direct', evidence: 'NEW', created_at: '', updated_at: '' },
] as CausalRelationship[]

function renderView() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={qc}><MemoryRouter><CausalGraphView /></MemoryRouter></QueryClientProvider>)
}

describe('Causal graph view acts on the link the user picked', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(useEvents).mockReturnValue({ data: events, isLoading: false, error: null } as never)
    vi.mocked(useCausalRelationships).mockReturnValue({ data: rels, isLoading: false, error: null } as never)
    vi.mocked(useUpdateCausalLink).mockReturnValue({ mutateAsync: updateMutate, isPending: false } as never)
    vi.mocked(useDeleteCausalLink).mockReturnValue({ mutateAsync: deleteMutate, isPending: false } as never)
    vi.mocked(apiClient.causal.updateLink).mockResolvedValue({ ...rels[1]!, evidence: 'NEW, revised' })
    vi.mocked(apiClient.causal.deleteLink).mockResolvedValue(undefined)
    vi.spyOn(window, 'confirm').mockReturnValue(true)
  })

  it('edits the picked link with one request, by its id, and sends no second one by the pair', async () => {
    renderView()
    fireEvent.click(screen.getByTestId('ctx-link_new'))
    fireEvent.click(screen.getByText('Edit'))
    fireEvent.change(await screen.findByLabelText(/^Evidence/), { target: { value: 'NEW, revised' } })
    fireEvent.click(screen.getByText('Save Changes'))
    await waitFor(() => expect(apiClient.causal.updateLink).toHaveBeenCalledTimes(1))
    expect(apiClient.causal.updateLink).toHaveBeenCalledWith('e1', 'e2', { evidence: 'NEW, revised' }, 'link_new')
    // The view only refreshes: its own mutation would PUT by the pair and hit the oldest link.
    await waitFor(() => expect(screen.queryByText('Save Changes')).not.toBeInTheDocument())
    expect(updateMutate).not.toHaveBeenCalled()
  })

  it('follows the link while its form is open: a change made elsewhere (#158)', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tree = () => <QueryClientProvider client={qc}><MemoryRouter><CausalGraphView /></MemoryRouter></QueryClientProvider>
    const links = (data: CausalRelationship[]) =>
      vi.mocked(useCausalRelationships).mockReturnValue({ data, isLoading: false, isSuccess: true, error: null } as never)
    links(rels)
    const { rerender } = render(tree())
    fireEvent.click(screen.getByTestId('ctx-link_new'))
    fireEvent.click(screen.getByText('Edit'))
    const evidence = await screen.findByLabelText(/^Evidence/)
    fireEvent.change(evidence, { target: { value: 'mine' } })

    links([rels[0]!, { ...rels[1]!, evidence: 'theirs', weight: 0.2 }])
    rerender(tree())
    const notice = await screen.findByTestId('changed-elsewhere-notice')
    expect(notice).toHaveTextContent('This link was changed elsewhere while the form was open. The form shows the new weight.')
    expect(notice).toHaveTextContent('You edited the evidence, which is now “theirs”. Saving replaces it with yours.')
    expect(evidence).toHaveValue('mine')
    expect(screen.getByLabelText(/^Weight/)).toHaveValue('0.2')
    fireEvent.click(screen.getByText('Save Changes'))
    await waitFor(() => expect(apiClient.causal.updateLink).toHaveBeenCalledWith('e1', 'e2', { evidence: 'mine' }, 'link_new'))
  })

  it('says when the link was deleted elsewhere, and cannot save it (#158)', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tree = () => <QueryClientProvider client={qc}><MemoryRouter><CausalGraphView /></MemoryRouter></QueryClientProvider>
    const links = (data: CausalRelationship[]) =>
      vi.mocked(useCausalRelationships).mockReturnValue({ data, isLoading: false, isSuccess: true, error: null } as never)
    links(rels)
    const { rerender } = render(tree())
    fireEvent.click(screen.getByTestId('ctx-link_new'))
    fireEvent.click(screen.getByText('Edit'))
    fireEvent.change(await screen.findByLabelText(/^Evidence/), { target: { value: 'mine' } })
    links([rels[0]!])
    rerender(tree())
    expect(await screen.findByTestId('changed-elsewhere-notice')).toHaveTextContent('This link was deleted elsewhere')
    expect(screen.getByText('Save Changes')).toBeDisabled()
    expect(screen.queryByText('Delete link')).not.toBeInTheDocument()
    expect(screen.getByLabelText(/^Evidence/)).toHaveValue('mine')
  })

  it('deletes the picked link with one request, by its id, and sends no second one by the pair', async () => {
    renderView()
    fireEvent.click(screen.getByTestId('ctx-link_new'))
    fireEvent.click(screen.getByText('Edit'))
    fireEvent.click(await screen.findByText('Delete link'))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Delete link' })).getByRole('button', { name: 'Delete link' }))
    await waitFor(() => expect(apiClient.causal.deleteLink).toHaveBeenCalledTimes(1))
    expect(apiClient.causal.deleteLink).toHaveBeenCalledWith('e1', 'e2', 'link_new')
    await waitFor(() => expect(screen.queryByText('Delete link')).not.toBeInTheDocument())
    expect(deleteMutate).not.toHaveBeenCalled()
  })

  it('deletes from the context menu by the link id', async () => {
    renderView()
    fireEvent.click(screen.getByTestId('ctx-link_new'))
    fireEvent.click(screen.getByText('Delete'))
    const buttons = await screen.findAllByRole('button', { name: 'Delete' })
    fireEvent.click(buttons[buttons.length - 1]!)
    await waitFor(() => expect(deleteMutate).toHaveBeenCalledTimes(1))
    expect(deleteMutate).toHaveBeenCalledWith({ causeEventId: 'e1', effectEventId: 'e2', linkId: 'link_new' })
    expect(apiClient.causal.deleteLink).not.toHaveBeenCalled()
  })

  it("names both of the link's events in the edit form, from the view's own events", async () => {
    // The view's events come from its query, not the global store (empty
    // here); the form used to read "Unknown Event → Unknown Event".
    events[1] = { ...events[1]!, actor: 'C', target: 'D' }
    try {
      renderView()
      fireEvent.click(screen.getByTestId('ctx-link_new'))
      fireEvent.click(screen.getByText('Edit'))
      await screen.findByText('Save Changes')
      expect(screen.queryByText('Unknown Event')).not.toBeInTheDocument()
      expect(screen.getByText(/ · A → B$/)).toBeInTheDocument()
      expect(screen.getByText(/ · C → D$/)).toBeInTheDocument()
    } finally {
      events[1] = { ...events[1]!, actor: 'A', target: 'B' }
    }
  })

  // The graph's links take no focus; their actions are reachable without
  // the pointer from the inspector and the selected-link bar (#102).
  it("lists the selected event's links in the inspector, each with Edit and Delete by its id", async () => {
    renderView()
    fireEvent.click(screen.getByTestId('node-e2'))
    const inspector = screen.getByTestId('causal-inspector')
    const edits = within(inspector).getAllByRole('button', { name: /^Edit the link from “One”/ })
    expect(edits).toHaveLength(2)
    fireEvent.click(edits[1]!)
    fireEvent.change(await screen.findByLabelText(/^Evidence/), { target: { value: 'NEW, revised' } })
    fireEvent.click(screen.getByText('Save Changes'))
    await waitFor(() => expect(apiClient.causal.updateLink).toHaveBeenCalledWith('e1', 'e2', expect.anything(), 'link_new'))

    fireEvent.click(within(screen.getByTestId('causal-inspector')).getAllByRole('button', { name: /^Delete the link from “One”/ })[1]!)
    const confirm = await screen.findByRole('dialog', { name: 'Delete link' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(deleteMutate).toHaveBeenCalledWith({ causeEventId: 'e1', effectEventId: 'e2', linkId: 'link_new' }))
  })

  it('edits and deletes the selected link from the selected-link bar', async () => {
    renderView()
    fireEvent.click(screen.getByTestId('pick-link_new'))
    // Both events by name: a finger has no hover to read them from (#182).
    expect(screen.getByText('Selected link:').parentElement).toHaveTextContent('Selected link: One → Two · direct · weight 0.90')
    fireEvent.click(screen.getByRole('button', { name: 'Edit the selected link' }))
    expect(await screen.findByText('Save Changes')).toBeInTheDocument()
    expect(screen.getByDisplayValue('NEW')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Cancel'))

    fireEvent.click(screen.getByRole('button', { name: 'Delete the selected link' }))
    const confirm = await screen.findByRole('dialog', { name: 'Delete link' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(deleteMutate).toHaveBeenCalledWith({ causeEventId: 'e1', effectEventId: 'e2', linkId: 'link_new' }))
  })

  // On a phone the bar above the canvas was off the screen or under the header.
  it('shows the selected link in the inspector’s place on a phone, and closes it from there', async () => {
    stubPhone()
    try {
      renderView()
      fireEvent.click(screen.getByTestId('pick-link_new'))
      const panel = screen.getByRole('region', { name: 'Selected link' })
      expect(panel).toHaveAttribute('data-inspector-sheet')
      expect(screen.getAllByText('Selected link:')).toHaveLength(1)
      expect(panel).toHaveTextContent('Selected link: One → Two · direct · weight 0.90')
      expect(within(panel).getByRole('button', { name: 'Edit the selected link' })).toBeInTheDocument()
      expect(within(panel).getByRole('button', { name: 'Delete the selected link' })).toBeInTheDocument()
      fireEvent.click(within(panel).getByRole('button', { name: /^Close the selected link/ }))
      expect(screen.queryByRole('region', { name: 'Selected link' })).not.toBeInTheDocument()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('the selected-link bar reads the link as it is now, so a second edit starts from the first (review)', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tree = () => <QueryClientProvider client={qc}><MemoryRouter><CausalGraphView /></MemoryRouter></QueryClientProvider>
    const { rerender } = render(tree())
    fireEvent.click(screen.getByTestId('pick-link_new'))
    expect(screen.getByText('0.90')).toBeInTheDocument()

    // The first edit saved weight 0.4; the query now holds it.
    vi.mocked(useCausalRelationships).mockReturnValue({ data: [rels[0]!, { ...rels[1]!, weight: 0.4 }], isLoading: false, error: null } as never)
    rerender(tree())
    expect(screen.getByText('0.40')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit the selected link' }))
    await screen.findByText('Save Changes')
    expect(screen.getByLabelText(/Weight/)).toHaveValue('0.4')
    fireEvent.click(screen.getByText('Cancel'))

    // Deleted elsewhere: the bar goes.
    vi.mocked(useCausalRelationships).mockReturnValue({ data: [rels[0]!], isLoading: false, error: null } as never)
    rerender(tree())
    expect(screen.queryByRole('button', { name: 'Edit the selected link' })).not.toBeInTheDocument()
  })

  it("the inspector's link list says what the hover readout says: confidence, evidence, cross-graph", () => {
    vi.mocked(useCausalRelationships).mockReturnValue({
      data: [rels[0]!, { ...rels[1]!, effectGraphId: 'graph-elsewhere-123' }],
      isLoading: false,
      error: null,
    } as never)
    renderView()
    fireEvent.click(screen.getByTestId('node-e1'))
    const inspector = screen.getByTestId('causal-inspector')
    expect(within(inspector).getAllByText('0.90').length).toBeGreaterThan(1)
    expect(within(inspector).getByText('OLD')).toBeInTheDocument()
    expect(within(inspector).getByText('Cross-graph (graph-el)')).toBeInTheDocument()
  })

  it('moves focus to the link now in its place when one is deleted from the inspector (review)', async () => {
    const user = userEvent.setup()
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tree = () => <QueryClientProvider client={qc}><MemoryRouter><CausalGraphView /></MemoryRouter></QueryClientProvider>
    const { rerender } = render(tree())
    await user.click(screen.getByTestId('node-e1'))
    const inspector = screen.getByTestId('causal-inspector')
    await user.click(within(inspector).getAllByRole('button', { name: /^Delete the link to/ })[0]!)
    await user.click(within(screen.getByRole('dialog', { name: 'Delete link' })).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(deleteMutate).toHaveBeenCalledWith({ causeEventId: 'e1', effectEventId: 'e2', linkId: 'link_old' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Delete link' })).not.toBeInTheDocument())

    // The refetch drops it.
    vi.mocked(useCausalRelationships).mockReturnValue({ data: [rels[1]!], isLoading: false, error: null } as never)
    rerender(tree())
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: /^Edit the link to/ }))
    )

    // And the last one: to the heading.
    await user.click(screen.getByRole('button', { name: /^Delete the link to/ }))
    await user.click(within(screen.getByRole('dialog', { name: 'Delete link' })).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Delete link' })).not.toBeInTheDocument())
    vi.mocked(useCausalRelationships).mockReturnValue({ data: [], isLoading: false, error: null } as never)
    rerender(tree())
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Selected event' })))
  })

  it('forgets a delete that was cancelled, so focus does not move on its own later (review)', async () => {
    const user = userEvent.setup()
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tree = () => <QueryClientProvider client={qc}><MemoryRouter><CausalGraphView /></MemoryRouter></QueryClientProvider>
    const { rerender } = render(tree())
    await user.click(screen.getByTestId('node-e1'))
    const inspector = screen.getByTestId('causal-inspector')
    await user.click(within(inspector).getAllByRole('button', { name: /^Delete the link to/ })[0]!)
    await user.click(within(screen.getByRole('dialog', { name: 'Delete link' })).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Delete link' })).not.toBeInTheDocument())
    expect(deleteMutate).not.toHaveBeenCalled()

    // Focus leaves the list; later the link goes some other way.
    act(() => (document.activeElement as HTMLElement | null)?.blur())
    vi.mocked(useCausalRelationships).mockReturnValue({ data: [rels[1]!], isLoading: false, error: null } as never)
    rerender(tree())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(document.activeElement).toBe(document.body)
  })
})
