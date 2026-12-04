import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render } from '@testing-library/react'
import { Timeline } from './Timeline'
import { DEFAULT_TIMELINE_MARGIN } from './timelineLayout'
import type { Event } from '@/types'

/**
 * #128: zooming keeps the time under the pointer under the pointer.
 *
 * d3-zoom measures the pointer in the SVG's pixels, while the plot starts a
 * margin to the right; with the transform applied to a scale laid over the
 * plot's own pixels, every wheel step moved the anchor by (step - 1) x the
 * margin, and a mark under the pointer drifted away from it. These run the
 * REAL d3-zoom (no d3 mock) and read where each mark is drawn.
 */

/** The extent's end, which a test may move (the start is fixed). */
const scales = vi.hoisted(() => ({ end: new Date('2024-01-05T00:00:00Z') }))

vi.mock('@/hooks/useTimelineScales', async () => {
  const { useMemo } = await import('react')
  return {
    useTimelineScales: (_events: unknown, _arcs: unknown, width: number, _height: number, margin: { left: number; right: number }) => {
      const end = scales.end
      // Stable while the end is, as the real hook's extent is.
      const xDomain = useMemo((): [Date, Date] => [new Date('2024-01-01T00:00:00Z'), end], [end])
      return { innerWidth: width - margin.left - margin.right, innerHeight: 344, xDomain }
    }
  }
})

const makeEvent = (id: string, timestamp: string): Event => ({
  id,
  description: `Event ${id}`,
  actor: 'Actor',
  target: 'Target',
  timestamp,
  created_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z'
})

/** One event a day, from the extent's start (the plot's left edge) to its end (the right edge). */
const events: Event[] = ['01', '02', '03', '04', '05'].map((day) => makeEvent(`d${day}`, `2024-01-${day}T00:00:00Z`))

const WIDTH = 800

function requireSvg(): SVGSVGElement {
  const svg = document.querySelector('svg')
  if (!svg) throw new Error('timeline svg was not rendered')
  return svg
}

function zoomScale(): number {
  const host = requireSvg() as SVGSVGElement & { __zoom?: { k: number } }
  if (!host.__zoom) throw new Error('d3-zoom transform was not attached')
  return host.__zoom.k
}

/** A mark's x in the SVG's pixels (jsdom's client pixels here): the plot's x plus the margin. */
function markClientX(id: string, marginLeft: number): number | null {
  const mark = document.querySelector(`[data-event-id="${id}"]`)
  if (!mark) return null
  const match = /^translate\(([-\d.e]+),\s*([-\d.e]+)\)$/.exec(mark.getAttribute('transform') ?? '')
  if (!match) throw new Error(`unexpected mark transform: ${mark.getAttribute('transform')}`)
  return marginLeft + Number(match[1])
}

/** A plain wheel tick (a mouse wheel's 100 px is 2^0.2, about 1.15x, to d3). */
function wheel(clientX: number, deltaY: number): void {
  act(() => {
    requireSvg().dispatchEvent(
      new WheelEvent('wheel', { deltaY, clientX, clientY: 120, bubbles: true, cancelable: true })
    )
  })
}

/** Wheels over a mark, in and then back out, and returns how far it strays from the pointer at each step. */
function strayWhileWheeling(id: string, marginLeft: number, steps: number[]): number[] {
  const x = markClientX(id, marginLeft)
  if (x === null) throw new Error(`mark ${id} was not rendered`)
  return steps.map((deltaY) => {
    wheel(x, deltaY)
    const now = markClientX(id, marginLeft)
    if (now === null) throw new Error(`mark ${id} left the view while zoomed about it`)
    return Math.abs(now - x)
  })
}

const IN_AND_OUT = [-100, -100, -100, -100, -300, 300, 100, 100, 100, 100]

beforeEach(() => {
  scales.end = new Date('2024-01-05T00:00:00Z')
  // jsdom has no SVG geometry: an identity screen transform, so d3 reads clientX as the SVG's x.
  Object.defineProperty(SVGElement.prototype, 'getScreenCTM', {
    configurable: true,
    writable: true,
    value: () => ({ inverse: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) })
  })
  Object.defineProperty(SVGElement.prototype, 'createSVGPoint', {
    configurable: true,
    writable: true,
    value: () => {
      const point = { x: 0, y: 0, matrixTransform: () => ({ x: point.x, y: point.y }) }
      return point
    }
  })
})

