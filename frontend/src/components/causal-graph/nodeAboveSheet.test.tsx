import { useRef } from 'react'
import { render } from '@testing-library/react'
import type { Core } from 'cytoscape'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { panAboveSheet, shiftIntoBand, useNodeAboveSheet } from './nodeAboveSheet'

const box = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 390, width: 390 }) as DOMRect

function Page({ cy, eventId, sheet }: { cy: Core; eventId?: string; sheet: 'fixed' | 'static' }) {
  const canvas = useRef<HTMLDivElement>(null)
  useNodeAboveSheet(useRef(cy), canvas, eventId)
  return (
    <>
      <div>
        <div data-graph-tools ref={(node) => { if (node) node.getBoundingClientRect = () => box(316, 90) }} />
        <div
          ref={(node) => {
            canvas.current = node
            if (!node) return
            node.getBoundingClientRect = () => box(300, 500)
            Object.defineProperty(node, 'clientWidth', { value: 326 })
          }}
        />
      </div>
      {eventId && <div data-inspector-sheet style={{ position: sheet }} ref={(node) => { if (node) node.getBoundingClientRect = () => box(434, 354) }} />}
    </>
  )
}

describe('the selected node and the sheet over the page (#182)', () => {
  const animate = vi.fn()
  const node = { length: 1, renderedPosition: () => ({ x: 160, y: 420 }) }
  const cy = { getElementById: () => node, animate, stop: vi.fn() } as unknown as Core
  const scrollBy = vi.fn()
  beforeEach(() => {
    animate.mockClear()
    scrollBy.mockClear()
    vi.stubGlobal('scrollBy', scrollBy)
    vi.stubGlobal('requestAnimationFrame', (run: () => void) => (run(), 1))
  })
  afterEach(() => void vi.unstubAllGlobals())

  it('scrolls the graph up and pans the node into what the sheet leaves, under the tools', () => {
    const { rerender } = render(<Page cy={cy} sheet="fixed" eventId="a" />)
    expect(scrollBy).toHaveBeenCalledWith(expect.objectContaining({ top: 292 }))
    // Between the tools (106 px down the canvas) and the sheet (426 px).
    expect(animate).toHaveBeenCalledWith({ panBy: { x: 0, y: 266 - 420 } }, expect.anything())
    expect(document.documentElement.style.getPropertyValue('--inspector-sheet-h')).toBe('354px')
    rerender(<Page cy={cy} sheet="fixed" />)
    expect(document.documentElement.style.getPropertyValue('--inspector-sheet-h')).toBe('')
  })

  it('leaves the graph alone where the panel is beside it', () => {
    render(<Page cy={cy} sheet="static" eventId="a" />)
    expect(animate).not.toHaveBeenCalled()
    expect(scrollBy).not.toHaveBeenCalled()
  })

  it('centres a path’s step in what the sheet leaves, or in the canvas without one', () => {
    const { container, unmount } = render(<Page cy={cy} sheet="fixed" eventId="a" />)
    const canvas = container.querySelector('[data-graph-tools]')!.nextElementSibling
    const drawn = { ...cy, container: () => canvas } as unknown as Core
    // Here the page is not scrolled: the tools end 106 px down the canvas, the sheet starts at 134.
    expect(panAboveSheet(drawn, { x: 100, y: 50 }, 2)).toEqual({ x: 163 - 200, y: 120 - 100 })
    unmount()
    expect(panAboveSheet(drawn, { x: 100, y: 50 }, 2)).toBeNull()
  })

  it('does not move a node that already shows', () => {
    expect(shiftIntoBand(200, 100, 400)).toBe(0)
    expect(shiftIntoBand(110, 100, 400)).toBe(140)
    expect(shiftIntoBand(110, 100, 90)).toBe(0)
  })
})
