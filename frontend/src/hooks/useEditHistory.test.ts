import { describe, it, expect, vi } from 'vitest'
import { renderHook, act, fireEvent } from '@testing-library/react'
import { clearEditHistories, useEditHistory, type EditHistoryEntry } from './useEditHistory'
import { useGlobalStore } from '@/stores/globalStore'
import { currentAnnouncements, resetAnnouncements } from '@/components/a11y/announcer'
import * as queue from '@/offline/mutationQueue'
import { READS, setBrowserKey } from '@/test/browserKey'

const entry = (description: string, overrides: Partial<EditHistoryEntry> = {}): EditHistoryEntry => ({
  description,
  undo: vi.fn(async () => true),
  redo: vi.fn(async () => true),
  ...overrides,
})

describe('a queued change is said (#170)', () => {
  it('once as it is queued, and again only when it is known what became of it', () => {
    resetAnnouncements()
    let changed: () => void = () => undefined
    vi.spyOn(queue, 'subscribeMutationQueue').mockImplementation((listener) => {
      changed = listener as () => void
      return () => undefined
    })
    let waits: string | null = 'It is sent when you are back online'
    let dropped = false
    const { result } = renderHook(() => useEditHistory())
    const said = () => currentAnnouncements().map((line) => line.text)

    act(() => result.current.record(entry('created "A"', { queued: { waits: () => waits, dropped: () => dropped } })))
    expect(said()).toEqual(['Queued: created "A". It is sent when you are back online'])
    // Online, about to be sent: nothing to hear yet, though the line reads otherwise.
    waits = 'It is not sent yet'
    act(() => changed())
    expect(said()).toHaveLength(1)
    waits = null
    act(() => changed())
    // Sent: the line says so, and the connection's own says it aloud, for all of them.
    expect(result.current.lastMessage).toBe('created "A"')
    expect(said()).toHaveLength(1)

    waits = 'It is sent when you are back online'
    act(() => result.current.record(entry('created "B"', { queued: { waits: () => waits, dropped: () => dropped } })))
    waits = null
    dropped = true
    act(() => changed())
    act(() => changed())
    expect(said().slice(2)).toEqual(['Not saved: created "B"'])
    vi.restoreAllMocks()
  })
})

