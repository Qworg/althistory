import { describe, it, expect, beforeEach, vi } from 'vitest'
import { AxisDate, axisOf } from '@althistory/calendar'
import { COPY_STORAGE_KEY, mergeCopies, useCopyStore } from './copyStore'
import { CopyOperation } from '@/types'

/**
 * The copies are kept across a page reload (#47): a reload mid-copy used to
 * lose the progress panel's entry while the copy carried on on the server.
 */

const running = (id: string, extra: Partial<CopyOperation> = {}): CopyOperation => ({
  id,
  name: `Copy ${id}`,
  type: 'full',
  status: 'in_progress',
  progress: 30,
  created_at: '2026-11-30T00:00:00Z',
  parameters: {},
  ...extra,
})

describe('the copy store across a reload', () => {
  beforeEach(() => {
    useCopyStore.getState().stopAllPolling()
    localStorage.clear()
    useCopyStore.setState({ activeOperations: [], completedOperations: [], pollingIntervals: new Map() })
  })

  it('keeps the running and the ended copies, and no polling interval', async () => {
    useCopyStore.getState().addOperation(running('a'))
    useCopyStore.getState().addOperation(running('b', { status: 'completed', progress: 100 }))
    const stored = localStorage.getItem(COPY_STORAGE_KEY)
    expect(stored).toBeTruthy()
    expect(stored).not.toContain('pollingIntervals')

    const saved = stored!
    useCopyStore.setState({ activeOperations: [], completedOperations: [] })
    localStorage.setItem(COPY_STORAGE_KEY, saved)
    await useCopyStore.persist.rehydrate()

    expect(useCopyStore.getState().activeOperations.map((op) => op.id)).toEqual(['a'])
    expect(useCopyStore.getState().completedOperations.map((op) => op.id)).toEqual(['b'])
  })

  it('brings a time range back as the same moments, deep time included', async () => {
    const start = new AxisDate(-3_000_000_000_000_000n) // ~95 million years ago: no plain Date reaches it
    const end = new Date('1914-07-28T00:00:00.000Z')
    useCopyStore.getState().addOperation(running('deep', { type: 'time_range', parameters: { timeRange: { start, end } } }))
    const saved = localStorage.getItem(COPY_STORAGE_KEY)!
    useCopyStore.setState({ activeOperations: [] })
    localStorage.setItem(COPY_STORAGE_KEY, saved)
    await useCopyStore.persist.rehydrate()

    const range = useCopyStore.getState().activeOperations[0]!.parameters.timeRange!
    expect(axisOf(range.start)).toBe(-3_000_000_000_000_000n)
    expect(axisOf(range.end)).toBe(BigInt(end.getTime()))
  })

  it('drops entries that are not copies, and never restores an ended copy as running', async () => {
    localStorage.setItem(
      COPY_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        state: {
          activeOperations: [running('ok'), { id: 7 }, null, running('ended', { status: 'cancelled' }), running('odd', { status: 'exploded' as never })],
          completedOperations: 'not a list',
        },
      })
    )
    await useCopyStore.persist.rehydrate()
    expect(useCopyStore.getState().activeOperations.map((op) => op.id)).toEqual(['ok'])
    expect(useCopyStore.getState().completedOperations).toEqual([])
  })

  it('survives storage that is not JSON', async () => {
    useCopyStore.getState().addOperation(running('before'))
    localStorage.setItem(COPY_STORAGE_KEY, '{not json')
    await expect(useCopyStore.persist.rehydrate()).resolves.toBeUndefined()
    // Nothing read back; what the page holds is left as it was.
    expect(useCopyStore.getState().activeOperations.map((op) => op.id)).toEqual(['before'])
  })
})

