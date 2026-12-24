import { describe, it, expect } from 'vitest'
import { comparableGraphs, defaultPair, relationOf } from './comparePair'
import type { Graph } from '@/types'

const graph = (id: string, parentGraphId?: string, rest: Partial<Graph> = {}) => ({ id, parentGraphId, ...rest }) as Graph

const graphs = [
  graph('other'),
  graph('main'),
  graph('old', 'main', { updatedAt: '2026-01-01T00:00:00Z' }),
  graph('new', 'main', { updatedAt: '2026-02-01T00:00:00Z' }),
  graph('gone', 'main', { updatedAt: '2026-03-01T00:00:00Z', status: 'deleted' }),
  graph('nested', 'old'),
]

describe('defaultPair', () => {
  it('compares an open branch with the graph it was made from', () => {
    expect(defaultPair(graphs, 'new')).toEqual({ baseline: 'main', branch: 'new' })
    expect(defaultPair(graphs, 'nested')).toEqual({ baseline: 'old', branch: 'nested' })
  })

  it('compares an open original with its newest branch that is not deleted', () => {
    expect(defaultPair(graphs, 'main')).toEqual({ baseline: 'main', branch: 'new' })
  })

  it('leaves a side empty rather than guess at an unrelated graph', () => {
    expect(defaultPair(graphs, 'other')).toEqual({ baseline: 'other', branch: '' })
    expect(defaultPair(graphs, null)).toEqual({ baseline: '', branch: '' })
    expect(defaultPair([graph('b', 'deleted'), graph('deleted', undefined, { status: 'deleted' })], 'b', { branch: 'b' })).toEqual({
      baseline: '',
      branch: 'b',
    })
  })

  it('puts an open branch whose original was deleted on the branch side, with nothing to compare it with (#167)', () => {
    const orphan = graph('b', 'gone', { deletedParent: { id: 'gone', name: 'Main', restorable: true } })
    expect(defaultPair([orphan, graph('other')], 'b')).toEqual({ baseline: '', branch: 'b' })
    // It has a branch of its own: that one can be compared.
    expect(defaultPair([orphan, graph('c', 'b')], 'b')).toEqual({ baseline: 'b', branch: 'c' })
  })

  it('fills in what the caller left out, whichever graph is open', () => {
    expect(defaultPair(graphs, 'other', { branch: 'nested' })).toEqual({ baseline: 'old', branch: 'nested' })
    expect(defaultPair(graphs, 'other', { baseline: 'main' })).toEqual({ baseline: 'main', branch: 'new' })
    expect(defaultPair(graphs, 'other', { baseline: 'other', branch: 'new' })).toEqual({ baseline: 'other', branch: 'new' })
    // The list is not here yet: the parent is not known, and not guessed.
    expect(defaultPair([], 'other', { branch: 'nested' })).toEqual({ baseline: '', branch: 'nested' })
  })
})

describe('relationOf', () => {
  it('tells a branch, at any remove, from one the wrong way round, a sibling and a stranger', () => {
    expect(relationOf(graphs, 'main', 'nested')).toBe('branch')
    expect(relationOf(graphs, 'nested', 'main')).toBe('reversed')
    expect(relationOf(graphs, 'new', 'nested')).toBe('siblings')
    expect(relationOf(graphs, 'main', 'other')).toBe('unrelated')
    expect(relationOf(graphs, 'main', 'missing')).toBe('unknown')
    // Its parent was purged: nobody can say what it was made from.
    expect(relationOf([...graphs, graph('orphan', 'purged')], 'main', 'orphan')).toBe('unknown')
  })
})

it('leaves out deleted graphs and copies still being made', () => {
  const list = [...graphs, graph('half', undefined, { status: 'copying' })]
  expect(comparableGraphs(list).map((g) => g.id)).toEqual(['other', 'main', 'old', 'new', 'nested'])
})