describe('useEditHistory', () => {
  it('undoes and redoes the latest edit, reporting each step', async () => {
    const { result } = renderHook(() => useEditHistory())
    const edit = entry('moved "Hastings"')

    act(() => result.current.record(edit))
    expect(result.current.canUndo).toBe(true)
    expect(result.current.lastMessage).toBe('moved "Hastings"')

    await act(() => result.current.undo())
    expect(edit.undo).toHaveBeenCalledTimes(1)
    expect(result.current.canUndo).toBe(false)
    expect(result.current.canRedo).toBe(true)
    expect(result.current.lastMessage).toBe('Undone: moved "Hastings"')

    await act(() => result.current.redo())
    expect(edit.redo).toHaveBeenCalledTimes(1)
    expect(result.current.canUndo).toBe(true)
    expect(result.current.lastMessage).toBe('Redone: moved "Hastings"')
  })

  it('drops what waits its turn, and an undo under way, with the history a new calendar ends (#177)', async () => {
    const { result } = renderHook(() => useEditHistory({ keepAs: 'graph', resetKey: 'vael' }))
    let finish!: (done: boolean) => void
    const under = entry('moved "The flood"', { undo: vi.fn(() => new Promise<boolean>((resolve) => (finish = resolve))) })
    const older = entry('moved "The rise"')
    act(() => result.current.record(older))
    act(() => result.current.record(under))
    let undoing!: Promise<unknown>
    act(() => {
      undoing = Promise.all([result.current.undo(), result.current.undo()])
    })
    act(() => clearEditHistories('other', 'Not this one.'))
    expect(result.current.canUndo).toBe(true)
    act(() => clearEditHistories('vael', 'This graph has a new calendar.'))
    // An edit made in the new calendar, while the old undo is still being answered.
    const next = entry('moved "The census"')
    act(() => result.current.record(next))
    await act(async () => {
      finish(true)
      await undoing
    })
    expect(older.undo).not.toHaveBeenCalled()
    expect(next.undo).not.toHaveBeenCalled()
    expect([result.current.canUndo, result.current.canRedo]).toEqual([true, false])
    expect(result.current.lastMessage).toBe('moved "The census"')
  })

  it('writes a description given as a function each time it is read, so its dates follow the calendar shown', async () => {
    let calendar = 'AR'
    const { result, rerender } = renderHook(() => useEditHistory())
    act(() => result.current.record({ ...entry(''), description: () => `moved "Hastings" to Thaw 4, 312 ${calendar}` }))
    expect(result.current.lastMessage).toBe('moved "Hastings" to Thaw 4, 312 AR')
    calendar = 'TC'
    rerender()
    expect(result.current.lastMessage).toBe('moved "Hastings" to Thaw 4, 312 TC')
    await act(() => result.current.undo())
    expect(result.current.lastMessage).toBe('Undone: moved "Hastings" to Thaw 4, 312 TC')
  })

  it('holds an undo back, with the reason, from a key that may no longer make its write (#178)', async () => {
    useGlobalStore.getState().clearErrors()
    const { result } = renderHook(() => useEditHistory())
    const edit = entry('deleted "Hastings"', { needs: 'write:events' })
    act(() => result.current.record(edit))
    expect(result.current.undoAccess.allowed).toBe(true)

    act(() => setBrowserKey(READS))
    expect(result.current.undoAccess).toMatchObject({ allowed: false, reason: expect.stringContaining('write:events') })
    await act(async () => void fireEvent.keyDown(document, { key: 'z', ctrlKey: true }))
    expect(edit.undo).not.toHaveBeenCalled()
    expect(useGlobalStore.getState().errors.map((e) => e.message)).toEqual([expect.stringContaining('write:events')])

    act(() => setBrowserKey([...READS, 'write:events']))
    await act(() => result.current.undo())
    expect(edit.undo).toHaveBeenCalledTimes(1)
    act(() => setBrowserKey(null))
  })

  it('keeps an edit whose undo was refused, so it can be retried', async () => {
    const { result } = renderHook(() => useEditHistory())
    act(() => result.current.record(entry('resized', { undo: vi.fn(async () => false) })))

    await act(() => result.current.undo())
    expect(result.current.canUndo).toBe(true)
    expect(result.current.canRedo).toBe(false)
  })

  /** An entry whose undo and redo wait to be let go. */
  const slow = (description: string) => {
    let release = () => {}
    const wait = () => new Promise<true>((resolve) => { release = () => resolve(true) })
    return { edit: entry(description, { undo: vi.fn(wait), redo: vi.fn(wait) }), release: () => act(async () => release()) }
  }

  it('takes a redo asked for while the only entry is being undone, and an undo while it is redone (#171)', async () => {
    const { result } = renderHook(() => useEditHistory())
    const { edit, release } = slow('moved "Hastings"')
    act(() => result.current.record(edit))
    const redo = () => act(async () => void fireEvent.keyDown(document, { key: 'z', ctrlKey: true, shiftKey: true }))
    const undo = () => act(async () => void fireEvent.keyDown(document, { key: 'z', ctrlKey: true }))

    await undo()
    expect(result.current.canRedo).toBe(true)
    await redo()
    expect(edit.redo).not.toHaveBeenCalled()
    await release()
    expect(edit.redo).toHaveBeenCalledTimes(1)
    await undo()
    await release()
    expect(edit.undo).toHaveBeenCalledTimes(2)
    await release()
    expect(result.current.canUndo).toBe(false)
    expect(result.current.canRedo).toBe(true)
  })

  it('keeps an edit made while an undo is under way, and drops the one undone', async () => {
    const { result } = renderHook(() => useEditHistory())
    const { edit: first, release } = slow('first')
    const during = entry('during')
    act(() => result.current.record(first))
    act(() => void result.current.undo())
    act(() => result.current.record(during))
    await release()
    // The edit made since ends what can be redone, as ever.
    expect(result.current.canRedo).toBe(false)
    await act(() => result.current.undo())
    expect(during.undo).toHaveBeenCalledTimes(1)
    expect(first.undo).toHaveBeenCalledTimes(1)
    expect(result.current.canUndo).toBe(false)
  })

  it('undoes one change per key, however quickly they are pressed, and stops where one is refused', async () => {
    const { result } = renderHook(() => useEditHistory())
    const oldest = entry('oldest')
    const refused = entry('refused', { undo: vi.fn(async () => ({ standAside: 'Not this one.' })) })
    const middle = entry('middle')
    const { edit: latest, release } = slow('latest')
    for (const edit of [oldest, refused, middle, latest]) act(() => result.current.record(edit))
    act(() => {
      for (let key = 0; key < 4; key++) fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true })
    })
    await release()
    expect(middle.undo).toHaveBeenCalledTimes(1)
    expect(result.current.lastMessage).toBe('Not this one.')
    expect(oldest.undo).not.toHaveBeenCalled()
    await act(() => result.current.undo())
    expect(oldest.undo).toHaveBeenCalledTimes(1)
  })

  it('goes on past an entry that throws', async () => {
    const { result } = renderHook(() => useEditHistory())
    const older = entry('older')
    act(() => result.current.record(older))
    act(() => result.current.record(entry('broken', { undo: vi.fn(async () => { throw new Error('boom') }) })))
    await act(() => result.current.undo())
    expect(result.current.lastMessage).toMatch(/^Nothing was undone/)
    await act(() => result.current.undo())
    expect(older.undo).toHaveBeenCalledTimes(1)
  })

  it('a new edit clears the redo stack', async () => {
    const { result } = renderHook(() => useEditHistory())
    act(() => result.current.record(entry('first')))
    await act(() => result.current.undo())
    expect(result.current.canRedo).toBe(true)

    act(() => result.current.record(entry('second')))
    expect(result.current.canRedo).toBe(false)
  })

  it('binds Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y, but not inside text fields or modal dialogs', async () => {
    const { result } = renderHook(() => useEditHistory())
    const edit = entry('moved')
    act(() => result.current.record(edit))

    const input = document.createElement('input')
    document.body.appendChild(input)
    fireEvent.keyDown(input, { key: 'z', ctrlKey: true })
    expect(edit.undo).not.toHaveBeenCalled()
    input.remove()

    const dialog = document.createElement('div')
    dialog.setAttribute('aria-modal', 'true')
    document.body.appendChild(dialog)
    fireEvent.keyDown(document, { key: 'z', ctrlKey: true })
    expect(edit.undo).not.toHaveBeenCalled()
    dialog.remove()

    await act(async () => {
      fireEvent.keyDown(document, { key: 'z', ctrlKey: true })
    })
    expect(edit.undo).toHaveBeenCalledTimes(1)

    await act(async () => {
      fireEvent.keyDown(document, { key: 'Z', ctrlKey: true, shiftKey: true })
    })
    expect(edit.redo).toHaveBeenCalledTimes(1)

    await act(async () => {
      fireEvent.keyDown(document, { key: 'z', metaKey: true })
    })
    expect(edit.undo).toHaveBeenCalledTimes(2)

    await act(async () => {
      fireEvent.keyDown(document, { key: 'y', ctrlKey: true })
    })
    expect(edit.redo).toHaveBeenCalledTimes(2)
  })

  it('discards the history when the reset key changes', () => {
    const { result, rerender } = renderHook(({ graph }) => useEditHistory({ resetKey: graph }), {
      initialProps: { graph: 'g1' },
    })
    act(() => result.current.record(entry('moved')))
    expect(result.current.canUndo).toBe(true)

    rerender({ graph: 'g2' })
    expect(result.current.canUndo).toBe(false)
    expect(result.current.lastMessage).toBeNull()
  })
})
