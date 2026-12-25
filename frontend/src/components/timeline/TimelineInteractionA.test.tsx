import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import * as d3 from 'd3'
import { Timeline } from './Timeline'
import type { Event, Arc } from '@/types'

// --- d3 mock -------------------------------------------------------------
// Keep the real scaleTime (so d3 invert is genuinely exercised) but replace the
// zoom/select surface with spies we can inspect. The real zoom behaviour is
// captured so its filter can be asserted.
const d3Control = vi.hoisted(() => ({
  filter: null as
    | ((event: { target: EventTarget | null; type: string; ctrlKey?: boolean; button?: number }) => boolean)
    | null,
  selectionOn: [] as unknown[][],
  zoomConstructed: false
}))

vi.mock('d3', async importOriginal => {
  const actual = await importOriginal<typeof import('d3')>()
  const selection = {
    call: () => selection,
    on: (...args: unknown[]) => {
      d3Control.selectionOn.push(args)
      return selection
    },
    transition: () => selection,
    duration: () => selection,
    style: () => selection,
    property: () => selection,
    attr: () => selection
  }
  const zoom = {
    scaleExtent: () => zoom,
    translateExtent: () => zoom,
    extent: () => zoom,
    on: () => zoom,
    transform: () => zoom,
    filter: (
      fn: (event: { target: EventTarget | null; type: string; ctrlKey?: boolean; button?: number }) => boolean
    ) => {
      d3Control.filter = fn
      return zoom
    }
  }
  return {
    ...actual,
    select: () => selection,
    zoom: () => {
      d3Control.zoomConstructed = true
      return zoom
    }
  }
})

// Fixed domain so expected timestamps are deterministic. The returned xDomain
// must be a stable reference (see EventInteraction.test.tsx).
vi.mock('@/hooks/useTimelineScales', () => {
  const xDomain: [Date, Date] = [new Date('2024-01-01T00:00:00Z'), new Date('2024-01-05T00:00:00Z')]
  const innerWidth = 728
  const innerHeight = 344
  return {
    useTimelineScales: () => ({ innerWidth, innerHeight, xDomain })
  }
})

const MARGIN_LEFT = 56
const SCALE = () =>
  d3
    .scaleTime()
    .domain([new Date('2024-01-01T00:00:00Z'), new Date('2024-01-05T00:00:00Z')])
    .range([0, 728])

const expectedDateAtClientX = (clientX: number): Date => SCALE().invert(clientX - MARGIN_LEFT)

/** The hour nearest to a moment: what a pixel of this four-day view can tell apart. */
const toHour = (date: Date): Date => new Date(Math.round(date.getTime() / 3_600_000) * 3_600_000)

const makeEvent = (id: string, timestamp: string): Event => ({
  id,
  description: `Event ${id}`,
  actor: 'Actor',
  target: 'Target',
  timestamp,
  created_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z'
})

const events: Event[] = [
  makeEvent('e1', '2024-01-01T00:00:00Z'),
  makeEvent('e2', '2024-01-05T00:00:00Z')
]

const parentArc: Arc = {
  id: 'parent',
  name: 'Parent Arc',
  description: 'parent',
  start_time: '2024-01-01T00:00:00Z',
  end_time: '2024-01-05T00:00:00Z',
  level: 0,
  parent_arc_id: null,
  created_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z'
}

const childArc: Arc = {
  id: 'child',
  name: 'Child Arc',
  description: 'child',
  start_time: '2024-01-02T00:00:00Z',
  end_time: '2024-01-03T00:00:00Z',
  level: 1,
  parent_arc_id: 'parent',
  created_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z'
}

const grandchildArc: Arc = {
  id: 'grandchild',
  name: 'Grandchild Arc',
  description: 'grandchild',
  start_time: '2024-01-02T06:00:00Z',
  end_time: '2024-01-02T12:00:00Z',
  level: 2,
  parent_arc_id: 'child',
  created_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z'
}

beforeEach(() => {
  vi.clearAllMocks()
  d3Control.filter = null
  d3Control.selectionOn.length = 0
  d3Control.zoomConstructed = false

  // jsdom does not implement these SVG geometry helpers.
  Object.defineProperty(SVGElement.prototype, 'getScreenCTM', {
    configurable: true,
    writable: true,
    value: () => ({ inverse: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) })
  })
  Object.defineProperty(SVGElement.prototype, 'createSVGPoint', {
    configurable: true,
    writable: true,
    value: () => {
      const point = {
        x: 0,
        y: 0,
        matrixTransform: () => ({ x: point.x, y: point.y })
      }
      return point
    }
  })
})

