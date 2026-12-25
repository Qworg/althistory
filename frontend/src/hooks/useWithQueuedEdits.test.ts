import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearMutationQueue, enqueueMutation, MUTATION_QUEUE_ENTRY_PREFIX, removeMutation } from '@/offline/mutationQueue'
import { toMetadataPatch } from '@/offline/metadataPatch'
import type { Event } from '@/types'
import { byTime } from './useTimelineEvents'
import { useWithQueuedEdits } from './useWithQueuedEdits'

const event = (id: string, timestamp: string): Event => ({ id, description: id, actor: 'A', target: 'B', timestamp, created_at: '', updated_at: '', metadata: { datePrecision: 'year', keep: 1 } })
const served = [event('a', '1900-01-01T00:00:00.000Z'), event('b', '1950-01-01T00:00:00.000Z')]
const queue = (id: string, timestamp: string, graphId = 'g1') =>
  enqueueMutation({ method: 'PUT', url: `/events/${id}`, entityKey: `event:${id}`, graphId, body: { timestamp }, metadataPatch: toMetadataPatch({ datePrecision: undefined }) })
const show = (updatedAt = 1) =>
  renderHook(({ records, at, graphId }) => useWithQueuedEdits('event', graphId, records, at), { initialProps: { records: served, at: updatedAt, graphId: 'g1' } })
const LATER = () => Date.now() + 1000

describe('useWithQueuedEdits', () => {
  beforeEach(() => clearMutationQueue())
  afterEach(() => clearMutationQueue())

  it('gives the records as they are, and no other array, when nothing waits', () => {
    queue('a', '1910-01-01T00:00:00.000Z', 'g2')
    const view = show()
    expect(view.result.current).toBe(served)
    act(() => void queue('zz', '1910-01-01T00:00:00.000Z', 'g2'))
    view.rerender({ records: served, at: 2, graphId: 'g1' })
    expect(view.result.current).toBe(served)
  })

  it('lays the edits over their record alone, the latest last', () => {
    queue('a', '1910-01-01T00:00:00.000Z')
    const view = show()
    act(() => void queue('a', '1920-01-01T00:00:00.000Z'))
    expect(view.result.current[0]).toEqual({ ...served[0], timestamp: '1920-01-01T00:00:00.000Z', metadata: { keep: 1 } })
    expect(view.result.current[1]).toBe(served[1])
  })

  it('keeps an edit that was sent until the records are read again', () => {
    const [first, second] = [queue('a', '1910-01-01T00:00:00.000Z'), queue('a', '1920-01-01T00:00:00.000Z')]
    const view = show()
    act(() => removeMutation(first.id, { sent: true }))
    act(() => removeMutation(second.id, { sent: true }))
    expect(view.result.current[0]!.timestamp).toBe('1920-01-01T00:00:00.000Z')
    // Read again: someone else has put it back since, and that is what is shown.
    view.rerender({ records: served, at: LATER(), graphId: 'g1' })
    expect(view.result.current).toBe(served)
  })

  it('takes an edit off that was dropped here or in another tab', () => {
    const [first, second] = [queue('a', '1910-01-01T00:00:00.000Z'), queue('b', '1920-01-01T00:00:00.000Z')]
    const view = show()
    act(() => removeMutation(first.id))
    expect(view.result.current[0]).toBe(served[0])
    const key = `${MUTATION_QUEUE_ENTRY_PREFIX}${second.id}`
    localStorage.removeItem(key)
    act(() => void window.dispatchEvent(new StorageEvent('storage', { key, oldValue: '{}', newValue: null })))
    expect(view.result.current).toBe(served)
  })

  it('takes the edits of the graph opened, whose events may have the same ids', () => {
    queue('a', '1910-01-01T00:00:00.000Z')
    queue('b', '1960-01-01T00:00:00.000Z', 'g2')
    const view = show()
    view.rerender({ records: served, at: 1, graphId: 'g2' })
    expect(view.result.current.map((e) => e.timestamp)).toEqual(['1900-01-01T00:00:00.000Z', '1960-01-01T00:00:00.000Z'])
  })

  it('orders by date where a queued move went past what a Date holds', () => {
    queue('b', '-300000-01-01T00:00:00.000Z')
    expect(byTime(show().result.current).map(({ id }) => id)).toEqual(['b', 'a'])
  })
})
