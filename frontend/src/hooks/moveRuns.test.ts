import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearMutationQueue, getQueuedMutations } from '@/offline/mutationQueue'
import { editsOnTheWay, resetEditsOnTheWayForTests } from '@/offline/onTheWay'
import { endMoveRuns, hasUnsavedMoves, moveInRun, RUN_GAP_MS, RUN_PAUSE_MS, RUN_SAVE_EVERY_MS, type MoveSteps } from './moveRuns'

/** A server that answers each write after `delay` ms, or refuses the places in `refuses`. */
function server(delay = 100, refuses: number[] = []) {
  const at = { held: 1910, sent: [] as number[], inFlight: 0, most: 0 }
  const parts: Array<{ from: number; to: number }> = []
  const failed: string[] = []
  const steps = (over: Partial<MoveSteps<number>> = {}): MoveSteps<number> => ({
    graphId: 'g',
    entityKey: 'event:e',
    same: (a, b) => a === b,
    laid: (to) => ({ body: { year: to } }),
    send: async (_from, to) => {
      at.sent.push(to)
      at.most = Math.max(at.most, ++at.inFlight)
      await new Promise((resolve) => setTimeout(resolve, delay))
      at.inFlight -= 1
      if (refuses.includes(to)) throw new Error(`no ${to}`)
      at.held = to
      return { delivery: 'sent' }
    },
    request: (_from, to) => ({ method: 'PUT', url: '/events/e', body: { year: to }, entityKey: 'event:e', graphId: 'g' }),
    read: () => undefined,
    saved: ({ from, to }, previous) => {
      const part = (previous as { from: number; to: number } | undefined) ?? { from, to }
      part.to = to
      if (!previous) parts.push(part)
      return part
    },
    failed: (error) => void failed.push((error as Error).message),
    ...over,
  })
  return { at, parts, failed, steps }
}

const drawn = () => (editsOnTheWay().slice(-1)[0]?.body as { year: number } | undefined)?.year

