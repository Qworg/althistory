/**
 * Every hand-built dialog keeps the keyboard contract ModalBase keeps (#101):
 * focus moves in when it opens, Tab and Shift+Tab stay inside, Escape closes
 * only the topmost dialog, and focus returns to the control that opened it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState, type ReactNode } from 'react'
import { EventDetailModal } from './EventDetailModal'
import { ModalBase } from './ModalBase'
import { ArcDetailPanel } from './ArcDetailPanel'
import { PressureDetailModal } from './PressureDetailModal'
import { CausalRelationshipModal } from './CausalRelationshipModal'
import { EventArcAssignmentDialog } from '@/components/timeline/EventArcAssignmentDialog'
import { ContextMenu } from '@/components/ui/ContextMenu'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { createMockArc, createMockEvent } from '@/test/fixtures/modalFixtures'
import type { PressureWithContext } from '@/types/pressure'
import type { CausalRelationship } from '@/types'

vi.mock('@/hooks/useAPI', () => ({
  useEvents: vi.fn(() => ({ data: [] })),
}))

/** An opener button and a button behind the dialog, and the dialog while open. */
function Harness({ children }: { children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open it
      </button>
      <button type="button">Behind</button>
      {open && children(() => setOpen(false))}
    </>
  )
}

/**
 * Open the dialog from the harness and check the whole cycle: focus in,
 * Shift+Tab twice and Tab past the end stay inside, Escape closes, focus back.
 */
async function expectDialogKeyboardCycle(name: string | RegExp) {
  const user = userEvent.setup()
  const opener = screen.getByRole('button', { name: 'Open it' })
  await user.click(opener)

  const dialog = await screen.findByRole('dialog', { name })
  // Focus moved in.
  expect(dialog).toContainElement(document.activeElement as HTMLElement)

  // Shift+Tab twice from the first control lands inside, not behind.
  await user.tab({ shift: true })
  await user.tab({ shift: true })
  expect(dialog).toContainElement(document.activeElement as HTMLElement)
  for (let i = 0; i < 40; i++) await user.tab()
  expect(dialog).toContainElement(document.activeElement as HTMLElement)

  // Escape closes it, and focus is back on the opener.
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog', { name })).not.toBeInTheDocument())
  expect(document.activeElement).toBe(opener)
}

const pressure: PressureWithContext = {
  id: 'pressure-1',
  description: 'Economic pressure',
  confidence_score: 0.85,
  pressure_type: 'economic',
  created_at: '2023-01-01T00:00:00Z',
  updated_at: '2023-01-01T00:00:00Z',
  affectedArcs: [],
  evidenceEvents: [createMockEvent({ id: 'e1' })],
  influenceStrength: 0.78,
  isVisible: true,
  isHighlighted: false,
  renderColor: '#10b981',
  renderOpacity: 0.68,
}

describe('dialog keyboard contract (#101)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('EventDetailModal: focus in, trapped, Escape, focus restored', async () => {
    render(
      <Harness>
        {(close) => (
          <EventDetailModal event={createMockEvent()} isOpen onClose={close} onSave={vi.fn()} onDelete={vi.fn()} />
        )}
      </Harness>
    )
    await expectDialogKeyboardCycle('Edit Event')
  })

  it('EventDetailModal: Escape on the delete confirmation closes only the confirmation', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<EventDetailModal event={createMockEvent()} isOpen onClose={onClose} onSave={vi.fn()} onDelete={vi.fn()} />)

    await user.type(screen.getByLabelText(/Description/), ' (edited)')
    const deleteButton = screen.getByRole('button', { name: /^delete$/i })
    await user.click(deleteButton)

    const confirm = screen.getByRole('dialog', { name: 'Delete Event' })
    // Cancel, not Delete, takes focus: Enter must not be the destructive choice.
    expect(document.activeElement).toBe(within(confirm).getByRole('button', { name: 'Cancel' }))

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Delete Event' })).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Edit Event' })).toBeInTheDocument()
    expect((screen.getByLabelText(/Description/) as HTMLTextAreaElement).value).toMatch(/\(edited\)$/)
    expect(document.activeElement).toBe(deleteButton)
  })

  it('with its opener gone, gives the focus to the dialog beneath, or to the view', async () => {
    const user = userEvent.setup()
    function Stack() {
      const [step, setStep] = useState(0)
      return (
        <main id="main-view" tabIndex={-1}>
          {step === 0 && <button onClick={() => setStep(1)}>Open the first</button>}
          {step > 0 && step < 4 && (
            <ModalBase isOpen onClose={() => setStep(4)} title="First">
              {step === 1 && <button onClick={() => setStep(2)}>Open the second</button>}
              {step === 3 && <button>Still here</button>}
            </ModalBase>
          )}
          {step === 2 && (
            <ModalBase isOpen onClose={() => setStep(3)} title="Second">
              <button>Inside</button>
            </ModalBase>
          )}
        </main>
      )
    }
    render(<Stack />)
    await user.click(screen.getByRole('button', { name: 'Open the first' }))
    await user.click(screen.getByRole('button', { name: 'Open the second' }))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Still here' })).toHaveFocus())
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus())
  })

  it('ArcDetailPanel: focus in, trapped, Escape, focus restored', async () => {
    render(
      <Harness>{(close) => <ArcDetailPanel arc={createMockArc()} isOpen onClose={close} onSave={vi.fn()} />}</Harness>
    )
    await expectDialogKeyboardCycle('Arc Details')
  })

  it('ArcDetailPanel is capped to the viewport width (a 360px phone clipped it)', () => {
    render(<ArcDetailPanel arc={createMockArc()} isOpen onClose={vi.fn()} onSave={vi.fn()} />)
    expect(screen.getByRole('dialog', { name: 'Arc Details' })).toHaveClass('max-w-full')
  })

  it('PressureDetailModal: focus in, trapped, Escape (it had none), focus restored', async () => {
    render(<Harness>{(close) => <PressureDetailModal pressure={pressure} isOpen onClose={close} />}</Harness>)
    await expectDialogKeyboardCycle('Economic Pressure')
  })

  it('CausalRelationshipModal: focus in, trapped, Escape, focus restored; sliders are named', async () => {
    const relationship: CausalRelationship = {
      id: 'rel1',
      cause_event_id: 'event1',
      effect_event_id: 'event2',
      weight: 0.8,
      evidence: 'Because',
      confidence: 0.9,
      relationship_type: 'direct',
      created_at: '2023-01-01T00:00:00Z',
      updated_at: '2023-01-01T00:00:00Z',
    } as CausalRelationship
    const events = [createMockEvent({ id: 'event1' }), createMockEvent({ id: 'event2' })]
    render(
      <Harness>
        {(close) => (
          <CausalRelationshipModal
            relationship={relationship}
            isOpen
            onClose={close}
            eventPool={events}
          />
        )}
      </Harness>
    )
    await userEvent.setup().click(screen.getByRole('button', { name: 'Open it' }))
    expect(screen.getByRole('slider', { name: /Weight/ })).toBeInTheDocument()
    expect(screen.getByRole('slider', { name: /Confidence/ })).toBeInTheDocument()
    await userEvent.setup().keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    await expectDialogKeyboardCycle('Edit Causal Relationship')
  })

  it('Assign-to-arc dialog: focus in, trapped, Escape (it had none), focus restored', async () => {
    render(
      <Harness>
        {(close) => (
          <EventArcAssignmentDialog
            event={createMockEvent()}
            availableArcs={[createMockArc()]}
            onAssign={vi.fn().mockResolvedValue(undefined)}
            onCancel={close}
          />
        )}
      </Harness>
    )
    await expectDialogKeyboardCycle('Assign Event to Arc')
  })

  it('ConfirmDialog: focus on Cancel, trapped, Escape, focus restored', async () => {
    render(
      <Harness>
        {(close) => <ConfirmDialog isOpen title="Remove it?" message="Gone for good." onConfirm={vi.fn()} onCancel={close} />}
      </Harness>
    )
    await expectDialogKeyboardCycle('Remove it?')
  })

  it('ConfirmDialog swallows Escape while its action runs', async () => {
    const onCancel = vi.fn()
    render(<ConfirmDialog isOpen isLoading title="Remove it?" message="m" onConfirm={vi.fn()} onCancel={onCancel} />)
    await userEvent.setup().keyboard('{Escape}')
    expect(onCancel).not.toHaveBeenCalled()
  })
})

