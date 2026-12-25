import { useEffect, useRef, type RefObject } from 'react'
import { useStackedDialogKeys } from './useStackedDialogKeys'
import { holdGraphSwitch } from '@/services/dialogHold'
import { announceInside } from '@/components/a11y/announcer'
import { focusMainView } from '@/components/a11y/lostFocus'

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

/**
 * The element focus should go back to when a dialog or menu that opens now
 * closes: whatever has focus, HTML or SVG (a timeline mark is an SVG
 * `<g tabindex role="button">`), but not <body>, which means "nothing".
 */
export function focusedOpener(): (HTMLElement | SVGElement) | null {
  const active = document.activeElement
  if (!active || active === document.body) return null
  return active instanceof HTMLElement || active instanceof SVGElement ? active : null
}

/** Focus `opener` again if it is still on the page (focusing a detached node drops focus to <body>). */
export function restoreFocus(opener: (HTMLElement | SVGElement) | null): void {
  if (opener && opener.isConnected) opener.focus({ preventScroll: true })
}

/*
 * The page's scroll lock is shared: dialogs stack, and a parent and its child
 * can unmount in one commit, the parent's cleanup running first. Each dialog
 * saving and restoring body.style.overflow then left it 'hidden' for good
 * (the child put back the 'hidden' it had found). The first lock saves the
 * page's own value; the last unlock restores it.
 */
let scrollLocks = 0
let overflowBeforeLocks = ''

export function lockPageScroll(): () => void {
  if (scrollLocks === 0) overflowBeforeLocks = document.body.style.overflow
  scrollLocks += 1
  document.body.style.overflow = 'hidden'
  let released = false
  return () => {
    if (released) return
    released = true
    scrollLocks -= 1
    if (scrollLocks === 0) document.body.style.overflow = overflowBeforeLocks
  }
}

/** Focuses where a dialog's work starts (see useFocusTrap). */
function focusStart(container: HTMLElement): void {
  const focusable = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => !element.closest('[hidden], [inert]')
  )
  const target =
    container.querySelector<HTMLElement>('[data-autofocus]') ??
    focusable.find((element) => !element.hasAttribute('data-modal-close')) ??
    focusable[0]
  if (target) target.focus()
  else container.focus()
}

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

    const previouslyFocused = focusedOpener()

    const container = containerRef.current
    if (container) {
      focusStart(container)
    }

    return () => {
      // Back to the opener, if it is still on the page (a menu item that
      // opened the dialog is gone by now; focusing a detached node would
      // drop focus to <body> instead of leaving it where it is).
      restoreFocus(previouslyFocused)
      // With no opener to go back to, a moment later (what opened or closed the
      // dialog may have a better place): the dialog beneath, or the view.
      setTimeout(() => {
        if (document.activeElement && document.activeElement !== document.body) return
        const beneath = Array.from(document.querySelectorAll<HTMLElement>('[aria-modal="true"]')).pop()
        if (beneath) focusStart(beneath)
        else focusMainView()
      }, 0)
    }
  }, [isOpen])

  return containerRef
}

/**
 * A control disabled while its write is in flight loses the focus to the page,
 * and a refused write then left the keyboard outside the open dialog. Once the
 * write is over, focus goes back to that control, or to where the dialog's
 * work starts if it is gone.
 */
export function useFocusThroughWrite(container: RefObject<HTMLElement | null>, isOpen: boolean, busy: boolean): void {
  const held = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (!isOpen) return
    const onFocus = ({ target }: FocusEvent) => {
      if (target instanceof HTMLElement && container.current?.contains(target)) held.current = target
    }
    document.addEventListener('focusin', onFocus)
    return () => document.removeEventListener('focusin', onFocus)
  }, [container, isOpen])
  useEffect(() => {
    const dialog = container.current
    if (!isOpen || !busy || !dialog) return
    return () => {
      const active = document.activeElement
      if (!dialog.isConnected || (active && active !== document.body && active.isConnected && !active.matches(':disabled'))) return
      if (held.current?.isConnected && !held.current.matches(':disabled')) held.current.focus()
      else focusStart(dialog)
    }
  }, [container, isOpen, busy])
}

export interface DialogOptions {
  /**
   * When false, Escape is swallowed while this dialog is on top (say, while
   * a write is in flight) rather than closing it or falling through to
   * whatever is underneath. Default true.
   */
  closeOnEscape?: boolean
  /** A write is in flight, and its controls are disabled: the focus one of them held goes back to it afterwards. */
  busy?: boolean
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
  { closeOnEscape = true, lockScroll = true, busy = false }: DialogOptions = {}
): RefObject<T | null> {
  const ref = useFocusTrap<T>(isOpen)
  useStackedDialogKeys(ref, isOpen, onClose, closeOnEscape)
  useFocusThroughWrite(ref, isOpen, busy)

  useEffect(() => {
    if (!isOpen || !lockScroll) return
    return lockPageScroll()
  }, [isOpen, lockScroll])

  // The tab does not follow a switch of the active graph made elsewhere while
  // a dialog is open: it would replace the view the dialog belongs to.
  useEffect(() => (isOpen ? holdGraphSwitch() : undefined), [isOpen])

  // What the app says meanwhile is said in the dialog (see announcer.ts).
  useEffect(() => (isOpen && ref.current ? announceInside(ref.current) : undefined), [isOpen, ref])

  return ref
}
