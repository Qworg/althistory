import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { apiClient, APIError } from '@/services/api'
import { useGlobalStore } from '@/stores/globalStore'
import type { Graph } from '@/types'
import { DeletedGraphPrompt } from './DeletedGraphPrompt'
import { clearMutationQueue, enqueueMutation, readMutationQueue, wasSent } from './mutationQueue'
import { OfflineIndicator } from './OfflineIndicator'
import { discardHeldMutations, releaseGraphWrites, startOfflineSync, submitMutation } from './offlineSync'

vi.mock('./connectivity', () => ({
  isOnline: vi.fn(() => true),
  subscribeConnectivity: vi.fn(() => () => {}),
}))

type State = 'there' | 'deleted' | 'gone'
let graphs: Record<string, State>
let sent: string[]
/** How the questions after a refused write are answered, when not as the server would. */
let probeFails: ((url: string) => Response | undefined) | undefined
let fetchMock: ReturnType<typeof vi.fn>
let stop: () => void

const answer = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status })
const queueEvent = (description: string, graphId: string) =>
  enqueueMutation({ method: 'POST', url: '/events', body: { description }, graphId })
const waiting = () => readMutationQueue().map(({ body }) => (body as { description: string }).description)
const notices = () => useGlobalStore.getState().errors.map(({ message }) => message)
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 30)))
const start = async () => {
  stop = startOfflineSync({ retryBaseDelayMs: 5 })
  await settle()
}
const open = () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DeletedGraphPrompt />
      <OfflineIndicator />
      <main id="main-view" tabIndex={-1} />
    </QueryClientProvider>
  )
  return userEvent.setup()
}

