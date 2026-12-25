import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render } from '@testing-library/react'
import { Timeline } from './Timeline'
import type { Event } from '@/types'

/**
 * What windowing actually bounds, measured through the REAL zoom path.
 *
 * TimelineVirtualization.test.tsx pins `useTimelineScales` to a domain narrower
 * than its dataset, which is a useful way to test the filter wiring but cannot
 * happen in production: the extent is derived from the data, so at fit-to-view
 * every mark is genuinely on screen. This file uses the real hook and the real
 * d3-zoom behaviour and drives the viewport with wheel gestures, so the numbers
 * here are the ones the component produces for real datasets.
 *
 * The headline these tests exist to pin down: windowing culls OFF-SCREEN marks.
 * It does not bound the mounted count independently of N: the window is
 * `1 + 2 * overscan = 2` visible spans wide, so at 20x it still covers 1/10 of
 * the data extent and a uniform dataset mounts about N/10 marks there.
 */

/** As far as every timeline zooms in (a dense one goes further: timelineExtent's `maxZoomFor`). */
const DEEP_ZOOM = 20
/** The plot area: the mocked-free Timeline default margin of 56 with width 800. */
const MARGIN_LEFT = 56
const INNER_WIDTH = 728

const makeEvent = (id: string, timestamp: string): Event => ({
  id,
  description: `Event ${id}`,
  actor: 'Actor',
  target: 'Target',
  timestamp,
  created_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z'
})

const DAY_MS = 24 * 60 * 60 * 1000

/** `count` events evenly spread over `spanDays` starting at 2024-01-01T00:00Z. */
const uniformEvents = (count: number, spanDays: number): Event[] =>
  Array.from({ length: count }, (_, i) =>
    makeEvent(`u-${i}`, new Date(Date.UTC(2024, 0, 1) + (i * spanDays * DAY_MS) / count).toISOString())
  )

const renderedEventCount = (): number => document.querySelectorAll('[data-event-id]').length

function requireSvg(): SVGSVGElement {
  const svg = document.querySelector('svg')
  if (!svg) throw new Error('timeline svg was not rendered')
  return svg
}

/** d3-zoom stores the live transform on the node it is bound to. */
function zoomScale(svg: SVGSVGElement): number {
  const host = svg as SVGSVGElement & { __zoom?: { k: number } }
  if (!host.__zoom) throw new Error('d3-zoom transform was not attached')
  return host.__zoom.k
}

/**
 * A real ctrl-wheel zoom. `clientX` is where the wheel lands and d3 keeps the
 * time under that pixel fixed, so the view grows around it. A ctrl-wheel delta
 * of -50 is one doubling (d3: k *= 2^(-deltaY * 0.002 * 10)).
 */
function wheelZoom(svg: SVGSVGElement, deltaY: number, clientX: number): void {
  act(() => {
    svg.dispatchEvent(
      new WheelEvent('wheel', {
        deltaY,
        clientX,
        clientY: 200,
        ctrlKey: true,
        bubbles: true,
        cancelable: true
      })
    )
  })
}

/** Zooms to 20x by the wheel, about the pixel at `clientX`. */
function zoomDeep(svg: SVGSVGElement, clientX: number): void {
  // One doubling per 50 of delta.
  wheelZoom(svg, -50 * Math.log2(DEEP_ZOOM / zoomScale(svg)), clientX)
  // Asserted, not assumed: this is the zoom level the claim is about.
  expect(zoomScale(svg)).toBeCloseTo(DEEP_ZOOM, 6)
}

