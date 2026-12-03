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
})