describe('Timeline mark interaction behaviour', () => {
  describe('event drag to retime (Req 3.3)', () => {
    it('invokes onEventDrag with the retimed Date derived from the shared scale, on a round hour', () => {
      const onEventDrag = vi.fn()
      render(<Timeline events={events} arcs={[]} onEventDrag={onEventDrag} width={800} height={400} />)

      const mark = document.querySelector('[data-event-id="e1"]')
      expect(mark).toBeInTheDocument()

      fireEvent.mouseDown(mark!, { button: 0, clientX: 56 })
      fireEvent.mouseMove(window, { buttons: 1, clientX: 420 })
      fireEvent.mouseUp(window, { clientX: 420 })

      expect(onEventDrag).toHaveBeenCalledTimes(1)
      const [draggedEvent, newTimestamp] = onEventDrag.mock.calls[0] as [Event, Date]
      expect(draggedEvent.id).toBe('e1')
      expect(newTimestamp).toBeInstanceOf(Date)
      expect(newTimestamp.getTime()).toBe(toHour(expectedDateAtClientX(420)).getTime())
    })

    it('preserves the grab offset instead of snapping the timestamp to the pointer', () => {
      const onEventDrag = vi.fn()
      render(<Timeline events={events} arcs={[]} onEventDrag={onEventDrag} width={800} height={400} />)

      const mark = document.querySelector('[data-event-id="e1"]')
      // e1 sits at clientX 56 (x = 0 + margin.left). Grab 44px to its right and
      // travel 200px: the event advances by 200px, not to the pointer's 300px.
      fireEvent.mouseDown(mark!, { button: 0, clientX: 100 })
      fireEvent.mouseMove(window, { buttons: 1, clientX: 300 })
      fireEvent.mouseUp(window, { clientX: 300 })

      expect(onEventDrag).toHaveBeenCalledTimes(1)
      const [, newTimestamp] = onEventDrag.mock.calls[0] as [Event, Date]
      expect(newTimestamp.getTime()).toBe(toHour(SCALE().invert(200)).getTime())
      expect(newTimestamp.getTime()).not.toBe(toHour(expectedDateAtClientX(300)).getTime())
    })

    it('highlights the dragged mark during the gesture and clears it on release', () => {
      const onEventDrag = vi.fn()
      render(<Timeline events={events} arcs={[]} onEventDrag={onEventDrag} width={800} height={400} />)

      const mark = document.querySelector('[data-event-id="e1"]') as SVGElement
      fireEvent.mouseDown(mark, { button: 0, clientX: 200 })
      fireEvent.mouseMove(window, { buttons: 1, clientX: 260 })

      expect(mark.style.filter).toContain('drop-shadow')

      fireEvent.mouseUp(window, { clientX: 260 })
      expect(mark.style.filter).toBe('')
      expect(onEventDrag).toHaveBeenCalledTimes(1)
    })

    // #97: a mouseup lost outside the window (or to Alt+Tab) left the drag
    // armed, and the next unrelated click anywhere committed it.
    it('cancels a drag whose mouseup was lost, so a later click does not commit it', () => {
      const onEventDrag = vi.fn()
      render(<Timeline events={events} arcs={[]} onEventDrag={onEventDrag} width={800} height={400} />)

      const mark = document.querySelector('[data-event-id="e1"]') as SVGElement
      fireEvent.mouseDown(mark, { button: 0, clientX: 56 })
      fireEvent.mouseMove(window, { buttons: 1, clientX: 420 })
      // Back over the page with no button held: it was released elsewhere.
      fireEvent.mouseMove(window, { buttons: 0, clientX: 300 })
      expect(mark.style.filter).toBe('')
      fireEvent.mouseUp(window, { clientX: 300 })

      expect(onEventDrag).not.toHaveBeenCalled()
    })

    it('cancels a drag when the window loses focus mid-gesture', () => {
      const onEventDrag = vi.fn()
      render(<Timeline events={events} arcs={[]} onEventDrag={onEventDrag} width={800} height={400} />)

      const mark = document.querySelector('[data-event-id="e1"]') as SVGElement
      fireEvent.mouseDown(mark, { button: 0, clientX: 56 })
      fireEvent.mouseMove(window, { buttons: 1, clientX: 420 })
      fireEvent.blur(window)
      fireEvent.mouseUp(window, { clientX: 420 })

      expect(onEventDrag).not.toHaveBeenCalled()
      expect(mark.style.filter).toBe('')
    })

    it('does NOT invoke onEventDrag for a plain click (no pointer travel)', () => {
      const onEventDrag = vi.fn()
      render(<Timeline events={events} arcs={[]} onEventDrag={onEventDrag} width={800} height={400} />)

      const mark = document.querySelector('[data-event-id="e1"]')
      fireEvent.mouseDown(mark!, { button: 0, clientX: 200 })
      fireEvent.mouseUp(mark!, { button: 0, clientX: 200 })

      expect(onEventDrag).not.toHaveBeenCalled()

      // ...but the same mark with real pointer travel still drags.
      fireEvent.mouseDown(mark!, { button: 0, clientX: 200 })
      fireEvent.mouseMove(window, { buttons: 1, clientX: 260 })
      fireEvent.mouseUp(window, { clientX: 260 })
      expect(onEventDrag).toHaveBeenCalledTimes(1)
    })

    it('requires pointer travel past the 3px threshold before firing', () => {
      const onEventDrag = vi.fn()
      render(<Timeline events={events} arcs={[]} onEventDrag={onEventDrag} width={800} height={400} />)

      const mark = document.querySelector('[data-event-id="e1"]')

      fireEvent.mouseDown(mark!, { button: 0, clientX: 200 })
      fireEvent.mouseMove(window, { buttons: 1, clientX: 202 })
      fireEvent.mouseUp(window, { clientX: 202 })
      expect(onEventDrag).not.toHaveBeenCalled()

      fireEvent.mouseDown(mark!, { button: 0, clientX: 200 })
      fireEvent.mouseMove(window, { buttons: 1, clientX: 203 })
      expect((mark as SVGElement).style.filter).toContain('drop-shadow')
      // Not half an hour yet, the unit this view moves dates by; at 6px it is.
      fireEvent.mouseMove(window, { buttons: 1, clientX: 206 })
      fireEvent.mouseUp(window, { clientX: 206 })
      expect(onEventDrag).toHaveBeenCalledTimes(1)
    })

    it('does not write when a drag moves away and returns to the original time', () => {
      const onEventDrag = vi.fn()
      render(<Timeline events={events} arcs={[]} onEventDrag={onEventDrag} width={800} height={400} />)

      const mark = document.querySelector('[data-event-id="e1"]')

      fireEvent.mouseDown(mark!, { button: 0, clientX: 200 })
      fireEvent.mouseMove(window, { buttons: 1, clientX: 400 })
      fireEvent.mouseMove(window, { buttons: 1, clientX: 200 })
      fireEvent.mouseUp(window, { clientX: 200 })
      expect(onEventDrag).not.toHaveBeenCalled()

      // The same gesture ending away from the origin does write.
      fireEvent.mouseDown(mark!, { button: 0, clientX: 200 })
      fireEvent.mouseMove(window, { buttons: 1, clientX: 400 })
      fireEvent.mouseUp(window, { clientX: 400 })
      expect(onEventDrag).toHaveBeenCalledTimes(1)
    })

    it('does not invoke onEventDrag spuriously on re-render', () => {
      const onEventDrag = vi.fn()
      const { rerender } = render(
        <Timeline events={events} arcs={[]} onEventDrag={onEventDrag} width={800} height={400} />
      )
      rerender(<Timeline events={events} arcs={[]} onEventDrag={onEventDrag} width={800} height={400} />)
      expect(onEventDrag).not.toHaveBeenCalled()

      // A re-render must not break the gesture plumbing either.
      const mark = document.querySelector('[data-event-id="e1"]')
      fireEvent.mouseDown(mark!, { button: 0, clientX: 200 })
      fireEvent.mouseMove(window, { buttons: 1, clientX: 260 })
      fireEvent.mouseUp(window, { clientX: 260 })
      expect(onEventDrag).toHaveBeenCalledTimes(1)
      expect(onEventDrag.mock.calls[0]?.[0]).toMatchObject({ id: 'e1' })
    })
  })

  describe('arc expand/collapse (Req 2.3)', () => {
    it('toggles expansion, renders children, and calls expand then collapse', () => {
      const onArcExpand = vi.fn()
      const onArcCollapse = vi.fn()
      render(
        <Timeline
          events={[]}
          arcs={[parentArc, childArc, grandchildArc]}
          onArcExpand={onArcExpand}
          onArcCollapse={onArcCollapse}
          width={800}
          height={400}
        />
      )

      // Collapsed by default: no descendant is in the rendered hierarchy.
      expect(document.querySelector('[data-arc-id="child"]')).not.toBeInTheDocument()
      expect(document.querySelector('[data-arc-id="grandchild"]')).not.toBeInTheDocument()

      // The disclosure square is a pointer affordance; the arc mark itself
      // carries the state in its accessible name.
      const toggle = document.querySelector('[data-arc-toggle="parent"]')
      expect(toggle).toBeInTheDocument()
      expect(toggle).toHaveAttribute('aria-hidden', 'true')
      expect(toggle).toHaveAttribute('data-expanded', 'false')
      const parentMark = () => screen.getByRole('button', { name: /^Arc: Parent Arc/ })
      expect(parentMark()).toHaveAccessibleName(expect.stringContaining('1 sub-arc, collapsed'))

      fireEvent.click(toggle!)

      expect(onArcExpand).toHaveBeenCalledTimes(1)
      expect(onArcExpand).toHaveBeenCalledWith(expect.objectContaining({ id: 'parent' }))
      expect(onArcCollapse).not.toHaveBeenCalled()
      // Expanding renders the child but still omits the collapsed grandchild,
      // i.e. expansion is what puts a descendant in the DOM at all.
      expect(document.querySelector('[data-arc-id="child"]')).toBeInTheDocument()
      expect(document.querySelector('[data-arc-id="grandchild"]')).not.toBeInTheDocument()
      expect(toggle).toHaveAttribute('data-expanded', 'true')
      expect(parentMark()).toHaveAccessibleName(expect.stringContaining('1 sub-arc, expanded'))
      // Toggling does not also select the arc.
      expect(parentMark()).not.toHaveAccessibleName(expect.stringContaining('selected'))

      const childToggle = document.querySelector('[data-arc-toggle="child"]')
      expect(childToggle).toHaveAttribute('data-expanded', 'false')
      fireEvent.click(childToggle!)
      expect(document.querySelector('[data-arc-id="grandchild"]')).toBeInTheDocument()

      fireEvent.click(toggle!)

      expect(onArcCollapse).toHaveBeenCalledTimes(1)
      expect(onArcCollapse).toHaveBeenCalledWith(expect.objectContaining({ id: 'parent' }))
      // Collapsing the parent removes the whole subtree from the DOM.
      expect(document.querySelector('[data-arc-id="child"]')).not.toBeInTheDocument()
      expect(document.querySelector('[data-arc-id="grandchild"]')).not.toBeInTheDocument()
    })

    it('expands and collapses the focused arc with Shift+Enter, and selects it with Enter', () => {
      const onArcExpand = vi.fn()
      const onArcCollapse = vi.fn()
      const onArcSelect = vi.fn()
      render(
        <Timeline
          events={[]}
          arcs={[parentArc, childArc]}
          onArcExpand={onArcExpand}
          onArcCollapse={onArcCollapse}
          onArcSelect={onArcSelect}
          width={800}
          height={400}
        />
      )

      const mark = screen.getByRole('button', { name: /^Arc: Parent Arc/ })
      fireEvent.keyDown(mark, { key: 'Enter', shiftKey: true })
      expect(onArcExpand).toHaveBeenCalledWith(expect.objectContaining({ id: 'parent' }))
      expect(onArcSelect).not.toHaveBeenCalled()
      expect(document.querySelector('[data-arc-id="child"]')).toBeInTheDocument()

      fireEvent.keyDown(screen.getByRole('button', { name: /^Arc: Parent Arc/ }), { key: 'Enter', shiftKey: true })
      expect(onArcCollapse).toHaveBeenCalledWith(expect.objectContaining({ id: 'parent' }))

      fireEvent.keyDown(screen.getByRole('button', { name: /^Arc: Parent Arc/ }), { key: 'Enter' })
      expect(onArcSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'parent' }))
    })
  })

  describe('arc resize (Req 4.3)', () => {
    it('invokes onArcResize with new bounds from a start-edge drag', () => {
      const onArcResize = vi.fn()
      render(<Timeline events={[]} arcs={[parentArc]} onArcResize={onArcResize} width={800} height={400} />)

      const handle = document.querySelector('[data-arc-id="parent"] [data-resize-edge="start"]')
      expect(handle).toBeInTheDocument()
      // Pointer only: the keyboard resizes the focused arc instead.
      expect(handle).toHaveAttribute('aria-hidden', 'true')
      expect(handle).not.toHaveAttribute('tabindex')

      fireEvent.mouseDown(handle!, { button: 0, clientX: 56 })
      fireEvent.mouseMove(window, { buttons: 1, clientX: 420 })
      fireEvent.mouseUp(window, { clientX: 420 })

      expect(onArcResize).toHaveBeenCalledTimes(1)
      const [arc, bounds] = onArcResize.mock.calls[0] as [Arc, { start: Date; end: Date }]
      expect(arc.id).toBe('parent')
      expect(bounds.start.getTime()).toBe(expectedDateAtClientX(420).getTime())
      expect(bounds.start.getTime()).toBeLessThanOrEqual(bounds.end.getTime())
    })

    it('keeps start <= end when dragging the start edge past the end', () => {
      const onArcResize = vi.fn()
      render(<Timeline events={[]} arcs={[parentArc]} onArcResize={onArcResize} width={800} height={400} />)

      const handle = document.querySelector('[data-arc-id="parent"] [data-resize-edge="start"]')
      fireEvent.mouseDown(handle!, { button: 0, clientX: 56 })
      fireEvent.mouseMove(window, { buttons: 1, clientX: 2000 })
      fireEvent.mouseUp(window, { clientX: 2000 })

      const [, bounds] = onArcResize.mock.calls[0] as [Arc, { start: Date; end: Date }]
      expect(bounds.start.getTime()).toBeLessThanOrEqual(bounds.end.getTime())
    })

    // The view spans four days, so a keyboard step is one hour (about 1/40 of it).
    const HOUR = 60 * 60 * 1000
    const start = new Date(parentArc.start_time).getTime()
    const end = new Date(parentArc.end_time).getTime()

    it.each([
      ['[', 'BracketLeft', false, { start: start - HOUR, end }],
      ['{', 'BracketLeft', true, { start: start + HOUR, end }],
      [']', 'BracketRight', false, { start, end: end + HOUR }],
      ['}', 'BracketRight', true, { start, end: end - HOUR }],
    ])('resizes the focused arc with %j (bracket picks the edge, Shift moves it inward)', (key, code, shiftKey, expected) => {
      const onArcResize = vi.fn()
      render(<Timeline events={[]} arcs={[parentArc]} onArcResize={onArcResize} width={800} height={400} />)

      fireEvent.keyDown(screen.getByRole('button', { name: /^Arc: Parent Arc/ }), { key, code, shiftKey })

      expect(onArcResize).toHaveBeenCalledTimes(1)
      const [arc, bounds] = onArcResize.mock.calls[0] as [Arc, { start: Date; end: Date }]
      expect(arc.id).toBe('parent')
      expect(bounds.start.getTime()).toBe(expected.start)
      expect(bounds.end.getTime()).toBe(expected.end)
    })

    it('moves the whole focused arc with Shift+arrow, keeping its length', () => {
      const onArcResize = vi.fn()
      render(<Timeline events={[]} arcs={[parentArc]} onArcResize={onArcResize} width={800} height={400} />)

      fireEvent.keyDown(screen.getByRole('button', { name: /^Arc: Parent Arc/ }), { key: 'ArrowLeft', shiftKey: true })

      const [, bounds] = onArcResize.mock.calls[0] as [Arc, { start: Date; end: Date }]
      expect(bounds.start.getTime()).toBe(start - HOUR)
      expect(bounds.end.getTime()).toBe(end - HOUR)
    })

    it('keeps start <= end when the keyboard shrinks an arc past its other edge', () => {
      const onArcResize = vi.fn()
      const instant: Arc = { ...parentArc, end_time: '2024-01-01T00:30:00Z' }
      render(<Timeline events={events} arcs={[instant]} onArcResize={onArcResize} width={800} height={400} />)

      fireEvent.keyDown(screen.getByRole('button', { name: /^Arc: Parent Arc/ }), { key: '{', code: 'BracketLeft', shiftKey: true })

      const [, bounds] = onArcResize.mock.calls[0] as [Arc, { start: Date; end: Date }]
      expect(bounds.start.getTime()).toBeLessThanOrEqual(bounds.end.getTime())
    })

    it('does not resize for a plain click without travel', () => {
      const onArcResize = vi.fn()
      render(<Timeline events={[]} arcs={[parentArc]} onArcResize={onArcResize} width={800} height={400} />)

      const handle = document.querySelector('[data-arc-id="parent"] [data-resize-edge="start"]')
      fireEvent.mouseDown(handle!, { button: 0, clientX: 56 })
      fireEvent.mouseUp(window, { clientX: 56 })

      expect(onArcResize).not.toHaveBeenCalled()

      // A real edge drag on the same handle does resize.
      fireEvent.mouseDown(handle!, { button: 0, clientX: 56 })
      fireEvent.mouseMove(window, { buttons: 1, clientX: 120 })
      fireEvent.mouseUp(window, { clientX: 120 })
      expect(onArcResize).toHaveBeenCalledTimes(1)
    })
  })

  describe('arc affordance layout', () => {
    it('keeps the expand toggle out of the start resize handle hit area', () => {
      render(
        <Timeline events={[]} arcs={[parentArc, childArc]} width={800} height={400} />
      )

      const startRect = document.querySelector(
        '[data-arc-id="parent"] [data-resize-edge="start"] rect'
      )
      const toggleRect = document.querySelector('[data-arc-toggle="parent"] rect')
      expect(startRect).toBeInTheDocument()
      expect(toggleRect).toBeInTheDocument()

      const handleX = Number(startRect?.getAttribute('x'))
      const handleWidth = Number(startRect?.getAttribute('width'))
      const toggleX = Number(toggleRect?.getAttribute('x'))
      expect(toggleX).toBeGreaterThanOrEqual(handleX + handleWidth)
    })

    it('keeps both resize handles distinct and usable on a narrow arc', () => {
      const narrowArc: Arc = {
        ...parentArc,
        id: 'narrow',
        name: 'Narrow Arc',
        start_time: '2024-01-03T00:00:00Z',
        end_time: '2024-01-03T00:02:00Z'
      }
      render(<Timeline events={[]} arcs={[narrowArc]} width={800} height={400} />)

      const startRect = document.querySelector(
        '[data-arc-id="narrow"] [data-resize-edge="start"] rect'
      )
      const endRect = document.querySelector(
        '[data-arc-id="narrow"] [data-resize-edge="end"] rect'
      )
      expect(startRect).toBeInTheDocument()
      expect(endRect).toBeInTheDocument()

      const startX = Number(startRect?.getAttribute('x'))
      const startWidth = Number(startRect?.getAttribute('width'))
      const endX = Number(endRect?.getAttribute('x'))
      const endWidth = Number(endRect?.getAttribute('width'))

      expect(startWidth).toBeGreaterThanOrEqual(3)
      expect(endWidth).toBeGreaterThanOrEqual(3)
      expect(endX).toBeGreaterThanOrEqual(startX + startWidth)
    })

    it('leaves the middle of a modestly narrow arc free of both handles', () => {
      const narrowArc: Arc = {
        ...parentArc,
        id: 'narrow',
        name: 'Narrow Arc',
        start_time: '2024-01-03T00:00:00Z',
        end_time: '2024-01-03T03:00:00Z'
      }
      render(<Timeline events={[]} arcs={[narrowArc]} width={800} height={400} />)

      const startRect = document.querySelector(
        '[data-arc-id="narrow"] [data-resize-edge="start"] rect'
      )
      const endRect = document.querySelector(
        '[data-arc-id="narrow"] [data-resize-edge="end"] rect'
      )
      const startX = Number(startRect?.getAttribute('x'))
      const startWidth = Number(startRect?.getAttribute('width'))
      const endX = Number(endRect?.getAttribute('x'))

      // A gap between the handle hit areas keeps the bar selectable.
      expect(endX).toBeGreaterThan(startX + startWidth)
    })
  })

  describe('hover tooltip (Req 2.3)', () => {
    it('shows an event tooltip on hover and clears it on leave', () => {
      render(<Timeline events={events} arcs={[]} width={800} height={400} />)
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

      const mark = document.querySelector('[data-event-id="e1"]')
      fireEvent.mouseEnter(mark!)

      const tooltip = screen.getByRole('tooltip')
      expect(tooltip).toHaveTextContent('Event e1')
      expect(tooltip).toHaveTextContent('Actor')
      expect(tooltip).toHaveTextContent('Target')

      fireEvent.mouseLeave(mark!)
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    })

    it('shows an arc tooltip with name, date range, duration and event count on hover', () => {
      render(<Timeline events={events} arcs={[parentArc]} width={800} height={400} />)
      const arcGroup = document.querySelector('[data-arc-id="parent"]')
      fireEvent.mouseEnter(arcGroup!)

      const tooltip = screen.getByRole('tooltip')
      expect(tooltip).toHaveTextContent('Parent Arc')
      expect(tooltip.textContent).toMatch(/2024/)
      expect(tooltip).toHaveTextContent('4 days')
      expect(tooltip).toHaveTextContent('2 events')

      fireEvent.mouseLeave(arcGroup!)
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    })
  })

  describe('double-click create (Req 3.1)', () => {
    it('prefills the timestamp from the pointer position on a background double-click', () => {
      const onEventCreate = vi.fn()
      render(<Timeline events={events} arcs={[]} onEventCreate={onEventCreate} width={800} height={400} />)

      const svg = document.querySelector('svg')
      fireEvent.doubleClick(svg!, { clientX: 420, clientY: 200 })

      expect(onEventCreate).toHaveBeenCalledTimes(1)
      const created = onEventCreate.mock.calls[0]?.[0] as Date
      expect(created).toBeInstanceOf(Date)
      expect(created.getTime()).toBe(expectedDateAtClientX(420).getTime())
    })

    it('does not create when double-clicking a mark', () => {
      const onEventCreate = vi.fn()
      render(<Timeline events={events} arcs={[]} onEventCreate={onEventCreate} width={800} height={400} />)

      const svg = document.querySelector('svg')
      const mark = document.querySelector('[data-event-id="e1"]')

      // The SVG background still creates...
      fireEvent.doubleClick(svg!, { clientX: 420, clientY: 200 })
      expect(onEventCreate).toHaveBeenCalledTimes(1)

      // ...but a mark does not, because the guard owns that path.
      fireEvent.doubleClick(mark!, { clientX: 420, clientY: 200 })
      expect(onEventCreate).toHaveBeenCalledTimes(1)
    })
  })

  describe('zoom/pan coexistence', () => {
    it('attaches zoom and excludes timeline marks from d3 gestures', () => {
      render(<Timeline events={events} arcs={[parentArc]} width={800} height={400} />)

      expect(d3Control.zoomConstructed).toBe(true)
      expect(d3Control.filter).toBeTypeOf('function')

      const filter = d3Control.filter
      if (!filter) throw new Error('zoom filter was not registered')

      const mark = document.querySelector('[data-event-id="e1"]')
      const arcGroup = document.querySelector('[data-arc-id="parent"]')
      const svg = document.querySelector('svg')

      // A mousedown on a mark must not be claimed by d3 zoom...
      expect(filter({ target: mark, type: 'mousedown', button: 0, ctrlKey: false })).toBe(false)
      expect(filter({ target: arcGroup, type: 'mousedown', button: 0, ctrlKey: false })).toBe(false)
      // ...but the background must still pan.
      expect(filter({ target: svg, type: 'mousedown', button: 0, ctrlKey: false })).toBe(true)
      // Wheel-zoom over a mark is still permitted.
      expect(filter({ target: mark, type: 'wheel', button: 0, ctrlKey: true })).toBe(true)
    })

    it('removes d3 double-click zoom so double-click is free for event creation', () => {
      render(<Timeline events={events} arcs={[]} width={800} height={400} />)

      expect(d3Control.selectionOn).toEqual(expect.arrayContaining([['dblclick.zoom', null]]))
    })
  })
})
