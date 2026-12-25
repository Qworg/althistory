import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { useFocusAfterSelection } from './lostFocus'

/** A canvas with marks, and a panel that goes with the selection, as the views have them. */
function View() {
  const [marks, setMarks] = useState(['a', 'b'])
  const [selected, setSelected] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  useFocusAfterSelection(
    selected,
    (id) => document.getElementById(`mark-${id}`),
    () => document.getElementById('canvas')
  )
  return (
    <>
      <input aria-label="Filter" />
      <div id="canvas" tabIndex={-1} data-testid="canvas">
        {marks.map((id) => (
          <button key={id} id={`mark-${id}`} onClick={() => setSelected(id)}>{`Mark ${id}`}</button>
        ))}
      </div>
      <button onClick={() => setMarks(['b'])}>Read again</button>
      {selected && (
        <aside>
          <button onClick={() => setSelected(null)}>Close</button>
          <button onClick={() => setConfirming(true)}>Delete</button>
          <button onClick={() => setTimeout(() => setSelected(null), 0)}>Gone in a moment</button>
        </aside>
      )}
      {confirming && (
        <ConfirmDialog
          isOpen
          title="Delete event"
          message="Delete it?"
          confirmLabel="Confirm"
          onConfirm={() => {
            setConfirming(false)
            setSelected(null)
          }}
          onCancel={() => setConfirming(false)}
        />
      )}
    </>
  )
}

const press = async (name: string) => {
  act(() => screen.getByRole('button', { name }).focus())
  await userEvent.keyboard('{Enter}')
}

describe('focus after a selection is cleared', () => {
  it('goes to the mark that was selected when the button that had it goes with the panel', async () => {
    render(<View />)
    await press('Mark a')
    await press('Close')
    expect(screen.getByRole('button', { name: 'Mark a' })).toHaveFocus()
  })

  it('goes to the canvas after a click, so no mark is lit up as if pointed at', async () => {
    render(<View />)
    await press('Mark a')
    await userEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.getByTestId('canvas')).toHaveFocus()
  })

  it('goes on to the canvas when a deleted item’s mark goes a moment later', async () => {
    render(<View />)
    await press('Mark a')
    await press('Delete')
    await press('Confirm')
    expect(screen.getByRole('button', { name: 'Mark a' })).toHaveFocus()
    act(() => screen.getByRole('button', { name: 'Read again' }).click())
    expect(screen.getByTestId('canvas')).toHaveFocus()
  })

  it('stays where it is while that is still there', async () => {
    const { rerender } = render(<View />)
    await press('Mark a')
    await press('Gone in a moment')
    act(() => screen.getByRole('textbox', { name: 'Filter' }).focus())
    await act(() => new Promise((resolve) => setTimeout(resolve, 5)))
    rerender(<View />)
    expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Filter' })).toHaveFocus()
  })
})
