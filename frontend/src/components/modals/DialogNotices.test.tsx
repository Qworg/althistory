/** Notices raised while a dialog is open are said inside it (#180). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { ModalBase, PanelBase } from './ModalBase'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { useGlobalStore } from '@/stores/globalStore'

const raise = (message: string) => act(() => useGlobalStore.getState().addError({ type: 'network', message }))
const messages = () => useGlobalStore.getState().errors.map((error) => error.message)

beforeEach(() => {
  vi.useFakeTimers()
  useGlobalStore.getState().clearErrors()
})
afterEach(() => {
  vi.useRealTimers()
  useGlobalStore.getState().clearErrors()
})

describe('notices in an open dialog', () => {
  it.each([
    ['a modal', <ModalBase key="m" isOpen onClose={() => {}} title="Form">body</ModalBase>],
    ['a side panel', <PanelBase key="p" isOpen onClose={() => {}} title="Export">body</PanelBase>],
    ['a question', <ConfirmDialog key="c" isOpen title="Sure?" message="?" onConfirm={() => {}} onCancel={() => {}} />],
  ])('%s says what is raised while it is open, and not what was there before', (_, dialog) => {
    useGlobalStore.getState().addError({ type: 'network', message: 'from before' })
    render(dialog)
    expect(screen.queryByTestId('dialog-notices')).not.toBeInTheDocument()
    raise('The export failed')
    const notices = within(screen.getByRole('dialog')).getByTestId('dialog-notices')
    expect(notices).toHaveTextContent('The export failed')
    expect(notices).not.toHaveTextContent('from before')
  })

  it('dismisses one from inside', () => {
    render(<ModalBase isOpen onClose={() => {}} title="Form">body</ModalBase>)
    raise('Refused')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss this notice' }))
    expect(messages()).toEqual([])
    expect(screen.queryByTestId('dialog-notices')).not.toBeInTheDocument()
  })

  it('leaves no pile behind: those read go with the dialog, one raised as it closes stays', () => {
    useGlobalStore.getState().addError({ type: 'network', message: 'from before' })
    const { unmount } = render(<ModalBase isOpen onClose={() => {}} title="Form">body</ModalBase>)
    raise('read')
    act(() => vi.advanceTimersByTime(3000))
    raise('just now')
    unmount()
    expect(messages()).toEqual(['from before', 'just now'])
  })
})
