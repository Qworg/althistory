import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { Timeline } from './Timeline'
import { forgetTimelineViews } from './timelineViewMemory'
import type { Event, TimeRange } from '@/types'

/** What the timeline keeps in view: across views, filters, saves and edits (#165). */

const event = (id: string, timestamp: string): Event =>
  ({ id, description: id, actor: 'a', target: 'b', timestamp, created_at: '', updated_at: '' }) as Event
const events = Array.from({ length: 11 }, (_, i) => event(`e${i}`, `${1900 + i * 10}-01-01T00:00:00.000Z`))

const canvas = () => document.querySelector('svg[data-timeline-canvas]') as SVGSVGElement
const zoomK = () => (canvas() as SVGSVGElement & { __zoom?: { k: number } }).__zoom?.k ?? 1

/** Renders with the range last reported, as the page above reads it. */
function timeline(props: Partial<React.ComponentProps<typeof Timeline>> = {}) {
  const onTimeRangeChange = vi.fn()
  const ui = (more: Partial<React.ComponentProps<typeof Timeline>> = {}) => (
    <Timeline events={events} arcs={[]} width={800} viewKey="g" onTimeRangeChange={onTimeRangeChange} {...props} {...more} />
  )
  const view = render(ui())
  const shown = () => onTimeRangeChange.mock.lastCall?.[0] as TimeRange
  const holds = (iso: string) => {
    const at = new Date(iso).getTime()
    return shown().start.getTime() <= at && at <= shown().end.getTime()
  }
  return { ...view, update: (more: Partial<React.ComponentProps<typeof Timeline>>) => view.rerender(ui(more)), shown, holds }
}
/** Zoomed to the first few decades. */
const zoomToStart = () => {
  for (let i = 0; i < 8; i++) fireEvent.keyDown(canvas(), { key: '+' })
  for (let i = 0; i < 30; i++) fireEvent.keyDown(canvas(), { key: 'PageUp' })
}

afterEach(() => {
  // Unmounted first: a view still settling would be kept again.
  cleanup()
  forgetTimelineViews()
})

describe('the stretch of time in view', () => {
  it('is the same when the timeline opens again, for that history only', () => {
    const first = timeline()
    zoomToStart()
    const left = first.shown()
    const k = zoomK()
    first.unmount()

    const second = timeline()
    expect(zoomK()).toBeCloseTo(k, 3)
    expect(Math.abs(second.shown().start.getTime() - left.start.getTime())).toBeLessThan(1000)
    second.unmount()

    timeline({ viewKey: 'other' })
    expect(zoomK()).toBe(1)
  })

  it('stays the whole history when it was the whole one, though the history grew meanwhile', () => {
    const first = timeline()
    first.unmount()
    const second = timeline({ events: [...events, event('new', '2300-01-01T00:00:00.000Z')] })
    expect(zoomK()).toBe(1)
    expect(second.holds('2300-01-01T00:00:00.000Z')).toBe(true)
  })

  it('moves to every match when the filters change, and back when they are cleared', () => {
    const { update, holds, shown } = timeline()
    zoomToStart()
    expect(holds('1980-01-01T00:00:00.000Z')).toBe(false)
    const before = shown()

    update({ events: [events[8]!], filterKey: 'eighty' })
    expect(holds('1980-01-01T00:00:00.000Z')).toBe(true)
    update({ events: [events[1]!, events[9]!], filterKey: 'two' })
    expect(holds('1910-01-01T00:00:00.000Z')).toBe(true)
    expect(holds('1990-01-01T00:00:00.000Z')).toBe(true)

    update({ filterKey: '' })
    expect(Math.abs(shown().start.getTime() - before.start.getTime())).toBeLessThan(1000)
    expect(Math.abs(shown().end.getTime() - before.end.getTime())).toBeLessThan(1000)
  })

  it('shows an event selected before the read that brings it, and again when its date changes', async () => {
    const { update, holds } = timeline()
    zoomToStart()
    update({ selectedEventId: 'new' })
    const saved = event('new', '1975-01-01T00:00:00.000Z')
    update({ selectedEventId: 'new', events: [...events, saved] })
    await waitFor(() => expect(holds('1975-01-01T00:00:00.000Z')).toBe(true), { timeout: 3000 })
    update({ selectedEventId: 'new', events: [...events, { ...saved, timestamp: '1905-01-01T00:00:00.000Z' }] })
    await waitFor(() => expect(holds('1905-01-01T00:00:00.000Z')).toBe(true), { timeout: 3000 })
  })

  it('zooms to one event and its neighbour once per request', async () => {
    const close = [...events, event('close', '1950-01-11T00:00:00.000Z')]
    const { update, shown } = timeline({ events: close })
    update({ zoomTo: { eventId: 'close', token: 1 } })
    // The two, ten days apart, stand 48px apart of 728.
    await waitFor(() => expect(shown().end.getTime() - shown().start.getTime()).toBeLessThan(155 * 86_400_000), { timeout: 3000 })
    expect(Math.abs(new Date('1950-01-11').getTime() * 2 - shown().start.getTime() - shown().end.getTime())).toBeLessThan(2 * 86_400_000)
  })

  it('drops the tooltip with the mark it described', () => {
    const { update, queryByRole } = timeline()
    fireEvent.mouseEnter(document.querySelector('[data-event-id="e3"]')!, { clientX: 300, clientY: 100 })
    fireEvent.mouseOver(document.querySelector('[data-event-id="e3"]')!, { clientX: 300, clientY: 100 })
    expect(queryByRole('tooltip')).toBeInTheDocument()
    update({ events: events.filter((e) => e.id !== 'e3') })
    expect(queryByRole('tooltip')).not.toBeInTheDocument()
  })
})
