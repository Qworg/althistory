import { describe, expect, it } from 'vitest'
import type { AlthistoryExport } from '@/types'
import { problemKinds, recordNames, withNames, type ImportProblem } from './importProblems'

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
    expect(kind!.said).toBe('1 event names an arc that neither the file nor the graph has, and comes in without it.')
    expect(kind!.records).toEqual(['The event “The engine runs” names arc “The Engine Age”, which is not there.'])
  })

  it('shows the message of a code it does not know, each once', () => {
    const problems = ['One thing', 'Another', 'One thing'].map((message) => ({ code: 'NEW_CODE', message, path: '$.metadata' }))
    expect(problemKinds(problems, names).map(({ said }) => said)).toEqual(['One thing', 'Another'])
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
