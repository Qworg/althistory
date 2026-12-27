import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, act } from '@testing-library/react'
import cytoscape, { type Core } from 'cytoscape'
import CausalPathHighlighter from './CausalPathHighlighter'
import type { CausalPath, CausalRelationship } from '@/types'

const link = (id: string, cause: string, effect: string): CausalRelationship => ({
  id,
  cause_event_id: cause,
  effect_event_id: effect,
  weight: 0.8,
  confidence: 0.9,
  relationship_type: 'direct',
  evidence: 'e',
  created_at: '',
  updated_at: ''
})

const path: CausalPath = {
  events: ['a', 'b', 'c'],
  relationships: [link('ab', 'a', 'b'), link('bc', 'b', 'c')],
  total_strength: 0.5,
  relationship_weights: [0.8, 0.8],
  depth: 2
}

describe('CausalPathHighlighter (a real, headless Cytoscape)', () => {
  let cy: Core

  beforeEach(() => {
    vi.useFakeTimers()
    cy = cytoscape({
      headless: true,
      styleEnabled: true,
      elements: [
        { data: { id: 'a', weight: 0.5 } },
        { data: { id: 'b', weight: 0.5 } },
        { data: { id: 'c', weight: 0.5 } },
        { data: { id: 'ab', source: 'a', target: 'b', weight: 0.8 } },
        { data: { id: 'bc', source: 'b', target: 'c', weight: 0.8 } },
        { data: { id: 'suggestion-1', source: 'c', target: 'a', isSuggestion: true } }
      ]
    })
    // What other code sets on the graph: the canvas's zoom-scaled label
    // sizing, and the suggested links' own styling.
    cy.nodes().style({ 'font-size': '19px', 'text-max-width': '200px' })
    cy.getElementById('suggestion-1').style({ 'line-color': '#123456', width: 5 })
  })

  afterEach(() => {
    vi.useRealTimers()
    cy.destroy()
  })

  const bypass = (id: string, property: string) =>
    (cy.getElementById(id) as unknown as { pstyle(name: string): { bypass?: boolean } }).pstyle(property).bypass

  it('takes off only the styling it put on, leaving label sizing and suggested links as they were', () => {
    const { rerender } = render(<CausalPathHighlighter cytoscapeInstance={cy} highlightedPath={path} currentStepIndex={0} />)
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(bypass('a', 'background-color')).toBe(true)

    rerender(<CausalPathHighlighter cytoscapeInstance={cy} highlightedPath={null} />)

    expect(bypass('a', 'background-color')).toBeFalsy()
    expect(cy.getElementById('a').hasClass('path-current')).toBe(false)
    expect(cy.getElementById('a').style('font-size')).toBe('19px')
    expect(cy.getElementById('b').style('text-max-width')).toBe('200px')
    expect(cy.getElementById('suggestion-1').style('line-color')).toBe('rgb(18,52,86)')
  })

  it('does not style the graph again once the explorer has closed', () => {
    const { rerender } = render(<CausalPathHighlighter cytoscapeInstance={cy} highlightedPath={path} currentStepIndex={0} />)
    // Closed before the whole-path highlight hands over to the step view
    rerender(<CausalPathHighlighter cytoscapeInstance={cy} highlightedPath={null} />)
    act(() => {
      vi.advanceTimersByTime(2000)
    })

    for (const id of ['a', 'b', 'c', 'ab', 'bc']) {
      const element = cy.getElementById(id)
      expect(element.hasClass('path-current') || element.hasClass('path-visited') || element.hasClass('path-unvisited')).toBe(false)
      expect(bypass(id, 'z-index')).toBeFalsy()
    }
  })

  // #181: opening a path took the zoom from 0.78 to 2.0, each step went on
  // from there, and Escape left it so.
  describe('the view', () => {
    const covered = () => ({ right: 300, bottom: 0 })
    const other: CausalPath = { ...path, events: ['a', 'b'], relationships: [link('ab', 'a', 'b')], depth: 1 }
    /** Where the last animation leaves the view, applied at once. */
    const settle = () => {
      const view = vi.mocked(cy.animate).mock.lastCall?.[0] as { zoom: number; pan: { x: number; y: number } }
      cy.viewport({ zoom: view.zoom, pan: view.pan })
      return view
    }
    beforeEach(() => {
      cy.getElementById('a').position({ x: 0, y: 0 })
      cy.getElementById('b').position({ x: 900, y: 400 })
      cy.getElementById('c').position({ x: 1800, y: 0 })
      vi.spyOn(cy, 'width').mockReturnValue(1000)
      vi.spyOn(cy, 'height').mockReturnValue(600)
      cy.viewport({ zoom: 0.78, pan: { x: 12, y: 34 } })
      vi.spyOn(cy, 'animate').mockReturnValue(cy)
    })
    const Highlighter = (props: { shown: CausalPath | null; step?: number; over?: () => { top?: number; right: number; bottom: number } }) => (
      <CausalPathHighlighter cytoscapeInstance={cy} highlightedPath={props.shown} currentStepIndex={props.step ?? 0} covered={props.over ?? covered} />
    )
    const allInSight = () => {
      for (const id of ['a', 'b', 'c']) {
        const { x, y } = cy.getElementById(id).renderedPosition()
        expect(x).toBeGreaterThan(0)
        expect(x).toBeLessThan(700)
        expect(y).toBeGreaterThan(0)
        expect(y).toBeLessThan(600)
      }
    }

    it('fits the whole path beside its panel, keeps it while stepping, and goes back when it closes', () => {
      const { rerender } = render(<Highlighter shown={path} />)
      const fitted = settle()
      allInSight()
      act(() => { vi.advanceTimersByTime(600) })
      for (const step of [1, 2]) rerender(<Highlighter shown={path} step={step} />)
      expect(cy.animate).toHaveBeenCalledTimes(1)
      expect(cy.zoom()).toBe(fitted.zoom)

      rerender(<Highlighter shown={null} />)
      expect(settle()).toEqual({ zoom: 0.78, pan: { x: 12, y: 34 } })
    })

    it('fits another path from the same event, and still goes back to the first view', () => {
      const { rerender } = render(<Highlighter shown={other} />)
      settle()
      rerender(<Highlighter shown={path} />)
      expect(cy.animate).toHaveBeenCalledTimes(2)
      settle()
      allInSight()
      rerender(<Highlighter shown={null} />)
      expect(settle()).toEqual({ zoom: 0.78, pan: { x: 12, y: 34 } })
    })

    it('shows the path again after a layout moved it, and then goes back to the view the layout made', () => {
      const { rerender } = render(<Highlighter shown={path} />)
      settle()
      act(() => void vi.advanceTimersByTime(600))
      // As the canvas does: a layout moves the events and frames them all.
      vi.mocked(cy.animate).mockClear()
      act(() => {
        cy.layout({ name: 'preset', positions: { a: { x: 5000, y: 0 }, b: { x: 5400, y: 200 }, c: { x: 5800, y: 0 } }, fit: false, animate: false } as never).run()
      })
      expect(cy.animate).toHaveBeenCalledTimes(1)
      const refitted = settle()
      const left = 5000 * refitted.zoom + refitted.pan.x
      const right = 5800 * refitted.zoom + refitted.pan.x
      expect(left).toBeGreaterThanOrEqual(0)
      expect(right).toBeLessThanOrEqual(700)

      cy.viewport({ zoom: 0.3, pan: { x: 7, y: 8 } })
      act(() => void cy.emit('layoutstop'))
      settle()
      rerender(<Highlighter shown={null} />)
      expect(vi.mocked(cy.animate).mock.lastCall?.[0]).toEqual({ zoom: 0.3, pan: { x: 7, y: 8 } })
    })

    // On a phone the sheet leaves a strip: fitted into it, a long path was a row of dots.
    it('follows the steps of a path too long for the strip a sheet leaves', () => {
      const over = () => ({ top: 100, right: 0, bottom: 300 })
      const { rerender } = render(<Highlighter shown={path} over={over} />)
      const at = (id: string) => (settle(), cy.getElementById(id).renderedPosition())
      expect(at('a')).toEqual({ x: 500, y: 200 })
      expect(cy.zoom()).toBe(0.5)
      act(() => { vi.advanceTimersByTime(600) })
      for (const [step, id] of [[1, 'b'], [2, 'c']] as const) {
        rerender(<Highlighter shown={path} step={step} over={over} />)
        expect(at(id)).toEqual({ x: 500, y: 200 })
      }
    })

    it('brings the path back when a step is out of sight', () => {
      const { rerender } = render(<Highlighter shown={path} />)
      settle()
      act(() => { vi.advanceTimersByTime(600) })
      cy.viewport({ zoom: 2, pan: { x: 100, y: 100 } })
      rerender(<Highlighter shown={path} step={1} />)
      settle()
      allInSight()
    })
  })
})
