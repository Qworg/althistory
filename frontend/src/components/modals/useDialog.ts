import { useEffect, useRef, type RefObject } from 'react'
import { useStackedDialogKeys } from './useStackedDialogKeys'

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

/**
 * Moves focus into the dialog when it opens and back to the opener when it
 * closes. Keeping focus inside (Tab wrapping) is useStackedDialogKeys' job.
 *
 * Focus goes where the dialog's work starts: an element marked
 * [data-autofocus], else the first control that is not the header's close
 * button (landing on × made "close" the first thing a keyboard user could
 * do), else the close button, else the container (which then needs
 * tabIndex={-1} to take it).
 */
export function useFocusTrap<T extends HTMLElement = HTMLDivElement>(isOpen: boolean): RefObject<T | null> {
  const containerRef = useRef<T>(null)

  useEffect(() => {
    if (!isOpen) return

    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null

    const container = containerRef.current
    if (container) {
      const focusable = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (element) => !element.closest('[hidden], [inert]')
      )
      const target =
        container.querySelector<HTMLElement>('[data-autofocus]') ??
        focusable.find((element) => !element.hasAttribute('data-modal-close')) ??
        focusable[0]
      if (target) {
        target.focus()
      } else {
        container.focus()
      }
    }

    return () => {
      // Back to the opener, if it is still on the page (a menu item that
      // opened the dialog is gone by now; focusing a detached node would
      // drop focus to <body> instead of leaving it where it is).
      if (previouslyFocused && previouslyFocused.isConnected) {
        previouslyFocused.focus()
      }
    }
  }, [isOpen])

  return containerRef
}

export interface DialogOptions {
  /**
   * When false, Escape is swallowed while this dialog is on top (say, while
   * a write is in flight) rather than closing it or falling through to
   * whatever is underneath. Default true.
   */
  closeOnEscape?: boolean
  /** Stop the page behind from scrolling while the dialog is open. Default true. */
  lockScroll?: boolean
}

/**
 * Everything a modal dialog owes the keyboard, in one hook: focus moves in on
 * open, Tab stays inside, Escape closes only the topmost dialog, and focus
 * returns to the opener on close. ModalBase, PanelBase and ConfirmDialog are
 * built on it; a dialog that needs its own layout uses it directly.
 *
 * Attach the returned ref to an element inside the `role="dialog"
 * aria-modal="true"` element (or to that element itself), and render nothing
 * while the dialog is closed: `shouldIgnoreAppShortcut` treats any mounted
 * `[aria-modal="true"]` as an open dialog.
 */
export function useDialog<T extends HTMLElement = HTMLDivElement>(
  isOpen: boolean,
  onClose: () => void,
  { closeOnEscape = true, lockScroll = true }: DialogOptions = {}
): RefObject<T | null> {
  const ref = useFocusTrap<T>(isOpen)
  useStackedDialogKeys(ref, isOpen, onClose, closeOnEscape)

  useEffect(() => {
    if (!isOpen || !lockScroll) return
    const originalOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = originalOverflow
    }
  }, [isOpen, lockScroll])

  return ref
}
