import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within, act } from '@testing-library/react'
import * as d3 from 'd3'
import { Timeline } from './Timeline'
import type { Event, Arc } from '@/types'

// --- d3 mock -------------------------------------------------------------
// Keep the real scaleTime (so d3 invert is genuinely exercised) but replace the
// zoom/select surface with spies we can inspect. The real zoom behaviour is
// captured so its filter can be asserted.
const d3Control = vi.hoisted(() => ({
  filter: null as
    | ((event: { target: EventTarget | null; type: string; ctrlKey?: boolean; shiftKey?: boolean; button?: number }) => boolean)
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

const frames: FrameRequestCallback[] = []

/** Move the pointer and run the frame the preview scheduled. */
function moveTo(clientX: number) {
  fireEvent.mouseMove(window, { buttons: 1, clientX })
  act(() => {
    frames.splice(0).forEach(cb => cb(0))
  })
}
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

beforeEach(() => {
  vi.clearAllMocks()
  // Queue animation frames like a browser does; moveTo() flushes them.
  frames.length = 0
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.push(cb)
    return frames.length
  })
  vi.stubGlobal('cancelAnimationFrame', () => {
    frames.length = 0
  })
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

/**
 * The live drag preview (ghost mark + date readout + guardrail warning before
 * release), Escape-to-cancel, and the collision-free event labels.
 */
describe('Timeline drag preview', () => {
  const eventMark = (id: string) =>
    document.querySelector(`[data-event-id="${id}"]`) as Element

  it('shows a ghost and the target date while dragging, and clears both on release', () => {
    const onEventDrag = vi.fn()
    render(<Timeline events={events} arcs={[]} onEventDrag={onEventDrag} width={800} height={400} />)

    fireEvent.mouseDown(eventMark('e1'), { button: 0, clientX: 56 })
    expect(screen.queryByTestId('timeline-drag-preview')).not.toBeInTheDocument()

    moveTo(420)
    expect(screen.getByTestId('timeline-drag-preview')).toBeInTheDocument()
    const readout = screen.getByTestId('timeline-drag-readout')
    expect(readout).toHaveTextContent(/Move to/)
    expect(readout).toHaveTextContent(/Release to save · Esc to cancel/)
    // The date shown is the one the drop will write
    expect(onEventDrag).not.toHaveBeenCalled()

    fireEvent.mouseUp(window, { clientX: 420 })
    expect(onEventDrag).toHaveBeenCalledTimes(1)
    const [, written] = onEventDrag.mock.calls[0] as [Event, Date]
    expect(written.getTime()).toBe(expectedDateAtClientX(420).getTime())
    expect(screen.queryByTestId('timeline-drag-preview')).not.toBeInTheDocument()
    expect(screen.queryByTestId('timeline-drag-readout')).not.toBeInTheDocument()
  })

  it('warns on the preview, before release, when the drop would be refused', () => {
    const getEventDragViolation = vi.fn((_e: Event, ts: Date) =>
      ts.getTime() > new Date('2024-01-03T00:00:00Z').getTime() ? 'Will be refused: outside its containing arc "Parent Arc"' : null
    )
    render(
      <Timeline events={events} arcs={[]} onEventDrag={vi.fn()} getEventDragViolation={getEventDragViolation} width={800} height={400} />
    )

    fireEvent.mouseDown(eventMark('e1'), { button: 0, clientX: 56 })
    moveTo(150)
    expect(screen.getByTestId('timeline-drag-preview')).not.toHaveAttribute('data-invalid')

    moveTo(700)
    expect(screen.getByTestId('timeline-drag-preview')).toHaveAttribute('data-invalid', 'true')
    expect(screen.getByTestId('timeline-drag-readout')).toHaveTextContent(/outside its containing arc "Parent Arc"/)
    fireEvent.mouseUp(window, { clientX: 700 })
  })

  it('cancels on Escape without saving, and without the Escape reaching document listeners', () => {
    const onEventDrag = vi.fn()
    const documentEscape = vi.fn()
    document.addEventListener('keydown', documentEscape)
    render(<Timeline events={events} arcs={[]} onEventDrag={onEventDrag} width={800} height={400} />)

    fireEvent.mouseDown(eventMark('e1'), { button: 0, clientX: 56 })
    moveTo(420)
    fireEvent.keyDown(window, { key: 'Escape' })

    expect(screen.queryByTestId('timeline-drag-preview')).not.toBeInTheDocument()
    expect(eventMark('e1').getAttribute('style') ?? '').not.toMatch(/drop-shadow/)

    // The mouseup that follows belongs to an abandoned gesture
    fireEvent.mouseUp(window, { clientX: 420 })
    expect(onEventDrag).not.toHaveBeenCalled()
    expect(documentEscape).not.toHaveBeenCalled()
    document.removeEventListener('keydown', documentEscape)
  })

  it('previews an arc edge resize with the new bounds', () => {
    render(<Timeline events={[]} arcs={[parentArc]} onArcResize={vi.fn()} width={800} height={400} />)
    const handle = document.querySelector('[data-arc-id="parent"] [data-resize-edge="end"]') as Element

    fireEvent.mouseDown(handle, { button: 0, clientX: 784 })
    moveTo(500)

    expect(screen.getByTestId('timeline-drag-preview').querySelector('rect')).toBeInTheDocument()
    expect(screen.getByTestId('timeline-drag-readout')).toHaveTextContent(/End →/)
    fireEvent.mouseUp(window, { clientX: 500 })
  })
})

describe('Timeline: Shift+drag on empty space creates an arc', () => {
  const canvas = () => screen.getByRole('application', { name: /timeline with/i })

  it('draws the span while dragging and hands it to onArcCreate on release, earliest first', () => {
    const onArcCreate = vi.fn()
    render(<Timeline events={events} arcs={[]} onArcCreate={onArcCreate} width={800} height={400} />)

    // Dragged right to left: the span is still start before end.
    fireEvent.mouseDown(canvas(), { button: 0, shiftKey: true, clientX: 420 })
    moveTo(200)
    expect(screen.getByTestId('timeline-range-preview')).toBeInTheDocument()
    expect(screen.getByTestId('timeline-range-readout')).toHaveTextContent(/New arc:/)
    fireEvent.mouseUp(window, { clientX: 200 })

    expect(screen.queryByTestId('timeline-range-preview')).not.toBeInTheDocument()
    expect(onArcCreate).toHaveBeenCalledTimes(1)
    const range = onArcCreate.mock.calls[0]![0] as { start: Date; end: Date }
    expect(range.start.toISOString()).toBe(toHour(expectedDateAtClientX(200)).toISOString())
    expect(range.end.toISOString()).toBe(toHour(expectedDateAtClientX(420)).toISOString())
  })

  it('does nothing without Shift, on a mark, for a click, or once Escape cancels', () => {
    const onArcCreate = vi.fn()
    render(<Timeline events={events} arcs={[]} onArcCreate={onArcCreate} width={800} height={400} />)

    fireEvent.mouseDown(canvas(), { button: 0, clientX: 300 })
    moveTo(500)
    fireEvent.mouseUp(window, { clientX: 500 })

    fireEvent.mouseDown(document.querySelector('[data-event-id="e1"]')!, { button: 0, shiftKey: true, clientX: 56 })
    fireEvent.mouseUp(window, { clientX: 56 })

    fireEvent.mouseDown(canvas(), { button: 0, shiftKey: true, clientX: 300 })
    fireEvent.mouseUp(window, { clientX: 300 })

    fireEvent.mouseDown(canvas(), { button: 0, shiftKey: true, clientX: 300 })
    moveTo(500)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByTestId('timeline-range-preview')).not.toBeInTheDocument()
    fireEvent.mouseUp(window, { clientX: 500 })

    expect(onArcCreate).not.toHaveBeenCalled()
  })

  it('keeps Shift+mousedown from starting a pan only when arcs can be created', () => {
    const shiftDown = { target: canvasTarget(), type: 'mousedown', shiftKey: true, button: 0 }
    const { unmount } = render(<Timeline events={events} arcs={[]} onArcCreate={vi.fn()} width={800} height={400} />)
    expect(d3Control.filter?.(shiftDown)).toBe(false)
    unmount()
    render(<Timeline events={events} arcs={[]} width={800} height={400} />)
    expect(d3Control.filter?.(shiftDown)).toBe(true)
  })
})

function canvasTarget(): EventTarget {
  return document.createElementNS('http://www.w3.org/2000/svg', 'rect')
}

describe('Timeline event labels', () => {
  it('labels unselected events that have room', () => {
    render(<Timeline events={events} arcs={[]} width={800} height={400} />)

    const first = document.querySelector('[data-event-id="e1"]') as HTMLElement
    const last = document.querySelector('[data-event-id="e2"]') as HTMLElement
    expect(within(first).getByText('Event e1')).toHaveClass('event-label')
    expect(within(last).getByText('Event e2')).toBeInTheDocument()
  })

  it('drops labels that would collide rather than overprinting them', () => {
    // Twelve events a few pixels apart: two rows can hold at most a handful.
    const crowded = Array.from({ length: 12 }, (_, i) =>
      makeEvent(`c${i}`, new Date(Date.UTC(2024, 0, 2, 0, i * 10)).toISOString())
    )
    render(<Timeline events={crowded} arcs={[]} width={800} height={400} />)

    const labels = document.querySelectorAll('.event-label')
    expect(labels.length).toBeGreaterThan(0)
    expect(labels.length).toBeLessThan(crowded.length)
  })

  it('names the selected event in a crowd by its label or its plate where one fits, and always by its accessible name', () => {
    const crowded = Array.from({ length: 12 }, (_, i) =>
      makeEvent(`c${i}`, new Date(Date.UTC(2024, 0, 2, 0, i * 10)).toISOString())
    )
    render(<Timeline events={crowded} arcs={[]} selectedEventId="c7" width={800} height={400} />)

    // Named in its own place if the layout had room, else on a plate where one fits (see pinnedLabel.ts); the mark is named regardless.
    const selected = document.querySelector('[data-event-id="c7"]') as HTMLElement
    const pinned = document.querySelector('[data-pinned-label-for="c7"]')
    expect(selected.getAttribute('aria-label')).toContain('Event c7')
    if (pinned || selected.querySelector('.event-label')) expect(within((pinned ?? selected) as HTMLElement).getByText('Event c7')).toBeInTheDocument()
  })
})

describe('Timeline: touch drags a mark after a hold, and pans or pinches otherwise', () => {
  // jsdom has no PointerEvent; this one carries what the timeline reads.
  class TestPointerEvent extends MouseEvent {
    pointerId: number
    pointerType: string
    isPrimary: boolean
    constructor(type: string, init: MouseEventInit & { pointerId?: number; pointerType?: string; isPrimary?: boolean } = {}) {
      super(type, { bubbles: true, cancelable: true, ...init })
      this.pointerId = init.pointerId ?? 1
      this.pointerType = init.pointerType ?? 'touch'
      this.isPrimary = init.isPrimary ?? true
    }
  }
  const pointer = (target: EventTarget, type: string, init: ConstructorParameters<typeof TestPointerEvent>[1] = {}) =>
    act(() => {
      target.dispatchEvent(new TestPointerEvent(type, { pointerId: 7, pointerType: 'touch', clientY: 100, ...init }))
    })
  const fingerTo = (clientX: number, pointerId = 7) => {
    pointer(window, 'pointermove', { clientX, pointerId })
    act(() => {
      frames.splice(0).forEach(cb => cb(0))
    })
  }
  const hold = () => act(() => {
    vi.advanceTimersByTime(350)
  })
  const eventMark = (id: string) => document.querySelector(`[data-event-id="${id}"]`) as Element
  const isHighlighted = (el: Element) => /drop-shadow/.test(el.getAttribute('style') ?? '')

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('lets a touch that starts on a mark through to d3, but not a mouse press', () => {
    render(<Timeline events={events} arcs={[]} width={800} height={400} />)
    expect(d3Control.filter!({ target: eventMark('e1'), type: 'touchstart', button: 0 })).toBe(true)
    expect(d3Control.filter!({ target: eventMark('e1'), type: 'mousedown', button: 0 })).toBe(false)
  })

  it('picks the event up after a hold, previews the move and saves it on lift', () => {
    const onEventDrag = vi.fn()
    render(<Timeline events={events} arcs={[]} onEventDrag={onEventDrag} width={800} height={400} />)

    pointer(eventMark('e1'), 'pointerdown', { clientX: 56 })
    expect(isHighlighted(eventMark('e1'))).toBe(false)
    hold()
    expect(isHighlighted(eventMark('e1'))).toBe(true)

    fingerTo(420)
    expect(screen.getByTestId('timeline-drag-preview')).toBeInTheDocument()
    pointer(window, 'pointerup', { clientX: 420 })

    expect(onEventDrag).toHaveBeenCalledTimes(1)
    const [moved, written] = onEventDrag.mock.calls[0] as [Event, Date]
    expect(moved.id).toBe('e1')
    expect(written.toISOString()).toBe(expectedDateAtClientX(420).toISOString())
    expect(screen.queryByTestId('timeline-drag-preview')).not.toBeInTheDocument()
  })

  it('keeps a held finger\'s moves from the canvas, so d3 does not pan under the drag', () => {
    render(<Timeline events={events} arcs={[]} onEventDrag={vi.fn()} width={800} height={400} />)
    const canvas = screen.getByRole('application', { name: /timeline with/i })
    const canvasMoves = vi.fn()
    canvas.addEventListener('touchmove', canvasMoves)

    pointer(eventMark('e1'), 'pointerdown', { clientX: 56 })
    eventMark('e1').dispatchEvent(new window.Event('touchmove', { bubbles: true, cancelable: true }))
    expect(canvasMoves).toHaveBeenCalledTimes(1)

    hold()
    const held = new window.Event('touchmove', { bubbles: true, cancelable: true })
    eventMark('e1').dispatchEvent(held)
    expect(canvasMoves).toHaveBeenCalledTimes(1)
    expect(held.defaultPrevented).toBe(true)
    pointer(window, 'pointerup', { clientX: 56 })
  })

  it('pans instead when the finger moves before the hold', () => {
    const onEventDrag = vi.fn()
    render(<Timeline events={events} arcs={[]} onEventDrag={onEventDrag} width={800} height={400} />)

    pointer(eventMark('e1'), 'pointerdown', { clientX: 56 })
    fingerTo(90)
    hold()
    expect(isHighlighted(eventMark('e1'))).toBe(false)
    fingerTo(420)
    pointer(window, 'pointerup', { clientX: 420 })

    expect(screen.queryByTestId('timeline-drag-preview')).not.toBeInTheDocument()
    expect(onEventDrag).not.toHaveBeenCalled()
  })

  it('lets go when a second finger comes down: that is a pinch', () => {
    const onEventDrag = vi.fn()
    render(<Timeline events={events} arcs={[]} onEventDrag={onEventDrag} width={800} height={400} />)

    pointer(eventMark('e1'), 'pointerdown', { clientX: 56 })
    hold()
    fingerTo(300)
    expect(screen.getByTestId('timeline-drag-preview')).toBeInTheDocument()

    pointer(window, 'pointerdown', { clientX: 500, pointerId: 8, isPrimary: false })
    expect(screen.queryByTestId('timeline-drag-preview')).not.toBeInTheDocument()
    expect(isHighlighted(eventMark('e1'))).toBe(false)
    pointer(window, 'pointerup', { clientX: 300 })
    expect(onEventDrag).not.toHaveBeenCalled()
  })

  it('opens the event\'s actions when it is held and lifted without moving', () => {
    const onEventContextMenu = vi.fn()
    const onEventDrag = vi.fn()
    render(
      <Timeline events={events} arcs={[]} onEventDrag={onEventDrag} onEventContextMenu={onEventContextMenu} width={800} height={400} />
    )

    pointer(eventMark('e1'), 'pointerdown', { clientX: 56 })
    hold()
    pointer(window, 'pointerup', { clientX: 56 })

    expect(onEventDrag).not.toHaveBeenCalled()
    expect(onEventContextMenu).toHaveBeenCalledTimes(1)
    expect((onEventContextMenu.mock.calls[0] as [Event])[0].id).toBe('e1')
  })

  it('resizes an arc from an edge handle after a hold', () => {
    const onArcResize = vi.fn()
    render(<Timeline events={[]} arcs={[parentArc]} onArcResize={onArcResize} width={800} height={400} />)
    const handle = document.querySelector('[data-arc-id="parent"] [data-resize-edge="end"]') as Element

    pointer(handle, 'pointerdown', { clientX: 784 })
    hold()
    fingerTo(500)
    expect(screen.getByTestId('timeline-drag-readout')).toHaveTextContent(/End →/)
    pointer(window, 'pointerup', { clientX: 500 })

    expect(onArcResize).toHaveBeenCalledTimes(1)
    const [, bounds] = onArcResize.mock.calls[0] as [Arc, { start: Date; end: Date }]
    expect(bounds.end.toISOString()).toBe(toHour(expectedDateAtClientX(500)).toISOString())
  })

  it('moves a pen\'s mark once: by its mouse events, with no hold of its own', () => {
    const onEventDrag = vi.fn()
    render(<Timeline events={events} arcs={[]} onEventDrag={onEventDrag} width={800} height={400} />)

    // A pen sends pointer events and, at once, mouse events too.
    pointer(eventMark('e1'), 'pointerdown', { clientX: 56, pointerType: 'pen' })
    fireEvent.mouseDown(eventMark('e1'), { button: 0, clientX: 56 })
    hold()
    pointer(window, 'pointermove', { clientX: 420, pointerType: 'pen' })
    moveTo(420)
    pointer(window, 'pointerup', { clientX: 420, pointerType: 'pen' })
    fireEvent.mouseUp(window, { clientX: 420 })

    expect(onEventDrag).toHaveBeenCalledTimes(1)
  })

  it('lets the next click through after a held drag, and swallows only a stray one where a still hold lifted', () => {
    const clicks = vi.fn()
    document.body.addEventListener('click', clicks)
    render(<Timeline events={events} arcs={[]} onEventDrag={vi.fn()} onEventContextMenu={vi.fn()} width={800} height={400} />)

    // Held and dragged: the next tap anywhere is the user's.
    pointer(eventMark('e1'), 'pointerdown', { clientX: 56 })
    hold()
    fingerTo(420)
    pointer(window, 'pointerup', { clientX: 420 })
    fireEvent.click(document.body, { clientX: 700, clientY: 20 })
    expect(clicks).toHaveBeenCalledTimes(1)

    // Held and lifted still: the click the browser may send there is dropped,
    // one elsewhere is not.
    pointer(eventMark('e1'), 'pointerdown', { clientX: 56 })
    hold()
    pointer(window, 'pointerup', { clientX: 56 })
    fireEvent.click(document.body, { clientX: 700, clientY: 20 })
    expect(clicks).toHaveBeenCalledTimes(2)
    fireEvent.click(document.body, { clientX: 56, clientY: 100 })
    expect(clicks).toHaveBeenCalledTimes(2)
    document.body.removeEventListener('click', clicks)
  })

  it('hands the held finger back to the canvas where it is when a second finger comes down', () => {
    render(<Timeline events={events} arcs={[]} onEventDrag={vi.fn()} width={800} height={400} />)
    const canvas = screen.getByRole('application', { name: /timeline with/i })
    const seen: Array<{ type: string; at: number | undefined }> = []
    for (const type of ['touchend', 'touchstart']) {
      canvas.addEventListener(type, (event) => {
        const touches = (event as unknown as { changedTouches: Array<{ clientX: number }> }).changedTouches
        seen.push({ type, at: touches?.[0]?.clientX })
      })
    }

    pointer(eventMark('e1'), 'pointerdown', { clientX: 56 })
    hold()
    const move = new window.Event('touchmove', { bubbles: true, cancelable: true })
    Object.defineProperty(move, 'touches', { value: [{ identifier: 3, clientX: 300, clientY: 100 }] })
    eventMark('e1').dispatchEvent(move)
    expect(seen).toEqual([])

    pointer(window, 'pointerdown', { clientX: 500, pointerId: 8, isPrimary: false })
    expect(seen).toEqual([{ type: 'touchend', at: 300 }, { type: 'touchstart', at: 300 }])
  })

  it('leaves a mouse to its own press-and-drag, without a hold', () => {
    render(<Timeline events={events} arcs={[]} onEventDrag={vi.fn()} width={800} height={400} />)
    pointer(eventMark('e1'), 'pointerdown', { clientX: 56, pointerType: 'mouse' })
    hold()
    expect(isHighlighted(eventMark('e1'))).toBe(false)
  })
})

describe('Timeline: an arc selected from outside is revealed', () => {
  const child: Arc = { ...parentArc, id: 'child', name: 'Child Arc', start_time: '2024-01-02T00:00:00Z', end_time: '2024-01-03T00:00:00Z', level: 1, parent_arc_id: 'parent' }

  it('opens the collapsed parent of a sub-arc selected (or just created) elsewhere, once', () => {
    const { rerender } = render(<Timeline events={[]} arcs={[parentArc, child]} selectedArcId={null} width={800} height={400} />)
    expect(document.querySelector('[data-arc-id="child"]')).toBeNull()

    rerender(<Timeline events={[]} arcs={[parentArc, child]} selectedArcId="child" width={800} height={400} />)
    expect(document.querySelector('[data-arc-id="child"]')).not.toBeNull()

    // Collapsing the parent afterwards is the user's to do: a refetch does not reopen it.
    fireEvent.click(document.querySelector('[data-arc-toggle="parent"]')!)
    expect(document.querySelector('[data-arc-id="child"]')).toBeNull()
    rerender(<Timeline events={[]} arcs={[{ ...parentArc }, { ...child }]} selectedArcId="child" width={800} height={400} />)
    expect(document.querySelector('[data-arc-id="child"]')).toBeNull()
  })
})
