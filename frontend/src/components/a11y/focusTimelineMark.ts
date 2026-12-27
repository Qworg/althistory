import { isGraphSwitchHeld } from '@/services/dialogHold'
import { announce } from './announcer'
import { lastInputWasPointer } from './lostFocus'

const LOOK_AGAIN_MS = 100
/** A large graph's window is read before its marks are drawn. */
const GIVE_UP_MS = 5000

let stopLooking = () => {}

/**
 * After "Show on the timeline": once the dialog it was chosen in has closed and
 * the mark is drawn, the focus goes there, and with it the mark's own words are
 * read. For someone with a pointer it goes to the canvas, as after a click on a
 * mark (a focused mark shows its tooltip); then, and where the mark is not
 * drawn, `line` is said. Stops as soon as the person goes on to something else.
 */
export function focusTimelineMark(key: string, line: string): void {
  stopLooking()
  const until = Date.now() + GIVE_UP_MS
  const pointer = lastInputWasPointer()
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    clearTimeout(timer)
    document.removeEventListener('keydown', stop, true)
    document.removeEventListener('pointerdown', stop, true)
  }
  const look = () => {
    const canvas = isGraphSwitchHeld() ? null : document.querySelector<SVGElement>('[data-timeline-canvas]')
    const mark = [...(canvas?.querySelectorAll<SVGElement>('[data-mark-key]') ?? [])].find((each) => each.getAttribute('data-mark-key') === key)
    const late = Date.now() > until
    if (!mark && !late) {
      timer = setTimeout(look, LOOK_AGAIN_MS)
      return
    }
    stop()
    const target = pointer ? canvas : mark ?? canvas
    target?.focus({ preventScroll: true })
    if (target !== mark) announce(line)
  }
  stopLooking = stop
  document.addEventListener('keydown', stop, true)
  document.addEventListener('pointerdown', stop, true)
  timer = setTimeout(look, LOOK_AGAIN_MS)
}
