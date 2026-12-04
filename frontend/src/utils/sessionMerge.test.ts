import { describe, it, expect } from 'vitest'
import { mergeSessionRecords, sameJson } from './sessionMerge'

const layout = (x: number, usedAt = 1) => ({ positions: { e1: { x, y: 0 } }, userArranged: true, usedAt })

const session = (overrides: Record<string, unknown> = {}, causalLayouts: Record<string, unknown> = {}) => ({
  lastViewMode: 'timeline',
  lastSelectedEvents: [] as string[],
  lastActiveFilters: { actors: [] as string[], searchQuery: '' },
  viewportState: {
    timeline: { zoomLevel: 1, centerTime: null, fitToViewTrigger: 0 },
    causalGraph: { layout: 'time', causalLayouts },
  },
  ...overrides,
})

describe('mergeSessionRecords (#126)', () => {
  it('takes what this tab did not change from storage, and keeps what it did', () => {
    const base = session()
    const ours = session({ lastViewMode: 'causal' })
    const theirs = session({ lastSelectedEvents: ['e9'] })
    expect(mergeSessionRecords(base, ours, theirs)).toEqual(session({ lastViewMode: 'causal', lastSelectedEvents: ['e9'] }))
  })

  it('keeps two tabs’ layouts of two graphs', () => {
    const base = session({}, { a: layout(1), b: layout(1) })
    const ours = session({}, { a: layout(1), b: layout(5, 2) })
    const theirs = session({}, { a: layout(7, 3), b: layout(1) })
    expect(mergeSessionRecords(base, ours, theirs).viewportState.causalGraph.causalLayouts).toEqual({ a: layout(7, 3), b: layout(5, 2) })
  })

  it('keeps a layout another tab added, and drops one this tab let go', () => {
    const base = session({}, { old: layout(1) })
    const ours = session({}, { mine: layout(2) })
    const theirs = session({}, { old: layout(1), theirs: layout(3) })
    expect(mergeSessionRecords(base, ours, theirs).viewportState.causalGraph.causalLayouts).toEqual({ mine: layout(2), theirs: layout(3) })
  })

  it('never stitches one value from two tabs: the filters, or one graph’s layout, are this tab’s whole', () => {
    const base = session({ lastActiveFilters: { actors: [], searchQuery: '' } }, { a: layout(1) })
    const ours = session({ lastActiveFilters: { actors: ['Rome'], searchQuery: '' } }, { a: layout(2, 2) })
    const theirs = session({ lastActiveFilters: { actors: [], searchQuery: 'war' } }, { a: layout(3, 3) })
    const merged = mergeSessionRecords(base, ours, theirs)
    expect(merged.lastActiveFilters).toEqual({ actors: ['Rome'], searchQuery: '' })
    expect(merged.viewportState.causalGraph.causalLayouts).toEqual({ a: layout(2, 2) })
  })

  it('merges the viewport field by field', () => {
    const base = session()
    const ours = session({ viewportState: { ...base.viewportState, timeline: { ...base.viewportState.timeline, zoomLevel: 4 } } })
    const theirs = session({ viewportState: { ...base.viewportState, causalGraph: { layout: 'dagre', causalLayouts: {} } } })
    const merged = mergeSessionRecords(base, ours, theirs)
    expect(merged.viewportState.timeline.zoomLevel).toBe(4)
    expect(merged.viewportState.causalGraph.layout).toBe('dagre')
  })

  it('compares as JSON, whatever the key order', () => {
    expect(sameJson({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toBe(true)
    expect(sameJson({ a: 1 }, { a: 1, b: undefined })).toBe(true)
    expect(sameJson({ a: 1 }, { a: 2 })).toBe(false)
    expect(sameJson([1, 2], [2, 1])).toBe(false)
  })
})
