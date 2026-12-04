/**
 * What every dialog shares through useDialog: one page scroll lock however
 * dialogs stack and unmount, focus back to an SVG opener (a timeline mark),
 * and Tab kept inside a dialog that has nothing to Tab to.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { ModalBase } from './ModalBase'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { ContextMenu } from '@/components/ui/ContextMenu'

afterEach(() => {
  document.body.style.overflow = ''
})

describe('page scroll lock', () => {
  /** The outer dialog, and the inner one opened from it later (as a delete confirmation is). */
  function Nested({ show, inner = true }: { show: boolean; inner?: boolean }) {
    return show ? (
      <ModalBase isOpen onClose={vi.fn()} title="Outer">
        <p>Outer</p>
        <ModalBase isOpen={inner} onClose={vi.fn()} title="Inner">
          <p>Inner</p>
        </ModalBase>
      </ModalBase>
    ) : null
  }

  it('is released when a dialog and the one on it unmount in the same commit', () => {
    document.body.style.overflow = 'auto'
    const { rerender } = render(<Nested show inner={false} />)
    rerender(<Nested show />)
    expect(document.body.style.overflow).toBe('hidden')
    // Deleting an event from its edit form closes the form and its
    // confirmation at once: the outer cleanup used to run first, and the
    // inner one then put back the 'hidden' it had found.
    rerender(<Nested show={false} />)
    expect(document.body.style.overflow).toBe('auto')
  })

  it('is released when the dialogs are unmounted without being closed', () => {
    const { unmount, rerender } = render(<Nested show inner={false} />)
    rerender(<Nested show />)
    expect(document.body.style.overflow).toBe('hidden')
    unmount()
    expect(document.body.style.overflow).toBe('')
  })

  it('stays while any dialog is still open', () => {
    function Two({ first, second }: { first: boolean; second: boolean }) {
      return (
        <>
          <ModalBase isOpen={first} onClose={vi.fn()} title="A"><p>A</p></ModalBase>
          <ModalBase isOpen={second} onClose={vi.fn()} title="B"><p>B</p></ModalBase>
        </>
      )
    }
    const { rerender } = render(<Two first second />)
    rerender(<Two first={false} second />)
    expect(document.body.style.overflow).toBe('hidden')
    rerender(<Two first={false} second={false} />)
    expect(document.body.style.overflow).toBe('')
  })
})

describe('focus returns to an SVG opener', () => {
  /** A timeline-like mark: an SVG <g> button that opens a menu (Shift+F10) or a dialog (Enter). */
  function Mark() {
    const [menu, setMenu] = useState(false)
    const [dialog, setDialog] = useState<'edit' | 'confirm' | null>(null)
    return (
      <>
        <svg>
          <g
            role="button"
            tabIndex={0}
            aria-label="Battle of Hastings"
            onKeyDown={(e) => {
              if (e.key === 'F10' && e.shiftKey) setMenu(true)
              if (e.key === 'Enter') {
                // As the timeline's marks do: the Enter must not also press
                // the control focus moves to.
                e.preventDefault()
                setDialog('confirm')
              }
            }}
          >
            <circle r={5} />
          </g>
        </svg>
        {menu && (
          <ContextMenu
            isOpen
            position={{ x: 1, y: 1 }}
            items={[
              {
                id: 'edit',
                label: 'Edit',
                onClick: () => {
                  setMenu(false)
                  setDialog('edit')
                },
              },
            ]}
            onClose={() => setMenu(false)}
          />
        )}
        <ModalBase isOpen={dialog === 'edit'} onClose={() => setDialog(null)} title="Edit event">
          <button type="button">Save</button>
        </ModalBase>
        <ConfirmDialog
          isOpen={dialog === 'confirm'}
          title="Delete event"
          message="Delete it?"
          onConfirm={vi.fn()}
          onCancel={() => setDialog(null)}
        />
      </>
    )
  }

  it('after its context menu closes', async () => {
    const user = userEvent.setup()
    render(<Mark />)
    const mark = screen.getByRole('button', { name: 'Battle of Hastings' })
    mark.focus()
    await user.keyboard('{Shift>}{F10}{/Shift}')
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Edit' }))
    await user.keyboard('{Escape}')
    expect(document.activeElement).toBe(mark)
  })

  it('after a dialog opened from its context menu closes', async () => {
    const user = userEvent.setup()
    render(<Mark />)
    const mark = screen.getByRole('button', { name: 'Battle of Hastings' })
    mark.focus()
    await user.keyboard('{Shift>}{F10}{/Shift}')
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('dialog', { name: 'Edit event' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(document.activeElement).toBe(mark)
  })

  it('after a confirmation it opened closes', async () => {
    const user = userEvent.setup()
    render(<Mark />)
    const mark = screen.getByRole('button', { name: 'Battle of Hastings' })
    mark.focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('dialog', { name: 'Delete event' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(document.activeElement).toBe(mark)
  })
})

describe('Tab in a dialog with nothing to Tab to', () => {
  it('stays in the dialog (a confirmation while its action runs)', () => {
    render(
      <>
        <button type="button">Behind</button>
        <ConfirmDialog isOpen isLoading title="Deleting" message="m" onConfirm={vi.fn()} onCancel={vi.fn()} />
      </>
    )
    const dialog = screen.getByRole('dialog', { name: 'Deleting' })
    const notPrevented = fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Tab' })
    expect(notPrevented).toBe(false)
    expect(dialog).toContainElement(document.activeElement as HTMLElement)
  })
})
