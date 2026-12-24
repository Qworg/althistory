import { Portal } from './Portal'
import { useId } from 'react'
import { useDialog } from '@/components/modals/useDialog'
import { DialogNotices } from '@/components/modals/DialogNotices'
import { GraphChangedNotice } from '@/components/modals/GraphChangedNotice'

export interface ConfirmDialogProps {
  isOpen: boolean
  title: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  variant?: 'danger' | 'warning' | 'info'
  onConfirm: () => void | Promise<void>
  onCancel: () => void
  isLoading?: boolean
  /** The confirm button's text while the action runs. */
  loadingLabel?: string
  /** The graph the action applies to, when the tab may have opened another. */
  graphId?: string | null
}

export function ConfirmDialog({
  isOpen,
  title,
  message,
  confirmLabel = 'Delete',
  cancelLabel = 'Cancel',
  variant = 'danger',
  onConfirm,
  onCancel,
  isLoading = false,
  loadingLabel = 'Processing...',
  graphId,
}: ConfirmDialogProps) {
  const titleId = useId()
  const messageId = useId()
  // Focus in (to Cancel, marked data-autofocus: this dialog exists to stop a
  // destructive action, so Enter must not be the destructive choice), Tab
  // kept inside, Escape closing only this dialog -- not the form it was
  // opened from -- and focus back to the button that asked. While the action
  // runs Escape is swallowed.
  const dialogRef = useDialog(isOpen, onCancel, { closeOnEscape: !isLoading, busy: isLoading })

  if (!isOpen) return null

  const variantStyles = {
    danger: {
      icon: (
        <svg className="w-6 h-6 text-red-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
        </svg>
      ),
      buttonClass: 'bg-danger text-on-accent hover:bg-danger/90 focus:ring-danger',
    },
    warning: {
      icon: (
        <svg className="w-6 h-6 text-yellow-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
        </svg>
      ),
      buttonClass: 'bg-warning text-on-accent hover:bg-warning/90 focus:ring-warning',
    },
    info: {
      icon: (
        <svg className="w-6 h-6 text-baseline" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
      ),
      // text-on-accent: white on the dark theme's light baseline was 2.5:1.
      buttonClass: 'bg-baseline text-on-accent hover:bg-baseline/90 focus:ring-selected',
    },
  }

  const style = variantStyles[variant]

  return (
    <Portal>
    <div
      className="fixed inset-0 z-50 overflow-y-auto"
      aria-labelledby={titleId}
      aria-describedby={messageId}
      role="dialog"
      aria-modal="true"
    >
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-black/50 transition-opacity"
        onClick={() => !isLoading && onCancel()}
        aria-hidden="true"
      />

      {/* Dialog */}
      <div className="flex min-h-full items-center justify-center p-4">
        <div
          ref={dialogRef}
          className="relative transform overflow-hidden rounded-lg border border-line bg-card text-left shadow-xl transition-all sm:my-8 sm:w-full sm:max-w-lg"
        >
          <div className="bg-card px-4 pb-4 pt-5 sm:p-6 sm:pb-4">
            <div className="sm:flex sm:items-start">
              <div className="mx-auto flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-full bg-red-100 sm:mx-0 sm:h-10 sm:w-10">
                {style.icon}
              </div>
              <div className="mt-3 text-center sm:ml-4 sm:mt-0 sm:text-left">
                <h2
                  className="font-display text-xl font-semibold leading-tight text-ink"
                  id={titleId}
                >
                  {title}
                </h2>
                <div className="mt-2">
                  <p id={messageId} className="text-sm text-ink-secondary">{message}</p>
                  <GraphChangedNotice graphId={graphId} className="mt-3" />
                  <DialogNotices className="mt-3 text-left" />
                </div>
              </div>
            </div>
          </div>
          <div className="border-t border-line bg-subtle px-4 py-3 sm:flex sm:flex-row-reverse sm:px-6">
            <button
              type="button"
              disabled={isLoading}
              onClick={onConfirm}
              className={`inline-flex w-full justify-center rounded-md px-3 py-2 text-sm font-semibold shadow-sm sm:ml-3 sm:w-auto ${style.buttonClass} disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus:ring-2 focus:ring-offset-2`}
            >
              {isLoading ? (
                <>
                  <svg className="animate-spin -ml-1 mr-2 h-4 w-4 text-current" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                  </svg>
                  {loadingLabel}
                </>
              ) : (
                confirmLabel
              )}
            </button>
            <button
              data-autofocus
              type="button"
              disabled={isLoading}
              onClick={onCancel}
              className="mt-3 inline-flex w-full justify-center rounded-md bg-card px-3 py-2 text-sm font-semibold text-ink shadow-sm ring-1 ring-inset ring-line hover:bg-subtle sm:mt-0 sm:w-auto disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus:ring-2 focus:ring-selected focus:ring-offset-2"
            >
              {cancelLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
    </Portal>
  )
}
