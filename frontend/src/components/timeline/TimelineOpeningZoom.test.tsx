import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, waitFor } from '@testing-library/react'
import { Timeline } from './Timeline'
import { forgetTimelineViews } from './timelineViewMemory'
import { DEFAULT_TIMELINE_MARGIN } from './timelineLayout'
import recordingText from '@/demo/recording.json?raw'
import type { Arc, Event } from '@/types'

/**
 * The opening zoom is for phones and touch screens (#108), keyed on the
 * device, not on the canvas (#142): at 1280 px the sidebar and the inspector
 * leave the canvas 568 px wide, under the old 600 px threshold, and The Engine
 * Age opened at 1.685x on a desktop.
 */

const recording = JSON.parse(recordingText) as {
  mainGraphId: string
  entities: Record<string, { events: unknown[]; arcs: unknown[] }>
}
const engineAge = recording.entities[recording.mainGraphId]!
const events = engineAge.events as Event[]
const arcs = engineAge.arcs as Arc[]

/** The plot's width on a canvas `width` px wide: the canvas less the default margins. */
const plotWidth = (width: number): number => width - DEFAULT_TIMELINE_MARGIN.left - DEFAULT_TIMELINE_MARGIN.right

const zoomK = (): number => {
  const host = document.querySelector('svg[data-timeline-canvas]') as (SVGSVGElement & { __zoom?: { k: number } }) | null
  if (!host) throw new Error('canvas not rendered')
  return host.__zoom?.k ?? 1
}

const originalWidth = window.innerWidth

function device(width: number, coarse = false): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: coarse && query === '(pointer: coarse)',
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
}

afterEach(() => {
  forgetTimelineViews()
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth })
  vi.unstubAllGlobals()
})

describe('the timeline\'s opening zoom', () => {
  it('opens The Engine Age at 1x on a 1280 px desktop with both side panels open', () => {
    expect(events).toHaveLength(19)
    device(1280)
    // The canvas the sidebar and the inspector leave at 1280 px.
    render(<Timeline events={events} arcs={arcs} width={568} />)
    expect(zoomK()).toBe(1)
  })

  it('opens The Engine Age zoomed to a touch target per event on a 390 px phone', () => {
    device(390, true)
    render(<Timeline events={events} arcs={arcs} width={390} />)
    expect(zoomK()).toBeGreaterThan(1.2)
  })

  it('opens zoomed on a phone-sized window even with a fine pointer', () => {
    device(390)
    render(<Timeline events={events} arcs={arcs} width={390} />)
    expect(zoomK()).toBeGreaterThan(1.2)
  })

  it('waits on a phone for the measured canvas, not the placeholder width its parent gave first', () => {
    device(390, true)
    // TimelineView renders at 800 px until it has measured its card.
    const { rerender } = render(<Timeline events={events} arcs={arcs} width={800} widthMeasured={false} />)
    expect(zoomK()).toBe(1)
    rerender(<Timeline events={events} arcs={arcs} width={310} widthMeasured />)
    // A touch target per event on the 310 px canvas's plot.
    expect(zoomK()).toBeCloseTo((19 * 44) / plotWidth(310), 2)
  })

  it('waits for the measured canvas even when the placeholder would have zoomed', () => {
    device(390, true)
    // 40 events zoom on the 800 px placeholder too (40 * 44 / 728 > 1.2): that
    // zoom must not stand for the real canvas's.
    const many = Array.from({ length: 40 }, (_, i) => ({ ...events[0]!, id: `e${i}`, timestamp: new Date(Date.UTC(1840, 0, 1 + i * 30)).toISOString() }))
    const { rerender } = render(<Timeline events={many} arcs={[]} width={800} widthMeasured={false} />)
    expect(zoomK()).toBe(1)
    rerender(<Timeline events={many} arcs={[]} width={310} widthMeasured />)
    expect(zoomK()).toBeCloseTo((40 * 44) / plotWidth(310), 2)
  })

  it.each([[250, true], [301, false]])('of %i events on a phone, zoomed so that they can be read: %s (#171)', (count, zoomed) => {
    device(390, true)
    const many = Array.from({ length: count }, (_, i) => ({ ...events[0]!, id: `e${i}`, timestamp: new Date(Date.UTC(1840, 0, 1 + i * 30)).toISOString() }))
    render(<Timeline events={many} arcs={[]} width={310} />)
    expect(zoomK() > 1.2).toBe(zoomed)
    // Past that many they are bars, wide enough to tap.
    expect(document.querySelectorAll('[data-timeline-period]').length > 0).toBe(!zoomed)
  })

  it('opens zoomed on a touch screen whose canvas is narrow, at any window width', () => {
    device(1280, true)
    render(<Timeline events={events} arcs={arcs} width={568} />)
    expect(zoomK()).toBeCloseTo(1.685, 2)
  })

  // #165: it was applied again whenever an edit changed the extent, over a Fit to View.
  it('zooms once per history: not again when an edit changes the extent after Fit to View', async () => {
    device(390, true)
    const { rerender } = render(<Timeline events={events} arcs={arcs} width={310} viewKey="g" fitToViewTrigger={0} />)
    expect(zoomK()).toBeGreaterThan(1.2)
    rerender(<Timeline events={events} arcs={arcs} width={310} viewKey="g" fitToViewTrigger={1} />)
    await waitFor(() => expect(zoomK()).toBe(1), { timeout: 3000 })
    const later = [...events, { ...events[0]!, id: 'later', timestamp: '1990-01-01T00:00:00.000Z' }]
    rerender(<Timeline events={later} arcs={arcs} width={310} viewKey="g" fitToViewTrigger={1} />)
    expect(zoomK()).toBe(1)
    // Another history opens as a first one does.
    rerender(<Timeline events={events} arcs={arcs} width={310} viewKey="h" fitToViewTrigger={1} />)
    expect(zoomK()).toBeGreaterThan(1.2)
  })
})
