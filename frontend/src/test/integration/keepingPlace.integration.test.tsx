import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Link, MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { currentAnnouncements, resetAnnouncements } from '@/components/a11y/announcer'
import { MainLayout } from '@/components/layout/MainLayout'
import { graphKeys } from '@/hooks/graphKeys'
import { useSwitchGraph } from '@/hooks/useGraphs'
import { apiClient } from '@/services/api'
import { setTabGraphId } from '@/services/activeGraph'
import { useGlobalStore } from '@/stores/globalStore'
import { answerGraphReads, answerShellReads, testGraph } from '@/test/apiStubs'

// #170, #183: focus never falls to the page body when a view or a graph is
// opened, what was opened is said once, and the title names both.
const size = (eventCount: number) => ({ eventCount, arcCount: 0, relationshipCount: 0, pressureCount: 0 })
const engine = testGraph({ id: 'g1', name: 'The Engine Age', metadata: size(19) })
const vael = testGraph({ id: 'g2', name: 'Vael', metadata: size(9) })
const said = () => currentAnnouncements().map((line) => line.text)

function View() {
  const { mutate } = useSwitchGraph()
  return (
    <>
      <button onClick={() => mutate('g2')}>Open Vael from the view</button>
      <Link to="/causal-graph">See it as a graph</Link>
    </>
  )
}

function renderShell(path = '/timeline', queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })) {
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <MainLayout>
          <View />
        </MainLayout>
      </MemoryRouter>
    </QueryClientProvider>
  )
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 350)))

describe('keeping one’s place', () => {
  beforeEach(() => {
    answerShellReads()
    answerGraphReads({ active: engine, graphs: [engine, vael] })
    vi.spyOn(apiClient.graphs, 'switch').mockImplementation(async () => {
      vi.mocked(apiClient.graphs.getActive).mockResolvedValue(vael)
    })
    localStorage.clear()
    setTabGraphId('g1')
    resetAnnouncements()
    useGlobalStore.setState((state) => ({ uiState: { ...state.uiState, filterPanelOpen: false } }))
  })

  it('returns to the graph button after a graph is chosen, and says which is open, once', async () => {
    const user = userEvent.setup()
    renderShell()
    const trigger = await screen.findByRole('button', { name: /The Engine Age/ })
    trigger.focus()
    await user.keyboard('{Enter}')
    const row = await screen.findByRole('button', { name: /Vael.*9 events/ })
    row.focus()
    await user.keyboard('{Enter}')
    expect(trigger).toHaveFocus()
    await waitFor(() => expect(said()).toEqual(['Now showing Vael, 9 events']))
    await settle()
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveTextContent('Vael')
    expect(said()).toHaveLength(1)
  })

  it('says it too when the graph’s own refresh cancels the read it waits for', async () => {
    const user = userEvent.setup()
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    const getById = vi.mocked(apiClient.graphs.getById)
    const answer = getById.getMockImplementation()!
    let cancelled = false
    getById.mockImplementation(async (id) => {
      if (id === 'g2' && !cancelled) {
        cancelled = true
        setTimeout(() => void queryClient.cancelQueries({ queryKey: graphKeys.detail('g2') }), 0)
        return new Promise(() => {})
      }
      return answer(id)
    })
    renderShell('/timeline', queryClient)
    await user.click(await screen.findByRole('button', { name: 'Open Vael from the view' }))
    await waitFor(() => expect(said()).toEqual(['Now showing Vael, 9 events']))
    expect(cancelled).toBe(true)
  })

  it('leaves the count out with a filter on, which the view then says of the new graph', async () => {
    const user = userEvent.setup()
    const { activeFilters } = useGlobalStore.getState()
    useGlobalStore.setState({ activeFilters: { ...activeFilters, searchQuery: 'clerks' } })
    try {
      renderShell()
      await user.click(await screen.findByRole('button', { name: 'Open Vael from the view' }))
      await waitFor(() => expect(said()).toEqual(['Now showing Vael']))
    } finally {
      useGlobalStore.setState({ activeFilters })
    }
  })

  it('moves to the main region, named after the view, when what had the focus went with the old graph', async () => {
    const user = userEvent.setup()
    renderShell()
    await user.click(await screen.findByRole('button', { name: 'Open Vael from the view' }))
    await waitFor(() => expect(screen.getByRole('main', { name: 'Timeline' })).toHaveFocus())
    expect(said()).toEqual(['Now showing Vael, 9 events'])
  })

  it('moves to the main region of a view opened from a link in the view, and names view and graph in the title', async () => {
    const user = userEvent.setup()
    renderShell()
    await waitFor(() => expect(document.title).toBe('Timeline · The Engine Age · althistory'))
    await user.click(screen.getByRole('link', { name: 'See it as a graph' }))
    await waitFor(() => expect(screen.getByRole('main', { name: 'Causal Graph' })).toHaveFocus())
    expect(document.title).toBe('Causal Graph · The Engine Age · althistory')
  })

  it('says the view a shortcut opened when the focus stays where it was', async () => {
    const user = userEvent.setup()
    renderShell()
    const help = await screen.findByRole('button', { name: /help/i })
    help.focus()
    await user.keyboard('{Shift>}[Digit3]{/Shift}')
    await waitFor(() => expect(said()).toEqual(['Actor Perspective']))
    expect(help).toHaveFocus()
  })

  it('takes no focus while the app opens, and says nothing', async () => {
    renderShell('/nowhere')
    await waitFor(() => expect(document.title).toBe('Page not found · althistory'))
    await settle()
    expect(document.body).toHaveFocus()
    expect(said()).toEqual([])
  })

  it('opens the filters on their search box, next to their button in the tab order, and gives the focus back', async () => {
    const user = userEvent.setup()
    renderShell()
    const toggle = await screen.findByRole('button', { name: 'Show Filters' })
    toggle.focus()
    await user.keyboard('{Enter}')
    const panel = await screen.findByRole('complementary', { name: 'Filter panel' })
    expect(within(panel).getByRole('combobox', { name: 'Search' })).toHaveFocus()
    // Before the sidebar and the view.
    const main = screen.getByRole('main')
    expect(panel.compareDocumentPosition(main) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const sidebar = screen.getByRole('complementary', { name: 'Sidebar navigation' })
    expect(panel.compareDocumentPosition(sidebar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const close = within(panel).getByRole('button', { name: 'Close filter panel' })
    close.focus()
    await user.keyboard('{Enter}')
    expect(screen.queryByRole('complementary', { name: 'Filter panel' })).not.toBeInTheDocument()
    expect(toggle).toHaveFocus()
  })
})