/** They used to be thrown away as "the graph no longer exists", though it could be restored. */
describe('edits made offline in a graph that was deleted meanwhile', () => {
  beforeEach(() => {
    clearMutationQueue()
    localStorage.clear()
    graphs = { engine: 'deleted', vael: 'there' }
    sent = []
    probeFails = undefined
    fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
      const failed = url.includes('/graphs') && probeFails?.(url)
      if (failed) return failed
      if (url.includes('/graphs?status=deleted')) {
        const data = Object.keys(graphs).filter((id) => graphs[id] === 'deleted').map((id) => ({ id, name: `Graph ${id}` }))
        return answer(200, { data })
      }
      const probed = /\/graphs\/(\w+)$/.exec(url)
      if (probed) return answer(graphs[probed[1]!] === 'there' ? 200 : 404)
      if ((init.headers as Record<string, string>)['X-Graph-Id'] === 'refused') return answer(403, { error: { code: 'GRAPH_ACCESS_DENIED' } })
      if (graphs[(init.headers as Record<string, string>)['X-Graph-Id']!] !== 'there') return answer(404)
      sent.push((JSON.parse(String(init.body)) as { description: string }).description)
      return answer(201)
    })
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(apiClient.graphs, 'restore').mockImplementation(async (id) => {
      graphs[id] = 'there'
      return { id } as Graph
    })
    useGlobalStore.setState({ errors: [], isOnline: true, pendingMutationCount: 0, deletedGraphMutations: [] })
  })
  afterEach(() => {
    stop()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('stay, in order, with those of other graphs sent; and are sent once the graph is restored', async () => {
    const { id } = queueEvent('first', 'engine')
    queueEvent('second', 'engine')
    queueEvent('elsewhere', 'vael')
    await start()
    expect(waiting()).toEqual(['first', 'second'])
    expect(sent).toEqual(['elsewhere'])
    expect(notices()).toEqual([])
    const asked = fetchMock.mock.calls.length
    await settle()
    expect(fetchMock).toHaveBeenCalledTimes(asked)

    const user = open()
    const prompt = screen.getByRole('group', { name: 'Changes made in the deleted graph Graph engine' })
    expect(prompt).toHaveTextContent('2 changes saved on this device were made in “Graph engine”, which has been deleted. They stay here')
    expect(screen.getByTestId('offline-indicator')).toHaveTextContent('2 changes wait for a deleted graph')

    // An edit of another graph does not queue up behind them.
    const send = vi.fn(async () => 'sent')
    const outcome = await submitMutation({ method: 'POST', url: '/events', body: {}, graphId: 'vael' }, { send })
    expect(outcome).toMatchObject({ delivery: 'sent' })

    await user.click(within(prompt).getByRole('button', { name: 'Restore the graph' }))
    await waitFor(() => expect(sent).toEqual(['elsewhere', 'first', 'second']))
    expect(wasSent(id)).toBe(true)
    await waitFor(() => expect(screen.queryByRole('group')).not.toBeInTheDocument())
    expect(document.getElementById('main-view')).toHaveFocus()
    expect(waiting()).toEqual([])
  })

  it('wait apart from those the key may not send: neither holds the other back, or goes with it', async () => {
    queueEvent('of a deleted graph', 'engine')
    queueEvent('not allowed', 'refused')
    queueEvent('elsewhere', 'vael')
    await start()
    expect(sent).toEqual(['elsewhere'])
    expect(useGlobalStore.getState().deletedGraphMutations).toMatchObject([{ graphId: 'engine', count: 1 }])
    expect(useGlobalStore.getState().heldMutations).toMatchObject({ count: 1 })
    const asked = fetchMock.mock.calls.length
    await settle()
    expect(fetchMock).toHaveBeenCalledTimes(asked)

    act(() => void discardHeldMutations())
    expect(waiting()).toEqual(['of a deleted graph'])
    graphs.engine = 'there'
    releaseGraphWrites('engine')
    await settle()
    expect(sent).toEqual(['elsewhere', 'of a deleted graph'])
  })

  const html = () => new Response('<html>sign in</html>', { status: 200 })
  it.each<[string, (url: string) => Response | undefined]>([
    ['429', () => new Response('{}', { status: 429, headers: { 'retry-after': '0' } })],
    ['503', () => answer(503)],
    ['400', () => answer(400)],
    ['401', () => answer(401)],
    ['no answer', () => { throw new TypeError('Failed to fetch') }],
    ['a page of something else', html],
    ['503 for the list of deleted graphs', (url) => (url.includes('status=deleted') ? answer(503) : undefined)],
    ['404 for the list of deleted graphs', (url) => (url.includes('status=deleted') ? answer(404) : undefined)],
    ['no list of deleted graphs', (url) => (url.includes('status=deleted') ? answer(200) : undefined)],
  ])('stay when asking about the graph gets %s, and are asked about again', async (_how, fails) => {
    probeFails = fails
    queueEvent('first', 'engine')
    queueEvent('second', 'engine')
    await start()
    expect(waiting()).toEqual(['first', 'second'])
    expect(notices().join()).not.toMatch(/no longer exists|rejected/)

    probeFails = undefined
    await waitFor(() => expect(useGlobalStore.getState().deletedGraphMutations).toMatchObject([{ graphId: 'engine', count: 2 }]))
  })

  it.each([
    ['is limited to other graphs', 'GRAPH_ACCESS_DENIED', 'Access denied', 'This browser’s key is limited to other graphs.'],
    ['may not read graphs', 'PERMISSION_DENIED', 'Missing required permissions: read:graphs', 'read:graphs'],
  ])('are held for another key when this one %s', async (_why, code, message, reason) => {
    probeFails = () => answer(403, { error: { code, message } })
    queueEvent('first', 'engine')
    queueEvent('elsewhere', 'vael')
    await start()
    expect(waiting()).toEqual(['first'])
    expect(sent).toEqual(['elsewhere'])
    expect(useGlobalStore.getState().heldMutations).toMatchObject({ count: 1, reason: expect.stringContaining(reason) })
  })

  it('are reported as lost once the graph is deleted permanently', async () => {
    const { id } = queueEvent('first', 'engine')
    await start()
    graphs.engine = 'gone'
    releaseGraphWrites('engine')
    await settle()
    expect(waiting()).toEqual([])
    expect(notices()).toEqual([expect.stringContaining('no longer exists')])
    // An open form takes it for an unsaved change again.
    expect(wasSent(id)).toBe(false)
  })

  it('go when the person discards them, after a second question', async () => {
    const { id } = queueEvent('first', 'engine')
    await start()
    const user = open()
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(waiting()).toEqual(['first'])
    await user.click(screen.getByRole('button', { name: 'Discard 1 change?' }))
    expect(waiting()).toEqual([])
    expect(notices()).toEqual(['Discarded 1 saved change made in “Graph engine”.'])
    expect(wasSent(id)).toBe(false)
  })

  it('stay when the restore fails, which says why; and are sent when someone else restored it', async () => {
    queueEvent('first', 'engine')
    await start()
    const user = open()
    vi.mocked(apiClient.graphs.restore).mockRejectedValueOnce(new APIError('The graph is busy', 503))
    await user.click(screen.getByRole('button', { name: 'Restore the graph' }))
    expect(await screen.findByTestId('deleted-graph-problem')).toHaveTextContent('Couldn’t restore it: The graph is busy')
    expect(waiting()).toEqual(['first'])

    graphs.engine = 'there'
    vi.mocked(apiClient.graphs.restore).mockRejectedValueOnce(new APIError('The graph is not deleted', 409))
    await user.click(screen.getByRole('button', { name: 'Restore the graph' }))
    await waitFor(() => expect(sent).toEqual(['first']))
  })
})
