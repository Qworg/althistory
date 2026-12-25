import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { EditHistory } from '@/hooks/useEditHistory'
import { EditStatusBar } from './EditStatusBar'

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
    expect(screen.getByRole('status')).toHaveFocus()
  })

  it('hands focus on when undoing closes the sheet it was in, and takes it from nowhere else', async () => {
    const { rerender } = render(<Page inSheet shown={history()} />)
    await userEvent.click(screen.getByRole('button', { name: /Undo/ }))
    rerender(<Page inSheet={false} shown={history({ lastMessage: 'Undone: created "A"' })} />)
    expect(screen.getByRole('status')).toHaveFocus()
    expect(screen.getByRole('status')).toHaveTextContent('Undone: created "A"')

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
    expect(screen.getByRole('status')).not.toHaveFocus()
  })
})
