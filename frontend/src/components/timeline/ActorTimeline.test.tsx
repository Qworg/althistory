/**
 * The actor timeline has to survive the names it is given.
 *
 * An actor or partner name is user data, and names like `U.S.`, `Britain &
 * France` or `O'Brien` are ordinary history. The component used to build a
 * CSS selector out of the name (`.actor-event-${groupKey}`), which is not a
 * valid selector for such a name: d3 threw on the first render, so the actor
 * perspective was empty for exactly the actors a history tool has most of.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { act, render, screen, fireEvent } from '@testing-library/react'
import { ActorTimeline, type ActorEventData } from './ActorTimeline'
import { LABEL_ROW_OFFSETS } from './eventLabelLayout'
import { Arc, Event } from '@/types'

function arc(id: string, name: string, start: string, end: string, level = 1): Arc {
  return {
    id,
    name,
    description: '',
    parent_arc_id: null,
    start_time: start,
    end_time: end,
    level,
    created_at: '1776-07-04T00:00:00.000Z',
    updated_at: '1776-07-04T00:00:00.000Z',
  }
}

function actorEvent(
  id: string,
  role: 'actor' | 'target',
  partner: string,
  timestamp = '1776-07-04T00:00:00.000Z'
): ActorEventData {
  const base: Event = {
    id,
    description: `Event ${id}`,
    actor: role === 'actor' ? 'U.S.' : partner,
    target: role === 'actor' ? partner : 'U.S.',
    timestamp,
    created_at: '1776-07-04T00:00:00.000Z',
    updated_at: '1776-07-04T00:00:00.000Z',
  }
  return { ...base, role, isHighlighted: false }
}

describe('ActorTimeline', () => {
  beforeEach(() => {
    // JSDOM implements no SVG geometry. d3's zoom and axis code reads it, so
    // the methods the component touches are installed here -- the same stubs
    // the other timeline tests use.
    Object.defineProperty(SVGElement.prototype, 'getScreenCTM', {
      configurable: true,
      writable: true,
      value: () => ({ inverse: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) }),
    })
    Object.defineProperty(SVGElement.prototype, 'createSVGPoint', {
      configurable: true,
      writable: true,
      value: () => ({ x: 0, y: 0, matrixTransform: () => ({ x: 0, y: 0 }) }),
    })
    Object.defineProperty(SVGElement.prototype, 'getBBox', {
      configurable: true,
      writable: true,
      value: () => ({ x: 0, y: 0, width: 100, height: 20 }),
    })
    // d3-zoom's default extent reads the SVG's width and height, which JSDOM
    // leaves undefined.
    Object.defineProperty(SVGSVGElement.prototype, 'width', {
      configurable: true,
      get: () => ({ baseVal: { value: 800 } }),
    })
    Object.defineProperty(SVGSVGElement.prototype, 'height', {
      configurable: true,
      get: () => ({ baseVal: { value: 400 } }),
    })
  })

  it('renders events grouped under a name that is not a valid CSS class', () => {
    // Thematic layout groups by the partner name, which is what the selector
    // was built from.
    const { container } = render(
      <ActorTimeline
        actor="U.S."
        layoutMode="thematic"
        events={[
          actorEvent('e1', 'actor', 'Britain & France', '1776-07-04T00:00:00.000Z'),
          actorEvent('e2', 'actor', "O'Brien's Company", '1777-01-01T00:00:00.000Z'),
          actorEvent('e3', 'actor', 'U.S.', '1778-01-01T00:00:00.000Z'),
        ]}
        arcs={[]}
      />
    )

    // Every event is drawn, under whatever name it was grouped by.
    expect(container.querySelectorAll('.actor-event')).toHaveLength(3)
  })

  it('renders the chronological layout, whose group keys are plain words', () => {
    const { container } = render(
      <ActorTimeline
        actor="U.S."
        layoutMode="chronological"
        events={[
          actorEvent('e1', 'actor', 'Britain & France', '1776-07-04T00:00:00.000Z'),
          actorEvent('e2', 'target', 'Spain', '1777-01-01T00:00:00.000Z'),
        ]}
        arcs={[]}
      />
    )

    expect(container.querySelectorAll('.actor-event')).toHaveLength(2)
  })

  it('keeps the group name in an attribute rather than in the class', () => {
    const { container } = render(
      <ActorTimeline
        actor="U.S."
        layoutMode="thematic"
        events={[actorEvent('e1', 'actor', 'Britain & France')]}
        arcs={[]}
      />
    )

    const group = container.querySelector('.actor-event-group')
    expect(group).not.toBeNull()
    expect(group?.getAttribute('data-group')).toBe('Britain & France')
  })

  const twoEvents = [
    actorEvent('e1', 'actor', 'Britain', '1776-07-04T00:00:00.000Z'),
    actorEvent('e2', 'target', 'Spain', '1790-01-01T00:00:00.000Z'),
  ]

  it('keeps the event marks when the parent re-renders', () => {
    const { container, rerender } = render(
      <ActorTimeline actor="U.S." layoutMode="chronological" events={twoEvents} arcs={[]} margin={{ top: 20, right: 20, bottom: 60, left: 80 }} />
    )
    expect(container.querySelectorAll('.actor-event')).toHaveLength(2)

    // A fresh margin object with the same values, then a real margin change:
    // the axes are redrawn each time, and the marks must survive both.
    rerender(<ActorTimeline actor="U.S." layoutMode="chronological" events={twoEvents} arcs={[]} margin={{ top: 20, right: 20, bottom: 60, left: 80 }} />)
    expect(container.querySelectorAll('.actor-event')).toHaveLength(2)
    rerender(<ActorTimeline actor="U.S." layoutMode="chronological" events={twoEvents} arcs={[]} margin={{ top: 20, right: 20, bottom: 60, left: 120 }} />)
    expect(container.querySelectorAll('.actor-event')).toHaveLength(2)
    expect(container.querySelectorAll('.x-axis')).toHaveLength(1)
  })

  it('does not repeat the layout name over the chart (the view\'s Layout control names it)', () => {
    render(<ActorTimeline actor="U.S." layoutMode="chronological" events={twoEvents} arcs={[]} />)
    expect(screen.queryByText(/Chronological Layout/i)).not.toBeInTheDocument()
    expect(screen.getAllByText('As actor').length).toBeGreaterThan(0)
  })

  describe('axis tick labels', () => {
    const tickTexts = (container: HTMLElement) =>
      Array.from(container.querySelectorAll<SVGTextElement>('.x-axis .tick text'))

    it('stand upright when they fit side by side', () => {
      const spread = [
        actorEvent('e1', 'actor', 'Britain', '1840-01-01T00:00:00.000Z'),
        actorEvent('e2', 'target', 'France', '1880-01-01T00:00:00.000Z'),
      ]
      const { container } = render(
        <ActorTimeline actor="U.S." layoutMode="chronological" events={spread} arcs={[]} width={1000} />
      )
      const ticks = tickTexts(container)
      expect(ticks.length).toBeGreaterThan(1)
      for (const tick of ticks) {
        expect(tick.getAttribute('transform')).toBeNull()
        expect(tick.getAttribute('text-anchor')).toBe('middle')
      }
    })

    it('turn only when they would collide', () => {
      const spread = [
        actorEvent('e1', 'actor', 'Britain', '1840-01-01T00:00:00.000Z'),
        actorEvent('e2', 'target', 'France', '1880-01-01T00:00:00.000Z'),
      ]
      const { container } = render(
        <ActorTimeline actor="U.S." layoutMode="chronological" events={spread} arcs={[]} width={180} margin={{ top: 20, right: 10, bottom: 60, left: 10 }} />
      )
      const ticks = tickTexts(container)
      expect(ticks.length).toBeGreaterThan(1)
      for (const tick of ticks) {
        expect(tick.getAttribute('transform')).toBe('rotate(-45)')
      }
    })
  })

  // #181: "Thu 31, Fri 01 … Wed 0", with no month or year, and cut off at the right.
  it('says which month and year a span of a few days is in, with every label whole', () => {
    const crisis = [
      actorEvent('e1', 'actor', 'Britain', '1913-12-31T06:00:00.000Z'),
      actorEvent('e2', 'target', 'France', '1914-01-04T00:00:00.000Z'),
    ]
    for (const width of [340, 800, 1100]) {
      const { container, unmount } = render(<ActorTimeline actor="U.S." layoutMode="chronological" events={crisis} arcs={[]} width={width} />)
      expect(container.querySelector('.axis-day-caption')!.textContent).toMatch(/Dec (31, )?1913 – Jan (4, |5, )?1914/)
      const left = Number(/translate\(([\d.]+)/.exec(container.querySelector('.actor-timeline-plot')!.getAttribute('transform')!)![1])
      for (const tick of container.querySelectorAll('.x-axis .tick')) {
        const text = tick.querySelector('text')!
        const x = left + Number(/translate\(([-\d.]+)/.exec(tick.getAttribute('transform')!)![1]) + Number(text.getAttribute('x') ?? 0)
        const length = (text.textContent ?? '').length * 7.2 // as drawn, 6.6 to 7.1 a character
        const right = text.getAttribute('text-anchor') === 'end' ? x : text.getAttribute('text-anchor') === 'start' ? x + length : x + length / 2
        expect(right).toBeLessThanOrEqual(width - 1)
      }
      unmount()
    }
  })

  describe('across 1 CE', () => {
    it('labels the whole tick set in the typed syntax, not d3\'s astronomical or decade styles', () => {
      const roman = [
        actorEvent('r1', 'actor', 'Rome', '-000080-06-15T00:00:00.000Z'),
        actorEvent('r2', 'target', 'Gaul', '0045-01-01T00:00:00.000Z'),
      ]
      const { container } = render(<ActorTimeline actor="Rome" layoutMode="chronological" events={roman} arcs={[]} width={1000} />)
      const labels = Array.from(container.querySelectorAll<SVGTextElement>('.x-axis .tick text')).map((t) => t.textContent ?? '')
      expect(labels.length).toBeGreaterThan(2)
      expect(labels.some((label) => / BCE$/.test(label))).toBe(true)
      for (const label of labels) expect(label).toMatch(/^[1-9]\d*(-\d{2}){0,2}( BCE)?$/)
    })
  })

  describe('over a million years (docs/specs/deep-time.md)', () => {
    const deep = [
      actorEvent('e1', 'actor', 'Britain', '-500000-06-15T00:00:00.000Z'),
      actorEvent('e2', 'target', 'France', '-000043-03-15T00:00:00.000Z'),
      actorEvent('e3', 'actor', 'Spain', '+300000-01-01T00:00:00.000Z'),
    ]
    const tickTexts = (container: HTMLElement) => Array.from(container.querySelectorAll<SVGTextElement>('.x-axis .tick text')).map((t) => t.textContent)

    it('draws every event, and an axis labelled in years with their era', () => {
      const { container } = render(<ActorTimeline actor="U.S." layoutMode="chronological" events={deep} arcs={[]} width={1000} />)
      expect(container.querySelectorAll('.actor-event')).toHaveLength(3)
      const labels = tickTexts(container)
      expect(labels.length).toBeGreaterThan(2)
      expect(new Set(labels).size).toBe(labels.length)
      // As a person types a year: "500000 BCE", and "300000" after 1 CE.
      expect(labels.some((label) => /^\d+ BCE$/.test(label ?? ''))).toBe(true)
      expect(labels.some((label) => /^\d+$/.test(label ?? ''))).toBe(true)
      expect(labels.every((label) => /^\d+( BCE)?$/.test(label ?? ''))).toBe(true)
      expect(container.innerHTML).not.toContain('NaN')
    })

    it('puts each event where its moment falls, in the order of time', () => {
      const { container } = render(<ActorTimeline actor="U.S." layoutMode="chronological" events={deep} arcs={[]} width={1000} />)
      const byId = new Map(
        Array.from(container.querySelectorAll<SVGGElement>('.actor-event')).map((mark) => [
          mark.getAttribute('data-event-id'),
          Number(/translate\(([^,]+),/.exec(mark.getAttribute('transform') ?? '')?.[1]),
        ])
      )
      const [a, b, c] = ['e1', 'e2', 'e3'].map((id) => byId.get(id)!)
      expect([a, b, c].every(Number.isFinite)).toBe(true)
      expect(a!).toBeLessThan(b!)
      expect(b!).toBeLessThan(c!)
      // 500,000 BCE to 300,000 CE: 44 BCE is five eighths of the way across, 300,000 CE the last.
      expect((b! - a!) / (c! - a!)).toBeCloseTo(499_957 / 800_000, 2)
    })
  })

  describe('arc labels', () => {
    const spread = [
      actorEvent('e1', 'actor', 'Britain', '1843-01-01T00:00:00.000Z'),
      actorEvent('e2', 'target', 'France', '1870-01-01T00:00:00.000Z'),
    ]

    it('move overlapping names to separate rows instead of overprinting them', () => {
      // Two arcs with the same span, so their centred names would overprint.
      const { container } = render(
        <ActorTimeline
          actor="U.S."
          layoutMode="chronological"
          events={spread}
          arcs={[
            arc('a1', 'The Calculating Offices', '1845-01-01T00:00:00.000Z', '1860-01-01T00:00:00.000Z', 1),
            arc('a2', 'Engines on the Wire', '1845-01-01T00:00:00.000Z', '1860-01-01T00:00:00.000Z', 1),
          ]}
          width={800}
        />
      )
      const labels = Array.from(container.querySelectorAll<SVGTextElement>('.actor-arc-label'))
      expect(labels).toHaveLength(2)
      expect(labels[0]!.getAttribute('y')).not.toBe(labels[1]!.getAttribute('y'))
    })

    it('keep a name on one row when the bands are apart', () => {
      const { container } = render(
        <ActorTimeline
          actor="U.S."
          layoutMode="chronological"
          events={spread}
          arcs={[
            arc('a1', 'Building', '1843-01-01T00:00:00.000Z', '1850-01-01T00:00:00.000Z'),
            arc('a2', 'The Wire', '1862-01-01T00:00:00.000Z', '1870-01-01T00:00:00.000Z'),
          ]}
          width={800}
        />
      )
      const labels = Array.from(container.querySelectorAll<SVGTextElement>('.actor-arc-label'))
      expect(labels.map((l) => l.textContent)).toEqual(['Building', 'The Wire'])
      expect(new Set(labels.map((l) => l.getAttribute('y'))).size).toBe(1)
    })

    it('keep the event labels below the arc names', () => {
      const ids = Array.from({ length: LABEL_ROW_OFFSETS.length + 1 }, (_, i) => `e${i + 1}`)
      const sameDay = ids.map((id) => actorEvent(id, 'actor', 'Britain', '1850-01-01T00:00:00.000Z'))
      const { container } = render(
        <ActorTimeline
          actor="U.S."
          layoutMode="chronological"
          events={[...sameDay, actorEvent('z', 'target', 'France', '1870-01-01T00:00:00.000Z')]}
          arcs={[
            arc('a1', 'The Calculating Offices', '1845-01-01T00:00:00.000Z', '1860-01-01T00:00:00.000Z'),
            arc('a2', 'Engines on the Wire', '1845-01-01T00:00:00.000Z', '1860-01-01T00:00:00.000Z'),
          ]}
          width={800}
          height={340}
        />
      )
      const arcFloor = Math.max(
        ...Array.from(container.querySelectorAll('.actor-arc-label')).map((l) => Number(l.getAttribute('y')))
      )
      for (const label of Array.from(container.querySelectorAll('.actor-event-label'))) {
        const group = label.closest('.actor-event')!
        const markY = Number(/translate\([^,]+,\s*([-\d.]+)\)/.exec(group.getAttribute('transform') ?? '')![1])
        expect(markY + Number(label.getAttribute('y'))).toBeGreaterThan(arcFloor + 10)
      }
    })
  })

  it('clamps arc bands to the plot area', () => {
    const { container } = render(
      <ActorTimeline
        actor="U.S."
        layoutMode="chronological"
        events={twoEvents}
        arcs={[
          {
            id: 'a1',
            name: 'A long era',
            description: '',
            parent_arc_id: null,
            start_time: '1700-01-01T00:00:00.000Z',
            end_time: '1900-01-01T00:00:00.000Z',
            level: 1,
            created_at: '1776-07-04T00:00:00.000Z',
            updated_at: '1776-07-04T00:00:00.000Z',
          },
        ]}
        width={800}
        margin={{ top: 20, right: 20, bottom: 60, left: 80 }}
      />
    )
    const band = container.querySelector('.actor-arc rect')
    expect(band).not.toBeNull()
    const x = Number(band!.getAttribute('x'))
    const width = Number(band!.getAttribute('width'))
    expect(x).toBe(0)
    expect(x + width).toBeCloseTo(800 - 80 - 20)
  })

  it('labels the tracks without repeating the actor name', () => {
    const { container } = render(
      <ActorTimeline actor="Prussian General Staff" layoutMode="chronological" events={twoEvents} arcs={[]} />
    )
    const labels = Array.from(container.querySelectorAll('.y-axis text')).map((t) => t.textContent)
    expect(labels).toEqual(['As actor', 'As target'])
  })

  describe('React owns the DOM (ADR-001)', () => {
    it('renders the tooltip inside the component, not on document.body', () => {
      const { container } = render(
        <ActorTimeline actor="U.S." layoutMode="chronological" events={twoEvents} arcs={[]} />
      )
      const mark = container.querySelector('.actor-event[data-event-id="e1"]')!
      fireEvent.mouseEnter(mark)

      const tooltip = screen.getByRole('tooltip')
      expect(container.contains(tooltip)).toBe(true)
      expect(tooltip).toHaveTextContent('Event e1')
      expect(tooltip).toHaveTextContent('U.S. as Actor')
      expect(tooltip).toHaveTextContent('Jul 4, 1776')
      // Nothing is appended outside the React tree.
      expect(document.body.querySelectorAll(':scope > .actor-timeline-tooltip')).toHaveLength(0)

      fireEvent.mouseLeave(mark)
      expect(screen.queryByRole('tooltip')).toBeNull()
    })

    it('renders the Fit to View button once, through React', () => {
      const { container, rerender } = render(
        <ActorTimeline actor="U.S." layoutMode="chronological" events={twoEvents} arcs={[]} />
      )
      rerender(<ActorTimeline actor="U.S." layoutMode="thematic" events={twoEvents} arcs={[]} />)
      expect(container.querySelectorAll('.fit-to-view-button')).toHaveLength(1)
      expect(screen.getByRole('button', { name: /Fit to View/ })).toBeInTheDocument()
    })

    it('draws thematic connection lines between events with the same partner', () => {
      const { container } = render(
        <ActorTimeline
          actor="U.S."
          layoutMode="thematic"
          events={[
            actorEvent('e1', 'actor', 'Britain', '1776-07-04T00:00:00.000Z'),
            actorEvent('e2', 'actor', 'Britain', '1777-07-04T00:00:00.000Z'),
            actorEvent('e3', 'actor', 'Britain', '1778-07-04T00:00:00.000Z'),
          ]}
          arcs={[]}
        />
      )
      expect(container.querySelectorAll('.connection-line')).toHaveLength(2)
    })
  })

  describe('event marks', () => {
    it('are keyboard-focusable buttons with a descriptive label', () => {
      render(<ActorTimeline actor="U.S." layoutMode="chronological" events={twoEvents} arcs={[]} />)
      const mark = screen.getByRole('button', { name: /^Event e1, U\.S\. → Britain, Jul 4, 1776 \(U\.S\. as actor\)$/ })
      expect(mark).toHaveAttribute('tabindex', '0')
      expect(mark.querySelector('.event-focus-ring')?.getAttribute('class')).toContain('group-focus-visible:opacity-100')
    })

    it.each(['Enter', ' '])('activate with the %j key like a click', (key) => {
      const onEventSelect = vi.fn()
      const { container } = render(
        <ActorTimeline actor="U.S." layoutMode="chronological" events={twoEvents} arcs={[]} onEventSelect={onEventSelect} />
      )
      const mark = container.querySelector<SVGGElement>('.actor-event[data-event-id="e2"]')!
      const notPrevented = fireEvent.keyDown(mark, { key })

      expect(onEventSelect).toHaveBeenCalledWith(twoEvents[1])
      expect(notPrevented).toBe(false)
      expect(mark).toHaveAttribute('aria-pressed', 'true')
    })

    it('leave the tab order, and are clipped, once zoomed out of the plot (#102)', () => {
      const spread = [
        actorEvent('early', 'actor', 'Britain', '1700-01-01T00:00:00.000Z'),
        actorEvent('late', 'actor', 'France', '1800-01-01T00:00:00.000Z'),
      ]
      const { container } = render(<ActorTimeline actor="U.S." layoutMode="chronological" events={spread} arcs={[]} />)
      const svg = container.querySelector('svg[role="group"]')!
      expect(container.querySelector('.events-layer')?.getAttribute('clip-path')).toMatch(/^url\(#actor-plot-clip-/)
      expect(container.querySelectorAll('.actor-event[tabindex="0"]')).toHaveLength(2)

      // Zoom far in at the left end: the late event is past the plot's right edge.
      for (let i = 0; i < 6; i++) fireEvent.wheel(svg, { deltaY: -500, deltaMode: 0, clientX: 70, clientY: 200 })

      expect(container.querySelector('.actor-event[data-event-id="late"]')).toBeNull()
      expect(container.querySelector('.actor-event[data-event-id="early"]')).toHaveAttribute('tabindex', '0')
    })

    it('keep keyboard focus when the focused mark is zoomed out of the plot (review)', () => {
      const spread = [
        actorEvent('early', 'actor', 'Britain', '1700-01-01T00:00:00.000Z'),
        actorEvent('middle', 'actor', 'Spain', '1702-01-01T00:00:00.000Z'),
        actorEvent('late', 'actor', 'France', '1800-01-01T00:00:00.000Z'),
      ]
      const { container } = render(<ActorTimeline actor="U.S." layoutMode="chronological" events={spread} arcs={[]} />)
      const svg = container.querySelector<SVGSVGElement>('svg[role="group"]')!
      const late = container.querySelector<SVGGElement>('.actor-event[data-event-id="late"]')!
      act(() => late.focus())
      expect(document.activeElement).toBe(late)

      for (let i = 0; i < 6; i++) fireEvent.wheel(svg, { deltaY: -500, deltaMode: 0, clientX: 70, clientY: 200 })

      // Not dropped to <body>: on the drawn mark nearest the lost one in time.
      expect(container.querySelector('.actor-event[data-event-id="late"]')).toBeNull()
      expect(document.activeElement).toBe(container.querySelector('.actor-event[data-event-id="middle"]'))
    })

    it('keep keyboard focus on the plot when no mark is left in it (review)', () => {
      // One event, in the middle of its padded extent: zoomed in at the left
      // edge (the stubbed pointer is at 0), it is carried past the right.
      const only = [actorEvent('only', 'actor', 'France', '1800-01-01T00:00:00.000Z')]
      const { container } = render(<ActorTimeline actor="U.S." layoutMode="chronological" events={only} arcs={[]} />)
      const svg = container.querySelector<SVGSVGElement>('svg[role="group"]')!
      const mark = container.querySelector<SVGGElement>('.actor-event[data-event-id="only"]')!
      act(() => mark.focus())

      for (let i = 0; i < 8; i++) fireEvent.wheel(svg, { deltaY: -500, deltaMode: 0, clientX: 70, clientY: 200 })

      expect(container.querySelectorAll('.actor-event')).toHaveLength(0)
      expect(document.activeElement).toBe(svg)
      // The plot is not a tab stop of its own.
      expect(svg).toHaveAttribute('tabindex', '-1')
    })

    it('shows the tooltip on keyboard focus', () => {
      const { container } = render(
        <ActorTimeline actor="U.S." layoutMode="chronological" events={twoEvents} arcs={[]} />
      )
      const mark = container.querySelector('.actor-event[data-event-id="e2"]')!
      fireEvent.focus(mark)
      expect(screen.getByRole('tooltip')).toHaveTextContent('U.S. as Target')
      fireEvent.blur(mark)
      expect(screen.queryByRole('tooltip')).toBeNull()
    })

    it('are labelled with their event titles, not a role letter', () => {
      const { container } = render(
        <ActorTimeline
          actor="U.S."
          layoutMode="chronological"
          events={[
            { ...twoEvents[0]!, description: 'Declaration of Independence' },
            { ...twoEvents[1]!, description: 'Treaty with Spain' },
          ]}
          arcs={[]}
        />
      )
      const labels = Array.from(container.querySelectorAll('.actor-event-label')).map((t) => t.textContent)
      // Where a row has room a title is whole (up to the main timeline's 44 characters), not cut to 18.
      expect(labels).toEqual(['Declaration of Independence', 'Treaty with Spain'])
      // The role is the lane, the colour and the accessible name.
      const marks = Array.from(container.querySelectorAll('.actor-event'))
      for (const mark of marks) {
        const texts = Array.from(mark.querySelectorAll('text')).map((t) => t.textContent)
        expect(texts).not.toContain('A')
        expect(texts).not.toContain('T')
      }
      expect(screen.getByRole('button', { name: /Treaty with Spain.*\(U\.S\. as target\)$/ })).toBeInTheDocument()
    })

    // #181: ninety-one marks that all read "Bank of Morrow 5…".
    it('are labelled with what happened, not with the actor\'s own name on every one', () => {
      const bank = (id: string, description: string, timestamp: string): ActorEventData => ({ ...actorEvent(id, 'actor', 'The Crown', timestamp), actor: 'Bank of Morrow', description })
      const { container } = render(
        <ActorTimeline
          actor="Bank of Morrow"
          layoutMode="chronological"
          width={1200}
          arcs={[]}
          events={[bank('e1', 'Bank of Morrow lends to the Crown', '1800-01-01T00:00:00.000Z'), bank('e2', 'The Bank of Morrow stops paying in gold', '1850-01-01T00:00:00.000Z')]}
        />
      )
      expect(Array.from(container.querySelectorAll('.actor-event-label')).map((t) => t.textContent)).toEqual(['lends to the Crown', 'stops paying in gold'])
      // The accessible name still says it all.
      expect(screen.getByRole('button', { name: /^Bank of Morrow lends to the Crown/ })).toBeInTheDocument()
    })

    it('marks the event its caller has selected', () => {
      const { container, rerender } = render(<ActorTimeline actor="U.S." layoutMode="chronological" events={twoEvents} arcs={[]} selectedEventId={twoEvents[1]!.id} />)
      const selected = () => Array.from(container.querySelectorAll('.actor-event[aria-pressed="true"]')).map((mark) => mark.getAttribute('data-event-id'))
      expect(selected()).toEqual([twoEvents[1]!.id])
      rerender(<ActorTimeline actor="U.S." layoutMode="chronological" events={twoEvents} arcs={[]} selectedEventId={null} />)
      expect(selected()).toEqual([])
    })

    it('places labels without overprinting, dropping those that do not fit', () => {
      // More events on the same day in one lane than there are label rows (two
      // above the marks, two below): one per row is named, the rest keep their
      // tooltip and accessible name.
      const ids = Array.from({ length: LABEL_ROW_OFFSETS.length * 2 + 2 }, (_, i) => `e${i + 1}`)
      const sameDay = ids.map((id) => actorEvent(id, 'actor', 'Britain'))
      const { container } = render(
        <ActorTimeline actor="U.S." layoutMode="chronological" events={sameDay} arcs={[]} />
      )
      const labels = Array.from(container.querySelectorAll<SVGTextElement>('.actor-event-label'))
      expect(labels.length).toBeGreaterThan(0)
      expect(labels.length).toBeLessThan(sameDay.length)
      expect(new Set(labels.map((l) => l.getAttribute('y'))).size).toBe(labels.length)
    })

    it('names the selected mark first and in the selection colour', () => {
      const sameDay = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6'].map((id) => actorEvent(id, 'actor', 'Britain'))
      const { container } = render(
        <ActorTimeline actor="U.S." layoutMode="chronological" events={sameDay} arcs={[]} />
      )
      const mark = container.querySelector('.actor-event[data-event-id="e6"]')!
      expect(mark.querySelector('.actor-event-label')).toBeNull()

      fireEvent.click(mark)
      // No room for its title: named on a plate over every mark, in the selection colour.
      const pinned = container.querySelector('[data-pinned-label-for="e6"]')
      expect(pinned).not.toBeNull()
      expect(pinned!.querySelector('text')).toHaveTextContent('Event e6')
      expect(pinned!.querySelector('text')!.getAttribute('style')).toContain('var(--accent-selected)')
      expect(pinned!.querySelector('rect.event-label-plate')!.getAttribute('style')).toContain('var(--surface-card)')
      expect(mark.querySelector('.actor-event-label')).toBeNull()
    })

    it('keeps the selected name inside the plot at both edges, and every other label where it was', () => {
      const edge = [
        ...['a1', 'a2', 'a3', 'a4', 'a5'].map((id) => ({ ...actorEvent(id, 'actor', 'Britain'), timestamp: '1700-01-01T00:00:00Z' })),
        { ...actorEvent('first', 'actor', 'Britain'), description: 'A selected title long enough to need room', timestamp: '1700-01-01T00:00:00Z' },
        ...['z1', 'z2', 'z3', 'z4', 'z5'].map((id) => ({ ...actorEvent(id, 'actor', 'Britain'), timestamp: '1900-01-01T00:00:00Z' })),
        { ...actorEvent('last', 'actor', 'Britain'), description: 'A selected title long enough to need room', timestamp: '1900-01-01T00:00:00Z' },
      ]
      const { container } = render(<ActorTimeline actor="U.S." layoutMode="chronological" events={edge} arcs={[]} width={500} />)
      let pinnedCount = 0
      for (const id of ['first', 'last']) {
        fireEvent.click(container.querySelector(`.actor-event[data-event-id="${id}"]`)!)
        const text = container.querySelector(`.actor-pinned-label[data-pinned-label-for="${id}"] text`)
        if (!text) { fireEvent.click(container.querySelector(`.actor-event[data-event-id="${id}"]`)!); continue }
        pinnedCount++
        const x = Number(text!.getAttribute('x') ?? 0)
        const width = text!.textContent!.length * 12 * 0.56
        const anchor = text!.getAttribute('text-anchor')
        const left = anchor === 'start' ? x : anchor === 'end' ? x - width : x - width / 2
        expect(left).toBeGreaterThanOrEqual(-0.5)
        expect(left + width).toBeLessThanOrEqual(500 - 80 - 20 + 0.5)
        fireEvent.click(container.querySelector(`.actor-event[data-event-id="${id}"]`)!)
      }
      expect(pinnedCount).toBeGreaterThan(0)
    })

    it('puts the selection\'s plate where it covers no label by less than half, hides what it covers whole, and keeps its leader beneath the marks', () => {
      // Marks piled at both ends of a narrow chart: the selected ones at the edges find no room in the layout.
      const crowd = [
        ...['a1', 'a2', 'a3', 'a4', 'a5'].map((id) => ({ ...actorEvent(id, 'actor', 'Britain'), timestamp: '1700-01-01T00:00:00Z' })),
        { ...actorEvent('first', 'actor', 'Britain'), description: 'A selected title long enough to need room', timestamp: '1700-01-01T00:00:00Z' },
        ...['z1', 'z2', 'z3', 'z4', 'z5'].map((id) => ({ ...actorEvent(id, 'actor', 'Britain'), timestamp: '1900-01-01T00:00:00Z' })),
        { ...actorEvent('last', 'actor', 'Britain'), description: 'A selected title long enough to need room', timestamp: '1900-01-01T00:00:00Z' },
      ]
      const { container } = render(<ActorTimeline actor="U.S." layoutMode="chronological" events={crowd} arcs={[]} width={500} />)
      const boxes = () =>
        new Map(
          Array.from(container.querySelectorAll<SVGTextElement>('.actor-event .actor-event-label')).map((text) => {
            const mark = text.closest('.actor-event')!
            const [mx, my] = /translate\(\s*([-\d.e]+)[ ,]+([-\d.e]+)/.exec(mark.getAttribute('transform')!)!.slice(1).map(Number) as [number, number]
            const width = text.textContent!.length * 12 * 0.56
            const anchor = text.getAttribute('text-anchor')
            const left = anchor === 'start' ? mx : anchor === 'end' ? mx - width : mx - width / 2
            const base = my + Number(text.getAttribute('y'))
            return [mark.getAttribute('data-event-id')!, { left, right: left + width, top: base - 9.6, bottom: base + 3 }]
          })
        )
      const before = boxes()
      let plates = 0
      for (const event of crowd) {
        fireEvent.click(container.querySelector(`.actor-event[data-event-id="${event.id}"]`)!)
        const pinned = container.querySelector(`[data-pinned-label-for="${event.id}"]`)
        const after = boxes()
        if (!pinned) {
          if (!before.has(event.id)) for (const key of before.keys()) expect(after.has(key), `${key} vanished with no plate`).toBe(true)
        } else {
          plates++
          const rect = pinned.querySelector('rect')!
          const plate = { left: +rect.getAttribute('x')!, right: +rect.getAttribute('x')! + +rect.getAttribute('width')!, top: +rect.getAttribute('y')!, bottom: +rect.getAttribute('y')! + +rect.getAttribute('height')! }
          const covered = (b: { left: number; right: number; top: number; bottom: number }) =>
            (Math.max(0, Math.min(b.right, plate.right) - Math.max(b.left, plate.left)) * Math.max(0, Math.min(b.bottom, plate.bottom) - Math.max(b.top, plate.top))) / ((b.right - b.left) * (b.bottom - b.top))
          for (const [key, box] of before) {
            if (after.has(key)) {
              expect(after.get(key)).toEqual(box)
              expect(covered(box), `${key} is partly covered`).toBe(0)
            } else expect(covered(box), `${key} hidden though the plate does not touch it`).toBeGreaterThan(0)
          }
          // Every plate hangs from its mark by a leader, in a layer before the marks and labels.
          const line = container.querySelector(`line[data-pinned-leader-for="${event.id}"]`)
          expect(line, `${event.id}'s plate has a leader`).not.toBeNull()
          // The leader runs from the plate's edge to the mark.
          const markTransform = /translate\(\s*([-\d.e]+)[ ,]+([-\d.e]+)/.exec(container.querySelector(`.actor-event[data-event-id="${event.id}"]`)!.getAttribute('transform')!)!
          const markY = Number(markTransform[2])
          const [ly1, ly2] = [Number(line!.getAttribute('y1')), Number(line!.getAttribute('y2'))]
          if (plate.bottom <= markY) {
            expect(ly1).toBeCloseTo(plate.bottom, 0)
            expect(ly2).toBeGreaterThan(ly1 + 1)
            expect(ly2).toBeLessThanOrEqual(markY)
          } else {
            expect(ly1).toBeGreaterThanOrEqual(markY)
            expect(ly2).toBeCloseTo(plate.top, 0)
          }
          const firstMark = container.querySelector('.actor-event')!
          expect(line!.compareDocumentPosition(firstMark) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        }
        fireEvent.click(container.querySelector(`.actor-event[data-event-id="${event.id}"]`)!)
      }
      expect(plates, 'a plate is drawn for some selection').toBeGreaterThan(0)
    })

    it('keeps every other label where it was when a mark is selected', () => {
      const sameDay = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6'].map((id) => actorEvent(id, 'actor', 'Britain'))
      const { container } = render(
        <ActorTimeline actor="U.S." layoutMode="chronological" events={sameDay} arcs={[]} />
      )
      const drawn = () =>
        new Map(
          Array.from(container.querySelectorAll<SVGTextElement>('.actor-event .actor-event-label')).map((text) => [
            text.closest('.actor-event')!.getAttribute('data-event-id'),
            [text.getAttribute('y'), text.getAttribute('text-anchor'), text.textContent],
          ])
        )
      const before = drawn()
      expect(before.size).toBeGreaterThan(0)
      for (const id of ['e6', 'e1', 'e3']) {
        fireEvent.click(container.querySelector(`.actor-event[data-event-id="${id}"]`)!)
        const after = drawn()
        // None moves; one the selection's plate covers by half or more is hidden whole (and then there is a plate).
        const plate = container.querySelector('[data-pinned-label-for]')
        for (const [key, where] of before) {
          if (after.has(key)) expect(after.get(key), `${id} selected moved ${key}`).toEqual(where)
          else expect(plate, `${key} vanished with no plate`).not.toBeNull()
        }
        fireEvent.click(container.querySelector(`.actor-event[data-event-id="${id}"]`)!)
      }
    })

    it('draws the selected event in indigo, not danger red', () => {
      const onEventSelect = vi.fn()
      const { container } = render(
        <ActorTimeline actor="U.S." layoutMode="chronological" events={twoEvents} arcs={[]} onEventSelect={onEventSelect} />
      )
      const mark = container.querySelector('.actor-event[data-event-id="e1"]')!
      const marker = () => mark.querySelector('.event-marker')!

      expect(marker().getAttribute('fill')).toBe('var(--role-actor)')
      fireEvent.click(mark)
      expect(onEventSelect).toHaveBeenCalledWith(twoEvents[0])
      expect(marker().getAttribute('fill')).toBe('var(--accent-selected)')
      expect(marker().getAttribute('r')).toBe('8')

      // A second click deselects.
      fireEvent.click(mark)
      expect(marker().getAttribute('fill')).toBe('var(--role-actor)')
    })
  })

  it('gives an actor with one event an axis of months, not of hours (#164)', () => {
    const { container } = render(
      <ActorTimeline actor="U.S." events={[actorEvent('one', 'actor', 'Britain')]} arcs={[]} layoutMode="chronological" width={800} height={300} />
    )
    const text = Array.from(container.querySelectorAll('svg text')).map((t) => t.textContent ?? '')
    expect(text.some((t) => /\d\d:\d\d/.test(t))).toBe(false)
    expect(text.some((t) => /(Apr|Oct|Jan).*17/.test(t))).toBe(true)
  })
})
