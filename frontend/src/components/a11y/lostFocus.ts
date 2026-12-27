import { useEffect, useRef } from 'react'
import { isGraphSwitchHeld, subscribeDialogHold } from '@/services/dialogHold'

/*
 * When the element that has the focus is taken off the page (or disabled), the
 * browser puts focus on <body>, and a keyboard or screen reader user starts
 * again from the top. This remembers what had it last, to tell that from focus
 * nobody had: a click on the page's background is not a place lost.
 */
let last: Element | null = null
let byPointer = false

if (typeof document !== 'undefined') {
  document.addEventListener(
    'focusin',
    ({ target }) => {
      if (target instanceof Element && target !== document.body) last = target
    },
    true
  )
  document.addEventListener(
    'pointerdown',
    () => {
      last = null
      byPointer = true
    },
    true
  )
  document.addEventListener('keydown', () => (byPointer = false), true)
}

/** Whether the person last used a mouse or a finger, not a key. */
export const lastInputWasPointer = (): boolean => byPointer

const nothingFocused = () => !document.activeElement || document.activeElement === document.body

/** Whether focus fell to the page because what had it went, or can no longer have it. */
export function focusWasLost(): boolean {
  return nothingFocused() && last !== null && (!last.isConnected || last.matches(':disabled'))
}

/** The same, where what had it was (in) something that matches `selector`: that thing, though it is off the page. */
export function lostFocusFrom(selector: string): Element | null {
  return focusWasLost() ? last?.closest(selector) ?? null : null
}

/** Where focus goes when there is nowhere nearer: the main region, named after its view (`MAIN_VIEW_ID`). */
export function focusMainView(): void {
  if (nothingFocused()) document.getElementById('main-view')?.focus({ preventScroll: true })
}

/**
 * Once a selection is cleared (Escape, its panel's button, the toolbar's, a
 * delete), what had the focus is often gone with it. Focus then goes to the
 * mark of what was selected, where that is still drawn, or else to the canvas
 * (as after a tap or click, for which a focused mark would show its tooltip).
 * With a dialog open, that waits until it has closed.
 */
export function useFocusAfterSelection(
  selected: string | null,
  mark: (id: string) => Element | null,
  canvas: () => Element | null
): void {
  const find = useRef({ mark, canvas })
  find.current = { mark, canvas }
  const before = useRef(selected)
  const placed = useRef<Element | null>(null)

  useEffect(() => {
    const was = before.current
    before.current = selected
    if (was === null || selected !== null) return
    let stop = () => {}
    const put = () => {
      if (isGraphSwitchHeld()) return
      stop()
      if (!focusWasLost()) return
      const target = (byPointer ? null : find.current.mark(was)) ?? find.current.canvas()
      if (!(target instanceof HTMLElement || target instanceof SVGElement)) return focusMainView()
      target.focus({ preventScroll: true })
      placed.current = target
    }
    stop = subscribeDialogHold(put)
    put()
    return () => stop()
  }, [selected])

  // A deleted event's mark goes a moment after the selection, once the events are read again.
  useEffect(() => {
    if (!placed.current || placed.current.isConnected) return
    if (last === placed.current && focusWasLost()) {
      const target = find.current.canvas()
      if (target instanceof HTMLElement || target instanceof SVGElement) target.focus({ preventScroll: true })
    }
    placed.current = null
  })
}
