import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, act } from '@testing-library/react'
import cytoscape, { type Core } from 'cytoscape'
import { CausalSuggestionOverlay } from './CausalSuggestionOverlay'
import type { CausalSuggestion } from '@/types'

/**
 * A minimal Cytoscape double: two nodes, and whatever edges the overlay adds.
 * Each added edge records the styles applied to it.
 */
function createCy() {
  const edges = new Map<string, { data: Record<string, unknown>; styles: Array<Record<string, unknown>> }>()
  const element = (id: string) => {
    if (id === 'a' || id === 'b') return { length: 1 }
    const edge = edges.get(id)
    if (!edge) return { length: 0 }
    return {
      length: 1,
      data: () => edge.data,
      style: (s: Record<string, unknown>) => { edge.styles.push(s) },
      remove: () => { edges.delete(id) }
    }
  }
  const cy = {
    getElementById: vi.fn(element),
    edges: () => ({ filter: () => ({ length: 0 }) }),
    add: vi.fn(({ data }: { data: Record<string, unknown> }) => {
      const id = data.id as string
      edges.set(id, { data, styles: [] })
      return {
        style: (s: Record<string, unknown>) => { edges.get(id)?.styles.push(s) },
        on: vi.fn()
      }
    }),
    batch: vi.fn((fn: () => void) => fn())
  }
  return { cy: cy as unknown as Core, edges }
}

const suggestion: CausalSuggestion = {
  id: 's1',
  cause_event_id: 'a',
  effect_event_id: 'b',
  suggested_weight: 0.6,
  confidence: 0.7,
  relationship_type: 'direct',
  reasoning: 'Shared actors'
}

/** Opacity-only restyles are the pulse; the initial styling sets many keys. */
const pulseStyles = (styles: Array<Record<string, unknown>>) =>
  styles.filter(s => Object.keys(s).length === 1 && 'opacity' in s)

