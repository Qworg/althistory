import { useEffect, useRef } from 'react'
import { announce } from './announcer'

/** Looked at again after this long: a dialog that opened the view may still be closing. */
const SETTLED_MS = 300

/**
 * Opening another view or graph replaces the main region, and with it whatever
 * in it had the focus: the browser then puts focus on the page body, and a
 * keyboard or screen reader user starts again from the top. Here it goes to the
 * main region instead, which is named after its view. Focus that is still
 * somewhere (the graph button, a link of the sidebar) stays there.
 */
export function useKeepPlace(mainId: string, viewKey: string, viewName: string): void {
  const focused = useRef<Element | null>(null)
  useEffect(() => {
    const onFocus = (event: FocusEvent) => {
      if (event.target instanceof Element && event.target !== document.body) focused.current = event.target
    }
    document.addEventListener('focusin', onFocus)
    return () => document.removeEventListener('focusin', onFocus)
  }, [])

  const shown = useRef({ viewKey, viewName })
  useEffect(() => {
    if (shown.current.viewKey === viewKey) return
    const otherView = shown.current.viewName !== viewName
    shown.current = { viewKey, viewName }
    let said = !otherView
    const check = () => {
      const active = document.activeElement
      const lost = (!active || active === document.body) && focused.current !== null && !focused.current.isConnected
      if (lost) document.getElementById(mainId)?.focus({ preventScroll: true })
      // Focusing the region reads its name, and the link followed is named so
      // too; a view opened by a shortcut from anywhere else is said.
      else if (!said && !(active instanceof HTMLAnchorElement && active.closest('nav'))) announce(viewName)
      said = true
    }
    const now = setTimeout(check, 0)
    const later = setTimeout(check, SETTLED_MS)
    return () => {
      clearTimeout(now)
      clearTimeout(later)
    }
  }, [viewKey, viewName, mainId])
}
