import { afterEach, describe, expect, it, vi } from 'vitest'
import { scrollPageOnSteepSwipe } from './pageScroll'

type Finger = { clientX: number; clientY: number }

describe('a swipe over a timeline canvas (#182)', () => {
  let stop = () => {}
  afterEach(() => {
    stop()
    document.body.innerHTML = ''
  })

  /** A canvas whose own (d3's) touchmove listener prevents the default, as d3-zoom's does. */
  function setup() {
    const canvas = document.body.appendChild(document.createElement('div'))
    const mark = canvas.appendChild(document.createElement('span'))
    const d3 = vi.fn((event: Event) => event.preventDefault())
    canvas.addEventListener('touchmove', d3)
    stop = scrollPageOnSteepSwipe(canvas)
    const send = (type: string, ...touches: Finger[]) => {
      const event = new window.Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'touches', { value: touches })
      mark.dispatchEvent(event)
      return event
    }
    return { d3, send }
  }

  it('up or down is left to the browser, which scrolls the page', () => {
    const { d3, send } = setup()
    send('touchstart', { clientX: 400, clientY: 300 })
    expect(send('touchmove', { clientX: 404, clientY: 280 }).defaultPrevented).toBe(false)
    // Decided once: a swipe that drifts sideways stays a scroll.
    expect(send('touchmove', { clientX: 480, clientY: 270 }).defaultPrevented).toBe(false)
    expect(d3).not.toHaveBeenCalled()
  })

  it('sideways pans the timeline, also when it drifts', () => {
    const { d3, send } = setup()
    send('touchstart', { clientX: 400, clientY: 300 })
    expect(send('touchmove', { clientX: 380, clientY: 296 }).defaultPrevented).toBe(true)
    send('touchmove', { clientX: 378, clientY: 200 })
    expect(d3).toHaveBeenCalledTimes(2)
  })

  it('two fingers zoom, whichever way they move', () => {
    const { d3, send } = setup()
    send('touchstart', { clientX: 400, clientY: 300 })
    send('touchstart', { clientX: 400, clientY: 300 }, { clientX: 400, clientY: 200 })
    send('touchmove', { clientX: 400, clientY: 340 }, { clientX: 400, clientY: 160 })
    expect(d3).toHaveBeenCalledTimes(1)
  })
})
