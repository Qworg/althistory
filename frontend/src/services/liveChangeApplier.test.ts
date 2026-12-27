import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import type { ChangeActor, LiveChange } from '@/types'
import {
  DATA_REFRESH_MS,
  DATA_REFRESH_BURST,
  DATA_REFRESH_TOKEN_MS,
  DERIVED_REFRESH_MS,
  GRAPH_COUNTS_REFRESH_MS,
  LiveChangeApplier,
} from './liveChangeApplier'
import { notePatchedEvent, resetPatchedForTests } from './timelinePages'
import { releaseGraphWrites } from '@/offline/offlineSync'

vi.mock('@/offline/offlineSync', () => ({ releaseGraphWrites: vi.fn() }))

let seq = 0
function added(graphId: string, type: 'event' | 'arc' | 'relationship', id: string, extra: Partial<LiveChange> = {}): LiveChange {
  return {
    kind: 'entities',
    graphId,
    seq: ++seq,
    at: 'x',
    actor: { kind: 'agent', name: 'Claude' } as ChangeActor,
    operation: 'create',
    entities: [{ type, id }],
    summary: 'x',
    ...extra,
  } as LiveChange
}

describe('LiveChangeApplier', () => {
  let queryClient: QueryClient
  let invalidated: string[]
  let sink: { markFresh: ReturnType<typeof vi.fn>; addNotices: ReturnType<typeof vi.fn>; setNotice: ReturnType<typeof vi.fn> }
  let applier: LiveChangeApplier
  let active: string | null

  beforeEach(() => {
    vi.useFakeTimers()
    queryClient = new QueryClient()
    invalidated = []
    vi.spyOn(queryClient, 'invalidateQueries').mockImplementation(((filters: { queryKey?: readonly unknown[] }) => {
      invalidated.push(String(filters?.queryKey?.[0]))
      return Promise.resolve()
    }) as unknown as QueryClient['invalidateQueries'])
    sink = { markFresh: vi.fn(), addNotices: vi.fn(), setNotice: vi.fn() }
    active = 'g1'
    applier = new LiveChangeApplier({ queryClient, sink, activeGraphId: () => active, clientId: 'tab-1', windowMs: 150, hasActiveQueries: () => true })
  })

  afterEach(() => {
    applier.dispose()
    vi.useRealTimers()
  })

  it('tells the person when a rebuilt graph holds arcs outside their parent, or could not be restored', () => {
    applier.push({ kind: 'replaced', graphId: 'g1', seq: ++seq, at: 'x', actor: { kind: 'cli' }, reason: 'import', summary: 'x', warnings: 2, skipped: 1 } as LiveChange)
    vi.advanceTimersByTime(150)
    expect(sink.setNotice).toHaveBeenCalledWith('rebuild:g1', expect.stringMatching(/2 arcs lie outside their parent.*1 entity could not be restored/))
  })

  it.each([
    { kind: 'graph', operation: 'update', fields: ['calendar'], summary: 'x' },
    { kind: 'replaced', reason: 'rollback', summary: 'x' },
  ])('reads the graph again before the dates of one that may have another calendar (#177): $kind', async (change) => {
    let answer!: (graph: unknown) => void
    void queryClient.prefetchQuery({ queryKey: ['graphs', 'detail', 'g1'], queryFn: () => new Promise((resolve) => (answer = resolve)) })
    const push = () => applier.push({ graphId: 'g1', seq: ++seq, at: 'x', actor: { kind: 'cli' }, ...change } as LiveChange)
    const stop = new QueryObserver(queryClient, { queryKey: ['graphs', 'detail', 'g1'] }).subscribe(() => {})
    push()
    await vi.advanceTimersByTimeAsync(150)
    expect(invalidated).toEqual(['graphs'])
    answer({ id: 'g1' })
    await vi.advanceTimersByTimeAsync(0)
    expect(invalidated).toEqual(expect.arrayContaining(['graphs', 'events', 'arcs']))
    // With no read of it under way there is nothing to wait for.
    invalidated = []
    push()
    applier.flush()
    await vi.advanceTimersByTimeAsync(DATA_REFRESH_MS)
    expect(invalidated).toEqual(expect.arrayContaining(['graphs', 'events', 'arcs']))
    stop()
  })

  it('invalidates what a change made stale, so the active queries refetch', () => {
    applier.push(added('g1', 'event', 'e1'))
    expect(invalidated).toEqual([])
    vi.advanceTimersByTime(150)
    expect(invalidated.sort()).toEqual(['causal', 'events', 'graphs', 'inference'])
  })

  it('refreshes the graph queries a bounded number of times for a long stream of entity changes', () => {
    // One write every 100ms for a minute: 600 writes, about 400 flushes.
    for (let i = 0; i < 600; i += 1) {
      applier.push(added('g1', 'event', `e${i}`))
      vi.advanceTimersByTime(100)
    }
    vi.advanceTimersByTime(20_000)
    const graphs = invalidated.filter((root) => root === 'graphs').length
    const events = invalidated.filter((root) => root === 'events').length
    expect(events).toBeGreaterThan(8)
    expect(events).toBeLessThanOrEqual(Math.ceil(80_000 / DATA_REFRESH_MS) + 1)
    // Once to start, then at most one every GRAPH_COUNTS_REFRESH_MS, then the trailing one.
    expect(graphs).toBeLessThanOrEqual(1 + Math.ceil(60_000 / GRAPH_COUNTS_REFRESH_MS) + 1)
    expect(graphs).toBeGreaterThanOrEqual(2)
  })

  it('still refreshes the counts once a quiet spell follows the last change', () => {
    applier.push(added('g1', 'event', 'e1'))
    vi.advanceTimersByTime(150)
    invalidated.length = 0
    vi.advanceTimersByTime(1000)
    applier.push(added('g1', 'event', 'e2'))
    vi.advanceTimersByTime(150)
    expect(invalidated).not.toContain('graphs')
    vi.advanceTimersByTime(GRAPH_COUNTS_REFRESH_MS)
    expect(invalidated.filter((root) => root === 'graphs')).toHaveLength(1)
  })

  it('refreshes the graph queries at once for a change to the graph itself, whatever the throttle says', () => {
    applier.push(added('g1', 'event', 'e1'))
    vi.advanceTimersByTime(150)
    invalidated.length = 0
    applier.push({ kind: 'graph', graphId: 'g9', seq: ++seq, at: 'x', actor: { kind: 'cli' }, operation: 'create', name: 'Vael', summary: 'x' })
    vi.advanceTimersByTime(150)
    expect(invalidated).toEqual(['graphs'])
  })

  it('lets the edits that waited for a deleted graph go when someone else restores it, or removes it for good', () => {
    const graphChange = { kind: 'graph' as const, at: 'x', actor: { kind: 'cli' as const }, summary: 'x' }
    applier.push({ ...graphChange, graphId: 'g8', seq: ++seq, operation: 'update', fields: ['name'] })
    applier.push({ ...graphChange, graphId: 'g9', seq: ++seq, operation: 'update', fields: ['deleted'] })
    applier.push({ ...graphChange, graphId: 'g7', seq: ++seq, operation: 'delete' })
    vi.advanceTimersByTime(150)
    expect(vi.mocked(releaseGraphWrites).mock.calls).toEqual([['g9'], ['g7']])
  })

  it('refetches the data a bounded number of times for a burst of writes lasting seconds', () => {
    // A generation job or an agent: 60 writes over 2 seconds, against a key with 60 requests a minute.
    for (let i = 0; i < 60; i += 1) {
      applier.push(added('g1', 'event', `e${i}`))
      vi.advanceTimersByTime(2000 / 60)
    }
    vi.advanceTimersByTime(DATA_REFRESH_MS * 2)
    // The first change refreshes at once, then one every DATA_REFRESH_MS, the last trailing.
    const events = invalidated.filter((root) => root === 'events').length
    expect(events).toBeGreaterThanOrEqual(2)
    expect(events).toBeLessThanOrEqual(Math.ceil(2000 / DATA_REFRESH_MS) + 2)
  })

  it('keeps a steady agent stream well inside the key\'s 60 requests a minute', () => {
    // An event, then a link, every two seconds for five minutes: the shape of an MCP agent.
    for (let t = 0; t < 300_000; t += 2000) {
      applier.push(added('g1', 'event', `e${t}`))
      vi.advanceTimersByTime(1000)
      applier.push(added('g1', 'relationship', `r${t}`))
      vi.advanceTimersByTime(1000)
    }
    vi.advanceTimersByTime(60_000)
    const refetches = invalidated.filter((root) => root !== 'graphs')
    // The burst, then one token per DATA_REFRESH_TOKEN_MS, over the six minutes.
    expect(refetches.length).toBeLessThanOrEqual(DATA_REFRESH_BURST + Math.ceil(360_000 / DATA_REFRESH_TOKEN_MS))
    // The slow derived root is slower than the entities.
    const inference = invalidated.filter((root) => root === 'inference').length
    expect(inference).toBeLessThanOrEqual(Math.ceil(360_000 / DERIVED_REFRESH_MS) + 1)
  })

  it('shows a steady agent\'s changes within a few seconds for as long as it writes, with no stall', () => {
    // Every refetch time per root, and every change time per root: the delay is change -> next refetch.
    const refetchAt: Record<string, number[]> = { events: [], causal: [] }
    ;(queryClient.invalidateQueries as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      ((filters: { queryKey?: readonly unknown[] }) => {
        const root = String(filters?.queryKey?.[0])
        refetchAt[root]?.push(Date.now())
        return Promise.resolve()
      }) as unknown as QueryClient['invalidateQueries']
    )
    const start = Date.now()
    const changeAt: Record<string, number[]> = { events: [], causal: [] }
    for (let t = 0; t < 300_000; t += 2000) {
      applier.push(added('g1', 'event', `e${t}`))
      changeAt.events!.push(Date.now())
      changeAt.causal!.push(Date.now())
      vi.advanceTimersByTime(1000)
      applier.push(added('g1', 'relationship', `r${t}`))
      changeAt.causal!.push(Date.now())
      vi.advanceTimersByTime(1000)
    }
    vi.advanceTimersByTime(60_000)
    for (const root of ['events', 'causal']) {
      const refetches = refetchAt[root]!
      let worst = 0
      for (const at of changeAt[root]!) {
        // The first refetch that starts after the change was made (the window is gathered first).
        const next = refetches.find((r) => r >= at)
        expect(next).toBeDefined()
        worst = Math.max(worst, next! - at)
      }
      expect(worst, `${root} change-to-refetch delay`).toBeLessThanOrEqual(6_000)
      // And no long gap in the middle of the stream: the budget is spread, not spent up front.
      const during = refetches.filter((r) => r - start <= 300_000)
      for (let i = 1; i < during.length; i += 1) {
        expect(during[i]! - during[i - 1]!, `${root} gap`).toBeLessThanOrEqual(6_000)
      }
    }
  })

  it('never invalidates more than the burst plus the sustained rate in any minute, but catches up', () => {
    const times: number[] = []
    ;(queryClient.invalidateQueries as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      ((filters: { queryKey?: readonly unknown[] }) => {
        if (filters?.queryKey?.[0] !== 'graphs') times.push(Date.now())
        return Promise.resolve()
      }) as unknown as QueryClient['invalidateQueries']
    )
    // Many roots changing at every possible moment.
    for (let t = 0; t < 180_000; t += 500) {
      applier.push(added('g1', 'event', `e${t}`))
      applier.push(added('g1', 'arc', `a${t}`))
      applier.push(added('g1', 'relationship', `r${t}`))
      vi.advanceTimersByTime(500)
    }
    const cap = DATA_REFRESH_BURST + Math.ceil(60_000 / DATA_REFRESH_TOKEN_MS)
    for (const start of times) {
      const inMinute = times.filter((at) => at >= start && at < start + 60_000).length
      expect(inMinute).toBeLessThanOrEqual(cap)
    }
    // And a change is never lost: the roots still refresh once the budget makes room.
    const before = times.length
    vi.advanceTimersByTime(120_000)
    expect(times.length).toBeGreaterThanOrEqual(before)
    expect(times.length).toBeGreaterThan(30)
  })

  it('spends no budget on a root nothing is showing', () => {
    const quiet = new LiveChangeApplier({
      queryClient,
      sink,
      activeGraphId: () => active,
      clientId: 'tab-1',
      windowMs: 150,
      hasActiveQueries: (root) => root === 'events',
    })
    invalidated.length = 0
    // Far more causal changes than the budget: all are invalidated at the per-root interval, none held.
    for (let i = 0; i < 40; i += 1) {
      quiet.push(added('g1', 'relationship', `r${i}`))
      vi.advanceTimersByTime(DATA_REFRESH_MS)
    }
    expect(invalidated.filter((root) => root === 'causal').length).toBeGreaterThanOrEqual(35)
    quiet.dispose()
  })

  it('refreshes the data once more when the interval ends, so the view is never left behind the last change', () => {
    applier.push(added('g1', 'event', 'e1'))
    vi.advanceTimersByTime(150)
    applier.push(added('g1', 'event', 'e2'))
    vi.advanceTimersByTime(150)
    expect(invalidated.filter((root) => root === 'events')).toHaveLength(1)
    vi.advanceTimersByTime(DATA_REFRESH_MS)
    expect(invalidated.filter((root) => root === 'events')).toHaveLength(2)
    vi.advanceTimersByTime(DATA_REFRESH_MS * 5)
    expect(invalidated.filter((root) => root === 'events')).toHaveLength(2)
  })

  it('applies a burst once, rather than once per change', () => {
    for (let i = 0; i < 30; i += 1) {
      applier.push(added('g1', 'event', `e${i}`))
      vi.advanceTimersByTime(5)
    }
    vi.advanceTimersByTime(150)
    expect(invalidated.filter((root) => root === 'events')).toHaveLength(1)
    // And says it once, as a count.
    expect(sink.addNotices).toHaveBeenCalledTimes(1)
    expect(sink.addNotices).toHaveBeenCalledWith(['An agent (Claude) added 30 events to this graph'])
  })

  it('applies a steady stream within the window, not only when it stops', async () => {
    // The timeline is on screen: only the events are being watched.
    applier.dispose()
    applier = new LiveChangeApplier({
      queryClient,
      sink,
      activeGraphId: () => active,
      clientId: 'tab-1',
      windowMs: 150,
      hasActiveQueries: (root) => root === 'events',
    })
    for (let i = 0; i < 300; i += 1) {
      applier.push(added('g1', 'event', `e${i}`))
      await vi.advanceTimersByTimeAsync(20)
    }
    // 6 seconds of messages arriving every 20ms: announced about every 150ms,
    // refetched (and highlighted) every DATA_REFRESH_MS.
    expect(invalidated.filter((root) => root === 'events').length).toBeGreaterThanOrEqual(5)
    expect(sink.markFresh.mock.calls.length).toBeGreaterThanOrEqual(5)
  })

  it('highlights what arrived on the open graph, and says who changed what', async () => {
    applier.push(added('g1', 'event', 'e1'))
    applier.push(added('g1', 'arc', 'a1'))
    await vi.advanceTimersByTimeAsync(150)
    // One refetch brings each kind, so each kind is highlighted as its data arrives.
    const marked = sink.markFresh.mock.calls.flatMap((call) => call[0] as unknown[])
    expect(marked).toEqual(expect.arrayContaining([
      { type: 'event', id: 'e1' },
      { type: 'arc', id: 'a1' },
    ]))
    expect(sink.addNotices).toHaveBeenCalledWith(['An agent (Claude) added 1 event and 1 arc to this graph'])
  })

  it('shows a change landing two seconds after another within about a second, highlighted', async () => {
    // An agent's cadence: one call every 2 seconds.
    applier.push(added('g1', 'event', 'e1'))
    await vi.advanceTimersByTimeAsync(2000)
    invalidated.length = 0
    sink.markFresh.mockClear()
    applier.push(added('g1', 'event', 'e2'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(invalidated).toContain('events')
    expect(sink.markFresh.mock.calls.flatMap((call) => call[0] as unknown[])).toContainEqual({ type: 'event', id: 'e2' })
  })

  it('shows a change landing half a second after another within the interval, and highlights it then', async () => {
    applier.push(added('g1', 'event', 'e1'))
    await vi.advanceTimersByTimeAsync(500)
    sink.markFresh.mockClear()
    invalidated.length = 0
    applier.push(added('g1', 'event', 'e2'))
    await vi.advanceTimersByTimeAsync(150)
    // Held for the interval, not yet shown or highlighted...
    expect(invalidated).not.toContain('events')
    expect(sink.markFresh).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(DATA_REFRESH_MS)
    // ...and highlighted when the refetch that carries it finishes.
    expect(invalidated).toContain('events')
    expect(sink.markFresh.mock.calls.flatMap((call) => call[0] as unknown[])).toContainEqual({ type: 'event', id: 'e2' })
  })

  it('starts the highlight when the refetch finishes, not when the change arrives', async () => {
    let finish: () => void = () => undefined
    ;(queryClient.invalidateQueries as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      ((filters: { queryKey?: readonly unknown[] }) => {
        invalidated.push(String(filters?.queryKey?.[0]))
        return filters?.queryKey?.[0] === 'events' ? new Promise<void>((resolve) => (finish = resolve)) : Promise.resolve()
      }) as unknown as QueryClient['invalidateQueries']
    )
    applier.push(added('g1', 'event', 'e1'))
    await vi.advanceTimersByTimeAsync(150)
    expect(invalidated).toContain('events')
    expect(sink.markFresh).not.toHaveBeenCalled()
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(sink.markFresh).toHaveBeenCalledWith([{ type: 'event', id: 'e1' }])
  })

  it('highlights an item the minute\'s budget held back once it is finally delivered', async () => {
    // Spend the whole budget, across roots: three roots a second drain it faster than it refills.
    for (let i = 0; i < DATA_REFRESH_BURST; i += 1) {
      applier.push(added('g1', 'event', `warm${i}`))
      applier.push(added('g1', 'arc', `warm-a${i}`))
      applier.push(added('g1', 'relationship', `warm-r${i}`))
      await vi.advanceTimersByTimeAsync(DATA_REFRESH_MS + 100)
    }
    sink.markFresh.mockClear()
    applier.push(added('g1', 'event', 'late'))
    await vi.advanceTimersByTimeAsync(300)
    // Held by the budget: not delivered, so not highlighted yet.
    expect(sink.markFresh.mock.calls.flatMap((call) => call[0] as unknown[])).not.toContainEqual({ type: 'event', id: 'late' })
    await vi.advanceTimersByTimeAsync(DATA_REFRESH_TOKEN_MS * 4)
    expect(sink.markFresh.mock.calls.flatMap((call) => call[0] as unknown[])).toContainEqual({ type: 'event', id: 'late' })
  })

  it('does not highlight on a graph that is no longer open when the refetch finishes', async () => {
    applier.push(added('g1', 'event', 'e1'))
    await vi.advanceTimersByTimeAsync(0)
    active = 'g2'
    await vi.advanceTimersByTimeAsync(150)
    expect(sink.markFresh).not.toHaveBeenCalled()
  })

  it('names the graph when the cache knows it', () => {
    queryClient.setQueryData(['graphs', 'detail', 'g1'], { name: 'The Tide War' })
    applier.push(added('g1', 'event', 'e1'))
    vi.advanceTimersByTime(150)
    expect(sink.addNotices).toHaveBeenCalledWith(['An agent (Claude) added 1 event to “The Tide War”'])
  })

  it('does not highlight, or refetch the data of, another graph', () => {
    applier.push(added('g2', 'event', 'e1'))
    vi.advanceTimersByTime(150)
    expect(sink.markFresh).not.toHaveBeenCalled()
    expect(invalidated).toEqual(['graphs'])
  })

  it('does not announce or highlight the tab\'s own edits, but still refetches for them', async () => {
    // The origin is a tag any writer can send: it must not hide a change from the screen.
    applier.push(added('g1', 'event', 'e1', { origin: 'tab-1' }))
    await vi.advanceTimersByTimeAsync(500)
    expect(invalidated).toContain('events')
    expect(sink.markFresh).not.toHaveBeenCalled()
    expect(sink.addNotices).not.toHaveBeenCalled()
    // Another tab's edits are another writer's.
    applier.push(added('g1', 'event', 'e2', { origin: 'tab-2' }))
    await vi.advanceTimersByTimeAsync(DATA_REFRESH_MS + 150)
    expect(sink.markFresh).toHaveBeenCalled()
  })

  describe("the timeline's pages, which the tab's own event writes patch in place (#106)", () => {
    /** The events queries each 'events' refetch would read again. */
    function refetchedEvents(): string[][] {
      const calls = vi.mocked(queryClient.invalidateQueries).mock.calls
        .map(([filters]) => filters as { queryKey?: readonly unknown[]; predicate?: (q: unknown) => boolean })
        .filter((filters) => filters?.queryKey?.[0] === 'events')
      return calls.map((filters) =>
        queryClient.getQueryCache().findAll({ queryKey: ['events'] })
          .filter((query) => !filters.predicate || filters.predicate(query))
          .map((query) => String(query.queryKey[1]))
          .sort()
      )
    }

    beforeEach(() => {
      resetPatchedForTests()
      queryClient.setQueryData(['events', 'list', 'g1', { limit: 1000 }], [])
      queryClient.setQueryData(['events', 'sample', 'g1'], { events: [], total: 5000 })
      queryClient.setQueryData(['events', 'window', 'g1', 'a/b/c/d'], { events: [], inView: null })
    })

    it("leaves them be for the echo of the tab's own write, which patched them", async () => {
      notePatchedEvent('g1', 'e1')
      applier.push(added('g1', 'event', 'e1', { origin: 'tab-1' }))
      await vi.advanceTimersByTimeAsync(500)
      expect(refetchedEvents()).toEqual([['list']])
    })

    it('refetches them for anyone else, and for a tag naming this tab on an event it did not write', async () => {
      notePatchedEvent('g1', 'e1')
      applier.push(added('g1', 'event', 'e2', { origin: 'tab-1' }))
      await vi.advanceTimersByTimeAsync(500)
      applier.push(added('g1', 'event', 'e1'))
      await vi.advanceTimersByTimeAsync(DATA_REFRESH_MS + 500)
      // The tab's own echo and another writer's change in one refresh: all of it.
      applier.push(added('g1', 'event', 'e1', { origin: 'tab-1' }))
      applier.push(added('g1', 'event', 'e3', { origin: 'tab-2' }))
      await vi.advanceTimersByTimeAsync(DATA_REFRESH_MS + 500)
      expect(refetchedEvents()).toEqual([
        ['list', 'sample', 'window'],
        ['list', 'sample', 'window'],
        ['list', 'sample', 'window'],
      ])
    })
  })

  it('does not highlight a deletion', () => {
    applier.push(added('g1', 'event', 'e1', { operation: 'delete' }))
    vi.advanceTimersByTime(150)
    expect(sink.markFresh).not.toHaveBeenCalled()
    expect(invalidated).toContain('events')
    expect(sink.addNotices).toHaveBeenCalledWith(['An agent (Claude) removed 1 event from this graph'])
  })

  it('refetches the graph list for a graph made elsewhere', () => {
    applier.push({ kind: 'graph', graphId: 'g9', seq: ++seq, at: 'x', actor: { kind: 'cli' }, operation: 'create', name: 'Vael', summary: 'x' })
    vi.advanceTimersByTime(150)
    expect(invalidated).toEqual(['graphs'])
    expect(sink.addNotices).toHaveBeenCalledWith(['The command line created the graph “Vael”'])
  })

  describe('resync', () => {
    it('refetches everything for the open graph', () => {
      applier.resync('g1')
      expect(invalidated.sort()).toEqual(['arcs', 'causal', 'events', 'graphs', 'inference'])
    })

    it('refetches only the list for the graph list or another graph, and counts it against the throttle', () => {
      applier.resync('*')
      applier.resync('g2')
      expect(invalidated).toEqual(['graphs', 'graphs'])
      // The counts were just read: a write right after does not read them again.
      invalidated.length = 0
      applier.push(added('g1', 'event', 'e1'))
      vi.advanceTimersByTime(150)
      expect(invalidated).not.toContain('graphs')
    })
  })

  it('announces a generation run\'s end once per job, the later record replacing the earlier', () => {
    const ended = (message: string): LiveChange => ({
      kind: 'generation',
      graphId: 'g1',
      seq: ++seq,
      at: 'x',
      actor: { kind: 'generation', name: 'Timeline generation by Claude' },
      jobId: 'job-1',
      status: 'cancelled',
      progress: 40,
      message,
      summary: 'x',
    })
    applier.push(ended('Cancelled; 3 events stay'))
    vi.advanceTimersByTime(150)
    applier.push(ended('Cancelled; 4 events stay'))
    vi.advanceTimersByTime(150)
    expect(sink.addNotices).not.toHaveBeenCalled()
    expect(sink.setNotice.mock.calls).toEqual([
      ['generation:job-1', 'Timeline generation by Claude was cancelled: Cancelled; 3 events stay'],
      ['generation:job-1', 'Timeline generation by Claude was cancelled: Cancelled; 4 events stay'],
    ])
  })

  it('drops what is gathered when disposed', () => {
    applier.push(added('g1', 'event', 'e1'))
    applier.dispose()
    vi.advanceTimersByTime(500)
    expect(invalidated).toEqual([])
  })
})
