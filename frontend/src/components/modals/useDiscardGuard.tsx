import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'

/**
 * Closing a form that holds unsaved input asks first. `requestClose` is what
 * Escape, ×, the backdrop and Cancel all call: it closes at once when nothing
 * was typed. `dialog` is the question, drawn over the form. A close after a
 * save calls the form's own `onClose`, which never asks.
 *
 * `dirty` is false once the form is closed: a component that stays mounted
 * between openings would otherwise carry the question over to the next form.
 */
export function useDiscardGuard(
  dirty: boolean,
  onClose: () => void,
  message = 'What you entered has not been saved.'
): { requestClose: () => void; dialog: ReactNode } {
  const [asking, setAsking] = useState(false)
  const requestClose = useCallback(() => {
    if (dirty) setAsking(true)
    else onClose()
  }, [dirty, onClose])
  // Nothing left to lose (saved, or closed by its caller): the question goes too.
  useEffect(() => {
    if (!dirty) setAsking(false)
  }, [dirty])
  return {
    requestClose,
    dialog: asking && dirty ? (
      <ConfirmDialog
        isOpen
        title="Discard your changes?"
        message={message}
        confirmLabel="Discard"
        cancelLabel="Keep editing"
        variant="warning"
        onConfirm={() => {
          setAsking(false)
          onClose()
        }}
        onCancel={() => setAsking(false)}
      />
    ) : null,
  }
}
