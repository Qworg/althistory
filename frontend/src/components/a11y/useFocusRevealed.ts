import { useCallback, useEffect, useRef, type RefObject } from 'react'

/**
 * For "Show more": the button goes once there is no more, and the focus with
 * it, and while it stays it is past everything it has just shown. The focus
 * goes to the first item revealed: to its first control, or to the item.
 *
 * `list` is the element whose children are the items; `reveal(from)` is called
 * with the index of the first item that is about to be shown.
 */
export function useFocusRevealed<T extends HTMLElement>(): { list: RefObject<T | null>; reveal: (from: number) => void } {
  const list = useRef<T>(null)
  const first = useRef<number | null>(null)
  useEffect(() => {
    if (first.current === null) return
    const item = list.current?.children[first.current]
    if (!(item instanceof HTMLElement)) return
    first.current = null
    const target = item.querySelector<HTMLElement>('button, a[href], [tabindex]') ?? item
    if (target === item) item.tabIndex = -1
    target.focus()
  })
  const reveal = useCallback((from: number) => {
    first.current = from
  }, [])
  return { list, reveal }
}
