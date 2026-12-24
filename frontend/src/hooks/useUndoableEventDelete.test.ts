import { describe, it, expect, vi, beforeEach } from 'vitest'
import { setTabGraphId } from '@/services/activeGraph'
import { renderHook, act } from '@testing-library/react'
import type { EditHistoryEntry } from './useEditHistory'
import type { CausalRelationship, Event } from '@/types'

const deleteEvent = vi.fn()
const restoreEvent = vi.fn()

vi.mock('@/hooks/useAPI', () => ({
  useDeleteEvent: () => ({ mutateAsync: deleteEvent }),
  useRestoreEvent: () => ({ mutateAsync: restoreEvent }),
}))

import { useUndoableEventDelete } from './useUndoableEventDelete'
import type { QueuedWrite } from '@/offline/waiting'
import { clearMutationQueue, enqueueMutation } from '@/offline/mutationQueue'
import { apiClient } from '@/services/api'
import { useGlobalStore } from '@/stores/globalStore'

/** The notices on screen, from the real store. */
const messages = () => useGlobalStore.getState().errors.map((e) => e.message)

const event: Event = {
  id: 'e1',
  description: 'Babbage completes the Engine',
  actor: 'Charles Babbage',
  target: 'Royal Society',
  timestamp: '1843-11-20T00:00:00.000Z',
  created_at: '',
  updated_at: '',
  metadata: { arcId: 'arc1', confidence: 0.9 },
}

const link = (id: string, cause: string, effect: string): CausalRelationship => ({
  id,
  cause_event_id: cause,
  effect_event_id: effect,
  weight: 0.8,
  evidence: 'e',
  confidence: 0.7,
  relationship_type: 'direct',
  created_at: '',
  updated_at: '',
})

/** What the server answers when some links cannot come back. */
const back = (...lost: Array<[cause: string, effect: string]>) => ({
  event,
  links: [],
  lostLinks: lost.map(([causeEventId, effectEventId], i) => ({
    id: `l${i}`,
    causeEventId,
    effectEventId,
    reason: 'the event at the other end no longer exists',
  })),
})

