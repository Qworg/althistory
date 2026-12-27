/** What a canvas leaves to the browser: scrolling the page up and down. The rest is d3's. */
export const CANVAS_TOUCH_ACTION = 'pan-y'

/** How much steeper than level a swipe must be to scroll the page rather than pan the canvas. */
const STEEP = 1.2

/**
 * Let a finger swiped up or down over a canvas scroll the page.
 *
 * A timeline pans sideways only, yet d3-zoom takes every touch move, and on a
 * phone held sideways the canvas fills the screen: the page under it could not
 * be reached (#182). The first move of a lone finger decides. Mostly up or
 * down, it is kept from d3, whose preventDefault is what stops the browser, and
 * the browser scrolls (with `touch-action: pan-y`) and ends d3's gesture with a
 * touchcancel. Sideways, or with a second finger, it is d3's to pan or pinch.
 * A held mark's moves never get here: Timeline stops them at the window.
 */
export function scrollPageOnSteepSwipe(canvas: Element): () => void {
  let start: { x: number; y: number } | null = null
  let steep: boolean | null = null

  const onStart = (event: Event) => {
    const { touches } = event as TouchEvent
    const finger = touches?.[0]
    start = touches?.length === 1 && finger ? { x: finger.clientX, y: finger.clientY } : null
    // A second finger is a pinch, whatever the first one did.
    steep = start ? null : false
  }
  const onMove = (event: Event) => {
    const finger = (event as TouchEvent).touches?.[0]
    if (steep === null && start && finger) {
      const across = Math.abs(finger.clientX - start.x)
      const along = Math.abs(finger.clientY - start.y)
      if (across === 0 && along === 0) return
      steep = along > across * STEEP
    }
    if (steep) event.stopImmediatePropagation()
  }
  const passive = { capture: true, passive: true }
  canvas.addEventListener('touchstart', onStart, passive)
  canvas.addEventListener('touchmove', onMove, passive)
  return () => {
    canvas.removeEventListener('touchstart', onStart, passive)
    canvas.removeEventListener('touchmove', onMove, passive)
  }
}