describe('a run of moves of one mark', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    clearMutationQueue()
  })
  afterEach(async () => {
    await vi.advanceTimersByTimeAsync(10_000)
    resetEditsOnTheWayForTests()
    clearMutationQueue()
    vi.useRealTimers()
  })

  it.each([0, 100, 240])('saves three presses %i ms apart as one change, the last place last', async (gap) => {
    const { at, parts, steps } = server()
    for (const year of [1911, 1912, 1913]) {
      void moveInRun(steps(), year - 1, year)
      expect(drawn()).toBe(year)
      await vi.advanceTimersByTimeAsync(gap)
    }
    await vi.advanceTimersByTimeAsync(1000)
    expect(at.held).toBe(1913)
    expect(at.sent).toEqual([1911, 1913])
    expect(parts).toEqual([{ from: 1910, to: 1913 }])
    expect(editsOnTheWay()).toEqual([])
  })

  it('writes a key held for two seconds twice, one write at a time, and a longer one now and then', async () => {
    const { at, parts, steps } = server(150)
    const hold = async (ms: number, from: number) => {
      const presses = Math.floor(ms / 33)
      for (let i = 1; i <= presses; i++) {
        void moveInRun(steps(), from + i - 1, from + i)
        await vi.advanceTimersByTimeAsync(33)
      }
      await vi.advanceTimersByTimeAsync(1500)
      return from + presses
    }
    const end = await hold(2000, 1910)
    expect([at.held, at.sent.length, at.most, parts.length]).toEqual([end, 2, 1, 1])
    at.sent.length = 0
    await hold(2 * RUN_SAVE_EVERY_MS + 500, end)
    expect([at.sent.length, at.most, parts.length]).toEqual([4, 1, 2])
  })

  it('makes a move after a pause a change of its own', async () => {
    const { at, parts, steps } = server()
    void moveInRun(steps(), 1910, 1911)
    await vi.advanceTimersByTimeAsync(RUN_GAP_MS + 50)
    void moveInRun(steps(), 1911, 1912)
    // At once: it is the first of its run.
    expect(at.sent).toEqual([1911, 1912])
    await vi.advanceTimersByTimeAsync(1000)
    expect(parts).toEqual([{ from: 1910, to: 1911 }, { from: 1911, to: 1912 }])
  })

  it('goes back to the last place saved when the last write fails, and says so once', async () => {
    const { at, parts, failed, steps } = server(100, [1912, 1913])
    for (const year of [1911, 1912]) void moveInRun(steps(), year - 1, year)
    await vi.advanceTimersByTimeAsync(RUN_PAUSE_MS + 10)
    // 1912 is on its way, and will be refused; so will what it had become by then.
    void moveInRun(steps(), 1912, 1913)
    await vi.advanceTimersByTimeAsync(2000)
    expect(at.sent).toEqual([1911, 1912, 1913])
    expect([at.held, failed, parts]).toEqual([1911, ['no 1913'], [{ from: 1910, to: 1911 }]])
    expect(editsOnTheWay()).toEqual([])
    expect(hasUnsavedMoves('g')).toBe(false)
  })

  it('goes on past a write that failed in the middle, without a word', async () => {
    const { at, parts, failed, steps } = server(400, [1911])
    for (const year of [1911, 1912, 1913]) void moveInRun(steps(), year - 1, year)
    await vi.advanceTimersByTimeAsync(2000)
    expect([at.sent, at.held, failed, parts]).toEqual([[1911, 1913], 1913, [], [{ from: 1910, to: 1913 }]])
  })

  it('keeps what waits in the offline queue a part of its own, begun where the last write left it', async () => {
    const { parts, steps } = server()
    const queued = async () => ({ delivery: 'queued' })
    void moveInRun(steps(), 1910, 1911)
    await vi.advanceTimersByTimeAsync(110)
    void moveInRun(steps({ send: queued }), 1911, 1912)
    await vi.advanceTimersByTimeAsync(300)
    void moveInRun(steps({ send: queued }), 1912, 1913)
    await vi.advanceTimersByTimeAsync(300)
    expect(parts).toEqual([{ from: 1910, to: 1911 }, { from: 1911, to: 1912 }, { from: 1912, to: 1913 }])
  })

  it('goes back to where someone else put it in between', async () => {
    const { parts, steps } = server()
    let read = 1910
    void moveInRun(steps({ read: () => read }), 1910, 1911)
    await vi.advanceTimersByTimeAsync(110)
    // A read that is behind (still 1910) is not someone else's change; 1950 is.
    void moveInRun(steps({ read: () => read }), 1911, 1912)
    await vi.advanceTimersByTimeAsync(RUN_PAUSE_MS + 110)
    expect(parts).toEqual([{ from: 1910, to: 1912 }])
    read = 1950
    void moveInRun(steps({ read: () => read }), 1912, 1913)
    await vi.advanceTimersByTimeAsync(1000)
    expect(parts).toEqual([{ from: 1910, to: 1912 }, { from: 1950, to: 1913 }])
  })

  it('ends at once when asked to, for an undo or another graph', async () => {
    const { at, steps } = server()
    for (const year of [1911, 1912]) void moveInRun(steps(), year - 1, year)
    expect(endMoveRuns('other')).toBeUndefined()
    const ended = endMoveRuns('g')
    await vi.advanceTimersByTimeAsync(200)
    expect(await ended).toBe(true)
    expect([at.sent, at.held]).toEqual([[1911, 1912], 1912])
    expect(endMoveRuns('g')).toBeUndefined()

    const refused = server(100, [1913])
    void moveInRun(refused.steps(), 1912, 1913)
    const none = endMoveRuns('g')
    await vi.advanceTimersByTimeAsync(200)
    expect(await none).toBe(false)
  })

  it('leaves what was not sent to the offline queue when the page closes', async () => {
    const { at, steps } = server()
    for (const year of [1911, 1912, 1913]) void moveInRun(steps(), year - 1, year)
    window.dispatchEvent(new Event('pagehide'))
    expect(getQueuedMutations().map(({ body, graphId, entityKey }) => ({ body, graphId, entityKey }))).toEqual([
      { body: { year: 1913 }, graphId: 'g', entityKey: 'event:e' },
    ])
    // Should the page live on, nothing is written over what waits.
    await vi.advanceTimersByTimeAsync(2000)
    expect(at.sent).toEqual([1911])
    // A page with nothing unsent leaves nothing.
    clearMutationQueue()
    void moveInRun(steps(), 1913, 1914)
    window.dispatchEvent(new Event('pagehide'))
    expect(getQueuedMutations()).toEqual([])
  })
})
