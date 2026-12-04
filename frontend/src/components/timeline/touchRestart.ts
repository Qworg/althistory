/**
 * A finger as d3-zoom reads one from a touch event: which finger, and where.
 */
export interface TouchPoint {
  identifier: number
  clientX: number
  clientY: number
}

/** A touch event carrying the given touches (d3-zoom reads only these two lists). */
function touchEvent(type: 'touchstart' | 'touchend', touches: TouchPoint[], changedTouches: TouchPoint[]): Event {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'touches', { value: touches })
  Object.defineProperty(event, 'changedTouches', { value: changedTouches })
  return event
}

/**
 * Hand a finger back to d3-zoom where it is now.
 *
 * While the timeline holds a mark, the finger's moves are kept from d3
 * (Timeline's beginDrag), so d3 still places that finger where it first came
 * down. Once the hold lets go with the finger still down (a second finger to
 * pinch, Escape), d3 would read the whole distance travelled as one pan, or
 * pinch from a point the finger has left: the view jumps. So d3 is told that
 * finger lifted, and came down again where it is, and its pan or pinch starts
 * from there. `canvas` is the element d3-zoom is bound to.
 */
export function restartTouch(canvas: Element, touch: TouchPoint): void {
  canvas.dispatchEvent(touchEvent('touchend', [], [touch]))
  canvas.dispatchEvent(touchEvent('touchstart', [touch], [touch]))
}
