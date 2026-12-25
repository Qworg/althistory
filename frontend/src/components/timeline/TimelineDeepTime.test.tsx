import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, render } from '@testing-library/react'
import { ActorTimeline, type ActorEventData } from './ActorTimeline'
import { Timeline } from './Timeline'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { MAX_AXIS_MS, isoOfAxisTime, readHistoricalText } from '@althistory/calendar'
import type { Arc, Event } from '@/types'

/**
 * A history of a million years, drawn by the real scales (docs/specs/deep-time.md,
 * Req 12): events from 500,000 BCE to 300,000 CE, and a chronicle of a world
 * whose day is 30 hours long, none of which a JavaScript Date can hold.
 */

const event = (id: string, timestamp: string): Event => ({
  id,
  description: `Event ${id}`,
  actor: 'Actor',
  target: 'Target',
  timestamp,
  created_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z',
})

const arc = (id: string, start: string, end: string): Arc => ({
  id,
  name: `Arc ${id}`,
  description: '',
  parent_arc_id: null,
  start_time: start,
  end_time: end,
  level: 0,
  created_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z',
})

const axisLabels = () => Array.from(document.querySelectorAll('svg text.font-mono-code')).map((text) => text.textContent ?? '')

beforeEach(() => {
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
  // d3-zoom's default extent (ActorTimeline sets none) reads the SVG's size, which jsdom leaves undefined.
  Object.defineProperty(SVGSVGElement.prototype, 'width', { configurable: true, get: () => ({ baseVal: { value: 900 } }) })
  Object.defineProperty(SVGSVGElement.prototype, 'height', { configurable: true, get: () => ({ baseVal: { value: 400 } }) })
})

