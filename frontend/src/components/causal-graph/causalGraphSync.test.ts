import { describe, it, expect, afterEach } from 'vitest'
import cytoscape, { type Core, type ElementDefinition } from 'cytoscape'
import { syncGraphElements, placeNewNodes, PLACEMENT_SPACING, CHAIN_REACH } from './causalGraphSync'

const node = (id: string, extra: Record<string, unknown> = {}, classes?: string): ElementDefinition => ({
  data: { id, ...extra },
  ...(classes ? { classes } : {})
})
const edge = (id: string, source: string, target: string, classes?: string): ElementDefinition => ({
  data: { id, source, target },
  ...(classes ? { classes } : {})
})

describe('syncGraphElements (a real, headless Cytoscape)', () => {
  let cy: Core
  afterEach(() => cy?.destroy())

  function graph(): Core {
    cy = cytoscape({
      headless: true,
      layout: { name: 'preset' },
      elements: [
        { data: { id: 'a', label: 'A' }, position: { x: 10, y: 20 } },
        { data: { id: 'b', label: 'B' }, position: { x: 300, y: 40 } },
        { data: { id: 'ab', source: 'a', target: 'b' } }
      ]
    })
    return cy
  }

  it('keeps the elements that remain, with their position, selection and other classes', () => {
    graph()
    const a = cy.getElementById('a')
    a.select()
    a.addClass('ripple')
    const before = a

    syncGraphElements(cy, [node('a', { label: 'A, renamed' }), node('b')], [edge('ab', 'a', 'b')])

    const after = cy.getElementById('a')
    expect(after.same(before)).toBe(true)
    expect(after.position()).toEqual({ x: 10, y: 20 })
    expect(after.selected()).toBe(true)
    expect(after.hasClass('ripple')).toBe(true)
    expect(after.data('label')).toBe('A, renamed')
  })

  it('adds what is new, removes what is gone, and reports the nodes it added', () => {
    graph()
    const result = syncGraphElements(cy, [node('a'), node('c')], [edge('ac', 'a', 'c')])

    expect(cy.nodes().map((n) => n.id()).sort()).toEqual(['a', 'c'])
    expect(cy.edges().map((e) => e.id())).toEqual(['ac'])
    expect(result.addedNodeIds).toEqual(['c'])
    expect(result.removed).toBe(2) // b, and the edge ab that is gone too
  })

  it('draws an edge again when its ends change', () => {
    graph()
    cy.add({ data: { id: 'c' } })
    syncGraphElements(cy, [node('a'), node('b'), node('c')], [edge('ab', 'a', 'c')])
    const moved = cy.getElementById('ab')
    expect(moved.source().id()).toBe('a')
    expect(moved.target().id()).toBe('c')
  })

  it('rewrites the classes it derives from the data, and only those', () => {
    graph()
    cy.getElementById('a').addClass('live-new path-current')
    syncGraphElements(cy, [node('a', {}, 'divergence-point'), node('b')], [edge('ab', 'a', 'b', 'cross-graph')])

    const a = cy.getElementById('a')
    expect(a.hasClass('divergence-point')).toBe(true)
    expect(a.hasClass('live-new')).toBe(false)
    expect(a.hasClass('path-current')).toBe(true)
    expect(cy.getElementById('ab').hasClass('cross-graph')).toBe(true)
  })

  it("leaves another component's suggested-link edges alone", () => {
    graph()
    cy.add({ group: 'edges', data: { id: 'suggestion-1', source: 'b', target: 'a', isSuggestion: true } })
    syncGraphElements(cy, [node('a'), node('b')], [edge('ab', 'a', 'b')])
    expect(cy.getElementById('suggestion-1').length).toBe(1)
  })
})

