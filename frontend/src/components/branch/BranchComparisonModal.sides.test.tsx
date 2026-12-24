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

  it('says nothing is the same, and offers no merge, when a side could not be read; and tries again', async () => {
    getEvery.mockImplementation(async (scope) => {
      if (scope?.graphId === 'branch') throw new Error('Network Error')
      return []
    })
    open()
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load “What If”, so there is nothing to compare yet.')
    expect(screen.queryByText(/same events/)).not.toBeInTheDocument()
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
    expect(screen.queryByText(/same events/)).not.toBeInTheDocument()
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
    fireEvent.click(await screen.findByRole('button', { name: 'Swap sides' }))
    await waitFor(() => expect(picked('Baseline')).toBe('main'))
    expect(picked('Branch')).toBe('branch')
    expect(screen.queryByRole('button', { name: 'Swap sides' })).not.toBeInTheDocument()
  })
})
