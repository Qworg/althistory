import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useGlobalStore } from '@/stores/globalStore'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import { rememberApiKey } from '@/services/currentApiKey'
import { keyInfo, READS } from '@/test/browserKey'
import * as connectivity from './connectivity'
import { clearMutationQueue, enqueueMutation, readMutationQueue } from './mutationQueue'
import { replayQueuedMutations, startOfflineSync, submitMutation } from './offlineSync'
import { HeldPrompt } from './HeldPrompt'
import { OfflineIndicator } from './OfflineIndicator'
import { cannotSend, describeChange, describeChanges } from './queuedChange'

vi.mock('./connectivity', () => ({
  isOnline: vi.fn(() => true),
  subscribeConnectivity: vi.fn(() => () => {}),
}))

const VAEL = 'ak_vaelkey0_x'
const ENGINE = 'ak_engine00_x'
const READER = 'ak_reader00_x'

/** A server that lets each key change some graphs. */
const may: Record<string, string[]> = { [VAEL]: ['vael'], [ENGINE]: ['engine'], [READER]: [] }
let sent: { key: string; graph: string; name: string }[]
let fetchMock: ReturnType<typeof vi.fn>

const refusal = (code: string, message: string) =>
  new Response(JSON.stringify({ error: { code, message } }), { status: 403 })

const queueEvent = (description: string, graphId: string) =>
  enqueueMutation({ method: 'POST', url: '/events', body: { description }, graphId })
const waiting = () => readMutationQueue().map(({ body }) => (body as { description: string }).description)
const notices = () => useGlobalStore.getState().errors.map(({ message }) => message)
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 30)))

