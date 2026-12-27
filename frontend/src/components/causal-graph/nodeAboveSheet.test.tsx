import { useRef } from 'react'
import { render } from '@testing-library/react'
import type { Core } from 'cytoscape'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fitBeside } from './causalGraphPresentation'
import { coveredOnCanvas, shiftIntoBand, useNodeAboveSheet } from './nodeAboveSheet'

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
  const node = { length: 1, isEdge: () => false, renderedPosition: () => ({ x: 160, y: 420 }) }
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

  it('leaves the sheet and the tools over the canvas out of what a path is fitted into', () => {
    const { container, unmount } = render(<Page cy={cy} sheet="fixed" eventId="a" />)
    const canvas = container.querySelector('[data-graph-tools]')!.nextElementSibling as HTMLElement
    // The canvas is at 300–800, the tools end at 406 and the sheet starts at 434.
    const covered = coveredOnCanvas(canvas)
    expect(covered).toEqual({ top: 106, right: 0, bottom: 366 })
    // A lone event goes in the middle of the 28 px between them.
    const { zoom, pan } = fitBeside({ x1: 100, y1: 50, x2: 100, y2: 50 }, { width: 326, height: 500 }, covered, 0, 2)
    expect({ x: 100 * zoom + pan.x, y: 50 * zoom + pan.y }).toEqual({ x: 163, y: 120 })
    unmount()
    expect(coveredOnCanvas(canvas)).toEqual({ right: 0, bottom: 0 })
  })

  it('leaves out a tool’s panel beside the right edge, and takes the higher of two sheets', () => {
    const { container } = render(<Page cy={cy} sheet="fixed" eventId="a" />)
    const canvas = container.querySelector('[data-graph-tools]')!.nextElementSibling as HTMLElement
    const panel = document.createElement('div')
    panel.setAttribute('data-tool-panel', '')
    canvas.after(panel)
    panel.style.position = 'fixed'
    panel.getBoundingClientRect = () => box(420, 368)
    expect(coveredOnCanvas(canvas).bottom).toBe(380)
    container.querySelector<HTMLElement>('[data-inspector-sheet]')!.style.position = 'static'
    panel.style.position = 'absolute'
    panel.getBoundingClientRect = () => ({ ...box(360, 200), left: 190, width: 184 })
    expect(coveredOnCanvas(canvas)).toEqual({ right: 200, bottom: 0 })
  })

  it('brings a selected link’s middle above the sheet', () => {
    const link = { length: 1, isEdge: () => true, renderedMidpoint: () => ({ x: 160, y: 420 }) }
    render(<Page cy={{ ...cy, getElementById: () => link } as unknown as Core} sheet="fixed" eventId="link" />)
    expect(animate).toHaveBeenCalledWith({ panBy: { x: 0, y: 266 - 420 } }, expect.anything())
  })

  it('does not move a node that already shows', () => {
    expect(shiftIntoBand(200, 100, 400)).toBe(0)
    expect(shiftIntoBand(110, 100, 400)).toBe(140)
    expect(shiftIntoBand(110, 100, 90)).toBe(0)
  })
})
