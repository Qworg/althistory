import { act, fireEvent, render, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { BULK_WRITE_EVENT } from '@/services/bulkWrites'
import { setTabGraphId } from '@/services/activeGraph'
import { enqueueMutation, removeMutation } from '@/offline/mutationQueue'
import { useGlobalStore } from '@/stores/globalStore'
import type { Arc } from '@/types'
import { useGraphEditHistory, useKeepGraphEditHistory } from './useGraphEditHistory'

const entry = (description: string, undo = vi.fn(async () => true as const)) => ({ description, undo, redo: async () => true })

describe('the graph’s one history', () => {
  it('is shared by the views open together, outlives one of them, and is undone once per key', async () => {
    const layout = renderHook(() => useKeepGraphEditHistory())
    const timeline = renderHook(() => useGraphEditHistory())
    const toolbar = renderHook(() => useGraphEditHistory())
    const older = entry('moved "A"')
    const latest = entry('created "B"')
    act(() => timeline.result.current.record(older))
    act(() => toolbar.result.current.record(latest))
    expect(timeline.result.current.lastMessage).toBe('created "B"')

    // Another view opens in its place.
    timeline.unmount()
    toolbar.unmount()
    const causal = renderHook(() => useGraphEditHistory())
    expect(causal.result.current.canUndo).toBe(true)

    render(<div />)
    await act(async () => {
      fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true })
    })
    expect(latest.undo).toHaveBeenCalledTimes(1)
    expect(older.undo).not.toHaveBeenCalled()
    causal.unmount()
    layout.unmount()
  })

  it('goes when an import changes the graph, and says how to take that back', () => {
    const layout = renderHook(() => useKeepGraphEditHistory())
    const view = renderHook(() => useGraphEditHistory())
    act(() => view.result.current.record(entry('moved "A"')))
    act(() => {
      window.dispatchEvent(new CustomEvent(BULK_WRITE_EVENT, { detail: { what: 'Imported into this graph', graphId: null } }))
    })
    expect(view.result.current.canUndo).toBe(false)
    expect(view.result.current.lastMessage).toMatch(/^Imported into this graph\. .*Versions/)
    // Events added a few at a time are several versions: the last one's predecessor holds most of them.
    act(() => {
      window.dispatchEvent(new CustomEvent(BULK_WRITE_EVENT, { detail: { what: 'Added the generated events', graphId: null, added: true } }))
    })
    expect(view.result.current.lastMessage).toMatch(/To take them back, open Versions and restore the version from before them\.$/)
    view.unmount()
    layout.unmount()
  })

  it('says a change is queued only until it is sent', () => {
    const view = renderHook(() => useGraphEditHistory())
    const create = () => ({ delivery: 'queued' as const, mutation: enqueueMutation({ method: 'POST', url: '/events', graphId: null }) })
    const [sent, refused] = [create(), create()]
    act(() => view.result.current.recorded.queued('create "A"', sent))
    expect(view.result.current.lastMessage).toBe('Queued: create "A". It is not sent yet.')
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    expect(view.result.current.lastMessage).toBe('Queued: create "A". It is not sent yet.')
    act(() => useGlobalStore.setState({ isOnline: false }))
    expect(view.result.current.lastMessage).toBe('Queued: create "A". It is sent when you are back online.')
    online.mockRestore()
    act(() => useGlobalStore.setState({ isOnline: true }))
    // Sent, whatever else still waits.
    act(() => removeMutation(sent.mutation.id, { sent: true }))
    expect(view.result.current.lastMessage).toBeNull()
    act(() => view.result.current.recorded.queued('create "B"', refused))
    act(() => removeMutation(refused.mutation.id))
    expect(view.result.current.lastMessage).toBe('Not saved: create "B"')
    view.unmount()
  })

  it('says that an edit, or taking one back, is queued for as long as its write waits', async () => {
    const view = renderHook(() => useGraphEditHistory())
    let waits: string | null = 'It is not sent yet'
    let dropped = false
    const queued = { waits: () => waits, dropped: () => dropped }
    act(() => view.result.current.record({ description: 'moved "A"', queued, undo: async () => ({ queued }), redo: async () => ({ queued }) }))
    expect(view.result.current.lastMessage).toBe('Queued: moved "A". It is not sent yet')
    await act(() => view.result.current.undo())
    expect(view.result.current.lastMessage).toBe('Undone: moved "A". Queued: it is not sent yet')
    await act(() => view.result.current.redo())
    expect(view.result.current.lastMessage).toBe('Redone: moved "A". Queued: it is not sent yet')
    waits = null
    view.rerender()
    expect(view.result.current.lastMessage).toBe('Redone: moved "A"')
    dropped = true
    view.rerender()
    expect(view.result.current.lastMessage).toBe('Redo not saved: moved "A"')
    await act(() => view.result.current.undo())
    expect(view.result.current.lastMessage).toBe('Undo not saved: moved "A"')
    act(() => view.result.current.record({ description: 'moved "B"', queued, undo: async () => true, redo: async () => true }))
    expect(view.result.current.lastMessage).toBe('Not saved: moved "B"')
    view.unmount()
  })

  it('offers an undo that was not saved again, when that is known while another one runs', async () => {
    const view = renderHook(() => useGraphEditHistory())
    const waiting = enqueueMutation({ method: 'PUT', url: '/events/a', graphId: null })
    let stands = false
    let finish = () => {}
    const slow = () => new Promise<boolean>((resolve) => (finish = () => resolve(true)))
    act(() => view.result.current.record({ ...entry('moved "A"'), undo: slow }))
    act(() => view.result.current.record({ ...entry('moved "B"'), stands: () => stands }))
    await act(() => view.result.current.undo())
    let running = Promise.resolve()
    act(() => void (running = view.result.current.undo()))
    act(() => {
      stands = true
      removeMutation(waiting.id)
    })
    await act(async () => {
      finish()
      await running
    })
    expect(view.result.current.canUndo).toBe(true)
    view.unmount()
  })

  it('drops an entry that stood aside, says why, and leaves the one before it for the next Undo', async () => {
    const view = renderHook(() => useGraphEditHistory())
    const older = entry('moved "A"')
    act(() => view.result.current.record(older))
    act(() => view.result.current.record({ description: 'edited "B"', undo: async () => ({ standAside: 'Not this one.' }), redo: async () => true }))
    await act(() => view.result.current.undo())
    expect(view.result.current.lastMessage).toBe('Not this one.')
    expect(older.undo).not.toHaveBeenCalled()
    expect(view.result.current.canRedo).toBe(false)
    await act(() => view.result.current.undo())
    expect(older.undo).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it('does not take a change made in another graph into its own', () => {
    act(() => setTabGraphId('g1'))
    const view = renderHook(() => useGraphEditHistory())
    const inFirst = view.result.current
    act(() => setTabGraphId('g2'))
    // Writes begun in the first graph end after the second was opened.
    act(() => inFirst.record(entry('moved "A"')))
    act(() => inFirst.recorded.queued('create "A"', { delivery: 'sent', value: null }))
    act(() => view.result.current.recordedIn('g1').arcCreated({ name: 'A' } as Arc))
    expect(view.result.current.canUndo).toBe(false)
    expect(view.result.current.lastMessage).toBeNull()
    act(() => view.result.current.recordedIn('g2').arcCreated({ name: 'B' } as Arc))
    expect(view.result.current.lastMessage).toBe('created the arc "B"')
    view.unmount()
    act(() => setTabGraphId(null))
  })
})
