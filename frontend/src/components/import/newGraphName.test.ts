import { describe, expect, it } from 'vitest'
import { newGraphName } from './newGraphName'

describe('newGraphName', () => {
  it.each([
    ['Rome', [], 'Rome'],
    ['Rome', ['Rome'], 'Rome (2)'],
    ['Rome', ['Rome', 'Rome (2)'], 'Rome (3)'],
    ['Rome (2)', ['Rome', 'Rome (2)'], 'Rome (3)'],
    [' Rome ', ['Rome'], 'Rome (2)'],
    [undefined, ['Untitled'], 'Untitled (2)'],
  ])('%s among %j is %s', (name, taken, expected) => {
    expect(newGraphName(name, taken)).toBe(expected)
  })
})
