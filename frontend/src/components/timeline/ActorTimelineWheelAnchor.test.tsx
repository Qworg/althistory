import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render } from '@testing-library/react'
import { ActorTimeline, type ActorEventData } from './ActorTimeline'
import { DEFAULT_ACTOR_MARGIN } from './timelineLayout'
import type { TimeRange } from '@/types'

/**
 * #128 in the actor perspective: zooming keeps the time under the pointer
 * under the pointer. d3-zoom measures the pointer in the SVG's pixels and the
 * plot starts a margin to the right; with the transform applied to a scale
 * over the plot's own pixels, every wheel step moved the anchor by
 * (step - 1) x the margin. These run the REAL d3-zoom (no d3 mock).
 */

const WIDTH = 800
const LEFT = DEFAULT_ACTOR_MARGIN.left
const RIGHT = WIDTH - DEFAULT_ACTOR_MARGIN.right

const event = (id: string, year: number): ActorEventData => ({
  id,
  description: `Event ${id}`,
  actor: 'U.S.',
  target: 'France',
  timestamp: `${year}-01-01T00:00:00.000Z`,
  created_at: '1776-07-04T00:00:00.000Z',
  updated_at: '1776-07-04T00:00:00.000Z',
  role: 'actor',
  isHighlighted: false,
})

const events = [event('a', 1700), event('b', 1720), event('c', 1750), event('d', 1780), event('e', 1800)]

function requireSvg(): SVGSVGElement {
  const svg = document.querySelector<SVGSVGElement>('svg[role="group"]')
  if (!svg) throw new Error('actor timeline svg was not rendered')
  return svg
}

function zoomScale(): number {
  const host = requireSvg() as SVGSVGElement & { __zoom?: { k: number } }
  if (!host.__zoom) throw new Error('d3-zoom transform was not attached')
  return host.__zoom.k
}

/** A mark's x in the SVG's pixels: the plot's x plus the margin. Null when it is not drawn. */
function markX(id: string): number | null {
  const mark = document.querySelector(`.actor-event[data-event-id="${id}"]`)
  if (!mark) return null
  const match = /^translate\(([-\d.e]+),\s*([-\d.e]+)\)$/.exec(mark.getAttribute('transform') ?? '')
  if (!match) throw new Error(`unexpected mark transform: ${mark.getAttribute('transform')}`)
  return LEFT + Number(match[1])
}

function wheel(clientX: number, deltaY: number): void {
  act(() => {
    requireSvg().dispatchEvent(new WheelEvent('wheel', { deltaY, clientX, clientY: 150, bubbles: true, cancelable: true }))
  })
}

/** A mouse event d3-zoom accepts as coming from the window (see TimelineZoomPanCoexistence.test.tsx). */
function fireWithView(target: Element | Window, type: string, init: MouseEventInit): void {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init })
  Object.defineProperty(event, 'view', { value: document.defaultView, configurable: true })
  target.dispatchEvent(event)
}

beforeEach(() => {
  // jsdom has no SVG geometry: an identity screen transform, so d3 reads clientX as the SVG's x.
  Object.defineProperty(SVGElement.prototype, 'getScreenCTM', {
    configurable: true,
    writable: true,
    value: () => ({ inverse: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) }),
  })
  Object.defineProperty(SVGElement.prototype, 'createSVGPoint', {
    configurable: true,
    writable: true,
    value: () => {
      const point = { x: 0, y: 0, matrixTransform: () => ({ x: point.x, y: point.y }) }
      return point
    },
  })
  Object.defineProperty(SVGElement.prototype, 'getBBox', {
    configurable: true,
    writable: true,
    value: () => ({ x: 0, y: 0, width: 100, height: 20 }),
  })
  // Where a zoom takes d3's default extent, it reads the SVG's size, which jsdom leaves undefined.
  Object.defineProperty(SVGSVGElement.prototype, 'width', { configurable: true, get: () => ({ baseVal: { value: WIDTH } }) })
  Object.defineProperty(SVGSVGElement.prototype, 'height', { configurable: true, get: () => ({ baseVal: { value: 400 } }) })
})

