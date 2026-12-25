import { describe, it, expect } from 'vitest'
import { differencesOf, differingFields, fieldOf, namedIn, showField } from './mergeFields'

const show = (value: unknown) => showField({ metadata: { x: value } }, fieldOf('metadata.x'), new Map(), null)

describe('mergeFields', () => {
  it('shows any value in words', () => {
    expect(show(null)).toBe('none')
    expect(show([])).toBe('none')
    expect(show({})).toBe('none')
    expect(show(false)).toBe('no')
    expect(show(0)).toBe('0')
    expect(show(['a', 'b'])).toBe('a, b')
    expect(show({ document: 'doc_123', span: [1, 5], pageCount: null })).toBe('document: doc_123; span: 1, 5; page count: none')
    expect(show([{ title: 'One' }, { title: 'Two' }])).toBe('title: One; title: Two')
  })

  it('names a detail by its key in words', () => {
    expect(fieldOf('metadata.source_url').label).toBe('source url')
    expect(fieldOf('metadata.articleTitle').label).toBe('article title')
  })

  it('leaves what the app records for itself out of what differs, but not out of a conflict', () => {
    const [a, b] = [{ metadata: { graphId: 'g1', importedAt: '2026-01-01', tags: ['a'] } }, { metadata: { graphId: 'g2', tags: ['b'] } }]
    expect(differencesOf(a, b).map(({ id }) => id)).toEqual(['metadata.tags'])
    expect(differingFields({ targetVersion: a, sourceVersion: b }).map(({ id }) => id)).toContain('metadata.graphId')
  })

  // #181: the cycle a merge would close was told in ids.
  it('names the events of a refusal the server told in ids', () => {
    const names = new Map([['event_1_a', 'The dam breaks'], ['event_2_b', 'The town floods']])
    expect(namedIn('Causal cycle detected: event_1_a -> event_2_b -> event_1_a', names)).toBe(
      'Causal cycle detected: “The dam breaks” -> “The town floods” -> “The dam breaks”'
    )
  })
})