describe('ContextMenu focus (#101)', () => {
  function MenuHarness() {
    const [open, setOpen] = useState(false)
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Open it
        </button>
        <ContextMenu
          isOpen={open}
          position={{ x: 10, y: 10 }}
          items={[
            { id: 'a', label: 'First', onClick: vi.fn() },
            { id: 'b', label: 'Second', onClick: vi.fn() },
          ]}
          onClose={() => setOpen(false)}
        />
      </>
    )
  }

  it('moves focus into the menu on open, so the arrow keys work at once, and back on close', async () => {
    const user = userEvent.setup()
    render(<MenuHarness />)
    const opener = screen.getByRole('button', { name: 'Open it' })
    await user.click(opener)

    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'First' }))
    await user.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Second' }))
    await user.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'First' }))

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(opener)
  })
})

it('keeps Tab inside when focus is on a message that no control follows, and Shift+Tab when none comes before', async () => {
  const user = userEvent.setup()
  render(
    <>
      <button type="button">Behind</button>
      <ModalBase isOpen onClose={() => undefined} title="A message">
        <button type="button">Inside</button>
        <p tabIndex={-1}>It was deleted.</p>
      </ModalBase>
      <button type="button">After</button>
    </>
  )
  screen.getByText('It was deleted.').focus()
  await user.tab()
  expect(screen.getByRole('button', { name: 'Close modal' })).toHaveFocus()
  screen.getByRole('dialog').setAttribute('tabindex', '-1')
  screen.getByRole('dialog').focus()
  await user.tab({ shift: true })
  expect(screen.getByRole('button', { name: 'Inside' })).toHaveFocus()
})

describe('a write in flight disables the control that asked for it (#170)', () => {
  function Writing({ busy, asked = true }: { busy: boolean; asked?: boolean }) {
    return (
      <ModalBase isOpen onClose={() => undefined} title="A write" busy={busy}>
        <input aria-label="Name" disabled={busy} />
        {asked && (
          <button type="button" disabled={busy}>
            Send
          </button>
        )}
      </ModalBase>
    )
  }
  // A browser takes the focus off a control as it is disabled. jsdom leaves it
  // there, and does not blur a disabled one, so it is blurred just before.
  const disable = (rerender: (ui: ReactNode) => void) => {
    ;(document.activeElement as HTMLElement).blur()
    rerender(<Writing busy />)
    expect(document.body).toHaveFocus()
  }

  it('has the focus back once the write is refused', () => {
    const { rerender } = render(<Writing busy={false} />)
    screen.getByRole('button', { name: 'Send' }).focus()
    disable(rerender)
    rerender(<Writing busy={false} />)
    expect(screen.getByRole('button', { name: 'Send' })).toHaveFocus()
  })

  it('passes it to where the dialog starts when it is gone', () => {
    const { rerender } = render(<Writing busy={false} />)
    screen.getByRole('button', { name: 'Send' }).focus()
    disable(rerender)
    rerender(<Writing busy={false} asked={false} />)
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveFocus()
  })
})