describe('cancelling', () => {
  beforeEach(() => {
    localStorage.clear()
    useCopyStore.setState({ activeOperations: [], completedOperations: [], pollingIntervals: new Map() })
  })

  it('marks a running copy cancelling, and drops the mark once it has ended', () => {
    useCopyStore.getState().addOperation(running('c'))
    useCopyStore.getState().markCancelling('c')
    expect(useCopyStore.getState().activeOperations[0]).toMatchObject({ id: 'c', cancelling: true })

    useCopyStore.getState().updateOperation('c', { status: 'cancelled', cancelling: true })
    expect(useCopyStore.getState().activeOperations).toEqual([])
    const ended = useCopyStore.getState().completedOperations[0]!
    expect(ended.status).toBe('cancelled')
    expect(ended.cancelling).toBeUndefined()
  })

  it('leaves the lists alone for a copy it does not know', () => {
    const before = useCopyStore.getState().activeOperations
    useCopyStore.getState().markCancelling('nobody')
    expect(useCopyStore.getState().activeOperations).toBe(before)
  })
})

describe('two tabs', () => {
  beforeEach(() => {
    useCopyStore.getState().stopAllPolling()
    localStorage.clear()
    useCopyStore.setState({ activeOperations: [], completedOperations: [], clearedAt: undefined, pollingIntervals: new Map() })
  })

  /** What another tab writing its own lists looks like to this one. */
  async function otherTabWrites(state: object): Promise<void> {
    localStorage.setItem(COPY_STORAGE_KEY, JSON.stringify({ version: 1, state }))
    // The store's own listener reads it in; nothing here rehydrates for it.
    let hydrated = false
    const done = useCopyStore.persist.onFinishHydration(() => (hydrated = true))
    window.dispatchEvent(new StorageEvent('storage', { key: COPY_STORAGE_KEY }))
    await vi.waitFor(() => expect(hydrated).toBe(true))
    done()
  }

  it('keeps both tabs\' copies when the other tab writes, and writes both back', async () => {
    useCopyStore.getState().addOperation(running('mine'))
    await otherTabWrites({ activeOperations: [running('theirs')], completedOperations: [] })
    expect(useCopyStore.getState().activeOperations.map((op) => op.id).sort()).toEqual(['mine', 'theirs'])

    useCopyStore.getState().updateOperation('mine', { progress: 40 })
    const stored = JSON.parse(localStorage.getItem(COPY_STORAGE_KEY)!).state.activeOperations.map((op: CopyOperation) => op.id)
    expect(stored.sort()).toEqual(['mine', 'theirs'])
  })

  it('takes the other tab\'s word that a copy ended, and the further progress of a running one', async () => {
    useCopyStore.getState().addOperation(running('a', { progress: 10 }))
    useCopyStore.getState().addOperation(running('b', { progress: 60 }))
    await otherTabWrites({
      activeOperations: [running('b', { progress: 20 })],
      completedOperations: [running('a', { status: 'completed', progress: 100, completed_at: '2026-11-30T02:00:00Z' })],
    })
    expect(useCopyStore.getState().activeOperations).toEqual([expect.objectContaining({ id: 'b', progress: 60 })])
    expect(useCopyStore.getState().completedOperations).toEqual([expect.objectContaining({ id: 'a', status: 'completed' })])
  })

  it('does not bring back what either tab cleared', async () => {
    useCopyStore.getState().addOperation(running('old', { status: 'failed', completed_at: '2026-11-30T01:00:00Z' }))
    await otherTabWrites({ activeOperations: [], completedOperations: [], clearedAt: '2026-11-30T01:30:00Z' })
    expect(useCopyStore.getState().completedOperations).toEqual([])

    useCopyStore.getState().clearCompletedOperations()
    const cleared = useCopyStore.getState().clearedAt!
    await otherTabWrites({ activeOperations: [], completedOperations: [running('older', { status: 'completed', completed_at: '2026-01-01T00:00:00Z' })] })
    expect(useCopyStore.getState().completedOperations).toEqual([])
    expect(useCopyStore.getState().clearedAt).toBe(cleared)
  })

  it('merges in any order to the same lists, keeping only this tab\'s own cancel mark', () => {
    const one = { activeOperations: [running('x', { progress: 5 })], completedOperations: [running('y', { status: 'cancelled' })] }
    const two = { activeOperations: [running('x', { progress: 9, cancelling: true }), running('z')], completedOperations: [] }
    const summary = (lists: ReturnType<typeof mergeCopies>) => ({
      active: lists.activeOperations.map((op) => `${op.id}:${op.progress}`).sort(),
      completed: lists.completedOperations.map((op) => op.id),
    })
    expect(summary(mergeCopies(one, two))).toEqual(summary(mergeCopies(two, one)))
    expect(mergeCopies(one, two).activeOperations.find((op) => op.id === 'x')).toEqual(expect.not.objectContaining({ cancelling: true }))
    expect(mergeCopies(two, one).activeOperations.find((op) => op.id === 'x')).toMatchObject({ progress: 9, cancelling: true })
  })

  it('never shares a cancel mark, so one tab taking it back is not undone by another', async () => {
    useCopyStore.getState().addOperation(running('c'))
    useCopyStore.getState().markCancelling('c')
    expect(localStorage.getItem(COPY_STORAGE_KEY)).not.toContain('cancelling')
    // Another tab wrote the same copy, running, as it sees it: this tab's mark stays this tab's.
    await otherTabWrites({ activeOperations: [running('c', { progress: 50 })], completedOperations: [] })
    expect(useCopyStore.getState().activeOperations[0]).toMatchObject({ progress: 50, cancelling: true })
    useCopyStore.getState().markCancelling('c', false)
    await otherTabWrites({ activeOperations: [running('c', { progress: 60, cancelling: true } as Partial<CopyOperation>)], completedOperations: [] })
    expect(useCopyStore.getState().activeOperations[0]!.cancelling).toBeUndefined()
  })

  it('clears by the latest end in the list, so a copy that ends after the clear stays', async () => {
    useCopyStore.getState().addOperation(running('e1', { status: 'completed', completed_at: '2026-11-30T05:00:00.000Z' }))
    useCopyStore.getState().clearCompletedOperations()
    expect(useCopyStore.getState().clearedAt).toBe('2026-11-30T05:00:00.000Z')
    await otherTabWrites({
      activeOperations: [],
      completedOperations: [
        running('e1', { status: 'completed', completed_at: '2026-11-30T05:00:00.000Z' }),
        running('e2', { status: 'completed', completed_at: '2026-11-30T05:00:01.000Z' }),
      ],
    })
    expect(useCopyStore.getState().completedOperations.map((op) => op.id)).toEqual(['e2'])
  })
})

