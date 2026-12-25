/**
 * What the comparison opens on, and what it says when it cannot read a side
 * (#154, #155).
 */
import { screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { BranchComparisonModal } from './BranchComparisonModal'
import { renderWithProviders } from '@/test/utils'
import { apiClient } from '@/services/api'
import { setTabGraphId } from '@/services/activeGraph'
import type { Event } from '@/types'

vi.mock('@/components/causal-graph/CausalGraphComponent', () => ({ CausalGraphComponent: () => null }))
vi.mock('@/services/api', () => ({
  apiClient: {
    events: { getEvery: vi.fn() },
    arcs: { getAll: vi.fn().mockResolvedValue([]) },
    causal: { getRelationships: vi.fn().mockResolvedValue([]) },
    graphs: { getAll: vi.fn(), mergeDetailed: vi.fn() },
  },
}))

const getEvery = vi.mocked(apiClient.events.getEvery)
const event = (i: number): Event => ({
  id: `e${i}`,
  description: `Event ${i}`,
  actor: 'a',
  target: 't',
  timestamp: new Date(Date.UTC(1900, 0, 1 + i)).toISOString(),
  created_at: '',
  updated_at: '',
})
const shared = Array.from({ length: 60 }, (_, i) => event(i))

const graph = (id: string, name: string, rest: object = {}) => ({
  id,
  name,
  status: 'active',
  version: 1,
  updatedAt: '2026-01-01T00:00:00Z',
  metadata: { eventCount: 60 },
  ...rest,
})

const picked = (name: string) => (screen.getByRole('combobox', { name }) as HTMLSelectElement).value
const open = (props: object = {}) => renderWithProviders(<BranchComparisonModal isOpen onClose={vi.fn()} {...props} />)

describe('BranchComparisonModal: sides and failures', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(apiClient.graphs.getAll).mockResolvedValue({
      graphs: [
        graph('stranger', 'Stranger'),
        graph('main', 'Main'),
        graph('branch', 'What If', { parentGraphId: 'main' }),
        graph('gone', 'Gone', { status: 'deleted' }),
      ],
      total: 4,
    } as never)
    getEvery.mockImplementation(async (scope) => (scope?.graphId === 'branch' ? [...shared, event(60)] : shared))
    setTabGraphId('branch')
  })

  it('opens on the open branch against its parent, read whole', async () => {
    open()
    // The sixtieth event is past the first page of fifty.
    await screen.findAllByText(/1 event added|events? added/)
    expect(picked('Baseline')).toBe('main')
    expect(picked('Branch')).toBe('branch')
    expect(screen.getByText('60', { selector: 'span' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Merge into baseline…' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Gone' })).not.toBeInTheDocument()
  })

  it('opens the original on its branch, and a graph with none on nothing', async () => {
    setTabGraphId('main')
    const { unmount } = open()
    await waitFor(() => expect(picked('Branch')).toBe('branch'))
    expect(picked('Baseline')).toBe('main')
    unmount()

    setTabGraphId('stranger')
    open()
    await screen.findByText('Choose the graph to compare with “Stranger”.')
    expect(picked('Branch')).toBe('')
    expect(screen.queryByRole('button', { name: /^Merge/ })).not.toBeInTheDocument()
  })

  it('says that an open branch’s original was deleted, and offers no comparison or merge with it (#167)', async () => {
    const deletedParent = { id: 'gone', name: 'Gone', restorable: true }
    vi.mocked(apiClient.graphs.getAll).mockResolvedValue({
      graphs: [graph('stranger', 'Stranger'), graph('branch', 'What If', { parentGraphId: 'gone', deletedParent })],
      total: 2,
    } as never)
    open()
    expect(await screen.findByRole('note')).toHaveTextContent(
      'Branch of “Gone”, which was deleted. Restore it from Deleted in the Graph Manager to compare or merge the two.'
    )
    expect(picked('Branch')).toBe('branch')
    expect(picked('Baseline')).toBe('')
    expect(screen.queryByRole('option', { name: 'Gone' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Merge/ })).not.toBeInTheDocument()
  })

  it('says nothing is the same, and offers no merge, when a side could not be read; and tries again', async () => {
    getEvery.mockImplementation(async (scope) => {
      if (scope?.graphId === 'branch') throw new Error('Network Error')
      return []
    })
    open()
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load “What If”, so there is nothing to compare yet.')
    expect(screen.queryByText(/the same/)).not.toBeInTheDocument()
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Merge/ })).not.toBeInTheDocument()

    getEvery.mockImplementation(async (scope) => (scope?.graphId === 'branch' ? [...shared, event(60)] : shared))
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('button', { name: 'Merge into baseline…' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows no figures while either side is still being read', async () => {
    getEvery.mockReturnValue(new Promise(() => {}))
    open()
    expect(await screen.findByText('Loading both histories…')).toBeInTheDocument()
    expect(screen.queryByText(/the same/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Merge/ })).not.toBeInTheDocument()
  })

  it('says what merging an unrelated graph would do, and names the button for it', async () => {
    open({ initialBaselineGraphId: 'main', initialCounterfactualGraphId: 'stranger' })
    expect(await screen.findByRole('note')).toHaveTextContent(
      '“Stranger” is not a branch of “Main”. Merging would pour all of “Stranger” into “Main”.'
    )
    expect(screen.getByRole('button', { name: 'Merge unrelated graph…' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Merge into baseline…' })).not.toBeInTheDocument()
  })

  it('says when the sides are the wrong way round, and swaps them', async () => {
    open({ initialBaselineGraphId: 'branch', initialCounterfactualGraphId: 'main' })
    const swap = await screen.findByRole('button', { name: 'Swap sides' })
    swap.focus()
    fireEvent.click(swap)
    await waitFor(() => expect(picked('Baseline')).toBe('main'))
    expect(picked('Branch')).toBe('branch')
    expect(screen.queryByRole('button', { name: 'Swap sides' })).not.toBeInTheDocument()
    // The button is gone: the focus is on the side it changed, not lost.
    expect(screen.getByRole('combobox', { name: 'Baseline' })).toHaveFocus()
  })

  it('does not call two graphs the same when details, arcs or links differ', async () => {
    const arc = { id: 'arc', name: 'The long peace', description: '', start_time: '1900-01-01', end_time: '1950-01-01', level: 0, parent_arc_id: null, created_at: '', updated_at: '' }
    const link = { id: 'l', cause_event_id: 'e0', effect_event_id: 'e1', weight: 0.5, confidence: 0.5, evidence: 'x', relationship_type: 'direct' as const, created_at: '', updated_at: '' }
    getEvery.mockImplementation(async (scope) =>
      scope?.graphId === 'branch' ? shared.map((each, i) => (i === 3 ? { ...each, metadata: { arcId: 'arc' } } : each)) : shared
    )
    vi.mocked(apiClient.arcs.getAll).mockImplementation(async (_filters, scope) =>
      scope?.graphId === 'branch' ? [{ ...arc, name: 'The short peace' }] : [arc]
    )
    vi.mocked(apiClient.causal.getRelationships).mockImplementation(async (scope) => (scope?.graphId === 'branch' ? [] : [link]))
    try {
      open()
      expect(await screen.findByText('The same things happen, but 1 event, 1 arc and 1 causal link differ')).toBeInTheDocument()
      expect(screen.queryByText(/are the same/)).not.toBeInTheDocument()

      fireEvent.click(screen.getByRole('tab', { name: 'Differences' }))
      expect(screen.getByText('Arc: none → The short peace')).toBeInTheDocument()
      expect(screen.getByText('Name: The long peace → The short peace')).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'Arcs and causal links (2)' })).toBeInTheDocument()
      expect(screen.getByText('Event 0 → Event 1')).toBeInTheDocument()
    } finally {
      vi.mocked(apiClient.arcs.getAll).mockResolvedValue([])
      vi.mocked(apiClient.causal.getRelationships).mockResolvedValue([])
    }
  })

  it('says in words what differs in the details, without what the app records for itself', async () => {
    const own = { graphId: 'main', batchImport: true, importJobId: 'job-1' }
    const long = 'x'.repeat(80)
    const inMain = shared.map((each) => ({ ...each, metadata: own }))
    getEvery.mockImplementation(async (scope) =>
      scope?.graphId === 'branch'
        ? shared.map((each, i) =>
            i === 3
              ? { ...each, metadata: { source: { document: 'doc_123', span: [1, 5] }, tags: ['a', 'b'], checked: true, note: long } }
              : each
          )
        : inMain
    )
    open()
    // The other events differ only in what the app recorded.
    expect(await screen.findByText('The same things happen, but 1 event differs')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Summary' }))
    const details = screen.getByText(/^Source: /)
    expect(details).toHaveTextContent(
      `Source: none → document: doc_123; span: 1, 5 · Tags: none → a, b · Checked: none → yes · Note: none → ${long}`
    )
    expect(details.closest('.break-words')).not.toBeNull()
  })

  it('calls them the same when nothing at all differs', async () => {
    getEvery.mockResolvedValue(shared)
    open()
    expect(await screen.findByText('The two graphs are the same')).toBeInTheDocument()
  })
})
