import { useEffect, type RefObject } from 'react'
import type { Core, EdgeSingular } from 'cytoscape'
import { motionMs, scrollBehavior } from '@/utils/motion'

/** Marks the inspector's box, which is a sheet over the page on a phone. */
export const SHEET_ATTRIBUTE = 'data-inspector-sheet'

const EDGE_PX = 8
/** Kept clear around the node: its circle, and its label under it. */
const NODE_ROOM_PX = 44

/** How far to move the drawing so a node at `at` sits in the band, 0 when it does. */
export function shiftIntoBand(at: number, from: number, to: number, room = NODE_ROOM_PX): number {
  if (to - from <= 0) return 0
  const pad = Math.min(room, (to - from) / 2)
  return at >= from + pad && at <= to - pad ? 0 : (from + to) / 2 - at
}

/** The part of the canvas (px from its top) that neither the tools, nor the sheet, nor the header covers; null where there is no sheet. */
function bandAboveSheet(canvas: HTMLElement, canvasTop: number): { from: number; to: number } | null {
  const sheet = document.querySelector(`[${SHEET_ATTRIBUTE}]`)
  if (!sheet || getComputedStyle(sheet).position !== 'fixed') return null
  const tools = canvas.parentElement?.querySelector('[data-graph-tools]')
  const from = tools ? tools.getBoundingClientRect().bottom - canvas.getBoundingClientRect().top : 0
  return { from, to: Math.min(canvas.clientHeight || Infinity, sheet.getBoundingClientRect().top - canvasTop) }
}

/** The pixels of the canvas that something lies over, from each of its edges. */
export interface Covered {
  top?: number
  right: number
  bottom: number
}

/**
 * What lies over the canvas: a tool's panel beside its right edge, or, on a
 * phone, the sheet of the tool or of the inspector (and the row of tools over
 * the top, as little is left then). A path is fitted into the rest.
 */
export function coveredOnCanvas(canvas: HTMLElement | null): Covered {
  if (!canvas) return { right: 0, bottom: 0 }
  const box = canvas.getBoundingClientRect()
  const panel = canvas.parentElement?.querySelector('[data-tool-panel]') ?? null
  const isSheet = (element: Element | null) => element !== null && getComputedStyle(element).position === 'fixed'
  const sheets = [panel, document.querySelector(`[${SHEET_ATTRIBUTE}]`)].filter(isSheet) as Element[]
  if (sheets.length > 0) {
    const tools = canvas.parentElement?.querySelector('[data-graph-tools]')
    return {
      top: tools ? Math.max(0, tools.getBoundingClientRect().bottom - box.top) : 0,
      right: 0,
      bottom: Math.max(0, box.bottom - Math.min(...sheets.map((sheet) => sheet.getBoundingClientRect().top))),
    }
  }
  const beside = panel?.getBoundingClientRect()
  return { right: beside && beside.width > 0 ? Math.max(0, box.right - beside.left) : 0, bottom: 0 }
}

/**
 * On a phone the selected event's panel is a sheet over the lower part of the
 * page, and it covered the node just tapped and all its links (#182). Once the
 * sheet is up, the page scrolls the graph under the header and the drawing is
 * panned until the node is in what is left. Where the panel is beside the
 * graph, nothing happens. The same for a selected link and its middle.
 */
export function useNodeAboveSheet(cyRef: RefObject<Core | null>, canvasRef: RefObject<HTMLElement | null>, selectedId: string | undefined): void {
  useEffect(() => {
    const root = document.documentElement
    if (!selectedId) return
    // The sheet is drawn by the view around the graph, after this effect.
    const frame = requestAnimationFrame(() => {
      const sheet = document.querySelector(`[${SHEET_ATTRIBUTE}]`)
      const canvas = canvasRef.current
      const cy = cyRef.current
      if (!sheet || !canvas || !cy || getComputedStyle(sheet).position !== 'fixed') return
      const sheetBox = sheet.getBoundingClientRect()
      // Room to scroll the page past the sheet, whatever its length.
      root.style.setProperty('--inspector-sheet-h', `${Math.ceil(sheetBox.height)}px`)

      const header = document.querySelector('header')
      const headerBottom = header && getComputedStyle(header).position === 'sticky' ? header.offsetHeight : 0
      const scroll = canvas.getBoundingClientRect().top - (headerBottom + EDGE_PX)
      if (Math.abs(scroll) > 1) window.scrollBy({ top: scroll, behavior: scrollBehavior() })

      const node = cy.getElementById(selectedId)
      if (node.length === 0) return
      const band = bandAboveSheet(canvas, headerBottom + EDGE_PX)
      if (!band) return
      // A link by its middle, where it was tapped or near it.
      const isLink: boolean = node.isEdge()
      const at = isLink ? (node as unknown as EdgeSingular).renderedMidpoint() : node.renderedPosition()
      const y = shiftIntoBand(at.y, band.from, band.to)
      const x = shiftIntoBand(at.x, 0, canvas.clientWidth)
      if (x !== 0 || y !== 0) {
        // Over any pan to the node already under way.
        cy.stop(true)
        cy.animate({ panBy: { x, y } }, { duration: motionMs(300) })
      }
    })
    return () => {
      cancelAnimationFrame(frame)
      root.style.removeProperty('--inspector-sheet-h')
    }
  }, [cyRef, canvasRef, selectedId])
}
