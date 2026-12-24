import { act, fireEvent, render, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { BULK_WRITE_EVENT } from '@/services/bulkWrites'
import { useGlobalStore } from '@/stores/globalStore'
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
    view.unmount()
    layout.unmount()
  })

  it('says a change is queued only until it is sent', () => {
    const view = renderHook(() => useGraphEditHistory())
    act(() => useGlobalStore.setState({ pendingMutationCount: 1 }))
    act(() => view.result.current.recorded.queued('create "A"'))
    expect(view.result.current.lastMessage).toBe('Queued: create "A". It is sent when you are back online.')
    act(() => useGlobalStore.setState({ pendingMutationCount: 0 }))
    expect(view.result.current.lastMessage).toBeNull()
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
})
