import { describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useDiscardGuard } from './useDiscardGuard'

const QUESTION = 'Discard your changes?'

function Form({ dirty, onClose }: { dirty: boolean; onClose: () => void }) {
  const { requestClose, dialog } = useDiscardGuard(dirty, onClose)
  return (
    <>
      <button onClick={requestClose}>Cancel</button>
      {dialog}
    </>
  )
}

describe('useDiscardGuard', () => {
  it('closes at once when nothing was typed, and asks when something was', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const { rerender } = render(<Form dirty={false} onClose={onClose} />)
    await user.click(screen.getByText('Cancel'))
    expect(onClose).toHaveBeenCalledTimes(1)
    rerender(<Form dirty onClose={onClose} />)
    await user.click(screen.getByText('Cancel'))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.getByText(QUESTION)).toBeInTheDocument()
  })

  it('takes its question away when the form closes under it, and does not ask it of the next form', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Form dirty onClose={() => {}} />)
    await user.click(screen.getByText('Cancel'))
    // The save it was asked during went through: the form closed.
    act(() => rerender(<Form dirty={false} onClose={() => {}} />))
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument()
    rerender(<Form dirty onClose={() => {}} />)
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument()
  })
})
