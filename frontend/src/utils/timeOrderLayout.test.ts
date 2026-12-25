import { describe, it, expect } from 'vitest'
import cytoscape from 'cytoscape'
import { timeOrderPositions, timeOrderPositionsForViewport, timeOrderNodePosition } from './timeOrderLayout'
import { toAxisTime } from '@althistory/calendar'

describe('timeOrderPositions', () => {
  it('places events left to right by date, the same way every time', () => {
    const nodes = [
      { id: 'late', time: 300 },
      { id: 'early', time: 100 },
      { id: 'mid', time: 200 },
    ]
    const a = timeOrderPositions(nodes, { width: 1000 })
    const b = timeOrderPositions([...nodes].reverse(), { width: 1000 })
    expect(a.get('early')!.x).toBeLessThan(a.get('mid')!.x)
    expect(a.get('mid')!.x).toBeLessThan(a.get('late')!.x)
    expect([...a.entries()].sort()).toEqual([...b.entries()].sort())
  })

  it('stacks events too close to share a row, alternating above and below', () => {
    const nodes = [
      { id: 'a', time: 0 },
      { id: 'b', time: 1 },
      { id: 'c', time: 2 },
      { id: 'd', time: 1000 },
    ]
    const p = timeOrderPositions(nodes, { width: 1000, minGap: 150, rowPitch: 100 })
    expect(p.get('a')!.y).toBe(0)
    expect(p.get('b')!.y).toBe(-100)
    expect(p.get('c')!.y).toBe(100)
    // Far enough along to go back to the first row
    expect(p.get('d')!.y).toBe(0)
  })

  // "Three thousand": an event's neighbourhood within a few years, a few of it a century away.
  it('does not press the events into one column for a few that lie a century away', () => {
    const year = 365.25 * 86_400_000
    const near = Array.from({ length: 46 }, (_, i) => ({ id: `n${i}`, time: Math.round(i * 0.07 * year) }))
    const far = [-100, 90, 180, 260].map((years, i) => ({ id: `f${i}`, time: years * year }))
    const p = timeOrderPositions([...near, ...far], { width: 1000 })
    const xs = near.map(({ id }) => p.get(id)!.x)
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(450)
    // Still in order, and still further than any two neighbours.
    const inOrder = [...near, ...far].sort((a, b) => a.time - b.time).map(({ id }) => p.get(id)!.x)
    inOrder.slice(1).forEach((x, i) => expect(x).toBeGreaterThan(inOrder[i]!))
    expect(p.get('f1')!.x - Math.max(...xs)).toBeGreaterThan(4 * (xs[1]! - xs[0]!))
  })

  it('leaves the distances of evenly spread events as they are', () => {
    const p = timeOrderPositions([0, 10, 40, 50, 100].map((time) => ({ id: String(time), time })), { width: 1000 })
    expect([0, 10, 40, 50, 100].map((time) => Math.round(p.get(String(time))!.x))).toEqual([0, 100, 400, 500, 1000])
  })

  it('puts events without a usable date after the rest', () => {
    const p = timeOrderPositions([{ id: 'dated', time: 5 }, { id: 'undated', time: Number.NaN }], { width: 500 })
    expect(p.get('undated')!.x).toBeGreaterThan(p.get('dated')!.x)
  })
})

describe('timeOrderPositionsForViewport', () => {
  // Nineteen events clustered as the demo's are: bunches a few years apart.
  const nodes = Array.from({ length: 19 }, (_, i) => ({ id: `e${i}`, time: Math.floor(i / 3) * 5 + (i % 3) }))
  const aspectOf = (p: Map<string, { x: number; y: number }>) => {
    const xs = [...p.values()].map((v) => v.x)
    const ys = [...p.values()].map((v) => v.y)
    return (Math.max(...xs) - Math.min(...xs) + 150) / (Math.max(...ys) - Math.min(...ys) + 96)
  }

  it('shapes the graph toward a wide canvas and toward a tall one', () => {
    const wide = timeOrderPositionsForViewport(nodes, { width: 1000, height: 560 })
    const tall = timeOrderPositionsForViewport(nodes, { width: 360, height: 640 })
    expect(aspectOf(wide)).toBeGreaterThan(aspectOf(tall))
    expect(aspectOf(wide)).toBeGreaterThan(1.2)
    expect(aspectOf(tall)).toBeLessThan(1.2)
  })

  it('never spreads wider than the fit can show at a legible label size', () => {
    const p = timeOrderPositionsForViewport(nodes, { width: 600, height: 100 })
    const xs = [...p.values()].map((v) => v.x)
    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThanOrEqual(600 / 0.6)
  })

  it('keeps causes left of effects whatever the shape', () => {
    const p = timeOrderPositionsForViewport(nodes, { width: 360, height: 640 })
    for (let i = 1; i < nodes.length; i++) {
      if (nodes[i]!.time > nodes[i - 1]!.time) expect(p.get(`e${i}`)!.x).toBeGreaterThan(p.get(`e${i - 1}`)!.x)
    }
  })
})

