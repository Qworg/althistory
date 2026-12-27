import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import cytoscape, { type Core, type CytoscapeOptions } from 'cytoscape'
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { currentAnnouncements, resetAnnouncements } from '@/components/a11y/announcer'
import { apiClient } from '@/services/api'
import { useGlobalStore } from '@/stores/globalStore'
import { setupCytoscapeTestEnvironment } from '@/test/helpers/cytoscapeTestHelpers'
import type { CausalPath, Event } from '@/types'
import { CausalGraphComponent } from './CausalGraphComponent'

vi.mock('cytoscape')
vi.mock('./CausalPathHighlighter', () => ({ default: () => null }))
vi.mock('./CausalSuggestionOverlay', () => ({ default: () => null }))

const event = (id: string, description: string, year: number): Event => ({
  id,
  description,
  actor: 'A',
  target: 'B',
  timestamp: `${year}-01-01T00:00:00.000Z`,
  created_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z',
})
const events = [event('a', 'The mill burns', 1801), event('b', 'The clerks strike', 1802), event('c', 'The engine is lost', 1803)]
const link = { weight: 0.8, evidence: 'e', confidence: 0.9, relationship_type: 'direct' as const }
const path = (ids: string[], strength: number): CausalPath => ({
  events: ids,
  relationships: ids.slice(1).map(() => ({ ...link, weight: strength })),
  total_strength: strength,
  relationship_weights: ids.slice(1).map(() => strength),
  depth: ids.length - 1,
})

const said = () => currentAnnouncements().map((line) => line.text)

function renderGraph() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CausalGraphComponent events={events} causalRelationships={[]} />
    </QueryClientProvider>
  )
}

// #170: the panel came before its button in the page, took no focus and said
// no step, and a step button that turned disabled dropped the focus.
describe('the causal graph’s tools by keyboard', () => {
  beforeEach(() => {
    const mockCy = setupCytoscapeTestEnvironment()
    ;(vi.mocked(cytoscape) as unknown as Mock<(options?: CytoscapeOptions) => Core>).mockReturnValue(mockCy as unknown as Core)
    vi.spyOn(apiClient.causal, 'findChain').mockResolvedValue([path(['a', 'b'], 0.9), path(['a', 'c'], 0.5)])
    useGlobalStore.setState({ selectedEvents: ['a'] })
    resetAnnouncements()
  })

  const open = async () => {
    const user = userEvent.setup()
    renderGraph()
    const explore = screen.getByRole('button', { name: 'Explore Paths' })
    explore.focus()
    await user.keyboard('{Enter}')
    const heading = await screen.findByRole('heading', { name: 'Chain Navigation' })
    await waitFor(() => expect(heading).toHaveFocus())
    return { user, explore, heading }
  }

  it('moves into the panel, which follows its button, and says the path and the step', async () => {
    const { explore, heading } = await open()
    expect(explore.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await waitFor(() => expect(said()).toEqual(['Path 1 of 2, step 1 of 2: The mill burns']))
  })

  it('keeps the focus on Next step at the end of the path, and says where it is', async () => {
    const { user } = await open()
    await waitFor(() => expect(said()).toHaveLength(1))
    const next = screen.getByRole('button', { name: 'Next step' })
    next.focus()
    await user.keyboard('{Enter}')
    expect(next).toHaveAttribute('aria-disabled', 'true')
    expect(next).toHaveFocus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(said().slice(-1)).toEqual(['Path 1 of 2, step 2 of 2: The clerks strike']))
    expect(said()).toHaveLength(2)
  })

  it('returns the focus to the button when the panel is closed, by its button or Escape', async () => {
    const { user, explore } = await open()
    screen.getByRole('button', { name: 'Stop navigation' }).focus()
    await user.keyboard('{Enter}')
    expect(screen.queryByRole('heading', { name: 'Chain Navigation' })).not.toBeInTheDocument()
    expect(explore).toHaveFocus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Chain Navigation' })).toHaveFocus())
    await user.keyboard('{Escape}')
    expect(explore).toHaveFocus()
  })

  it('is a sheet above the tab bar on a phone, where the event’s own sheet covered it (#182)', async () => {
    const { heading } = await open()
    const panel = heading.closest('[role="group"][aria-label="Causal paths"]')
    expect(panel).toHaveClass('sheet:fixed', 'sheet:inset-x-0', 'sheet:max-h-[42dvh]')
    // It scrolls, so the keyboard can reach it (axe: scrollable-region-focusable).
    expect(panel).toHaveAttribute('tabindex', '0')
  })

  it('lands on the answer when no path leads on', async () => {
    vi.mocked(apiClient.causal.findChain).mockResolvedValue([])
    const user = userEvent.setup()
    renderGraph()
    screen.getByRole('button', { name: 'Explore Paths' }).focus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(document.activeElement).toHaveTextContent(/^No causal paths lead on/))
  })

  // #182: the instruction was printed over the hint and the next button.
  it('has no "Select an event" hint while a link is drawn, and says tap on a touch screen', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)', media: query, addEventListener() {}, removeEventListener() {} }))
    try {
      useGlobalStore.setState({ selectedEvents: [] })
      renderGraph()
      expect(screen.getByText('Select an event to use these')).toBeInTheDocument()
      act(() => void fireEvent.click(screen.getByRole('button', { name: 'Draw Link' })))
      expect(screen.queryByText('Select an event to use these')).not.toBeInTheDocument()
      const box = screen.getByText('Tap the cause, then the effect').closest('[role="status"]')
      expect(box).toHaveTextContent('Tap the cause, then the effect · Cancel Link stops')
      // In one column with the buttons on a narrow canvas, not over them.
      expect(box?.parentElement).toContainElement(screen.getByRole('group', { name: 'Graph tools' }))
      expect(box?.parentElement).toHaveClass('flex', 'flex-col-reverse')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
