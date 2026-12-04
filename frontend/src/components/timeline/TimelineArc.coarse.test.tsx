/**
 * The arc's edge handles where the primary pointer is a finger: wide enough
 * to catch, and mostly outside the bar so they do not cover it. The pointer
 * kind is read once, when the module loads, so this file loads TimelineArc
 * afresh under each `(pointer: coarse)` answer.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render } from '@testing-library/react'
import type { ArcWithUIState } from './arcHierarchyUtils'

const arc: ArcWithUIState = {
  id: 'arc-1',
  name: 'Building the Engine',
  description: '',
  start_time: '1843-01-01T00:00:00Z',
  end_time: '1850-01-01T00:00:00Z',
  level: 0,
  parent_arc_id: null,
  created_at: '1843-01-01T00:00:00Z',
  updated_at: '1843-01-01T00:00:00Z',
  isExpanded: false,
  isSelected: false,
  renderLevel: 0,
  containedEvents: [],
  childArcs: [],
  parentArc: null,
  eventCount: 0,
  duration: 0,
}

async function handlesUnder(coarse: boolean, width: number) {
  vi.resetModules()
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: coarse && query === '(pointer: coarse)',
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
  const { TimelineArc } = await import('./TimelineArc')
  render(
    <svg>
      <TimelineArc arc={arc} x={100} y={30} width={width} />
    </svg>
  )
  const rect = (edge: string) => document.querySelector(`[data-resize-edge="${edge}"] rect`)!
  const box = (edge: string) => {
    const x = Number(rect(edge).getAttribute('x'))
    return { left: x, right: x + Number(rect(edge).getAttribute('width')) }
  }
  return { start: box('start'), end: box('end') }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('TimelineArc resize handles under a coarse pointer', () => {
  it('stay 8px or less for a mouse', async () => {
    const { start, end } = await handlesUnder(false, 300)
    expect(start.right - start.left).toBe(8)
    expect(end.right - end.left).toBe(8)
  })

  it('are 22px for a finger, half of each outside the bar', async () => {
    const { start, end } = await handlesUnder(true, 300)
    expect(start).toEqual({ left: 89, right: 111 })
    expect(end).toEqual({ left: 389, right: 411 })
  })

  it('leave the middle third of a narrow bar uncovered', async () => {
    const { start, end } = await handlesUnder(true, 30)
    // The bar runs 100–130: each handle reaches 10px in, the rest overhangs.
    expect(start).toEqual({ left: 88, right: 110 })
    expect(end).toEqual({ left: 120, right: 142 })
  })
})
