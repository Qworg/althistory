import React, { useId, useCallback } from 'react'
import { useCalendarHold } from '@/components/layout/calendarHold'
import { useDialog } from './useDialog'
import { Portal } from '@/components/ui/Portal'
import { DialogNotices } from './DialogNotices'
import { GraphChangedNotice } from './GraphChangedNotice'

/**
 * Desktop widths. Below `lg` every size is a full-screen sheet, so the caps
 * apply from `lg` up. `full` is the viewport less the shared side margin
 * (the margin is applied once, on the content box).
 */
const sizeClasses = {
  sm: 'lg:max-w-sm',
  md: 'lg:max-w-md',
  lg: 'lg:max-w-lg',
  xl: 'lg:max-w-xl',
  '2xl': 'lg:max-w-2xl',
  '3xl': 'lg:max-w-3xl',
  '4xl': 'lg:max-w-4xl',
  full: 'lg:max-w-[calc(100%-2rem)]'
}

export interface ModalBaseProps {
  /** Whether the modal is currently open */
  isOpen: boolean
  /** Callback when the modal should close */
  onClose: () => void
  /** The title displayed in the modal header */
  title: string
  /** Modal content */
  children: React.ReactNode
  /** Modal width size */
  size?: keyof typeof sizeClasses
  /** Whether pressing Escape closes the modal */
  closeOnEscape?: boolean
  /** Whether clicking the backdrop closes the modal */
  closeOnBackdrop?: boolean
  /** Additional CSS classes for the modal container */
  className?: string
  /** Footer content (buttons, etc.) */
  footer?: React.ReactNode
  /** Whether to show the close button in the header */
  showCloseButton?: boolean
  /** Accessible name of the header's close button */
  closeLabel?: string
  /**
   * A write is in flight that closing would abandon: Escape is swallowed,
   * the backdrop ignored and the header's × disabled, all three -- a guard
   * on Escape alone left × as a way round it.
   */
  busy?: boolean
  /** The graph the dialog writes to, taken as it opened (`useBoundGraphId`). */
  graphId?: string | null
  /** False for a dialog that is not about the open graph: it says nothing when that changes. */
  graphNotice?: boolean
  /** The title's id, when something else names it. */
  titleId?: string
}

/**
 * Base modal component with proper accessibility attributes.
 * Provides consistent modal behavior across the application.
 *
 * Below `lg` (the phone layout) it is a full-screen sheet: no side margins,
 * the full dynamic viewport height, the header and footer fixed in place and
 * only the body scrolling. From `lg` up it is the centred card.
 */
export const ModalBase: React.FC<ModalBaseProps> = ({
  isOpen,
  onClose,
  title,
  children,
  size = 'md',
  closeOnEscape = true,
  closeOnBackdrop = true,
  className = '',
  footer,
  showCloseButton = true,
  closeLabel = 'Close modal',
  busy = false,
  graphId,
  graphNotice = true,
  titleId: givenTitleId
}) => {
  const ownTitleId = useId()
  const titleId = givenTitleId ?? ownTitleId
  // Focus in and back out, Tab kept inside, Escape closing only the topmost
  // dialog (swallowed while closeOnEscape is false), and the page held still.
  const focusTrapRef = useDialog(isOpen, onClose, { closeOnEscape: closeOnEscape && !busy, busy })
  useCalendarHold(isOpen)

  // Handle backdrop click
  const handleBackdropClick = useCallback((e: React.MouseEvent) => {
    if (e.target === e.currentTarget && closeOnBackdrop && !busy) {
      onClose()
    }
  }, [closeOnBackdrop, busy, onClose])

  if (!isOpen) return null

  return (
    <Portal>
    <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`fixed inset-0 z-50 flex items-stretch justify-center lg:items-center lg:overflow-y-auto ${className}`}
      >
        {/* Backdrop */}
        <div
          className="fixed inset-0 bg-black/50 transition-opacity"
          onClick={handleBackdropClick}
          aria-hidden="true"
        />

        {/* Content */}
        <div
          ref={focusTrapRef}
          className={`relative flex flex-col w-full h-dvh bg-card text-ink shadow-xl lg:h-auto lg:max-h-[calc(100dvh-4rem)] lg:rounded-lg lg:border lg:border-line lg:mx-4 lg:my-8 ${sizeClasses[size]}`}
          style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
        >
          {/* Header (stays put: only the body scrolls) */}
          <div className="flex shrink-0 items-center justify-between gap-3 px-4 py-2 lg:p-4 border-b border-line">
            <h2 id={titleId} className="font-display text-xl leading-tight font-semibold text-ink">
              {title}
            </h2>
            {showCloseButton && (
              <button
                type="button"
                onClick={onClose}
                disabled={busy}
                aria-label={closeLabel}
                data-modal-close
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center lg:h-auto lg:w-auto lg:p-2 hover:bg-subtle rounded-md transition-colors text-ink-muted hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            )}
          </div>

          {graphNotice && <GraphChangedNotice graphId={graphId} className="mx-4 mt-3 shrink-0" />}
          <DialogNotices className="mx-4 mt-3 shrink-0" />

          {/* Body. `relative`, so that a visually hidden label far down it stays
              in it: placed by the overlay, it gave that blank room to scroll. */}
          <div className="relative flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 lg:flex-initial">
            {children}
          </div>

          {/* Footer (stays put: the body gives way, so it is always on screen) */}
          {footer && (
            <div className="shrink-0 border-t border-line p-4 bg-subtle lg:rounded-b-lg">
              {footer}
            </div>
          )}
        </div>
      </div>
  </Portal>
  )
}