describe('placeNewNodes', () => {
  const placed = new Map([
    ['a', { x: 0, y: 0 }],
    ['b', { x: 400, y: 0 }]
  ])

  it('places a linked event beside what it is linked to, never at the origin', () => {
    const result = placeNewNodes(['c'], new Map([['c', ['b']]]), placed)
    const c = result.get('c')!
    expect(c).toEqual({ x: 400 + PLACEMENT_SPACING, y: 0 })
  })

  it('places unlinked events below the graph', () => {
    const result = placeNewNodes(['c', 'd'], new Map(), placed)
    expect(result.get('c')!.y).toBeGreaterThan(0)
    expect(result.get('d')!.y).toBe(result.get('c')!.y)
    expect(result.get('d')!.x - result.get('c')!.x).toBeGreaterThanOrEqual(PLACEMENT_SPACING)
  })

  it('puts many unlinked events in a grid, about as wide as it is deep, not in one row', () => {
    const ids = Array.from({ length: 195 }, (_, i) => `n${i}`)
    const result = placeNewNodes(ids, new Map(), placed)
    const xs = [...result.values()].map(p => p.x)
    const ys = [...result.values()].map(p => p.y)
    const columns = new Set(xs).size
    const rows = new Set(ys).size
    expect(columns).toBe(14)
    expect(rows).toBe(14)
    // Below the graph, from its left edge
    expect(Math.min(...ys)).toBeGreaterThan(0)
    expect(Math.min(...xs)).toBe(0)
  })

  /** Links each id to the next: a chain of causes and effects. */
  const chainOf = (ids: readonly string[]) => {
    const links = new Map<string, string[]>()
    const link = (one: string, other: string) => {
      links.set(one, [...(links.get(one) ?? []), other])
      links.set(other, [...(links.get(other) ?? []), one])
    }
    ids.slice(1).forEach((id, i) => link(ids[i]!, id))
    return links
  }

  it('keeps a chain of new events together beside the event it leads from, a cause before its effects', () => {
    const links = chainOf(['b', 'n0', 'n1', 'n2', 'n3'])
    const expected = ['n0', 'n1', 'n2', 'n3'].map((id, i) => [id, { x: 400 + (i + 1) * PLACEMENT_SPACING, y: 0 }])
    expect([...placeNewNodes(['n0', 'n1', 'n2', 'n3'], links, placed)].sort()).toEqual(expected)
    // Whatever order they are listed in (an effect before its cause)
    expect([...placeNewNodes(['n3', 'n2', 'n1', 'n0'], links, placed)].sort()).toEqual(expected)
  })

  it('places a long chain beside the graph only so far, and the rest in the grid, not as a strip', () => {
    const ids = Array.from({ length: 100 }, (_, i) => `n${i}`)
    const result = placeNewNodes(ids, chainOf(['b', ...ids]), placed)
    for (let i = 0; i < CHAIN_REACH; i++) expect(result.get(`n${i}`)!.y).toBe(0)
    expect(result.get(`n${CHAIN_REACH}`)!.y).toBeGreaterThan(0)
    const xs = [...result.values()].map(p => p.x)
    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThan(12 * PLACEMENT_SPACING)
  })

  it('places a thousand events linked to one hub without overlap, quickly', () => {
    const ids = Array.from({ length: 1000 }, (_, i) => `n${i}`)
    // Processor time, not time on the clock: a busy machine makes the run wait, not work.
    const { process } = globalThis as unknown as { process: { cpuUsage: (since?: object) => { user: number; system: number } } }
    const started = process.cpuUsage()
    const result = placeNewNodes(ids, new Map(ids.map(id => [id, ['a']])), placed)
    const { user, system } = process.cpuUsage(started)
    expect((user + system) / 1000).toBeLessThan(2000)
    const all = [...placed.values(), ...result.values()]
    const cells = new Set(all.map(p => `${Math.round(p.x)},${Math.round(p.y)}`))
    expect(cells.size).toBe(all.length)
  })

  it('never stacks a new node on another, old or new', () => {
    const crowded = new Map([
      ['a', { x: 0, y: 0 }],
      ['b', { x: PLACEMENT_SPACING, y: 0 }]
    ])
    const result = placeNewNodes(['c', 'd', 'e'], new Map([['c', ['a']], ['d', ['a']], ['e', ['a']]]), crowded)
    const all = [...crowded.values(), ...result.values()]
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) {
        const apart =
          Math.abs(all[i]!.x - all[j]!.x) >= PLACEMENT_SPACING - 1e-6 ||
          Math.abs(all[i]!.y - all[j]!.y) >= PLACEMENT_SPACING * 0.6 - 1e-6
        expect(apart).toBe(true)
      }
    }
  })
})
