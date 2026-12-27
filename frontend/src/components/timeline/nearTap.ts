import { useEffect, type RefObject } from 'react'

/** The least size of what a finger must hit (WCAG 2.5.5). */
export const TOUCH_TARGET_PX = 44

/** The mark whose 44 px target holds the point: the nearest, where several do. */
export function markNear(marks: Iterable<Element>, x: number, y: number): Element | null {
  let best: { mark: Element; distance: number } | null = null
  for (const mark of marks) {
    const box = mark.getBoundingClientRect()
    const dx = Math.abs(x - (box.left + box.right) / 2)
    const dy = Math.abs(y - (box.top + box.bottom) / 2)
    const reach = TOUCH_TARGET_PX / 2
    if (dx > Math.max(box.width / 2, reach) || dy > Math.max(box.height / 2, reach)) continue
    const distance = Math.hypot(Math.max(0, dx - box.width / 2), Math.max(0, dy - box.height / 2))
    if (!best || distance < best.distance) best = { mark, distance }
  }
  return best?.mark ?? null
}

/**
 * Give the marks of a drawing 44 px targets for a finger without drawing them
 * bigger (#182): a tap that misses every mark goes to the nearest within reach.
 * Bigger hit shapes would overlap, and the one drawn last would take its
 * neighbour's taps. `selector` finds what is measured; the mark around it, `within`, is clicked.
 */
export function useNearTap(canvas: RefObject<Element | null>, selector: string, within: string): void {
  // Every render: the drawing may have been absent (loading, empty) before.
  useEffect(() => {
    const root = canvas.current
    if (!root) return
    const onClick = (event: Event) => {
      const { clientX, clientY, pointerType } = event as PointerEvent
      const byFinger = pointerType ? pointerType === 'touch' : window.matchMedia?.('(pointer: coarse)').matches
      if (!byFinger || !(event.target instanceof Element) || event.target.closest(within)) return
      const mark = markNear(root.querySelectorAll(selector), clientX, clientY)?.closest(within)
      if (!mark) return
      event.stopImmediatePropagation()
      mark.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX, clientY }))
    }
    root.addEventListener('click', onClick, true)
    return () => root.removeEventListener('click', onClick, true)
  })
}