/** Held writes used to be dropped, each after the app had said that it stays on this device (#178). */
describe('queued changes the server refuses to the key (403)', () => {
  let stop: (() => void) | null = null
  const start = () => (stop = startOfflineSync({ retryBaseDelayMs: 5 }))

  beforeEach(() => {
    clearMutationQueue()
    localStorage.clear()
    vi.mocked(connectivity.isOnline).mockReturnValue(true)
    sent = []
    fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>
      const [key, graph] = [headers['X-API-Key']!, headers['X-Graph-Id']!]
      if (key === READER) return refusal('PERMISSION_DENIED', 'Missing required permissions: write:events')
      if (!may[key]!.includes(graph)) return refusal('GRAPH_ACCESS_DENIED', `Access to graph '${graph}' is not allowed`)
      sent.push({ key, graph, name: (JSON.parse(String(init.body)) as { description: string }).description })
      return new Response('{}', { status: 201 })
    })
    vi.stubGlobal('fetch', fetchMock)
    useGlobalStore.setState({ errors: [], isOnline: true, pendingMutationCount: 0, heldMutations: null })
    useBrowserKeyStore.setState({ dialogOpen: false })
  })
  afterEach(() => {
    stop?.()
    stop = null
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('keeps them, in order, says why, and does not ask again and again', async () => {
    localStorage.setItem('api_key', READER)
    queueEvent('first', 'vael')
    queueEvent('second', 'vael')
    start()
    await settle()
    expect(waiting()).toEqual(['first', 'second'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(notices()).toEqual([])
    expect(useGlobalStore.getState().heldMutations).toEqual({
      count: 2,
      reason: 'This browser’s key can’t change events (it needs write:events).',
    })
  })

  it('keeps them through a change of key and back, and sends them then', async () => {
    localStorage.setItem('api_key', VAEL)
    vi.mocked(connectivity.isOnline).mockReturnValue(false)
    start()
    queueEvent('first', 'vael')
    queueEvent('second', 'vael')
    vi.mocked(connectivity.isOnline).mockReturnValue(true)

    act(() => rememberApiKey(ENGINE))
    await waitFor(() => expect(useGlobalStore.getState().heldMutations).not.toBeNull())
    expect(waiting()).toEqual(['first', 'second'])
    expect(useGlobalStore.getState().heldMutations?.reason).toBe('This browser’s key is limited to other graphs.')

    act(() => rememberApiKey(VAEL))
    await waitFor(() => expect(waiting()).toEqual([]))
    expect(sent.map(({ key, name }) => [key, name])).toEqual([[VAEL, 'first'], [VAEL, 'second']])
    expect(useGlobalStore.getState().heldMutations).toBeNull()
  })

  it('does not hold up the graphs the key may change, now or later', async () => {
    localStorage.setItem('api_key', ENGINE)
    queueEvent('for Vael', 'vael')
    queueEvent('for the Engine Age', 'engine')
    start()
    await waitFor(() => expect(sent.map(({ name }) => name)).toEqual(['for the Engine Age']))
    await settle()

    const send = vi.fn().mockResolvedValue('saved')
    const write = (graphId: string) => submitMutation({ method: 'POST', url: '/events', body: {}, graphId }, { send })
    await expect(write('engine')).resolves.toEqual({ delivery: 'sent', value: 'saved' })
    // In its own graph, a write keeps its place behind the held one.
    await expect(write('vael')).resolves.toMatchObject({ delivery: 'queued' })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('goes by the key in use, not one that was changed while the server answered', async () => {
    localStorage.setItem('api_key', ENGINE)
    queueEvent('first', 'vael')
    const answer = fetchMock.getMockImplementation() as typeof fetch
    fetchMock.mockImplementationOnce(async (url: string, init: RequestInit) => {
      const response = await answer(url, init)
      rememberApiKey(VAEL)
      return response
    })
    start()
    await waitFor(() => expect(waiting()).toEqual([]))
    expect(sent.map(({ key }) => key)).toEqual([VAEL])
  })

  it('the prompt opens the key dialog, asks again, and discards only once confirmed, naming what went', async () => {
    localStorage.setItem('api_key', READER)
    queueEvent('The treaty', 'vael')
    render(<><HeldPrompt /><OfflineIndicator /></>)
    expect(screen.queryByTestId('held-prompt')).not.toBeInTheDocument()
    await act(async () => void (await replayQueuedMutations()))
    expect(screen.getByTestId('held-prompt')).toHaveTextContent('1 change saved on this device was not sent.')
    expect(screen.getByTestId('held-prompt')).toHaveTextContent('it needs write:events')
    expect(screen.getByTestId('offline-indicator')).toHaveTextContent('1 change waits for another key')

    fireEvent.click(screen.getByRole('button', { name: 'Use another key' }))
    expect(useBrowserKeyStore.getState().dialogOpen).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await settle()
    expect(fetchMock).toHaveBeenCalledTimes(2)

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    expect(waiting()).toEqual(['The treaty'])
    fireEvent.click(screen.getByRole('button', { name: 'Discard 1 change?' }))
    expect(waiting()).toEqual([])
    expect(notices()).toEqual(['Discarded 1 change saved on this device: the new event “The treaty”.'])
    expect(screen.queryByTestId('held-prompt')).not.toBeInTheDocument()
  })
})

describe('a queued change in words', () => {
  const write = { method: 'PUT', url: '/arcs/a1', body: { end_time: '1900' }, graphId: 'g1' } as const

  it('names the item it is about', () => {
    expect(describeChange({ method: 'POST', url: '/events', body: { description: 'The treaty' } })).toBe('the new event “The treaty”')
    expect(describeChange({ ...write, label: 'The long war' })).toBe('the change to the arc “The long war”')
    expect(describeChange({ method: 'DELETE', url: '/events/e1' })).toBe('the deletion of the event e1')
    expect(describeChanges([1, 2, 3, 4, 5].map((n) => ({ ...write, label: `${n}` })))).toMatch(/“3” and 2 more$/)
  })

  it('says what a key lacks to send it, and nothing when it may', () => {
    const queue = [{ ...write, id: 'q', enqueuedAt: 0, sequence: 0 }]
    expect(cannotSend(keyInfo(['admin']), queue)).toBeNull()
    expect(cannotSend(keyInfo(['write:arcs'], { allowedGraphs: ['g1'] }), queue)).toBeNull()
    expect(cannotSend(keyInfo(READS), queue)).toContain('It can’t change arcs (it needs write:arcs).')
    expect(cannotSend(keyInfo(['write:arcs'], { allowedGraphs: ['g2'] }), queue)).toContain('limited to other graphs')
  })
})