beforeEach(() => {
  vi.clearAllMocks()
  // jsdom does not implement these SVG geometry helpers used by d3.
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

describe('windowing through the real zoom path', () => {
  // These render thousand-mark timelines; two seconds alone is five under the
  // load of the whole suite, which is the default limit.
  vi.setConfig({ testTimeout: 30_000 })

  it('mounts a proportional slice, not a bounded count, at 20x', () => {
    const small = render(<Timeline events={uniformEvents(1000, 4)} arcs={[]} width={800} height={400} />)
    zoomDeep(requireSvg(), MARGIN_LEFT + INNER_WIDTH / 2)
    const mountedAt1000 = renderedEventCount()
    small.unmount()

    render(<Timeline events={uniformEvents(2000, 4)} arcs={[]} width={800} height={400} />)
    zoomDeep(requireSvg(), MARGIN_LEFT + INNER_WIDTH / 2)
    const mountedAt2000 = renderedEventCount()

    // The window is (1 + 2 * 0.5) visible spans wide and the view is 20x, so
    // each mount is a fixed fraction of the dataset. Measured here: 104 of 1000
    // and 208 of 2000, i.e. about N/9.6 both times.
    expect(mountedAt1000).toBeGreaterThan(1000 / 12)
    expect(mountedAt1000).toBeLessThan(1000 / 8)
    expect(mountedAt2000).toBeGreaterThan(2000 / 12)
    expect(mountedAt2000).toBeLessThan(2000 / 8)

    // Doubling the dataset doubles the mounted count at the same zoom. This is
    // the limit the stronger claim would have hidden.
    expect(mountedAt2000 / mountedAt1000).toBeGreaterThan(1.7)
    expect(mountedAt2000 / mountedAt1000).toBeLessThan(2.3)
  })

  it('does not reduce a fully-visible dataset, and culls as marks leave the viewport', () => {
    const eventCount = 240
    render(<Timeline events={uniformEvents(eventCount, 4)} arcs={[]} width={800} height={400} />)

    // At fit-to-view every mark really is on screen, so every mark mounts.
    // Windowing culls off-screen marks; it does not shrink a visible dataset.
    expect(renderedEventCount()).toBe(eventCount)

    // A mild zoom accordingly drops almost nothing: the wheel is anchored on
    // the plot's centre, so the window (two visible spans either side at 2x)
    // still covers the whole extent.
    const svg = requireSvg()
    wheelZoom(svg, -50, MARGIN_LEFT + INNER_WIDTH / 2)
    expect(zoomScale(svg)).toBeCloseTo(2, 6)
    expect(renderedEventCount()).toBe(eventCount)

    // Past that, marks leave the DOM as they leave the viewport.
    zoomDeep(svg, MARGIN_LEFT + INNER_WIDTH / 2)
    const zoomedCount = renderedEventCount()
    expect(zoomedCount).toBeLessThan(eventCount / 4)
    expect(zoomedCount).toBeGreaterThan(eventCount / 25)
  })

  it('culls a dense region that the viewport has zoomed away from', () => {
    // Production-reachable version of the mock-extent case: 2,000 events in
    // 2022 and 5 in January 2024, so the extent spans two years while the
    // interesting marks are a two-year zoom away from the bulk of the data.
    const cluster = Array.from({ length: 2000 }, (_, i) =>
      makeEvent(`cluster-${i}`, new Date(Date.UTC(2022, 0, 1) + i * 60_000).toISOString())
    )
    const recent = [
      makeEvent('recent-a', '2024-01-01T00:00:00Z'),
      makeEvent('recent-b', '2024-01-02T00:00:00Z'),
      makeEvent('recent-c', '2024-01-03T00:00:00Z'),
      makeEvent('recent-d', '2024-01-04T00:00:00Z'),
      makeEvent('recent-e', '2024-01-05T00:00:00Z')
    ]
    render(<Timeline events={[...cluster, ...recent]} arcs={[]} width={800} height={400} />)
    // Two thousand and five in view: a bar for each stretch that holds some, and no marks.
    const bars = [...document.querySelectorAll('[data-timeline-period]')].map((bar) => bar.getAttribute('aria-label'))
    expect(renderedEventCount()).toBe(0)
    expect(bars.map((label) => Number(/: ([\d,]+) event/.exec(label!)![1]!.replace(',', '')))).toEqual([2000, 5])

    // Zoom on the sparse end, anchored on the right edge of the plot (the
    // extent's end), which the wheel keeps in place: the 2024 marks stay in view.
    zoomDeep(requireSvg(), MARGIN_LEFT + INNER_WIDTH)

    expect(renderedEventCount()).toBe(5)
    expect(document.querySelector('[data-event-id="recent-a"]')).toBeInTheDocument()
    expect(document.querySelector('[data-event-id="cluster-0"]')).not.toBeInTheDocument()
  })
})
