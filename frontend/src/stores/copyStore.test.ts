import { describe, it, expect, beforeEach } from 'vitest'
import { AxisDate, axisOf } from '@althistory/calendar'
import { COPY_STORAGE_KEY, useCopyStore } from './copyStore'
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
