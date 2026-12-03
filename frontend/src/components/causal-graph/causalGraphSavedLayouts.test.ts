import { describe, it, expect } from 'vitest'
import {
  MAX_SAVED_LAYOUTS,
  NO_GRAPH_KEY,
  layoutKeyOf,
  layoutNameOf,
  savedLayoutOf,
  withPositions,
  withSavedLayout,
  type CausalGraphSession
} from './causalGraphSavedLayouts'

const record = (usedAt: number) => ({ positions: { e: { x: usedAt, y: 0 } }, userArranged: true, usedAt })

describe('causalGraphSavedLayouts', () => {
  it('keys a canvas with no graph open under one key of its own', () => {
    expect(layoutKeyOf(null)).toBe(NO_GRAPH_KEY)
    expect(layoutKeyOf('')).toBe(NO_GRAPH_KEY)
    expect(layoutKeyOf('graph-1')).toBe('graph-1')
  })

  it('reads an empty record, and the session’s layout, for a graph not seen', () => {
    const session: CausalGraphSession = { layout: 'time' }
    expect(savedLayoutOf(session, 'g')).toEqual({ positions: {}, userArranged: false, usedAt: 0 })
    expect(layoutNameOf(session, 'g')).toBe('time')
    expect(layoutNameOf({ layout: 'time', causalLayouts: { g: { ...record(1), layout: 'dagre' } } }, 'g')).toBe('dagre')
  })

  it('changes only the graph’s own record, and marks it used', () => {
    const session: CausalGraphSession = { layout: 'time', causalLayouts: { a: record(1), b: record(2) } }
    const next = withSavedLayout(session, 'a', current => withPositions(current, { f: { x: 9, y: 9 } }, false), 100)
    expect(next.causalLayouts!.a).toEqual({ positions: { e: { x: 1, y: 0 }, f: { x: 9, y: 9 } }, userArranged: false, usedAt: 100 })
    expect(next.causalLayouts!.b).toBe(session.causalLayouts!.b)
  })

  it('keeps the most recently used graphs only', () => {
    const layouts = Object.fromEntries(Array.from({ length: MAX_SAVED_LAYOUTS }, (_, i) => [`g${i}`, record(10 + i)]))
    const next = withSavedLayout({ layout: 'time', causalLayouts: layouts }, 'new', current => current, 1000)
    expect(Object.keys(next.causalLayouts!)).toHaveLength(MAX_SAVED_LAYOUTS)
    // The least recently used went; the one just written stays
    expect(next.causalLayouts).not.toHaveProperty('g0')
    expect(next.causalLayouts).toHaveProperty('new')
    expect(next.causalLayouts).toHaveProperty('g1')
  })

  it('drops the flat map of older sessions rather than carry it over', () => {
    const old: CausalGraphSession = { layout: 'time', nodePositions: { e: { x: 1, y: 1 } } }
    const next = withSavedLayout(old, 'g', current => current, 5)
    expect(next).not.toHaveProperty('nodePositions')
    expect(savedLayoutOf(next, 'g').positions).toEqual({})
  })
})
