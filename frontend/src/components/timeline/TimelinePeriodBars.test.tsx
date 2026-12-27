import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { axe } from 'vitest-axe'
import { Timeline } from './Timeline'
import { forgetTimelineViews } from './timelineViewMemory'
import type { TimelineLink } from './timelineLinks'
import type { Arc, Event } from '@/types'
import type { TimelinePeriods } from '@/hooks/useTimelineEvents'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { VAEL } from '@/test/fixtures/worldCalendars'

/**
 * The timeline of a history too full to draw event by event, or larger than
 * what is loaded (#171), through the real scale and zoom.
 */

const DAY = 86_400_000
const START = Date.UTC(1200, 0, 1)
const iso = (day: number) => new Date(START + day * DAY).toISOString()
const event = (id: string, day: number): Event => ({
  id, description: `Event ${id}`, actor: 'A', target: 'B', timestamp: iso(day), created_at: '', updated_at: '',
})
const daily = (count: number, from = 0) => Array.from({ length: count }, (_, i) => event(`e${from + i}`, from + i))
const arc: Arc = {
  id: 'a1', name: 'The century', description: '', start_time: iso(0), end_time: iso(3999), level: 0, parent_arc_id: null, created_at: '', updated_at: '',
}
/** The counts of a history of an event a day for `days`, in stretches of ten days. */
const counts = (days: number): TimelinePeriods => ({
  whole: {
    total: days,
    first: iso(0),
    last: iso(days - 1),
    periods: Array.from({ length: days / 10 }, (_, n) => ({ start: iso(n * 10), end: iso(n * 10 + 10), count: 10 })),
  },
  window: null,
  loadedWhole: null,
})

const canvas = () => document.querySelector<SVGSVGElement>('svg[data-timeline-canvas]')!
const bars = () => [...document.querySelectorAll<SVGGElement>('[data-timeline-period]')]
const marks = () => [...document.querySelectorAll('[data-event-id]')].map((mark) => mark.getAttribute('data-event-id'))
const countIn = (bar: Element) => Number(/: ([\d,]+) event/.exec(bar.getAttribute('aria-label')!)![1]!.replace(/,/g, ''))
const counted = () => bars().reduce((sum, bar) => sum + countIn(bar), 0)
const zoomOf = () => (canvas() as SVGSVGElement & { __zoom?: { k: number } }).__zoom?.k ?? 1
const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key })
const wheel = (deltaY: number, clientX = 500) =>
  act(() => {
    canvas().dispatchEvent(new WheelEvent('wheel', { deltaY, clientX, clientY: 200, ctrlKey: true, bubbles: true, cancelable: true }))
  })

afterEach(() => act(() => useWorldCalendarStore.getState().setCalendar(null)))
beforeEach(() => {
  Object.defineProperty(SVGElement.prototype, 'getScreenCTM', {
    configurable: true, writable: true, value: () => ({ inverse: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) }),
  })
  Object.defineProperty(SVGElement.prototype, 'createSVGPoint', {
    configurable: true, writable: true,
    value: () => {
      const point = { x: 0, y: 0, matrixTransform: () => ({ x: point.x, y: point.y }) }
      return point
    },
  })
})