// Two moments a second apart near 200 million years BCE: one double, so
// getTime() calls them the same moment (docs/specs/deep-time.md, Req 3).
const EARLIER = '-200000001-12-31T23:59:59.500Z'
const LATER = '-200000000-01-01T00:00:00.500Z'

describe('time order near 200 million years BCE, where a double holds no whole seconds', () => {
  it('puts a cause a second before its effect to its left, whatever their ids', () => {
    const p = timeOrderPositions(
      [
        { id: 'a-effect', time: toAxisTime(LATER)! },
        { id: 'z-cause', time: toAxisTime(EARLIER)! },
      ],
      { width: 1000 }
    )
    expect(p.get('z-cause')!.x).toBeLessThan(p.get('a-effect')!.x)
  })
})

describe('unlinked events in the time-order layout', () => {
  // As in the report: a few linked events, and many unlinked ones crowded at
  // one date, which stacked into the linked rows where the edges ran.
  const linked = [
    { id: 'cause', time: 0, linked: true },
    { id: 'effect', time: 1000, linked: true },
  ]
  const unlinked = Array.from({ length: 8 }, (_, i) => ({ id: `u${i}`, time: 500 + i, linked: false }))

  it('lays them out in a band below every linked event, so no link runs through them', () => {
    const p = timeOrderPositions([...linked, ...unlinked], { width: 1000, minGap: 150, rowPitch: 100 })
    const lowestLinked = Math.max(...linked.map((n) => p.get(n.id)!.y))
    for (const n of unlinked) expect(p.get(n.id)!.y).toBeGreaterThan(lowestLinked)
  })

  it('fills the band top to bottom, so a crowded column reads down in time order', () => {
    const p = timeOrderPositions([...linked, ...unlinked], { width: 1000, minGap: 150, rowPitch: 100 })
    const ys = unlinked.map((n) => p.get(n.id)!.y)
    expect(ys).toEqual([...ys].sort((a, b) => a - b))
    expect(new Set(ys).size).toBe(ys.length)
  })

  it('keeps one set of centred rows when nothing is linked (or links are not given)', () => {
    const none = unlinked.map(({ id, time }) => ({ id, time }))
    expect(timeOrderPositions(unlinked, { width: 1000 })).toEqual(timeOrderPositions(none, { width: 1000 }))
  })

  it("reads which events are linked from the graph's edges, not from a suggested link", () => {
    const cy = cytoscape({
      headless: true,
      elements: [
        { data: { id: 'a', event: { timestamp: '1900-01-01T00:00:00Z' } } },
        { data: { id: 'b', event: { timestamp: '1950-01-01T00:00:00Z' } } },
        { data: { id: 'lonely', event: { timestamp: '1925-01-01T00:00:00Z' } } },
        { data: { id: 'ab', source: 'a', target: 'b' } },
        { data: { id: 'suggestion-1', source: 'lonely', target: 'b', isSuggestion: true } },
      ],
    })
    try {
      cy.layout({ name: 'preset', positions: timeOrderNodePosition } as cytoscape.LayoutOptions).run()
      const y = (id: string) => cy.getElementById(id).position().y
      expect(y('lonely')).toBeGreaterThan(Math.max(y('a'), y('b')))
    } finally {
      cy.destroy()
    }
  })
})