describe('CausalSuggestionOverlay animation', () => {
  let frames: Array<FrameRequestCallback>
  let raf: ReturnType<typeof vi.fn>
  let caf: ReturnType<typeof vi.fn>
  const originalMatchMedia = window.matchMedia

  const setReducedMotion = (reduce: boolean) => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: reduce && query.includes('prefers-reduced-motion'),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      onchange: null,
      dispatchEvent: vi.fn()
    })) as unknown as typeof window.matchMedia
  }

  /** Runs the pending animation frame at time `now`. */
  const runFrame = (now: number) => {
    const pending = frames
    frames = []
    pending.forEach(cb => cb(now))
  }

  beforeEach(() => {
    frames = []
    let nextId = 1
    raf = vi.fn((cb: FrameRequestCallback) => { frames.push(cb); return nextId++ })
    caf = vi.fn()
    vi.stubGlobal('requestAnimationFrame', raf)
    vi.stubGlobal('cancelAnimationFrame', caf)
    setReducedMotion(false)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    window.matchMedia = originalMatchMedia
  })

  it('does not animate when the viewer prefers reduced motion', () => {
    setReducedMotion(true)
    const { cy, edges } = createCy()
    render(<CausalSuggestionOverlay cytoscapeInstance={cy} suggestions={[suggestion]} />)

    expect(edges.has('suggestion-s1')).toBe(true)
    expect(raf).not.toHaveBeenCalled()
    expect(pulseStyles(edges.get('suggestion-s1')!.styles)).toHaveLength(0)
  })

  it('pulses on animation frames at a coarse cadence, not every frame', () => {
    const { cy, edges } = createCy()
    render(<CausalSuggestionOverlay cytoscapeInstance={cy} suggestions={[suggestion]} />)
    expect(raf).toHaveBeenCalledTimes(1)

    // Frames 16ms apart: only those at least 250ms after the last restyle count.
    for (let t = 0; t <= 1000; t += 16) runFrame(t)

    const pulses = pulseStyles(edges.get('suggestion-s1')!.styles)
    expect(pulses.length).toBeGreaterThanOrEqual(3)
    expect(pulses.length).toBeLessThanOrEqual(5)
  })

  it('does not start when there are no suggestion edges', () => {
    const { cy } = createCy()
    render(<CausalSuggestionOverlay cytoscapeInstance={cy} suggestions={[]} />)
    expect(raf).not.toHaveBeenCalled()
  })

  it('stops when the suggestions are removed and on unmount', () => {
    const { cy } = createCy()
    const { rerender, unmount } = render(
      <CausalSuggestionOverlay cytoscapeInstance={cy} suggestions={[suggestion]} />
    )
    expect(raf).toHaveBeenCalledTimes(1)

    rerender(<CausalSuggestionOverlay cytoscapeInstance={cy} suggestions={[]} />)
    expect(caf).toHaveBeenCalled()

    // A frame that was already queued finds no edges and does not reschedule.
    const before = raf.mock.calls.length
    runFrame(500)
    expect(raf.mock.calls.length).toBe(before)

    unmount()
  })

  it('animates without error where matchMedia is unavailable', () => {
    // @ts-expect-error -- simulating an environment without matchMedia
    window.matchMedia = undefined
    const { cy } = createCy()
    expect(() =>
      render(<CausalSuggestionOverlay cytoscapeInstance={cy} suggestions={[suggestion]} />)
    ).not.toThrow()
    expect(raf).toHaveBeenCalledTimes(1)
  })

  it('does not animate when animateSuggestions is false', () => {
    const { cy } = createCy()
    render(
      <CausalSuggestionOverlay cytoscapeInstance={cy} suggestions={[suggestion]} animateSuggestions={false} />
    )
    expect(raf).not.toHaveBeenCalled()
  })

  it('redraws its edges when the suggestions change, not on every render of a new array', () => {
    const { cy } = createCy()
    const onSuggestionClick = vi.fn()
    const { rerender } = render(
      <CausalSuggestionOverlay cytoscapeInstance={cy} suggestions={[suggestion]} onSuggestionClick={onSuggestionClick} />
    )
    expect(cy.add).toHaveBeenCalledTimes(1)

    // The parent renders again with equal suggestions in a new array, and a
    // new handler: nothing is redrawn.
    rerender(
      <CausalSuggestionOverlay cytoscapeInstance={cy} suggestions={[{ ...suggestion }]} onSuggestionClick={vi.fn()} />
    )
    expect(cy.add).toHaveBeenCalledTimes(1)

    // A changed suggestion is.
    rerender(<CausalSuggestionOverlay cytoscapeInstance={cy} suggestions={[{ ...suggestion, confidence: 0.9 }]} />)
    expect(cy.add).toHaveBeenCalledTimes(2)
  })
})

describe('CausalSuggestionOverlay on a changing graph', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const graph = () => cytoscape({
    headless: true,
    elements: [{ data: { id: 'a' } }, { data: { id: 'b' } }]
  })

  it('draws a suggestion again when an end that was taken away comes back', () => {
    vi.useFakeTimers()
    const cy = graph()
    render(<CausalSuggestionOverlay cytoscapeInstance={cy} suggestions={[suggestion]} animateSuggestions={false} />)
    expect(cy.getElementById('suggestion-s1').length).toBe(1)

    // A filter hides event a: the suggestion edge goes with it.
    cy.getElementById('a').remove()
    expect(cy.getElementById('suggestion-s1').length).toBe(0)

    // The filter is cleared: a comes back, and so does its suggestion.
    cy.add({ data: { id: 'a' } })
    act(() => {
      vi.runOnlyPendingTimers()
    })
    expect(cy.getElementById('suggestion-s1').length).toBe(1)
    expect(cy.edges().length).toBe(1)
  })

  it('does not draw a suggestion a real link has replaced, nor redraw for unrelated nodes', () => {
    vi.useFakeTimers()
    const cy = graph()
    render(<CausalSuggestionOverlay cytoscapeInstance={cy} suggestions={[suggestion]} animateSuggestions={false} />)
    const drawn = cy.getElementById('suggestion-s1')

    cy.add({ data: { id: 'c' } })
    act(() => {
      vi.runOnlyPendingTimers()
    })
    // The same edge, not a redrawn one
    expect(cy.getElementById('suggestion-s1').same(drawn)).toBe(true)

    cy.getElementById('a').remove()
    cy.add([{ data: { id: 'a' } }, { data: { id: 'real', source: 'a', target: 'b' } }])
    act(() => {
      vi.runOnlyPendingTimers()
    })
    expect(cy.getElementById('suggestion-s1').length).toBe(0)
  })
})


