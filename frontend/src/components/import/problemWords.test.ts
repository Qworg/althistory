import { describe, expect, it } from 'vitest'
import type { AlthistoryExport } from '@/types'
import { problemKinds, recordNames, withNames, type ImportProblem } from './problemWords'

const file = {
  data: {
    events: [
      { id: 'event_1', description: 'The engine runs' },
      { id: 'event_2', description: 'The fire' },
      { id: 'fire', description: 'A word for an id' },
    ],
    arcs: [{ id: 'arc_1', name: 'The Engine Age' }],
    causalRelationships: [
      { id: 'rel_1', cause_event_id: 'event_1', effect_event_id: 'event_2' },
      { id: 'rel_2', cause_event_id: 'event_1', effect_event_id: 'gone_9' },
      { id: 'rel_3', cause_event_id: 'gone_8', effect_event_id: 'gone_9' },
    ],
  },
} as unknown as AlthistoryExport
const names = recordNames(file)

const orphan = (index: number, end: string): ImportProblem => ({
  code: 'ORPHAN_REFERENCE',
  message: `Relationship references non-existent ${end} event: gone_9`,
  path: `$.data.causalRelationships[${index}].${end}_event_id`,
})

describe('problemKinds', () => {
  it('says links to missing events once, counting each link once, and names them (#185)', () => {
    expect(problemKinds([orphan(1, 'effect'), orphan(2, 'cause'), orphan(2, 'effect')], names)).toEqual([
      {
        said: '2 links point at events that are not in this file, so it cannot be imported. Export the graph again, without removing anything by hand.',
        records: [
          '“The engine runs” → an event that is not in the file',
          'an event that is not in the file → an event that is not in the file',
        ],
      },
    ])
    expect(problemKinds([orphan(1, 'effect')], names)[0]!.said).toMatch(/^1 link points at an event that is not in this file/)
  })

  it('does not mention what a standard export never has', () => {
    expect(problemKinds([{ code: 'MISSING_PROVENANCE', message: 'No provenance', path: '$.provenance' }], names)).toEqual([])
  })

  it('names records in a message by what they are called, not by id', () => {
    const [kind] = problemKinds(
      [{ code: 'ARC_LEFT_OUT', message: 'The event event_1 names arc arc_1, which is not there.', path: '$.data.events[0]' }],
      names
    )
    expect(kind!.said).toBe('1 event names an arc the graph does not end up with, and comes in without it.')
    expect(kind!.records).toEqual(['The event “The engine runs” names arc “The Engine Age”, which is not there.'])
  })

  it('shows the message of a code it does not know, each once', () => {
    const problems = ['One thing', 'Another', 'One thing'].map((message) => ({ code: 'NEW_CODE', message, path: '$.metadata' }))
    expect(problemKinds(problems, names).map(({ said }) => said)).toEqual(['One thing', 'Another'])
  })

  // One code covers several faults: the sentence must be true of the one there is (#185).
  const said = (code: string, path: string, message: string, settleable = false) =>
    problemKinds([{ code, message, path }], names, settleable).map((kind) => kind.said)
  const SETTLING = ', as the graph is now. Your choices under Conflicts may put that right.'

  it.each([
    ['causalRelationships[0]', 'Causal paradox: cause event (event_2) occurs after effect event (event_1)', '1 link has a cause that is later than its effect'],
    ['causalRelationships[0]', 'Causal cycle detected: the link "event_1" -> "event_2" closes a cycle among events at the same moment', '1 link closes a circle of causes that all happen at one moment'],
    // The event the file dates anew can be the cause as well as the effect.
    ['events[0].timestamp', 'Causal paradox: cause event (event_1) occurs after effect event (event_2)', '1 event is dated so that a cause comes later than its effect'],
    ['events[0].timestamp', 'Causal cycle detected: the link "event_1" -> "event_2" closes a cycle among events at the same moment', '1 event is dated so that causes at one moment go round in a circle'],
  ])('says which paradox: %s, %s', (path, message, sentence) => {
    expect(said('CAUSAL_PARADOX', `$.data.${path}`, message)).toEqual([`${sentence}.`])
    expect(said('CAUSAL_PARADOX', `$.data.${path}`, message, true)[0]).toMatch(/Your choices under Conflicts may put that right\.$/)
  })

  it.each([
    ['arcs[0].level', 'Root arc (no parent) should have level 0, got 2', '1 arc has a level that does not match its place among the arcs'],
    ['arcs[0].level', 'Arc level (2) should be parent level (0) + 1', '1 arc has a level that does not match its place among the arcs'],
    ['arcs[0]', 'Arc "The Engine Age" has no parent but is at level 2; an arc with no parent is a top-level arc (level 0). Name its parent, or set its level to 0.', '1 arc has a level that does not match its place among the arcs'],
    ['arcs[0]', 'Circular arc reference detected: arc_1 → arc_2 → arc_1', '1 arc is inside itself, directly or through other arcs'],
    ['arcs[0]', 'Arc "A" cannot be placed under "B", which is one of its own descendants. Move "B" out from under it first, or name another parent.', '1 arc is inside itself, directly or through other arcs'],
    ['arcs[0]', 'Arc "A" cannot be its own parent. Name a different parent, or set its level to 0.', '1 arc is inside itself, directly or through other arcs'],
    ['arcs[0]', 'Arc "A" names parent gone, which is not an arc in this graph. Name an existing arc, or set its level to 0.', '1 arc is inside an arc that the graph would not have'],
    // Its name says nothing of what is wrong with it.
    ['arcs[0]', 'Arc "A circular level" (1834 to 1840) must lie within its parent "B" (1835 to 1839). Change its dates, or name a parent whose span contains it.', '1 arc has dates that do not fit the arc it is in, or an arc inside it'],
    ['arcs[0]', 'Event "event_1" (1834) falls outside arc "A" (1835 to 1839)', '1 arc has dates that leave out an event the graph has in it'],
    ['events[0].timestamp', 'Event "event_1" (1834) falls outside arc "A" (1835 to 1839)', '1 event is dated outside the arc it is in'],
    ['events[0].timestamp', 'Event "event_1" is placed in arc "A", which the graph would not hold after the import (it skips it, or replaces the graph without it)', '1 event is in an arc that the graph would not have'],
  ])('says what does not fit: %s, %s', (path, message, sentence) => {
    expect(said('ARC_HIERARCHY_VIOLATION', `$.data.${path}`, message)).toEqual([`${sentence}.`])
    expect(said('ARC_HIERARCHY_VIOLATION', `$.data.${path}`, message, true)).toEqual([sentence + SETTLING])
  })

  it('tells different faults of one code apart, and counts those that are the same', () => {
    const level = (index: number) => ({ code: 'ARC_HIERARCHY_VIOLATION', message: `Root arc (no parent) should have level 0, got ${index}`, path: `$.data.arcs[${index}].level` })
    const circle = { code: 'ARC_HIERARCHY_VIOLATION', message: 'Circular arc reference detected: a → b → a', path: '$.data.arcs[7]' }
    expect(problemKinds([level(1), circle, level(2)], names).map((kind) => kind.said)).toEqual([
      '2 arcs have a level that does not match their place among the arcs.',
      '1 arc is inside itself, directly or through other arcs.',
    ])
  })

  it('tells what an export changed from what it could not read (#171)', () => {
    const at = (path: string, message: string, code = 'EXPORT_ADJUSTED') => ({ code, path: `$.metadata.adjustments${path}`, message })
    // The code tells them apart: the words of a reason may be anything.
    const lost = 'The export left out event "event_9": It is gone'
    const link = 'The export left out relationship "r": The event event_9 could not be read: its file is damaged or missing'
    expect(
      problemKinds(
        [
          at('', 'The export could not read 1 of the records of the graph this file came from, so the file does not have them. Look for them in an older export or a backup', 'EXPORT_UNREADABLE'),
          at('', 'The graph this file came from broke rules an import checks, so the export changed or left out 230 of its records. Keep the file: their originals are only in its metadata.adjustments'),
          at('.leftOut[0]', lost, 'EXPORT_UNREADABLE'),
          at('.leftOut[1]', link),
          at('', "And 130 more, listed in the file's metadata.adjustments"),
        ],
        names
      )
    ).toEqual([
      { said: 'When this file was exported, 1 record of the graph could not be read, so the file does not have it. Look for it in an older export or a backup.', records: [lost] },
      { said: 'When this file was exported, 230 records that break the rules of an import were changed or left out. The file has each original.', records: [link] },
    ])
  })

  it('says once that a list is no list', () => {
    const problems = ['events must be an array', 'Events must be an array'].map((message) => ({ code: 'INVALID_TYPE', message, path: '$.data.events' }))
    expect(problemKinds(problems, names)).toEqual([{ said: 'The file’s events are not a list, so they cannot be read.', records: [] }])
  })

  it('counts records that have the same thing wrong with them', () => {
    const all = (code: string, message: string) => [0, 1, 2].map((index) => ({ code, message, path: `$.data.events[${index}].sourceRef` }))
    const [sources] = problemKinds(all('INVALID_VALUE', 'sourceRef must be a string and was dropped'), names)
    expect(sources!.said).toBe('3 events have a source that is not text, and come in without it.')
    expect(sources!.records).toHaveLength(3)
    expect(problemKinds(all('NEW_CODE', 'Something new'), names).map((kind) => kind.said)).toEqual(['3 events: Something new'])
  })

  it('reads a file whose lists are not lists', () => {
    const odd = recordNames({ data: { events: 'none', arcs: [null, 3] } } as unknown as AlthistoryExport)
    expect(problemKinds([{ code: 'MISSING_FIELD', message: 'Event actor is required', path: '$.data.events[0].actor' }], odd)).toEqual([
      { said: '1 event has no actor.', records: ['event 1 in the file: Event actor is required'] },
    ])
  })
})

describe('withNames', () => {
  it('takes a plain word for an id only in quotes', () => {
    expect(withNames('The fire of "fire" and event_2.', names)).toBe('The fire of “A word for an id” and “The fire”.')
  })
})
