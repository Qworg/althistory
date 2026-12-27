import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EditHistory } from '@/hooks/useEditHistory'
import { EditStatusBar, PINNED_MS } from './EditStatusBar'

const access = { allowed: true } as EditHistory['undoAccess']
const history = (over: Partial<EditHistory> = {}): EditHistory => ({
  record: vi.fn(),
  amend: vi.fn(),
  undo: vi.fn(async () => {}),
  redo: vi.fn(async () => {}),
  clear: vi.fn(),
  canUndo: true,
  canRedo: false,
  undoAccess: access,
  redoAccess: access,
  lastMessage: 'created "A"',
  ...over,
})

/** The two places the bar can be: in the sheet of a selection, or under the canvas. */
function Page({ inSheet, shown }: { inSheet: boolean; shown: EditHistory }) {
  return (
    <>
      <button type="button">Elsewhere</button>
      {!inSheet && <EditStatusBar history={shown} />}
      {inSheet && (
        <aside>
          <EditStatusBar history={shown} />
        </aside>
      )}
    </>
  )
}

describe('EditStatusBar', () => {
  it('keeps focus on the status line when Undo has nothing more to take back', async () => {
    const { rerender } = render(<EditStatusBar history={history()} />)
    await userEvent.click(screen.getByRole('button', { name: /Undo/ }))
    rerender(<EditStatusBar history={history({ canUndo: false, canRedo: true, lastMessage: 'Undone: created "A"' })} />)
    expect(screen.getByRole('group', { name: 'Latest change' })).toHaveFocus()
  })

  it('hands focus on when undoing closes the sheet it was in, and takes it from nowhere else', async () => {
    const { rerender } = render(<Page inSheet shown={history()} />)
    await userEvent.click(screen.getByRole('button', { name: /Undo/ }))
    rerender(<Page inSheet={false} shown={history({ lastMessage: 'Undone: created "A"' })} />)
    expect(screen.getByRole('group', { name: 'Latest change' })).toHaveFocus()
    expect(screen.getByRole('group', { name: 'Latest change' })).toHaveTextContent('Undone: created "A"')

    act(() => screen.getByRole('button', { name: 'Elsewhere' }).focus())
    rerender(<Page inSheet shown={history()} />)
    expect(screen.getByRole('button', { name: 'Elsewhere' })).toHaveFocus()
  })

  it('does not take focus later, when the bar that had it went with its view', async () => {
    const { rerender } = render(<Page inSheet shown={history()} />)
    await userEvent.click(screen.getByRole('button', { name: /Undo/ }))
    rerender(<Page inSheet shown={history({ lastMessage: null })} />)
    await act(async () => {})
    rerender(<Page inSheet={false} shown={history()} />)
    expect(screen.getByRole('group', { name: 'Latest change' })).not.toHaveFocus()
  })
})

// #182: on a phone the line, and the only Undo there, was behind the tab bar.
describe('EditStatusBar on a phone', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())
  const bar = () => screen.getByTestId('edit-status').parentElement!

  it('pins each new line above the phone’s bars for a while, then lets it rest in its place', () => {
    const { rerender } = render(<EditStatusBar history={history()} />)
    expect(bar()).toHaveClass('max-lg:sticky')
    expect(bar().className).toMatch(/max-lg:bottom-\[calc\(4\.25rem.*--notices-h/)
    act(() => void vi.advanceTimersByTime(PINNED_MS))
    expect(bar()).not.toHaveClass('max-lg:sticky')
    rerender(<EditStatusBar history={history({ lastMessage: 'Undone: created "A"' })} />)
    expect(bar()).toHaveClass('max-lg:sticky')
  })

  // Pinned there, it lay over the sheet's buttons, with Undo where Edit was.
  // Scrolling the sheet to it took the place from under a finger.
  it('sticks to the top of the inspector’s sheet for a while instead, and leaves its scroll alone', () => {
    const sheet = (lastMessage: string) => (
      <aside data-testid="sheet">
        <EditStatusBar inSheet history={history({ lastMessage })} />
      </aside>
    )
    const { rerender } = render(sheet('created "A"'))
    const box = screen.getByTestId('sheet')
    act(() => void vi.advanceTimersByTime(PINNED_MS))
    expect(bar()).not.toHaveClass('sticky')
    expect(box.style.scrollPaddingTop).toBe('')
    box.scrollTop = 120
    rerender(sheet('changed "A"'))
    expect(box.scrollTop).toBe(120)
    expect(bar()).toHaveClass('sticky', 'top-0')
    expect(bar().className).not.toMatch(/max-lg:sticky|bottom-/)
    // What Tab moves to is kept clear of it, as long as it sticks.
    expect(box.style.scrollPaddingTop).toBe('8px')
    act(() => void vi.advanceTimersByTime(PINNED_MS))
    expect(bar()).not.toHaveClass('sticky')
    expect(box.style.scrollPaddingTop).toBe('')
  })

  it('gives the words a row of their own, and no keys to a finger', () => {
    render(<EditStatusBar history={history()} />)
    expect(screen.getByTestId('edit-status')).toHaveClass('basis-full')
    for (const name of [/^Undo/, /^Redo/]) {
      expect(screen.getByRole('button', { name }).querySelector('kbd')).toHaveClass('[@media(pointer:coarse)]:hidden')
    }
  })
})
