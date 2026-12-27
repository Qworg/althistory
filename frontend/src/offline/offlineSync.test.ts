import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useGlobalStore } from '@/stores/globalStore'
import * as connectivity from './connectivity'
import { toMetadataPatch } from './metadataPatch'
import {
  QueueStorageError,
  clearMutationQueue,
  enqueueMutation,
  readMutationQueue,
} from './mutationQueue'
import {
  HttpMutationError,
  replayQueuedMutations,
  startOfflineSync,
  submitMutation,
  type MutationSender,
} from './offlineSync'
import { CLIENT_ID, CLIENT_ID_HEADER, CLIENT_KIND_HEADER } from '@/services/clientIdentity'
import { setTabGraphId } from '@/services/activeGraph'

vi.mock('./connectivity', () => ({
  isOnline: vi.fn(() => true),
  subscribeConnectivity: vi.fn(() => () => {}),
}))

const mockedIsOnline = vi.mocked(connectivity.isOnline)
const mockedSubscribe = vi.mocked(connectivity.subscribeConnectivity)

let connectivityListener: ((online: boolean) => void) | null = null

describe('a queued edit of some metadata keys (#158)', () => {
  /** One event, in a graph that is there, on a server that answers `GET` and `PUT`, starting from `metadata`. */
  function serve(metadata: Record<string, unknown>, readStatus = 200) {
    const event = { id: 'e1', description: 'server', metadata }
    const writes: unknown[] = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/graphs/')) return new Response('{}', { status: 200 })
      if (init?.method !== 'PUT') return new Response(JSON.stringify({ success: true, data: event }), { status: readStatus })
      const body = JSON.parse(String(init.body)) as Partial<typeof event>
      writes.push(body)
      Object.assign(event, body)
      return new Response('{}', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    return { event, writes, fetchMock }
  }
  const queueEdit = (patch: Record<string, unknown>) =>
    enqueueMutation({
      method: 'PUT',
      url: '/events/e1',
      body: {},
      metadataPatch: toMetadataPatch(patch),
      entityKey: 'event:e1',
      graphId: 'g1',
    })

  beforeEach(() => {
    localStorage.clear()
    clearMutationQueue()
    mockedIsOnline.mockReturnValue(true)
    useGlobalStore.setState({ errors: [] })
  })
  afterEach(() => vi.unstubAllGlobals())

  it("keeps another person's change, and an earlier queued edit", async () => {
    const { event, fetchMock } = serve({ evidence: 'changed by someone else meanwhile', note: 'old' })
    queueEdit({ confidence: 0.9 })
    queueEdit({ eventType: 'war', note: undefined })
    const result = await replayQueuedMutations()
    expect(result.replayed).toHaveLength(2)
    expect(event.metadata).toEqual({ evidence: 'changed by someone else meanwhile', confidence: 0.9, eventType: 'war' })
    expect(fetchMock.mock.calls.every(([, init]) => (init?.headers as Record<string, string>)['X-Graph-Id'] === 'g1')).toBe(true)
  })

  it('stays queued, and sends nothing, while the event cannot be read', async () => {
    const { writes } = serve({}, 503)
    queueEdit({ confidence: 0.9 })
    expect(await replayQueuedMutations()).toMatchObject({ remaining: 1, retryable: true })
    expect(writes).toEqual([])
  })

  it('is reported, not written, when the event is gone', async () => {
    const { writes } = serve({}, 404)
    queueEdit({ confidence: 0.9 })
    expect(await replayQueuedMutations()).toMatchObject({ remaining: 0, rejected: [{ status: 404 }] })
    expect(writes).toEqual([])
    expect(useGlobalStore.getState().errors).toHaveLength(1)
  })
})

describe('offline sync', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    connectivityListener = null
    localStorage.clear()
    clearMutationQueue()
    mockedIsOnline.mockReturnValue(true)
    mockedSubscribe.mockImplementation((listener) => {
      connectivityListener = listener
      return () => {
        connectivityListener = null
      }
    })
    useGlobalStore.setState({
      isOnline: true,
      pendingMutationCount: 0,
      syncInProgress: false,
      errors: [],
    })
  })

  afterEach(() => {
    connectivityListener = null
  })

  it('queues writes while offline and replays them in order on reconnect', async () => {
    mockedIsOnline.mockReturnValue(false)
    const send = vi.fn<MutationSender>().mockResolvedValue(undefined)
    const stop = startOfflineSync({ send })

    const first = await submitMutation(
      { method: 'POST', url: '/events', body: { id: 'e1' } },
      { isOnline: mockedIsOnline, send },
    )
    const second = await submitMutation(
      { method: 'PUT', url: '/events/e1', body: { description: 'x' } },
      { isOnline: mockedIsOnline, send },
    )

    expect(first.delivery).toBe('queued')
    expect(second.delivery).toBe('queued')
    expect(readMutationQueue().map((mutation) => mutation.url)).toEqual([
      '/events',
      '/events/e1',
    ])
    expect(send).not.toHaveBeenCalled()
    expect(useGlobalStore.getState().pendingMutationCount).toBe(2)

    mockedIsOnline.mockReturnValue(true)
    connectivityListener?.(true)

    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    expect(send.mock.calls[0]?.[0]).toMatchObject({ method: 'POST', url: '/events' })
    expect(send.mock.calls[1]?.[0]).toMatchObject({ method: 'PUT', url: '/events/e1' })
    expect(readMutationQueue()).toHaveLength(0)
    await vi.waitFor(() => expect(useGlobalStore.getState().pendingMutationCount).toBe(0))

    stop()
  })

  it('does not queue a write that fails while online', async () => {
    mockedIsOnline.mockReturnValue(true)
    const send = vi.fn<MutationSender>().mockRejectedValue(new Error('server exploded'))

    await expect(
      submitMutation(
        { method: 'POST', url: '/events', body: { id: 'e1' } },
        { isOnline: mockedIsOnline, send },
      ),
    ).rejects.toThrow('server exploded')

    expect(readMutationQueue()).toHaveLength(0)
    expect(useGlobalStore.getState().pendingMutationCount).toBe(0)
  })

  it('does not let a fresh write overtake queued work', async () => {
    // The queue is not empty and the device is online: sending the new write
    // immediately would let it reach the server before the queued create it may
    // depend on. It must be appended instead.
    mockedIsOnline.mockReturnValue(false)
    const send = vi.fn<MutationSender>().mockResolvedValue(undefined)
    const stop = startOfflineSync({ send })

    await submitMutation(
      { method: 'POST', url: '/events', body: { id: 'e1' } },
      { isOnline: mockedIsOnline, send },
    )

    mockedIsOnline.mockReturnValue(true)
    const fresh = await submitMutation(
      { method: 'PUT', url: '/events/e1', body: { description: 'x' } },
      { isOnline: mockedIsOnline, send },
    )

    expect(fresh.delivery).toBe('queued')
    // The notice must describe the real reason: online, waiting for the queue
    // ahead of it, not "waiting for the connection".
    expect(
      useGlobalStore
        .getState()
        .errors.some((error) => error.message.includes('queued behind earlier unsent changes')),
    ).toBe(true)
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    expect(send.mock.calls.map(([mutation]) => mutation.url)).toEqual(['/events', '/events/e1'])

    stop()
  })

  it('queues a write that arrives while a replay pass is in flight', async () => {
    mockedIsOnline.mockReturnValue(false)
    // Only the first send is held open, so the pass really is in flight while
    // the next write is submitted.
    let releaseFirst: () => void = () => {}
    const firstSendGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const send = vi.fn<MutationSender>().mockImplementation(async (mutation) => {
      if (mutation.url === '/events') await firstSendGate
    })
    const stop = startOfflineSync({ send })

    await submitMutation(
      { method: 'POST', url: '/events', body: { id: 'e1' } },
      { isOnline: mockedIsOnline, send },
    )

    mockedIsOnline.mockReturnValue(true)
    const replay = replayQueuedMutations({ send })
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))

    try {
      const whileSyncing = await submitMutation(
        { method: 'POST', url: '/arcs', body: { id: 'a1' } },
        { isOnline: mockedIsOnline, send },
      )

      expect(whileSyncing.delivery).toBe('queued')
      // The in-flight write is still in the queue and the new one is appended
      // behind it: no overtake.
      expect(send).toHaveBeenCalledTimes(1)
      expect(readMutationQueue().map((mutation) => mutation.url)).toEqual(['/events', '/arcs'])
    } finally {
      // Always release the held send, so a failing assertion cannot leave a
      // replay pass pending for the tests that follow.
      releaseFirst()
    }

    await replay
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    expect(send.mock.calls.map(([mutation]) => mutation.url)).toEqual(['/events', '/arcs'])

    stop()
  })

  it('reports a write that could not be persisted instead of claiming it is queued', async () => {
    mockedIsOnline.mockReturnValue(false)
    const send = vi.fn<MutationSender>().mockResolvedValue(undefined)
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError')
    })

    await expect(
      submitMutation(
        { method: 'POST', url: '/events', body: { id: 'e1' } },
        { isOnline: mockedIsOnline, send },
      ),
    ).rejects.toThrow(QueueStorageError)

    setItem.mockRestore()
    expect(readMutationQueue()).toHaveLength(0)
    expect(useGlobalStore.getState().pendingMutationCount).toBe(0)
  })

  it('retries a transient failure while online, without another connectivity event', async () => {
    mockedIsOnline.mockReturnValue(false)
    let attempts = 0
    const send = vi.fn<MutationSender>().mockImplementation(async () => {
      attempts += 1
      if (attempts === 1) throw new HttpMutationError(503, 'service unavailable')
    })
    const stop = startOfflineSync({ send, retryBaseDelayMs: 5, retryMaxDelayMs: 20 })

    await submitMutation(
      { method: 'POST', url: '/events', body: { id: 'e1' } },
      { isOnline: mockedIsOnline, send },
    )

    mockedIsOnline.mockReturnValue(true)
    connectivityListener?.(true)

    // The first pass fails transiently; the retry must come from the scheduled
    // retry, not from a reload or a second offline->online transition.
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(readMutationQueue()).toHaveLength(0))
    expect(connectivityListener).not.toBeNull()

    stop()
  })

  it('surfaces a rejected replay instead of dropping it silently', async () => {
    enqueueMutation({ graphId: null, method: 'POST', url: '/events', body: { description: 'The treaty' } })
    const send = vi
      .fn<MutationSender>()
      .mockRejectedValue(new HttpMutationError(422, 'invalid payload'))

    const result = await replayQueuedMutations({ send })

    expect(result.rejected).toHaveLength(1)
    expect(result.remaining).toBe(0)

    const errors = useGlobalStore.getState().errors
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toContain('rejected')
    expect(errors[0]?.message).toContain('the new event “The treaty”')

    // A permanently rejected write is not retained for an endless retry loop.
    expect(readMutationQueue()).toHaveLength(0)
  })

  it('skips and surfaces later writes to an entity whose earlier write was rejected', async () => {
    enqueueMutation({
      graphId: null,
      method: 'POST',
      url: '/events',
      body: { id: 'e1' },
      entityKey: 'event:e1',
    })
    enqueueMutation({
      graphId: null,
      method: 'PUT',
      url: '/events/e1',
      body: { description: 'x' },
      entityKey: 'event:e1',
    })
    const arc = enqueueMutation({
      graphId: null,
      method: 'POST',
      url: '/arcs',
      body: { id: 'a1' },
      entityKey: 'arc:a1',
    })

    const send = vi.fn<MutationSender>().mockImplementation(async (mutation) => {
      if (mutation.url === '/events') {
        throw new HttpMutationError(409, 'conflict')
      }
    })

    const result = await replayQueuedMutations({ send })

    expect(result.rejected).toHaveLength(2)
    expect(result.rejected[1]?.skippedDependent).toBe(true)
    // The write that replayed is the arc, not the skipped event update.
    expect(result.replayed).toEqual([arc.id])

    const messages = useGlobalStore.getState().errors.map((error) => error.message)
    expect(messages.some((message) => message.includes('Skipped'))).toBe(true)
    expect(readMutationQueue()).toHaveLength(0)
  })

  it('stops at a transient failure and keeps the remaining writes queued in order', async () => {
    enqueueMutation({ graphId: null, method: 'POST', url: '/events', body: { id: 'e1' } })
    enqueueMutation({ graphId: null, method: 'POST', url: '/events', body: { id: 'e2' } })
    enqueueMutation({ graphId: null, method: 'POST', url: '/arcs', body: { id: 'a1' } })

    let attempts = 0
    const send = vi.fn<MutationSender>().mockImplementation(async () => {
      attempts += 1
      // Only the second write fails, so a pass that continued past a transient
      // failure would send the third write too.
      if (attempts === 2) throw new Error('network down')
    })
    const result = await replayQueuedMutations({ send })

    expect(send).toHaveBeenCalledTimes(2)
    expect(result.retryable).toBe(true)
    expect(result.replayed).toHaveLength(1)
    expect(result.remaining).toBe(2)
    expect(readMutationQueue().map((mutation) => mutation.url)).toEqual(['/events', '/arcs'])
    expect(useGlobalStore.getState().errors).toHaveLength(0)
  })

  it('mirrors the replay state into the store while a pass runs', async () => {
    enqueueMutation({ graphId: null, method: 'POST', url: '/events', body: { id: 'e1' } })
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const send = vi.fn<MutationSender>().mockImplementation(async () => {
      await gate
    })

    const pass = replayQueuedMutations({ send })
    await vi.waitFor(() => expect(useGlobalStore.getState().syncInProgress).toBe(true))

    release()
    await pass
    expect(useGlobalStore.getState().syncInProgress).toBe(false)
    expect(useGlobalStore.getState().pendingMutationCount).toBe(0)
  })

  it('surfaces the offline transition without claiming that every change is saved', () => {
    const stop = startOfflineSync({ send: vi.fn<MutationSender>() })
    expect(useGlobalStore.getState().isOnline).toBe(true)

    mockedIsOnline.mockReturnValue(false)
    connectivityListener?.(false)

    expect(useGlobalStore.getState().isOnline).toBe(false)
    const errors = useGlobalStore.getState().errors
    const offlineNotice = errors.find(
      (error) => error.type === 'info' && error.message.includes('offline'),
    )
    expect(offlineNotice).toBeDefined()
    // The claim names the writes the queue actually receives, and says plainly
    // that the rest are not saved.
    expect(offlineNotice?.message).toContain('Event and arc edits are saved on this device')
    expect(offlineNotice?.message).toContain('NOT saved')

    // Back online it is no longer true, so it goes (#179).
    mockedIsOnline.mockReturnValue(true)
    connectivityListener?.(true)
    expect(useGlobalStore.getState().errors).toEqual([])

    stop()
  })
})