describe('actor timeline wheel zoom about the pointer (#128)', () => {
  it.each(['b', 'c', 'd'])('keeps mark %s under the pointer, zooming in and back out', (id) => {
    render(<ActorTimeline actor="U.S." layoutMode="chronological" events={events} arcs={[]} width={WIDTH} height={400} />)
    const x = markX(id)!
    expect(x).toBeGreaterThan(LEFT)
    for (const deltaY of [-100, -100, -100, -300, 300, 100, 100, 100]) {
      wheel(x, deltaY)
      expect(markX(id), `after a wheel of ${deltaY}`).not.toBeNull()
      expect(Math.abs(markX(id)! - x), `after a wheel of ${deltaY}`).toBeLessThan(1)
    }
    expect(zoomScale()).toBeCloseTo(1, 6)
  })

  it('keeps the stretch in view across a resize, and the next wheel about the pointer', () => {
    const chart = (width: number) => (
      <ActorTimeline actor="U.S." layoutMode="chronological" events={events} arcs={[]} width={width} height={400} />
    )
    const { rerender } = render(chart(WIDTH))
    for (let i = 0; i < 3; i++) wheel(markX('c')! - 60, -300)
    const plotX = markX('c')! - LEFT
    const inner = (width: number) => width - LEFT - DEFAULT_ACTOR_MARGIN.right

    rerender(chart(1000))
    // The same stretch, over the wider plot.
    expect(markX('c')! - LEFT).toBeCloseTo((plotX * inner(1000)) / inner(WIDTH), 6)
    // And d3 agrees: the first gesture after the resize does not jump.
    const x = markX('c')!
    for (const deltaY of [-100, 100, 100]) {
      wheel(x, deltaY)
      expect(Math.abs(markX('c')! - x), `after a wheel of ${deltaY}`).toBeLessThan(1)
    }
  })

  it('zooms out no further than half the extent, as the timeline does', () => {
    render(<ActorTimeline actor="U.S." layoutMode="chronological" events={events} arcs={[]} width={WIDTH} height={400} />)
    for (let i = 0; i < 6; i++) wheel(markX('c')!, 500)
    expect(zoomScale()).toBeCloseTo(0.5, 6)
  })

  it("stops a pan at the extent's ends, which meet the plot's edges", () => {
    const onTimeRangeChange = vi.fn()
    render(
      <ActorTimeline actor="U.S." layoutMode="chronological" events={events} arcs={[]} width={WIDTH} height={400} onTimeRangeChange={onTimeRangeChange} />
    )
    // The whole extent, as the first wheel tick that changes nothing would report it.
    wheel(markX('c')!, -300)
    wheel(markX('c')!, 300)
    const whole = onTimeRangeChange.mock.lastCall?.[0] as TimeRange
    wheel(markX('c')!, -300)
    const last = () => onTimeRangeChange.mock.lastCall?.[0] as TimeRange
    const view = document.defaultView!
    // Drag the view far left, then far right: each end stops at the plot's edge.
    act(() => {
      fireWithView(requireSvg(), 'mousedown', { button: 0, clientX: RIGHT - 10, clientY: 150 })
      fireWithView(view, 'mousemove', { button: 0, buttons: 1, clientX: RIGHT - 3000, clientY: 150 })
      fireWithView(view, 'mouseup', { button: 0, clientX: RIGHT - 3000, clientY: 150 })
    })
    expect(Math.abs(last().end.getTime() - whole.end.getTime())).toBeLessThan(1000)
    act(() => {
      fireWithView(requireSvg(), 'mousedown', { button: 0, clientX: LEFT + 10, clientY: 150 })
      fireWithView(view, 'mousemove', { button: 0, buttons: 1, clientX: LEFT + 3000, clientY: 150 })
      fireWithView(view, 'mouseup', { button: 0, clientX: LEFT + 3000, clientY: 150 })
    })
    expect(Math.abs(last().start.getTime() - whole.start.getTime())).toBeLessThan(1000)
  })
})