export interface PanelBaseProps {
  /** Whether the panel is currently open */
  isOpen: boolean
  /** Callback when the panel should close */
  onClose: () => void
  /** The title displayed in the panel header */
  title: string
  /** Panel content */
  children: React.ReactNode
  /** Panel position */
  position?: 'left' | 'right'
  /** Panel width in rem or pixels */
  width?: string
  /** Whether pressing Escape closes the panel */
  closeOnEscape?: boolean
  /** Additional CSS classes for the panel container */
  className?: string
  /** Footer content (buttons, etc.) */
  footer?: React.ReactNode
  /** A write is in flight that closing would abandon (see ModalBase). */
  busy?: boolean
  /** The graph the panel writes to, taken as it opened (`useBoundGraphId`). */
  graphId?: string | null
  /** The title's id, when something else names it. */
  titleId?: string
}

/**
 * Base sliding panel component with proper accessibility attributes.
 * Provides consistent panel behavior for side-docked content.
 */
export const PanelBase: React.FC<PanelBaseProps> = ({
  isOpen,
  onClose,
  title,
  children,
  position = 'right',
  width = '24rem',
  closeOnEscape = true,
  className = '',
  footer,
  busy = false,
  graphId,
  titleId: givenTitleId
}) => {
  const ownTitleId = useId()
  const titleId = givenTitleId ?? ownTitleId
  // A side panel leaves the page scrollable; otherwise as ModalBase.
  const focusTrapRef = useDialog(isOpen, onClose, { closeOnEscape: closeOnEscape && !busy, busy, lockScroll: false })
  useCalendarHold(isOpen)

  if (!isOpen) return null

  const positionClasses = position === 'left' ? 'left-0' : 'right-0'

  return (
    <Portal>
      <div
        ref={focusTrapRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`fixed inset-y-0 ${positionClasses} max-w-full bg-card text-ink shadow-xl border-l border-line transform transition-transform duration-300 ease-in-out z-50 ${className}`}
        style={{ width }}
      >
        <div className="flex flex-col h-full">
          {/* Header */}
          <div className="flex items-center justify-between p-4 border-b border-line">
            <h2 id={titleId} className="font-display text-xl leading-tight font-semibold text-ink">
              {title}
            </h2>
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              aria-label="Close panel"
              data-modal-close
              className="inline-flex h-11 w-11 shrink-0 items-center justify-center lg:h-auto lg:w-auto lg:p-2 hover:bg-subtle rounded-md transition-colors text-ink-muted hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          <GraphChangedNotice graphId={graphId} className="mx-4 mt-3 shrink-0" />
          <DialogNotices className="mx-4 mt-3 shrink-0" />

          {/* Body */}
          <div className="relative flex-1 overflow-y-auto p-4">
            {children}
          </div>

          {/* Footer */}
          {footer && (
            <div className="border-t border-line p-4">
              {footer}
            </div>
          )}
        </div>
      </div>
    </Portal>
  )
}

export default ModalBase