describe('replaying a queued write that the server rate limits', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('waits at least as long as the server asked before the next try', async () => {
    mockedIsOnline.mockReturnValue(true)
    enqueueMutation({ method: 'POST', url: '/events', body: { id: 'e1' }, graphId: null })
    const sentAt: number[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => {
        sentAt.push(Date.now())
        return sentAt.length === 1
          ? new Response('{}', { status: 429, headers: { 'Retry-After': '1' } })
          : new Response('{}', { status: 201 })
      }),
    )
    // The plain backoff would retry after 5 ms.
    const stop = startOfflineSync({ retryBaseDelayMs: 5, retryMaxDelayMs: 20 })
    await vi.waitFor(() => expect(sentAt).toHaveLength(2), { timeout: 4000 })
    expect(sentAt[1]! - sentAt[0]!).toBeGreaterThanOrEqual(900)
    stop()
  })

  it('shows the refusal to the person and keeps the write retryable', async () => {
    useGlobalStore.setState({ errors: [] })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('{}', { status: 429, headers: { 'Retry-After': '20' } })),
    )
    const { createHttpMutationSender } = await import('./offlineSync')
    const send = createHttpMutationSender('http://x/api')
    await expect(send({ method: 'POST', url: '/events', body: {}, graphId: null } as never)).rejects.toBeInstanceOf(HttpMutationError)
    const messages = useGlobalStore.getState().errors.map((e) => e.message)
    expect(messages).toHaveLength(1)
    expect(messages[0]).toContain('was refused')
    expect(useGlobalStore.getState().errors[0]!.retryAt).toBeGreaterThan(Date.now() + 15000)
  })
})

