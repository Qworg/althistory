/**
 * The graph changes elsewhere while a dialog is open (#156): the dialog says
 * so and keeps the graph it was opened on; the tab follows once it closes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ModalBase } from './ModalBase'
import { useBoundGraphId } from './useBoundGraphId'
import { graphKeys, useActiveGraphReconciler } from '@/hooks/useGraphs'
import { getTabGraphId, setTabGraphId } from '@/services/activeGraph'
import { apiClient } from '@/services/api'
import { answerGraphReads, testGraph } from '@/test/apiStubs'

const g1 = testGraph({ id: 'g1', name: 'The Engine Age' })
const g2 = testGraph({ id: 'g2', name: 'Since the Great Dying' })

function Tab({ open }: { open: boolean }) {
  useActiveGraphReconciler()
  const bound = useBoundGraphId(open)
  return (
    <ModalBase isOpen={open} onClose={() => {}} title="Create Event" graphId={bound}>
      <input aria-label="Description" defaultValue="typed" />
      <output>{bound}</output>
    </ModalBase>
  )
}

describe('an outside switch while a dialog is open', () => {
  beforeEach(() => {
    localStorage.clear()
    answerGraphReads({ active: g1, graphs: [g1, g2] })
    setTabGraphId('g1', { ownChoice: false })
  })

  it('is said in the dialog, and followed only when it closes', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(graphKeys.detail('g1'), g1)
    const tab = (open: boolean) => (
      <QueryClientProvider client={client}>
        <Tab open={open} />
      </QueryClientProvider>
    )
    const { rerender } = render(tab(true))
    await waitFor(() => expect(apiClient.graphs.getActive).toHaveBeenCalled())
    expect(screen.queryByTestId('graph-changed-notice')).not.toBeInTheDocument()

    vi.mocked(apiClient.graphs.getActive).mockResolvedValue(g2)
    await act(async () => {
      await client.invalidateQueries({ queryKey: graphKeys.active() })
    })
    expect(await screen.findByTestId('graph-changed-notice')).toHaveTextContent(
      'The open graph was changed elsewhere to “Since the Great Dying”. What you do here still applies to “The Engine Age”.'
    )
    expect(getTabGraphId()).toBe('g1')
    expect(screen.getByLabelText('Description')).toHaveValue('typed')

    rerender(tab(false))
    await waitFor(() => expect(getTabGraphId()).toBe('g2'))
  })

  it('is noticed while the dialog is open even when nothing tells this browser (the CLI, an agent)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(<QueryClientProvider client={client}><Tab open /></QueryClientProvider>)
      await waitFor(() => expect(apiClient.graphs.getActive).toHaveBeenCalledTimes(1))
      vi.mocked(apiClient.graphs.getActive).mockResolvedValue(g2)
      await act(() => vi.advanceTimersByTimeAsync(15_000))
      expect(await screen.findByTestId('graph-changed-notice')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['answers that it is deleted', () => Promise.resolve({ ...g1, status: 'deleted' as const })],
    ['no longer has it', () => Promise.reject(Object.assign(new Error('Graph not found'), { status: 404 }))],
  ])('says that nothing can be saved when the server %s', async (_how, answer) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(graphKeys.detail('g1'), g1)
    render(<QueryClientProvider client={client}><Tab open /></QueryClientProvider>)
    await waitFor(() => expect(apiClient.graphs.getActive).toHaveBeenCalled())
    vi.mocked(apiClient.graphs.getActive).mockResolvedValue(g2)
    vi.mocked(apiClient.graphs.getById).mockImplementation(async (id) => (id === 'g1' ? answer() : g2))
    await act(async () => {
      await client.invalidateQueries({ queryKey: graphKeys.active() })
    })
    await waitFor(() =>
      expect(screen.getByTestId('graph-changed-notice')).toHaveTextContent(
        '“The Engine Age”, the graph this was opened on, is no longer available, so nothing here can be saved. Copy anything you want to keep.'
      )
    )
    expect(screen.getByTestId('graph-changed-notice')).not.toHaveTextContent('still applies')
    expect(screen.getByLabelText('Description')).toHaveValue('typed')
  })

  it('leaves the dialog on its graph even when the tab itself moves', () => {
    const client = new QueryClient()
    render(<QueryClientProvider client={client}><Tab open /></QueryClientProvider>)
    act(() => setTabGraphId('g2'))
    expect(screen.getByText('g1')).toBeInTheDocument()
    expect(screen.getByTestId('graph-changed-notice')).toBeInTheDocument()
  })
})