describe('a timeline too full for marks', () => {
  vi.setConfig({ testTimeout: 30_000 })
  const events = daily(4000)
  const links: TimelineLink[] = Array.from({ length: 2000 }, (_, i) => ({ id: `l${i}`, causeId: `e${i}`, effectId: `e${i + 40}`, type: 'direct', weight: 0.5 }))

  it('draws bars that hold every event, no marks and no links, and marks once zoomed in', () => {
    const drawnAs = vi.fn()
    render(<Timeline events={events} arcs={[arc]} links={links} width={1000} onDrawnAsChange={drawnAs} />)
    expect(counted()).toBe(4000)
    expect(bars().length).toBeLessThan(45)
    expect(marks()).toEqual([])
    expect(document.querySelectorAll('.timeline-link')).toHaveLength(0)
    expect(drawnAs).toHaveBeenLastCalledWith('bars')

    for (let i = 0; i < 5; i++) wheel(-50)
    expect(bars()).toHaveLength(0)
    expect(marks().length).toBeGreaterThan(50)
    expect(drawnAs).toHaveBeenLastCalledWith('marks')
  })

  it('names its bars, marks and arcs in the calendar shown, again when that changes', () => {
    const { setCalendar, showCalendar } = useWorldCalendarStore.getState()
    const names = (all: string) => [...document.querySelectorAll(all)].map((mark) => mark.getAttribute('aria-label') ?? '')
    const every = (label: string) => {
      const found = [...names('[data-timeline-period]'), ...names('[data-event-id][aria-label]'), ...names('[data-arc-id][aria-label]')]
      expect(found.length).toBeGreaterThan(5)
      expect(found.filter((name) => !name.includes(label))).toEqual([])
    }
    act(() => setCalendar(VAEL))
    // The same props throughout: the moments stay, their dates do not.
    render(<Timeline events={events} arcs={[arc]} width={1000} selectedEventId="e500" />)
    every(' AR')
    act(() => showCalendar('tide'))
    every(' TC')
    act(() => setCalendar({ ...VAEL, calendars: VAEL.calendars.map((each) => ({ ...each, eras: [{ label: 'ZZ', from: 1 }] })) }))
    every(' ZZ')
  })

  it('draws as many elements for ten times the events', () => {
    const drawn = (count: number) => {
      const { container, unmount } = render(<Timeline events={daily(count)} arcs={[]} links={links.slice(0, count / 2)} width={1000} />)
      const elements = container.querySelectorAll('svg[data-timeline-canvas] *').length
      unmount()
      return elements
    }
    const [few, many] = [drawn(400), drawn(4000)]
    expect(many).toBeLessThan(few * 2)
    expect(many).toBeLessThan(600)
  })

  it('keeps what is selected, highlighted or traced a mark, with the traced links', () => {
    render(
      <Timeline events={events} arcs={[]} links={links} width={1000} selectedEventId="e500" highlightedEventIds={new Set(['e3000'])} />
    )
    expect(marks()).toEqual(expect.arrayContaining(['e500', 'e540', 'e460', 'e3000']))
    expect(marks()).not.toContain('e501')
    expect(marks().length).toBeLessThan(200)
    // The bars count them too: a stretch's number does not change with what is selected.
    expect(counted()).toBe(4000)
  })

  it('is one tab stop: arrows go from bar to bar, Enter zooms in on one and stays in it', () => {
    render(<Timeline events={events} arcs={[]} width={1000} />)
    const stops = [...document.querySelectorAll('[data-mark-key][tabindex="0"]')]
    expect(stops).toEqual([bars()[0]])
    act(() => bars()[0]!.focus())
    expect(document.activeElement).toHaveAccessibleName(/^.+ – .+: [\d,]+ events\. Zoom in$/)
    press('ArrowRight')
    press('ArrowRight')
    expect(document.activeElement).toBe(bars()[2])
    const before = countIn(bars()[0]!) + countIn(bars()[1]!)

    press('Enter')
    expect(zoomOf()).toBeGreaterThan(5)
    // The stretch's events, and focus on the first of them.
    expect(bars()).toHaveLength(0)
    expect(document.activeElement).toHaveAttribute('data-mark-key', `event:e${before}`)
  })

  /** Just past what is drawn one by one, over nearly all the time there is. */
  const deep = Array.from({ length: 320 }, (_, i) => ({ ...event(`d${i}`, 0), timestamp: `-${280_000_000 - i * 870_000}-03-04T00:00:00.000Z` }))

  it('hands focus into every bar that Enter opens, though its start is a rounding before the view', () => {
    // Two close together let the zoom go in as far as a bar.
    const close = [...deep, { ...event('close', 0), timestamp: '-280000000-03-05T00:00:00.000Z' }]
    const lost: number[] = []
    for (let n = 0, all = 1; n < all; n++) {
      const { unmount } = render(<Timeline events={close} arcs={[]} width={1000} />)
      all = bars().length
      act(() => bars()[n]!.focus())
      press('Enter')
      if (!document.activeElement?.closest('[data-mark-key]')) lost.push(n)
      unmount()
      forgetTimelineViews()
    }
    expect(lost).toEqual([])
  })

  it('opens the first bar of a history that begins near the first moment there is', () => {
    render(<Timeline events={deep} arcs={[]} width={1000} />)
    act(() => bars()[0]!.focus())
    // As wide as the zoom allows, it would begin before that moment.
    press('Enter')
    expect(zoomOf()).toBeGreaterThan(1)
    expect((canvas() as SVGSVGElement & { __zoom?: { x: number } }).__zoom?.x).not.toBeNaN()
    expect(marks()).toContain('d0')
  })

  it('draws, names and opens the outermost bars of all the time there is, the baseline’s too', () => {
    const ages = Array.from({ length: 571 }, (_, i) => {
      const year = -285_000_000 + i * 1_000_000
      return { ...event(`y${i}`, 0), timestamp: `${year < 0 ? '-' : '+'}${String(Math.abs(year)).padStart(9, '0')}-03-04T00:00:00.000Z` }
    })
    const edges = (selector: string) =>
      [...document.querySelectorAll(selector)].map((rect) => ({ x: Number(rect.getAttribute('x')), end: Number(rect.getAttribute('x')) + Number(rect.getAttribute('width')) }))
    for (const last of [false, true]) {
      const { unmount } = render(<Timeline events={ages} arcs={[]} width={1000} ghost={{ label: 'Before', events: ages, divergence: null }} />)
      expect(counted()).toBe(571)
      expect(bars().filter((bar) => bar.getAttribute('aria-label')!.startsWith(':'))).toEqual([])
      // None lies over its neighbour.
      for (const selector of ['.timeline-period-bar', '.timeline-ghost-period']) {
        const drawn = edges(selector)
        expect(drawn.length).toBeGreaterThan(10)
        for (const [i, { x }] of drawn.slice(1).entries()) expect(x).toBeGreaterThanOrEqual(drawn[i]!.end)
      }
      act(() => bars()[last ? bars().length - 1 : 0]!.focus())
      press('Enter')
      expect(zoomOf()).toBeGreaterThan(1)
      unmount()
      forgetTimelineViews()
    }
  })

  it('goes to the ends of the history with Home and End, and on past the edge of the view', () => {
    render(<Timeline events={daily(20_000)} arcs={[]} width={1000} />)
    for (let i = 0; i < 2; i++) wheel(-50)
    expect(bars().length).toBeGreaterThan(10)
    const last = bars()[bars().length - 1]!
    const key = last.getAttribute('data-mark-key')!
    act(() => last.focus())
    press('ArrowRight')
    expect(document.activeElement!.getAttribute('data-mark-key')).not.toBe(key)
    expect(document.activeElement).toHaveAttribute('data-timeline-period')
    press('Home')
    expect(document.activeElement).toBe(bars()[0])
    expect(document.activeElement!.getAttribute('aria-label')).toMatch(/1200|1199/)
    press('End')
    expect(document.activeElement).toBe(bars()[bars().length - 1])
    expect(document.activeElement!.getAttribute('aria-label')).toContain(String(new Date(START + 19_999 * DAY).getUTCFullYear()))
  })

  it('zooms in on a bar that is clicked, and makes no event of a double-click', async () => {
    const create = vi.fn()
    render(<Timeline events={events} arcs={[]} width={1000} onEventCreate={create} />)
    const bar = bars()[4]!
    fireEvent.click(bar, { detail: 1 })
    fireEvent.click(bar, { detail: 2 })
    fireEvent.doubleClick(canvas(), { clientX: 400, clientY: 200 })
    await vi.waitFor(() => expect(zoomOf()).toBeGreaterThan(5), { timeout: 10_000 })
    expect(create).not.toHaveBeenCalled()
    // Shift+click is the range tool's.
    const at = zoomOf()
    if (bars()[0]) fireEvent.click(bars()[0]!, { detail: 1, shiftKey: true })
    expect(zoomOf()).toBe(at)
  })

  it('says a bar’s stretch and count when pointed at', () => {
    render(<Timeline events={events} arcs={[]} width={1000} />)
    const [period, count] = bars()[3]!.getAttribute('aria-label')!.replace('. Zoom in', '').split(': ')
    fireEvent.mouseEnter(bars()[3]!)
    expect(screen.getByText('Click to zoom in').parentElement).toHaveTextContent(`${period}${count}`)
  })

  it('has no accessibility violations', async () => {
    const { container } = render(<Timeline events={events} arcs={[arc]} width={1000} />)
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('a history larger than what is loaded', () => {
  vi.setConfig({ testTimeout: 30_000 })

  it('leaves no stretch with events empty: what is not loaded has its bars, beside the marks', () => {
    const drawnAs = vi.fn()
    // An event a day in memory for the first hundred days of a thousand and the last one.
    const events = [...daily(100), event('e999', 999)]
    const { rerender } = render(<Timeline events={events} arcs={[]} periods={{ ...counts(1000), loadedWhole: null }} width={3400} onDrawnAsChange={drawnAs} />)
    // A thousand in view: bars, that count both.
    expect(drawnAs).toHaveBeenLastCalledWith('bars')
    expect(counted()).toBe(1000)

    rerender(<Timeline events={events} arcs={[]} periods={counts(200)} width={1000} onDrawnAsChange={drawnAs} />)
    expect(drawnAs).toHaveBeenLastCalledWith('marks-and-bars')
    expect(marks()).toHaveLength(101)
    expect(counted()).toBe(100)
    expect(bars()[0]!.getAttribute('aria-label')).toMatch(/not loaded yet\. Zoom in$/)
    expect(bars()[0]).toHaveAttribute('data-timeline-period', 'missing')
    expect(canvas().getAttribute('aria-label')).toContain('200 events (101 loaded)')
  })

  it('steps from marks to the bars after them', () => {
    render(<Timeline events={[...daily(100), event('e999', 999)]} arcs={[]} periods={counts(200)} width={1000} />)
    const last = document.querySelector<SVGElement>('[data-mark-key="event:e99"]')!
    act(() => last.focus())
    press('ArrowRight')
    expect(document.activeElement).toHaveAttribute('data-timeline-period', 'missing')
  })
})

describe('the baseline of a branch among bars', () => {
  const events = daily(1000)
  it('is a band when it is as full, with the events the branch dropped still marked', () => {
    render(
      <Timeline
        events={events.filter((e) => e.id !== 'e700')}
        arcs={[]}
        width={1000}
        ghost={{ label: 'The first history', events, divergence: new Date(iso(600)) }}
      />
    )
    const band = [...document.querySelectorAll('.timeline-ghost-period')]
    expect(band.reduce((sum, bar) => sum + Number(bar.getAttribute('data-count')), 0)).toBe(1000)
    expect(band.length).toBeLessThan(45)
  })

  it('takes nothing for dropped that is only not loaded, and no event of the start for the branch’s own', () => {
    // The branch holds all 3,000 days; its first thousand are loaded, and some of the rest.
    const branch = [...daily(1000), event('e2500', 2500), { ...event('new', 2600), description: 'Of the branch' }]
    render(
      <Timeline
        events={branch}
        arcs={[]}
        width={1000}
        ghost={{
          label: 'The first history',
          events: daily(1000),
          divergence: new Date(iso(10)),
          counts: counts(3000).whole,
          differing: { own: new Set(['new']), dropped: new Set() },
        }}
      />
    )
    expect(marks()).toEqual(['new'])
    const band = [...document.querySelectorAll('.timeline-ghost-period')]
    expect(band.reduce((sum, bar) => sum + Number(bar.getAttribute('data-count')), 0)).toBe(3000)
    expect(canvas().getAttribute('aria-label')).toContain("the baseline's 3000 events are drawn")
  })
})
