import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EditHistory } from '@/hooks/useEditHistory'
import { EditStatusBar, PINNED_MS } from './EditStatusBar'

const history = (lastMessage: string | null) =>
  ({ lastMessage, canUndo: true, canRedo: false, undo: vi.fn(), redo: vi.fn(), undoAccess: { allowed: true }, redoAccess: { allowed: true } }) as unknown as EditHistory

// #182: on a phone the line, and the only Undo there, was behind the tab bar.
describe('EditStatusBar', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())
  const line = () => screen.getByTestId('edit-status').parentElement!

  it('pins each new line above the phone’s bars for a while, then lets it rest in its place', () => {
    const { rerender } = render(<EditStatusBar history={history('moved “A” to 1852')} />)
    expect(line()).toHaveClass('max-lg:sticky')
    expect(line().className).toMatch(/max-lg:bottom-\[calc\(4\.25rem.*--notices-h/)
    act(() => void vi.advanceTimersByTime(PINNED_MS))
    expect(line()).not.toHaveClass('max-lg:sticky')
    rerender(<EditStatusBar history={history('undid it')} />)
    expect(line()).toHaveClass('max-lg:sticky')
  })

  it('gives the words a row of their own on a phone, and no keys to a finger', () => {
    render(<EditStatusBar history={history('moved “A” to 1852')} />)
    expect(screen.getByTestId('edit-status')).toHaveClass('basis-full')
    for (const name of ['Undo', 'Redo']) {
      expect(screen.getByRole('button', { name: new RegExp(`^${name}`) }).querySelector('kbd')).toHaveClass('[@media(pointer:coarse)]:hidden')
    }
  })
})