describe('useUndoableEventDelete', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useGlobalStore.setState({ errors: [] })
    deleteEvent.mockReset().mockResolvedValue({ delivery: 'sent', value: undefined })
    restoreEvent.mockReset().mockResolvedValue(back())
    // The restored event as it is now, read before a redo: as it came back, unless a test says.
    vi.spyOn(apiClient.events, 'getById').mockImplementation(async (id) => ({ ...event, id }))
    vi.spyOn(apiClient.causal, 'getRelationships').mockResolvedValue([])
  })

  it('records a delete that undo takes back under the same id, and redo removes again', async () => {
    const record = vi.fn<(entry: EditHistoryEntry) => void>()
    const { result } = renderHook(() => useUndoableEventDelete(record))
    const links = [link('l1', 'e0', 'e1'), link('l2', 'e1', 'e2'), link('l3', 'e8', 'e9')]

    await act(() => result.current(event, links, []))
    expect(deleteEvent).toHaveBeenCalledWith({ id: 'e1' })
    const entry = record.mock.calls[0]![0]
    expect(entry.description).toBe('deleted "Babbage completes the Engine" and its 2 causal links')

    for (let round = 1; round <= 2; round++) {
      await expect(entry.undo()).resolves.toBe(true)
      expect(restoreEvent).toHaveBeenCalledTimes(round)
      expect(restoreEvent).toHaveBeenLastCalledWith({ id: 'e1' })
      await expect(entry.redo()).resolves.toBe(true)
      expect(deleteEvent).toHaveBeenLastCalledWith({ id: 'e1' })
    }
    expect(messages()).toEqual([])
  })

  it('does not try while offline, and says so', async () => {
    const record = vi.fn<(entry: EditHistoryEntry) => void>()
    const { result } = renderHook(() => useUndoableEventDelete(record))
    await act(() => result.current(event, [], []))
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await expect(record.mock.calls[0]![0].undo()).resolves.toBe(false)
    online.mockRestore()
    expect(restoreEvent).not.toHaveBeenCalled()
    expect(messages()).toEqual(['You are offline, so the deletion cannot be undone yet.'])
  })

  it('says when the event could not go back into its arc', async () => {
    restoreEvent.mockResolvedValue({ ...back(), releasedFromArc: 'arc1' })
    const record = vi.fn<(entry: EditHistoryEntry) => void>()
    const { result } = renderHook(() => useUndoableEventDelete(record))
    await act(() => result.current(event, [], []))
    await record.mock.calls[0]![0].undo()
    expect(messages()).toEqual([
      '"Babbage completes the Engine" is back, but not in its arc, which was deleted or no longer covers its date.',
    ])
  })

  it('sends the delete, its undo and its redo to the graph the event was in', async () => {
    const record = vi.fn<(entry: EditHistoryEntry) => void>()
    const { result } = renderHook(() => useUndoableEventDelete(record))
    await act(() => result.current(event, [], [], 'g1'))
    const entry = record.mock.calls[0]![0]
    await entry.undo()
    await entry.redo()
    expect(deleteEvent.mock.calls).toEqual([[{ id: 'e1', graphId: 'g1' }], [{ id: 'e1', graphId: 'g1' }]])
    expect(restoreEvent).toHaveBeenCalledExactlyOnceWith({ id: 'e1', graphId: 'g1' })
  })

  it('records nothing for a delete that is queued, and says what is', async () => {
    deleteEvent.mockResolvedValue({ delivery: 'queued', mutation: {} })
    const record = vi.fn()
    const queued = vi.fn()
    const { result } = renderHook(() => useUndoableEventDelete(record, queued))
    await act(() => result.current(event, [], []))
    expect(record).not.toHaveBeenCalled()
    expect(queued).toHaveBeenCalledExactlyOnceWith('delete "Babbage completes the Engine"', { delivery: 'queued', mutation: {} })
  })

  it('names the links that could not come back by both ends and direction, and why', async () => {
    // The graph's events, as the view's query holds them (#95: the store holds none).
    const graphEvents = [{ ...event, id: 'e2', description: 'Lovelace publishes her notes' }]
    restoreEvent.mockResolvedValue(back(['e1', 'e2'], ['e0', 'e1']))
    const record = vi.fn<(entry: EditHistoryEntry) => void>()
    const { result } = renderHook(() => useUndoableEventDelete(record))
    await act(() => result.current(event, [link('l1', 'e1', 'e2'), link('l3', 'e0', 'e1')], graphEvents))
    await expect(record.mock.calls[0]![0].undo()).resolves.toBe(true)
    expect(messages()).toEqual([
      '"Babbage completes the Engine" is back, but 2 of its causal links could not be restored: ' +
        '"Babbage completes the Engine" \u2192 "Lovelace publishes her notes" (the event at the other end no longer exists), ' +
        'e0 \u2192 "Babbage completes the Engine" (the event at the other end no longer exists).',
    ])
  })

  it('names the first 3 missing links and counts the rest', async () => {
    restoreEvent.mockResolvedValue(back(...Array.from({ length: 12 }, (_, i): [string, string] => ['e1', `x${i}`])))
    const record = vi.fn<(entry: EditHistoryEntry) => void>()
    const { result } = renderHook(() => useUndoableEventDelete(record))
    await act(() => result.current(event, [], []))
    await record.mock.calls[0]![0].undo()
    const message = messages()[0]!
    expect(message).toContain('12 of its causal links could not be restored')
    expect(message).toContain('\u2192 x2 (')
    expect(message).toContain(', and 9 more')
    expect(message).not.toContain('x3')
  })

  it('takes the "weren\'t restored" notice down when the event is deleted again, and when a later undo restores everything', async () => {
    restoreEvent.mockResolvedValueOnce(back(['e1', 'e2']))
    const record = vi.fn<(entry: EditHistoryEntry) => void>()
    const { result } = renderHook(() => useUndoableEventDelete(record))
    await act(() => result.current(event, [link('l1', 'e1', 'e2')], []))
    const entry = record.mock.calls[0]![0]
    await entry.undo()
    expect(messages()).toHaveLength(1)
    await entry.redo()
    expect(messages()).toHaveLength(0)
    await entry.undo()
    expect(messages()).toHaveLength(0)

    // Undo-with-a-loss, then another undo cycle that restores every link.
    restoreEvent.mockResolvedValueOnce(back(['e1', 'e2']))
    await entry.redo()
    await entry.undo()
    expect(messages()).toHaveLength(1)
    await entry.redo()
    await entry.undo()
    expect(messages()).toHaveLength(0)
  })

  it('clears its lasting notices when the open graph changes', async () => {
    restoreEvent.mockResolvedValue(back(['e1', 'e2']))
    const record = vi.fn<(entry: EditHistoryEntry) => void>()
    const { result } = renderHook(() => useUndoableEventDelete(record))
    await act(() => result.current(event, [link('l1', 'e1', 'e2')], []))
    await record.mock.calls[0]![0].undo()
    expect(messages()).toHaveLength(1)
    act(() => {
      window.dispatchEvent(new CustomEvent('graph-switched', { detail: { graphId: 'g2' } }))
    })
    expect(messages()).toHaveLength(0)
  })

  it('announces a repeated identical failure again instead of staying silent', async () => {
    restoreEvent.mockRejectedValue(new Error('Internal error'))
    const record = vi.fn<(entry: EditHistoryEntry) => void>()
    const { result } = renderHook(() => useUndoableEventDelete(record))
    await act(() => result.current(event, [], []))
    const entry = record.mock.calls[0]![0]
    await entry.undo()
    const first = useGlobalStore.getState().errors[0]!.id
    await entry.undo()
    const errors = useGlobalStore.getState().errors
    expect(errors).toHaveLength(1)
    expect(errors[0]!.id).not.toBe(first)
  })

  it('gives each failed restore its own notice, in its own words, with no doubled stop', async () => {
    restoreEvent.mockRejectedValue(
      Object.assign(new Error('Saving the event was refused because too many requests were sent. Try again shortly.'), {
        status: 429,
        refusal: 'x',
      }),
    )
    const record = vi.fn<(entry: EditHistoryEntry) => void>()
    const { result } = renderHook(() => useUndoableEventDelete(record))
    await act(() => result.current(event, [], []))
    await act(() => result.current({ ...event, id: 'e2', description: 'Second event' }, [], []))
    await record.mock.calls[0]![0].undo()
    await record.mock.calls[1]![0].undo()
    const all = messages()
    expect(all).toHaveLength(2)
    expect(all[0]).toContain('"Babbage completes the Engine" could not be restored: the server is busy')
    expect(all[1]).toContain('"Second event" could not be restored')
    for (const m of all) {
      expect(m).toContain('It is still in Version history.')
      expect(m).not.toContain('..')
    }
  })

  it('has no doubled stop when the restore fails for another reason', async () => {
    restoreEvent.mockRejectedValue(new Error('disk full.'))
    const record = vi.fn<(entry: EditHistoryEntry) => void>()
    const { result } = renderHook(() => useUndoableEventDelete(record))
    await act(() => result.current(event, [], []))
    await record.mock.calls[0]![0].undo()
    const message = messages()[0]!
    expect(message).toContain('could not be restored: disk full. It is still')
    expect(message).not.toContain('..')
  })

  describe('lasting notices and the graph they belong to', () => {
    beforeEach(() => localStorage.setItem('active_graph_id', 'g1'))

    it('gives each history entry its own notice, even when two events read the same', async () => {
      restoreEvent.mockResolvedValue(back(['e1', 'e2']))
      const record = vi.fn<(entry: EditHistoryEntry) => void>()
      const { result } = renderHook(() => useUndoableEventDelete(record))
      await act(() => result.current(event, [link('l1', 'e1', 'e2')], []))
      await act(() => result.current({ ...event, id: 'e5' }, [link('l5', 'e5', 'e2')], []))
      const [first, second] = [record.mock.calls[0]![0], record.mock.calls[1]![0]]
      await first.undo()
      await second.undo()
      // Same description, same text; still two notices, one per entry.
      expect(messages()).toHaveLength(2)
      restoreEvent.mockResolvedValue(back())
      await first.redo()
      // The first entry's step took down only its own.
      expect(messages()).toHaveLength(1)
    })

    it('takes down every kind of notice the entry left when its next step goes through', async () => {
      restoreEvent.mockRejectedValueOnce(new Error('Internal error'))
      const record = vi.fn<(entry: EditHistoryEntry) => void>()
      const { result } = renderHook(() => useUndoableEventDelete(record))
      await act(() => result.current(event, [link('l1', 'e1', 'e2')], []))
      const entry = record.mock.calls[0]![0]
      await entry.undo()
      expect(messages()[0]).toContain('could not be restored: Internal error')
      restoreEvent.mockResolvedValueOnce(back(['e1', 'e2']))
      await entry.undo()
      // The failure notice is gone; the "other end no longer exists" one stands.
      expect(messages()).toHaveLength(1)
      expect(messages()[0]).toContain('no longer exists')
      await entry.redo()
      expect(messages()).toHaveLength(0)
    })

    it('removes them when another graph is opened, even with no undo hook mounted', async () => {
      restoreEvent.mockResolvedValue(back(['e1', 'e2']))
      const record = vi.fn<(entry: EditHistoryEntry) => void>()
      const { result, unmount } = renderHook(() => useUndoableEventDelete(record))
      await act(() => result.current(event, [link('l1', 'e1', 'e2')], []))
      await record.mock.calls[0]![0].undo()
      expect(messages()).toHaveLength(1)
      unmount()
      act(() => setTabGraphId('g2'))
      expect(messages()).toHaveLength(0)
    })

    it('keeps the list of missing links when a redo is refused, since the event is still back', async () => {
      restoreEvent.mockResolvedValue(back(['e1', 'e2']))
      const record = vi.fn<(entry: EditHistoryEntry) => void>()
      const { result } = renderHook(() => useUndoableEventDelete(record))
      await act(() => result.current(event, [link('l1', 'e1', 'e2'), link('l2', 'e1', 'e3')], []))
      const entry = record.mock.calls[0]![0]
      await entry.undo()
      const stateNotice = messages()[0]!
      expect(stateNotice).toContain("could not be restored")
      deleteEvent.mockRejectedValueOnce(Object.assign(new Error('busy'), { status: 429, refusal: 'x' }))
      await expect(entry.redo()).resolves.toBe(false)
      // The state notice stands; the failure is told next to it.
      expect(messages()).toContain(stateNotice)
      expect(messages().some((m) => m.includes('could not be deleted again'))).toBe(true)
      // A redo that goes through takes the state notice down.
      await expect(entry.redo()).resolves.toBe(true)
      expect(messages()).toHaveLength(0)
    })

    it('leaves another graph\'s notices alone only when they belong to the graph that was opened', async () => {
      restoreEvent.mockResolvedValue(back(['e1', 'e2']))
      const record = vi.fn<(entry: EditHistoryEntry) => void>()
      const { result } = renderHook(() => useUndoableEventDelete(record))
      await act(() => result.current(event, [link('l1', 'e1', 'e2')], []))
      await record.mock.calls[0]![0].undo()
      expect(messages()).toHaveLength(1)
      // The event says the graph it belongs to is the one now open: nothing to remove.
      act(() => {
        window.dispatchEvent(new CustomEvent('graph-switched', { detail: { graphId: 'g1' } }))
      })
      expect(messages()).toHaveLength(1)
    })

    it('a redo that is only queued offline takes the "is back" notice down and says so', async () => {
      restoreEvent.mockResolvedValue(back(['e1', 'e2']))
      const record = vi.fn<(entry: EditHistoryEntry) => void>()
      const { result } = renderHook(() => useUndoableEventDelete(record))
      await act(() => result.current(event, [link('l1', 'e1', 'e2')], []))
      const entry = record.mock.calls[0]![0]
      await entry.undo()
      expect(messages()[0]).toContain('is back')
      const mutation = enqueueMutation({ method: 'DELETE', url: '/events/e1', entityKey: 'event:e1', graphId: null })
      deleteEvent.mockResolvedValueOnce({ delivery: 'queued', mutation })
      const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      const redone = (await entry.redo()) as { queued: QueuedWrite }
      expect(redone.queued.waits()).toBe('It is sent when you are back online')
      expect(messages()).toEqual(['You are offline; it will be deleted again when you reconnect.'])
      online.mockRestore()
      expect(redone.queued.dropped()).toBe(false)
      clearMutationQueue()
      expect(redone.queued.waits()).toBeNull()
      expect(redone.queued.dropped()).toBe(true)
    })

    it('takes the "is back" notice down when the restored event is deleted by another route', async () => {
      restoreEvent.mockResolvedValue(back(['e1', 'e2']))
      const record = vi.fn<(entry: EditHistoryEntry) => void>()
      const { result } = renderHook(() => useUndoableEventDelete(record))
      await act(() => result.current(event, [link('l1', 'e1', 'e2')], []))
      await record.mock.calls[0]![0].undo()
      expect(messages()).toHaveLength(1)
      // The person deletes the restored event directly (a new history entry).
      await act(() => result.current(event, [], []))
      expect(messages()).toHaveLength(0)
    })

    it('does not post a notice for an undo that finishes after another graph was opened', async () => {
      let release: (value: unknown) => void = () => undefined
      restoreEvent.mockReturnValue(new Promise((resolve) => (release = resolve)))
      const record = vi.fn<(entry: EditHistoryEntry) => void>()
      const { result } = renderHook(() => useUndoableEventDelete(record))
      // A link that is lost: without the guard this would post a notice.
      await act(() => result.current(event, [link('l1', 'e1', 'e2')], []))
      const pending = record.mock.calls[0]![0].undo()
      setTabGraphId('g2')
      release(back(['e1', 'e2']))
      await pending
      expect(messages()).toHaveLength(0)
    })
  })

  it('takes an event that is already back as undone, and says so plainly', async () => {
    restoreEvent.mockRejectedValue(
      Object.assign(new Error('Event e1 is in the graph: there is nothing to restore'), { status: 409 })
    )
    const record = vi.fn<(entry: EditHistoryEntry) => void>()
    const { result } = renderHook(() => useUndoableEventDelete(record))
    await act(() => result.current(event, [], []))
    const entry = record.mock.calls[0]![0]
    await expect(entry.undo()).resolves.toBe(true)
    expect(useGlobalStore.getState().errors).toMatchObject([
      { type: 'info', message: '"Babbage completes the Engine" is already back in the graph.' },
    ])
    // Deleted again, it is not.
    await expect(entry.redo()).resolves.toBe(true)
    expect(messages()).toEqual([])
  })

  it('does not call a refusal a network error, nor name the event by its id', async () => {
    restoreEvent.mockRejectedValue(
      Object.assign(new Error("No deletion of an event with ID e1 was found in the graph's history"), { status: 404 })
    )
    const record = vi.fn<(entry: EditHistoryEntry) => void>()
    const { result } = renderHook(() => useUndoableEventDelete(record))
    await act(() => result.current(event, [], []))
    // It never will come back, so it goes: the changes before it can still be undone.
    await expect(record.mock.calls[0]![0].undo()).resolves.toEqual({ standAside: expect.stringContaining('could not be restored') })
    expect(useGlobalStore.getState().errors).toMatchObject([
      {
        type: 'request',
        message: '"Babbage completes the Engine" could not be restored: the graph has no record of its deletion.',
      },
    ])
  })

  describe('a redo', () => {
    const undone = async () => {
      restoreEvent.mockResolvedValue({ ...back(), links: ['l1'] })
      const record = vi.fn<(entry: EditHistoryEntry) => void>()
      const { result } = renderHook(() => useUndoableEventDelete(record))
      await act(() => result.current(event, [link('l1', 'e0', 'e1')], [], 'g1'))
      const entry = record.mock.calls[0]![0]
      expect(await entry.undo()).toBe(true)
      deleteEvent.mockClear()
      return entry
    }
    const changed = { standAside: 'Nothing was redone: "Babbage completes the Engine" has been changed elsewhere since.' }

    it('deletes it again only as the undo left it, in the graph it was in', async () => {
      const entry = await undone()
      const getById = vi.spyOn(apiClient.events, 'getById').mockResolvedValue({ ...event, metadata: { ...event.metadata, arcId: 'other' } })
      expect(await entry.redo()).toEqual(changed)
      getById.mockResolvedValue({ ...event, actor: 'Theirs' })
      expect(await entry.redo()).toEqual(changed)
      getById.mockResolvedValue(event)
      const links = vi.spyOn(apiClient.causal, 'getRelationships').mockResolvedValue([link('l1', 'e0', 'e1'), link('theirs', 'e1', 'e2')])
      expect(await entry.redo()).toEqual(changed)
      links.mockResolvedValue([{ ...link('l1', 'e0', 'e1'), evidence: 'theirs' }])
      expect(await entry.redo()).toEqual(changed)
      expect(deleteEvent).not.toHaveBeenCalled()

      links.mockResolvedValue([link('l1', 'e0', 'e1'), link('elsewhere', 'e8', 'e9')])
      expect(await entry.redo()).toBe(true)
      expect(deleteEvent).toHaveBeenCalledExactlyOnceWith({ id: 'e1', graphId: 'g1' })
      for (const call of getById.mock.calls) expect(call).toEqual(['e1', { graphId: 'g1' }])
      for (const call of links.mock.calls) expect(call).toEqual([{ graphId: 'g1' }])
    })

    it('waits when it cannot be read, rather than delete it unseen', async () => {
      const entry = await undone()
      vi.spyOn(apiClient.causal, 'getRelationships').mockRejectedValue(new Error('busy'))
      setTabGraphId('g1')
      expect(await entry.redo()).toBe(false)
      expect(deleteEvent).not.toHaveBeenCalled()
      expect(messages().join()).toContain('could not be read')
    })
  })

  describe('after an attempt that failed', () => {
    const fail = (status: number, message = 'Network Error') => Object.assign(new Error(message), { status })
    const deleted = async (links: CausalRelationship[] = []) => {
      const record = vi.fn<(entry: EditHistoryEntry) => void>()
      const { result } = renderHook(() => useUndoableEventDelete(record))
      await act(() => result.current(event, links, []))
      return record.mock.calls[0]![0]
    }

    it('takes a restore whose answer was lost for done, and deletes the event again', async () => {
      const entry = await deleted([link('l1', 'e0', 'e1')])
      restoreEvent.mockRejectedValueOnce(fail(0)).mockRejectedValueOnce(fail(409, 'there is nothing to restore'))
      vi.spyOn(apiClient.events, 'getById').mockResolvedValue(event)
      vi.spyOn(apiClient.causal, 'getRelationships').mockResolvedValue([link('l1', 'e0', 'e1')])
      expect(await entry.undo()).toBe(false)
      expect(useGlobalStore.getState().errors).toMatchObject([{ type: 'network' }])
      expect(await entry.undo()).toBe(true)
      expect(messages()).toEqual([])
      expect(await entry.redo()).toBe(true)
    })

    it.each([
      ['edited it', { ...event, actor: 'Theirs' }, [link('l1', 'e0', 'e1')]],
      ['linked it', event, [link('l1', 'e0', 'e1'), link('theirs', 'e1', 'e2')]],
      ['edited its link', event, [{ ...link('l1', 'e0', 'e1'), evidence: 'theirs' }]],
    ])('does not delete the event again when someone else brought it back and %s', async (_what, now, touching) => {
      const entry = await deleted([link('l1', 'e0', 'e1')])
      restoreEvent.mockRejectedValueOnce(fail(409, 'there is nothing to restore'))
      vi.spyOn(apiClient.events, 'getById').mockResolvedValue(now)
      vi.spyOn(apiClient.causal, 'getRelationships').mockResolvedValue(touching)
      deleteEvent.mockClear()
      expect(await entry.undo()).toBe(true)
      expect(await entry.redo()).toEqual({ standAside: 'Nothing was redone: "Babbage completes the Engine" has been changed elsewhere since.' })
      expect(deleteEvent).not.toHaveBeenCalled()
    })

    it('waits while earlier changes are not sent, the deletion perhaps among them', async () => {
      const entry = await deleted()
      enqueueMutation({ method: 'PUT', url: '/events/e9', entityKey: 'event:e9', graphId: null })
      restoreEvent.mockClear()
      expect(await entry.undo()).toBe(false)
      expect(restoreEvent).not.toHaveBeenCalled()
      expect(messages()).toEqual(['Earlier changes are still waiting to be sent, so the deletion cannot be undone yet.'])
      clearMutationQueue()
      expect(await entry.undo()).toBe(true)
    })

    it('says which links are not back, when the answer that would have said so was lost', async () => {
      const entry = await deleted([link('l1', 'e0', 'e1')])
      restoreEvent.mockRejectedValueOnce(fail(0)).mockRejectedValueOnce(fail(409, 'there is nothing to restore'))
      await entry.undo()
      expect(await entry.undo()).toBe(true)
      expect(messages()).toEqual(['"Babbage completes the Engine" is back, but without 1 of its causal links.'])
    })

    it('takes a delete whose answer was lost for done, but not one someone else made', async () => {
      const entry = await deleted()
      await entry.undo()
      const getById = vi.spyOn(apiClient.events, 'getById')
      deleteEvent.mockRejectedValueOnce(fail(504, 'Gateway Timeout'))
      expect(await entry.redo()).toBe(false)
      getById.mockRejectedValue(fail(404, 'not found'))
      expect(await entry.redo()).toBe(true)
      expect(messages()).toEqual([])

      getById.mockResolvedValue(event)
      await entry.undo()
      getById.mockRejectedValue(fail(404, 'not found'))
      expect(await entry.redo()).toEqual({ standAside: expect.stringContaining('no longer exists') })
    })

    it.each(['undo', 'redo'] as const)('keeps the %s on the first server error, and drops it on the second, saying so', async (step) => {
      const entry = await deleted()
      if (step === 'redo') await entry.undo()
      const write = step === 'undo' ? restoreEvent : deleteEvent
      write.mockRejectedValueOnce(fail(500, 'It broke. Try again.')).mockRejectedValueOnce(fail(500, 'It broke. Try again.'))
      expect(await entry[step]()).toBe(false)
      expect(messages().join()).toContain('Try again')
      expect(await entry[step]()).toEqual({ standAside: expect.stringContaining('the server failed twice, so it was dropped') })
      expect(messages().join()).not.toContain('Try again')
    })
  })
})