describe('storage that misbehaves', () => {
  beforeEach(() => {
    useCopyStore.getState().stopAllPolling()
    localStorage.clear()
    useCopyStore.setState({ activeOperations: [], completedOperations: [], pollingIntervals: new Map() })
  })

  it('never lets a full quota break an action', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    try {
      expect(() => useCopyStore.getState().addOperation(running('q'))).not.toThrow()
      expect(() => useCopyStore.getState().updateOperation('q', { status: 'completed' })).not.toThrow()
      expect(useCopyStore.getState().completedOperations.map((op) => op.id)).toEqual(['q'])
    } finally {
      setItem.mockRestore()
    }
  })

  it('leaves out fields a panel could not show, and a calendar that does not check out', async () => {
    localStorage.setItem(
      COPY_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        state: {
          activeOperations: [
            { ...running('odd'), error_message: { nested: true }, progress: 'lots', type: 'sideways', sourceCalendar: { calendars: 'nope' }, parameters: { filter: { actors: 'Ann' }, timeRange: { start: 'soon', end: 3 } } },
          ],
          completedOperations: [],
        },
      })
    )
    await useCopyStore.persist.rehydrate()
    const restored = useCopyStore.getState().activeOperations.find((op) => op.id === 'odd')!
    expect(restored.error_message).toBeUndefined()
    expect(restored.progress).toBe(0)
    expect(restored.type).toBe('full')
    expect(restored.sourceCalendar).toBeUndefined()
    expect(restored.parameters).toEqual({ filter: {} })
  })
})
