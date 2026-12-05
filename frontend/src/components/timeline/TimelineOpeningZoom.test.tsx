import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import { Timeline } from './Timeline'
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

  it('opens zoomed on a touch screen whose canvas is narrow, at any window width', () => {
    device(1280, true)
    render(<Timeline events={events} arcs={arcs} width={568} />)
    expect(zoomK()).toBeCloseTo(1.685, 2)
  })
})