describe('CausalSuggestionOverlay with real Cytoscape (#65, Req 12.2)', () => {
  const graph = () => cytoscape({
    headless: true,
    elements: [{ data: { id: 'a' } }, { data: { id: 'b' } }, { data: { id: 'c' } }]
  })

  it('draws a suggestion named twice once, rather than throwing on the second id', () => {
    const cy = graph()
    const other: CausalSuggestion = { ...suggestion, id: 's2', effect_event_id: 'c' }
    expect(() =>
      render(
        <CausalSuggestionOverlay cytoscapeInstance={cy} suggestions={[suggestion, suggestion, other]} animateSuggestions={false} />
      )
    ).not.toThrow()
    expect(cy.edges().map(edge => edge.id()).sort()).toEqual(['suggestion-s1', 'suggestion-s2'])
  })

  it('says which suggestion the pointer is over, and where its edge is', () => {
    const cy = graph()
    // Headless Cytoscape has no renderer to place an edge's middle.
    const midpoint = vi
      .spyOn(Object.getPrototypeOf(cy.collection()) as { renderedMidpoint: () => { x: number; y: number } }, 'renderedMidpoint')
      .mockReturnValue({ x: 10, y: 20 })
    const onSuggestionHover = vi.fn()
    render(
      <CausalSuggestionOverlay
        cytoscapeInstance={cy}
        suggestions={[suggestion]}
        animateSuggestions={false}
        onSuggestionHover={onSuggestionHover}
      />
    )
    const edge = cy.getElementById('suggestion-s1')
    edge.emit('mouseover')
    expect(onSuggestionHover).toHaveBeenLastCalledWith(suggestion, { x: 10, y: 20 })
    edge.emit('mouseout')
    expect(onSuggestionHover).toHaveBeenLastCalledWith(null)
    midpoint.mockRestore()
  })

  it('takes the readout down when the view pans or zooms, or the edge under the pointer goes', () => {
    const cy = graph()
    const midpoint = vi
      .spyOn(Object.getPrototypeOf(cy.collection()) as { renderedMidpoint: () => { x: number; y: number } }, 'renderedMidpoint')
      .mockReturnValue({ x: 10, y: 20 })
    const onSuggestionHover = vi.fn()
    const other: CausalSuggestion = { ...suggestion, id: 's2', effect_event_id: 'c' }
    const { rerender } = render(
      <CausalSuggestionOverlay
        cytoscapeInstance={cy}
        suggestions={[suggestion, other]}
        animateSuggestions={false}
        onSuggestionHover={onSuggestionHover}
      />
    )

    // A pan moves the edge from under its readout.
    cy.getElementById('suggestion-s1').emit('mouseover')
    onSuggestionHover.mockClear()
    cy.pan({ x: 40, y: 0 })
    expect(onSuggestionHover).toHaveBeenLastCalledWith(null)

    // A zoom does too; with nothing hovered, it says nothing.
    onSuggestionHover.mockClear()
    cy.zoom(2)
    expect(onSuggestionHover).not.toHaveBeenCalled()

    // The edge removed with its node (a filter, a refetch).
    cy.getElementById('suggestion-s2').emit('mouseover')
    onSuggestionHover.mockClear()
    cy.getElementById('c').remove()
    expect(onSuggestionHover).toHaveBeenLastCalledWith(null)

    // The suggestion itself gone (accepted, rejected or hidden).
    cy.getElementById('suggestion-s1').emit('mouseover')
    onSuggestionHover.mockClear()
    rerender(
      <CausalSuggestionOverlay cytoscapeInstance={cy} suggestions={[]} animateSuggestions={false} onSuggestionHover={onSuggestionHover} />
    )
    expect(onSuggestionHover).toHaveBeenLastCalledWith(null)
    midpoint.mockRestore()
  })
})