describe('a timeline of a million years', () => {
  const events = [
    event('a', '-499999-06-15T00:00:00.000Z'),
    event('b', '-000043-03-15T00:00:00.000Z'),
    event('c', '1066-10-14T09:00:00.000Z'),
    event('d', '+300000-01-01T00:00:00.000Z'),
  ]

  it('draws every event and arc at its own place, with no NaN anywhere', () => {
    const { container } = render(
      <Timeline events={events} arcs={[arc('age', '-499999-01-01T00:00:00.000Z', '+300000-12-31T23:59:59.999Z')]} width={900} height={400} />
    )
    expect(container.querySelectorAll('[data-event-id]')).toHaveLength(4)
    expect(container.innerHTML).not.toContain('NaN')
    expect(container.innerHTML).not.toContain('Invalid')
    // Left to right in time.
    const xs = ['a', 'b', 'c', 'd'].map((id) => Number(container.querySelector(`[data-event-id="${id}"]`)?.getAttribute('transform')?.match(/translate\(([^,]+),/)?.[1] ?? NaN))
    expect(xs.every(Number.isFinite)).toBe(true)
    expect(xs).toEqual([...xs].sort((p, q) => p - q))
    expect(xs[3]! - xs[0]!).toBeGreaterThan(300)
  })

  it('labels its axis in years with their era, each label once', () => {
    render(<Timeline events={events} arcs={[]} width={900} height={400} />)
    const labels = axisLabels()
    expect(labels.length).toBeGreaterThan(2)
    expect(new Set(labels).size).toBe(labels.length)
    // As the locale writes a year and its era (en-US here), as the event labels do.
    expect(labels.some((label) => /^\d+ BCE$/.test(label))).toBe(true)
    expect(labels.some((label) => /^\d+$/.test(label))).toBe(true)
    expect(labels.every((label) => /^\d+( BCE)?$/.test(label))).toBe(true)
  })

  it('keeps a real history\'s axis in the d3 style it always had', () => {
    render(<Timeline events={[event('x', '1843-01-01T00:00:00.000Z'), event('y', '1871-06-01T00:00:00.000Z')]} arcs={[]} width={900} height={400} />)
    const labels = axisLabels()
    expect(labels.some((label) => /^18\d\d$|^18\d0s$/.test(label))).toBe(true)
    expect(labels.some((label) => /CE|BCE/.test(label))).toBe(false)
  })
})

describe('a fortnight before 1 CE, on the main timeline', () => {
  it.each(['-000043-03-01T00:00:00.000Z', '-008999-03-01T00:00:00.000Z'])('drops the day ticks whose labels would overprint, from %s', (from) => {
    const to = new Date(+new Date(from) + 13.5 * 86_400_000).toISOString()
    render(<Timeline events={[event('a', from), event('b', to)]} arcs={[]} width={1300} height={400} />)
    const ticks = Array.from(document.querySelectorAll('svg text.font-mono-code')).map((text) => ({
      label: text.textContent ?? '',
      x: Number(/translate\(([^,]+),/.exec(text.parentElement?.getAttribute('transform') ?? '')?.[1]),
    }))
    expect(ticks.length).toBeGreaterThan(2)
    expect(ticks.every((tick) => / BCE$/.test(tick.label) && Number.isFinite(tick.x))).toBe(true)
    for (let i = 1; i < ticks.length; i++) {
      // 12px monospace: 7.2px a character.
      expect(ticks[i]!.x - ticks[i - 1]!.x, JSON.stringify(ticks)).toBeGreaterThanOrEqual(((ticks[i]!.label.length + ticks[i - 1]!.label.length) * 7.2) / 2)
    }
  })
})

describe('one event before 1 CE, on the main timeline', () => {
  // It stood on an axis of twenty seconds, which said nothing of when it was (#164).
  it('labels the year around it once a tick, in BCE', () => {
    render(<Timeline events={[event('a', '-000043-03-15T12:00:00.000Z')]} arcs={[]} width={1300} height={400} />)
    const labels = axisLabels()
    expect(labels.length).toBeGreaterThan(2)
    expect(new Set(labels).size, JSON.stringify(labels)).toBe(labels.length)
    for (const label of labels) {
      expect(label).toMatch(/^4[345]-\d{2} BCE$/)
      expect(readHistoricalText(label, 'start').ok, label).toBe(true)
    }
  })
})

describe('a history a Date can hold, near its lower bound', () => {
  // d3's utcYear.every(k) floors the domain's start to a multiple of k, which near -271,821
  // is an Invalid Date: it ticks nothing. These histories are inside a Date's range.
  const spans: Array<[string, string]> = [
    ['-250000-01-01T00:00:00.000Z', '+050000-01-01T00:00:00.000Z'],
    ['-200000-01-01T00:00:00.000Z', '+100000-01-01T00:00:00.000Z'],
  ]
  const actorEvents = (stamps: string[]): ActorEventData[] =>
    stamps.map((stamp, i) => ({ ...event(`e${i}`, stamp), actor: 'Actor', role: 'actor' as const, isHighlighted: false }))

  for (const [from, to] of spans) {
    it(`labels a Timeline's axis from ${from} to ${to} in BCE years`, () => {
      render(<Timeline events={[event('a', from), event('b', to)]} arcs={[]} width={900} height={400} />)
      const labels = axisLabels()
      expect(labels.length).toBeGreaterThan(2)
      expect(new Set(labels).size).toBe(labels.length)
      expect(labels.some((label) => /\d BCE$/.test(label))).toBe(true)
      // 200,001 BCE is year -200000: never "-200000s" or a bare negative year.
      expect(labels.some((label) => /^-|s$/.test(label))).toBe(false)
    })

    it(`labels an ActorTimeline's axis from ${from} to ${to} in BCE years`, () => {
      render(<ActorTimeline events={actorEvents([from, to])} arcs={[]} actor="Actor" layoutMode="chronological" width={900} height={400} />)
      const labels = axisLabels()
      expect(labels.length).toBeGreaterThan(2)
      expect(labels.some((label) => /\d BCE$/.test(label))).toBe(true)
      expect(labels.some((label) => /^-|s$/.test(label))).toBe(false)
    })
  }
})

describe('a world chronicle of a million years', () => {
  const world = {
    version: 2,
    dayLength: 30 * 3600,
    primary: 'ages',
    calendars: [
      {
        id: 'ages',
        name: 'The Count of Ages',
        parts: [
          { name: 'Ember', days: 40 },
          { name: 'Ash', days: 41 },
        ],
        epoch: 0,
        eras: [{ label: 'AF', from: 1 }],
      },
    ],
  }
  /** The first moment of a world year: 81 days of 30 hours each. */
  const startOf = (year: number) => isoOfAxisTime(BigInt(year - 1) * 81n * 108_000_000n)

  beforeEach(() => {
    useWorldCalendarStore.getState().setCalendar(world)
  })

  afterEach(() => {
    useWorldCalendarStore.getState().setCalendar(null)
  })

  it('labels its axis in the world\'s own years, a million of them', () => {
    const { container } = render(
      <Timeline events={[event('p', startOf(10)), event('q', startOf(250_000)), event('r', startOf(1_000_000))]} arcs={[]} width={900} height={400} />
    )
    expect(startOf(1_000_000)).toMatch(/^\+\d{6,}-/)
    expect(container.innerHTML).not.toContain('NaN')
    const labels = axisLabels()
    expect(labels.length).toBeGreaterThan(1)
    expect(new Set(labels).size).toBe(labels.length)
    expect(labels.every((label) => /AF/.test(label))).toBe(true)
  })
})

/** A real ctrl-wheel gesture, which d3-zoom turns into a zoom of `2^(-deltaY / 50)`. */
function wheelZoom(svg: SVGSVGElement, deltaY: number): void {
  act(() => {
    svg.dispatchEvent(new WheelEvent('wheel', { deltaY, clientX: 450, clientY: 200, ctrlKey: true, bubbles: true, cancelable: true }))
  })
}

const zoomOf = (svg: SVGSVGElement) => (svg as SVGSVGElement & { __zoom: { k: number } }).__zoom.k

describe('zooming out of a history a Date can hold', () => {
  // 200,000 BCE to 100,000 CE: 300,000 years, and every moment of it a Date can hold.
  const edges = ['-200000-01-01T00:00:00.000Z', '+100000-01-01T00:00:00.000Z']

  it('keeps every mark and tick finite when a Timeline zooms out to half', () => {
    const events = [event('a', edges[0]!), event('b', '1066-10-14T09:00:00.000Z'), event('c', edges[1]!)]
    const { container } = render(<Timeline events={events} arcs={[]} width={900} height={400} />)
    const svg = container.querySelector('svg') as SVGSVGElement
    wheelZoom(svg, 50)
    expect(zoomOf(svg)).toBeCloseTo(0.5, 5)
    expect(container.innerHTML).not.toContain('NaN')
    expect(container.innerHTML).not.toContain('Invalid')
    expect(container.querySelectorAll('[data-event-id]')).toHaveLength(3)
    expect(axisLabels().length).toBeGreaterThan(2)
  })

  it('keeps an ActorTimeline finite at its widest zoom, a half', () => {
    const actorEvents: ActorEventData[] = [event('a', '-100000-01-01T00:00:00.000Z'), event('b', '+100000-01-01T00:00:00.000Z')].map((e) => ({
      ...e,
      actor: 'Actor',
      role: 'actor' as const,
      isHighlighted: false,
    }))
    const { container } = render(<ActorTimeline events={actorEvents} arcs={[]} actor="Actor" layoutMode="chronological" width={900} height={400} />)
    const svg = container.querySelector('svg[role="group"]') as SVGSVGElement
    wheelZoom(svg, 400)
    expect(zoomOf(svg)).toBeCloseTo(0.5, 5)
    expect(container.innerHTML).not.toContain('NaN')
    expect(container.innerHTML).not.toContain('Invalid')
    expect(container.querySelectorAll('.actor-event').length).toBe(2)
  }, 30_000)
})

describe('a history past what a Date holds, at the zoom a person starts at', () => {
  const YEAR = 365.2425 * 86_400_000
  const iso = (years: number) => isoOfAxisTime(BigInt(Math.round(years * YEAR)))
  const actorEvents = (stamps: string[]): ActorEventData[] =>
    stamps.map((stamp, i) => ({ ...event(`e${i}`, stamp), actor: 'Actor', role: 'actor' as const, isHighlighted: false }))

  it('mounts every event of a history from 0 to +200 million years at k=1', () => {
    const events = [event('a', iso(0)), event('b', iso(100_000_000)), event('c', iso(200_000_000))]
    const { container } = render(<Timeline events={events} arcs={[]} width={900} height={400} />)
    expect(container.querySelectorAll('[data-event-id]')).toHaveLength(3)
    expect(container.innerHTML).not.toContain('NaN')
    expect(container.innerHTML).not.toContain('Invalid')
  })

  it('renders a history that ends near the axis bound, whose padding would pass it', () => {
    const events = [event('a', iso(280_000_000)), event('b', isoOfAxisTime(MAX_AXIS_MS - 1000n))]
    const { container } = render(<Timeline events={events} arcs={[]} width={900} height={400} />)
    expect(container.querySelectorAll('[data-event-id]')).toHaveLength(2)
    expect(container.innerHTML).not.toContain('NaN')
    expect(container.innerHTML).not.toContain('Invalid')
  })

  it('keeps an ActorTimeline of plus and minus 30 million years finite when zoomed out to its widest, a half', () => {
    const stamps = [iso(-30_000_000), iso(0), iso(30_000_000)]
    const { container } = render(<ActorTimeline events={actorEvents(stamps)} arcs={[]} actor="Actor" layoutMode="chronological" width={900} height={400} />)
    const svg = container.querySelector('svg[role="group"]') as SVGSVGElement
    wheelZoom(svg, 400)
    expect(zoomOf(svg)).toBeCloseTo(0.5, 5)
    expect(container.innerHTML).not.toContain('NaN')
    expect(container.innerHTML).not.toContain('Invalid')
    expect(container.querySelectorAll('.actor-event')).toHaveLength(3)
  }, 30_000)

  it('renders an ActorTimeline of a history ending near the axis bound', () => {
    const stamps = [iso(0), isoOfAxisTime(MAX_AXIS_MS - 1000n)]
    const { container } = render(<ActorTimeline events={actorEvents(stamps)} arcs={[]} actor="Actor" layoutMode="chronological" width={900} height={400} />)
    expect(container.querySelectorAll('.actor-event')).toHaveLength(2)
    expect(container.innerHTML).not.toContain('NaN')
    expect(container.innerHTML).not.toContain('Invalid')
  })

  it('draws a bounded number of ticks for 300,000 Gregorian years, not one per decade', () => {
    const stamps = ['-200000-01-01T00:00:00.000Z', '+100000-01-01T00:00:00.000Z']
    const { container } = render(<ActorTimeline events={actorEvents(stamps)} arcs={[]} actor="Actor" layoutMode="chronological" width={900} height={400} />)
    const ticks = container.querySelectorAll('.x-axis .tick')
    expect(ticks.length).toBeGreaterThan(1)
    expect(ticks.length).toBeLessThanOrEqual(Math.ceil(900 / 96) + 1)
  })
})