describe('replaying with the same credentials and graph as the live app (#36)', () => {
  beforeEach(() => {
    clearMutationQueue()
    mockedIsOnline.mockReturnValue(true)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.removeItem('api_key')
    localStorage.removeItem('active_graph_id')
  })

  const okFetch = () => vi.fn().mockResolvedValue(new Response('{}', { status: 201 }))

  it('replays a write queued in graph A to graph A with the API key, while graph B is open', async () => {
    mockedIsOnline.mockReturnValue(false)
    localStorage.setItem('active_graph_id', 'graph-a')
    localStorage.setItem('api_key', 'key-123')
    await submitMutation(
      { method: 'POST', url: '/events', body: { id: 'e1' } },
      { send: vi.fn(), notify: false },
    )
    // The person switches graph before the connection returns.
    localStorage.setItem('active_graph_id', 'graph-b')
    mockedIsOnline.mockReturnValue(true)
    const fetchMock = okFetch()
    vi.stubGlobal('fetch', fetchMock)

    const result = await replayQueuedMutations()

    expect(result.replayed).toHaveLength(1)
    const headers = (fetchMock.mock.calls[0]![1] as RequestInit).headers as Record<string, string>
    expect(headers['X-Graph-Id']).toBe('graph-a')
    expect(headers['X-API-Key']).toBe('key-123')
  })

  it('sends a write made with no graph selected without an X-Graph-Id', async () => {
    enqueueMutation({ method: 'POST', url: '/events', body: {}, graphId: null })
    const fetchMock = okFetch()
    vi.stubGlobal('fetch', fetchMock)
    await replayQueuedMutations()
    const headers = (fetchMock.mock.calls[0]![1] as RequestInit).headers as Record<string, string>
    expect(headers['X-Graph-Id']).toBeUndefined()
  })

  it('queues a write that loses the connection mid-request for the graph it was sent to, not the one open by then', async () => {
    setTabGraphId('graph-a')
    const send = vi.fn(async () => {
      // While it is in flight, this tab opens graph B and the connection drops.
      setTabGraphId('graph-b')
      mockedIsOnline.mockReturnValue(false)
      throw new Error('Network Error')
    })
    const outcome = await submitMutation({ method: 'POST', url: '/events', body: {} }, { send, notify: false })
    expect(outcome.delivery).toBe('queued')
    expect(readMutationQueue()[0]?.graphId).toBe('graph-a')
  })

  it('says who is writing, as the API client does, so the live feed knows its own replayed edits (#62)', async () => {
    enqueueMutation({ method: 'POST', url: '/events', body: {}, graphId: 'graph-a' })
    const fetchMock = okFetch()
    vi.stubGlobal('fetch', fetchMock)
    await replayQueuedMutations()
    const headers = (fetchMock.mock.calls[0]![1] as RequestInit).headers as Record<string, string>
    expect(headers[CLIENT_KIND_HEADER]).toBe('web')
    expect(headers[CLIENT_ID_HEADER]).toBe(CLIENT_ID)
  })

  it('says what the server says of a queued edit it made, and takes an answer it cannot read for sent', async () => {
    useGlobalStore.setState({ errors: [] })
    enqueueMutation({ method: 'PUT', url: '/events/tax', body: { actor: 'Bank' }, graphId: 'graph-a' })
    enqueueMutation({ method: 'PUT', url: '/arcs/crisis', body: { name: 'Crisis' }, graphId: 'graph-a' })
    const warnings = ['The version history’s record of event “The tax” was damaged']
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: {}, warnings })))
        .mockResolvedValueOnce(new Response('<html>')),
    )
    const result = await replayQueuedMutations()
    expect(result).toMatchObject({ remaining: 0, rejected: [] })
    expect(result.replayed).toHaveLength(2)
    expect(useGlobalStore.getState().errors).toMatchObject([{ type: 'info', message: warnings[0] }])
  })

  it('refreshes the entity and graph queries after a pass that sent something (#62)', async () => {
    enqueueMutation({ method: 'POST', url: '/events', body: {}, graphId: 'graph-a' })
    vi.stubGlobal('fetch', okFetch())
    const invalidateQueries = vi.fn().mockResolvedValue(undefined)
    await replayQueuedMutations({ queryClient: { invalidateQueries } })
    await vi.waitFor(() => expect(invalidateQueries).toHaveBeenCalled())
    const roots = invalidateQueries.mock.calls.map(([filters]) => (filters as { queryKey: string[] }).queryKey[0])
    expect(roots).toEqual(expect.arrayContaining(['events', 'arcs', 'graphs']))
  })

  it('refreshes nothing after a pass that sent nothing', async () => {
    enqueueMutation({ method: 'POST', url: '/events', body: {}, graphId: 'graph-a' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 503 })))
    const invalidateQueries = vi.fn().mockResolvedValue(undefined)
    const result = await replayQueuedMutations({ queryClient: { invalidateQueries } })
    expect(result.remaining).toBe(1)
    await Promise.resolve()
    expect(invalidateQueries).not.toHaveBeenCalled()
  })

  it('tells the person about a 401 and keeps the write queued', async () => {
    useGlobalStore.setState({ errors: [] })
    enqueueMutation({ method: 'POST', url: '/events', body: {}, graphId: 'graph-a' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 401 })))
    const result = await replayQueuedMutations()
    expect(result.remaining).toBe(1)
    expect(useGlobalStore.getState().errors.map((e) => e.message).join('\n')).toContain('HTTP 401')
    expect(useGlobalStore.getState().errors.map((e) => e.type)).toEqual(['request'])
  })

  it('records that the server refused the key, and does not send it that key again (#178)', async () => {
    localStorage.setItem('api_key', 'ak_revoked0_x')
    enqueueMutation({ method: 'POST', url: '/events', body: {}, graphId: 'graph-a' })
    const fetchMock = vi.fn(async () => new Response('{"error":{"code":"KEY_INVALID"}}', { status: 401 }))
    vi.stubGlobal('fetch', fetchMock)
    expect((await replayQueuedMutations()).remaining).toBe(1)
    expect(localStorage.getItem('api_key_refused')).toBe('ak_revoked0')
    expect((await replayQueuedMutations()).remaining).toBe(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    localStorage.removeItem('api_key')
    localStorage.removeItem('api_key_refused')
  })

  it('holds the queue while the key is known to be refused, and sends it with the next key (#178)', async () => {
    enqueueMutation({ method: 'POST', url: '/events', body: {}, graphId: 'graph-a' })
    localStorage.setItem('api_key', 'ak_refused0_x')
    localStorage.setItem('api_key_refused', 'ak_refused0')
    const fetchMock = okFetch()
    vi.stubGlobal('fetch', fetchMock)
    expect((await replayQueuedMutations()).remaining).toBe(1)
    expect(fetchMock).not.toHaveBeenCalled()

    localStorage.setItem('api_key', 'ak_another0_x')
    expect((await replayQueuedMutations()).replayed).toHaveLength(1)
    const headers = (fetchMock.mock.calls[0]![1] as RequestInit).headers as Record<string, string>
    expect(headers['X-API-Key']).toBe('ak_another0_x')
    localStorage.removeItem('api_key_refused')
  })

  it('keeps a write the server refuses to the key (403), and tells the person (#178)', async () => {
    useGlobalStore.setState({ errors: [] })
    enqueueMutation({ method: 'POST', url: '/events', body: {}, graphId: 'graph-a' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 403 })))
    const result = await replayQueuedMutations()
    expect(result).toMatchObject({ rejected: [], remaining: 1, held: true })
    expect(useGlobalStore.getState().errors).toEqual([])
    expect(useGlobalStore.getState().heldMutations).toEqual({ count: 1, reason: expect.stringMatching(/did not allow this browser’s key/) })
  })
})