describe('wheel zoom about the pointer (#128)', () => {
  it.each(['d02', 'd03', 'd04'])('keeps mark %s under the pointer, zooming in and back out', (id) => {
    render(<Timeline events={events} arcs={[]} width={WIDTH} height={400} />)
    const stray = strayWhileWheeling(id, DEFAULT_TIMELINE_MARGIN.left, IN_AND_OUT)
    for (const px of stray) expect(px).toBeLessThan(1)
    // Back where it started: the whole extent.
    expect(zoomScale()).toBeCloseTo(1, 6)
  })

  it.each(['d01', 'd05'])('keeps mark %s, at an end of the extent, under the pointer up to the 20x cap', (id) => {
    render(<Timeline events={events} arcs={[]} width={WIDTH} height={400} />)
    const stray = strayWhileWheeling(id, DEFAULT_TIMELINE_MARGIN.left, [...Array(10).fill(-300), 300, 300])
    expect(zoomScale()).toBeGreaterThan(5)
    for (const px of stray) expect(px).toBeLessThan(1)
  })

  it('anchors on the pointer whatever the left margin is', () => {
    const margin = { top: 20, right: 30, bottom: 40, left: 140 }
    render(<Timeline events={events} arcs={[]} width={WIDTH} height={400} margin={margin} />)
    const stray = strayWhileWheeling('d02', margin.left, IN_AND_OUT)
    for (const px of stray) expect(px).toBeLessThan(1)
  })

  // Both of these land inside the wheel's gesture (d3 holds it open 150 ms
  // after a tick), when d3 hands a transform set on the node to the gesture's
  // own listeners: the timeline's must not read it as the user's zoom.
  it('keeps the view, and the anchor, when the left margin changes mid-gesture', () => {
    const before = { top: 16, right: 16, bottom: 40, left: 56 }
    const after = { ...before, left: 140 }
    // The same plot width either side, so the view is the same pixels, a margin further right.
    const { rerender } = render(<Timeline events={events} arcs={[]} width={WIDTH} height={400} margin={before} />)
    wheel(markClientX('d02', before.left)!, -300)
    const plotX = markClientX('d02', before.left)! - before.left
    rerender(<Timeline events={events} arcs={[]} width={WIDTH + after.left - before.left} height={400} margin={after} />)
    expect(markClientX('d02', after.left)! - after.left).toBeCloseTo(plotX, 6)
    for (const px of strayWhileWheeling('d02', after.left, IN_AND_OUT)) expect(px).toBeLessThan(1)
  })

  it('keeps the view, and the anchor, when the extent grows mid-gesture (a page of events arriving)', () => {
    const left = DEFAULT_TIMELINE_MARGIN.left
    const { rerender } = render(<Timeline events={events} arcs={[]} width={WIDTH} height={400} />)
    wheel(markClientX('d02', left)!, -300)
    const x = markClientX('d02', left)
    scales.end = new Date('2024-01-09T00:00:00Z')
    rerender(<Timeline events={[...events, makeEvent('d09', '2024-01-09T00:00:00Z')]} arcs={[]} width={WIDTH} height={400} />)
    expect(markClientX('d02', left)).toBeCloseTo(x!, 6)
    for (const px of strayWhileWheeling('d02', left, IN_AND_OUT)) expect(px).toBeLessThan(1)
  })

  it("stops a pan at the extent's ends, which meet the plot's edges", () => {
    render(<Timeline events={events} arcs={[]} width={WIDTH} height={400} />)
    const left = DEFAULT_TIMELINE_MARGIN.left
    const right = WIDTH - DEFAULT_TIMELINE_MARGIN.right
    wheel(left + 200, -300)
    // Panned as far as it goes each way, an end of the extent is at the plot's edge, no further.
    for (let i = 0; i < 40; i++) fireEvent.keyDown(requireSvg(), { key: 'PageDown' })
    expect(markClientX('d05', left)).toBeCloseTo(right, 6)
    for (let i = 0; i < 40; i++) fireEvent.keyDown(requireSvg(), { key: 'PageUp' })
    expect(markClientX('d01', left)).toBeCloseTo(left, 6)
  })

  it("zooms the canvas's '+' and '-' about the plot's centre", () => {
    render(<Timeline events={events} arcs={[]} width={WIDTH} height={400} />)
    const left = DEFAULT_TIMELINE_MARGIN.left
    // The 3rd is the middle of the extent, so it is drawn at the plot's centre.
    const centre = markClientX('d03', left)
    expect(centre).toBeCloseTo(left + (WIDTH - left - DEFAULT_TIMELINE_MARGIN.right) / 2, 6)
    for (const key of ['+', '+', '+', '-']) {
      fireEvent.keyDown(requireSvg(), { key })
      expect(markClientX('d03', left)).toBeCloseTo(centre!, 6)
    }
    expect(zoomScale()).toBeCloseTo(1.5625, 6)
  })
})

describe('pinch zoom about the fingers (#128)', () => {
  const maxTouchPoints = Object.getOwnPropertyDescriptor(Navigator.prototype, 'maxTouchPoints')
  beforeEach(() => {
    // d3 listens for touches where the device has them.
    Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { configurable: true, get: () => 5 })
  })
  afterEach(() => {
    if (maxTouchPoints) Object.defineProperty(Navigator.prototype, 'maxTouchPoints', maxTouchPoints)
    else delete (Navigator.prototype as { maxTouchPoints?: number }).maxTouchPoints
  })

  const finger = (identifier: number, clientX: number) => ({ identifier, clientX, clientY: 120 })
  function touch(type: string, touches: ReturnType<typeof finger>[], changedTouches: ReturnType<typeof finger>[]) {
    const event = new globalThis.Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'touches', { value: touches })
    Object.defineProperty(event, 'changedTouches', { value: changedTouches })
    Object.defineProperty(event, 'view', { value: document.defaultView })
    act(() => {
      requireSvg().dispatchEvent(event)
    })
  }

  it('keeps the mark between two spreading fingers between them', () => {
    render(<Timeline events={events} arcs={[]} width={WIDTH} height={400} />)
    const left = DEFAULT_TIMELINE_MARGIN.left
    const x = markClientX('d02', left)!
    touch('touchstart', [finger(1, x - 40)], [finger(1, x - 40)])
    touch('touchstart', [finger(1, x - 40), finger(2, x + 40)], [finger(2, x + 40)])
    touch('touchmove', [finger(1, x - 80), finger(2, x + 80)], [finger(1, x - 80), finger(2, x + 80)])
    touch('touchend', [], [finger(1, x - 80), finger(2, x + 80)])
    expect(zoomScale()).toBeCloseTo(2, 6)
    expect(markClientX('d02', left)).toBeCloseTo(x, 6)
  })
})
