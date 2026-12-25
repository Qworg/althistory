import { describe, it, expect } from 'vitest'
import { describeRestore, groupVersionSessions } from './versionSessions'
import type { GraphVersion } from '@/types'

const at = (version: number, minutesAgo: number, label?: string): GraphVersion => ({
  version,
  commitHash: String(version),
  timestamp: new Date(Date.UTC(2026, 10, 4, 12, 0) - minutesAgo * 60_000).toISOString(),
  message: '',
  ...(label ? { label } : {}),
  changes: {
    eventsAdded: 0, eventsModified: 0, eventsDeleted: 0,
    arcsAdded: 0, arcsModified: 0, arcsDeleted: 0,
    relationshipsAdded: 1, relationshipsModified: 0, relationshipsDeleted: 0,
  },
})

describe('groupVersionSessions', () => {
  it('runs edits saved close together into one session and splits at a pause', () => {
    const sessions = groupVersionSessions([at(5, 0), at(4, 2), at(3, 5), at(2, 60), at(1, 62)])
    expect(sessions.map((s) => s.versions.map((v) => v.version))).toEqual([[5, 4, 3], [2, 1]])
  })

  it('keeps a named version on its own so it is never folded away', () => {
    const sessions = groupVersionSessions([at(4, 0), at(3, 1, 'Before the strike'), at(2, 2), at(1, 3)])
    expect(sessions.map((s) => s.versions.map((v) => v.version))).toEqual([[4], [3], [2, 1]])
  })
})

describe('describeRestore', () => {
  const event = (id: string) => ({ type: 'event', id })
  const did = (version: number, entities: Partial<Record<'added' | 'modified' | 'deleted', Array<{ type: string; id: string }>>>) => ({
    ...at(version, 0),
    entities: { added: [], modified: [], deleted: [], ...entities },
  })

  it('counts what differs between the two versions, not what came and went between them (#171)', () => {
    const versions = [
      did(7, { deleted: [event('kept')], modified: [event('edited')] }),
      did(6, { added: [event('back')] }),
      did(5, { deleted: [event('brief'), event('back')], modified: [event('new')] }),
      did(4, { added: [event('brief'), event('new')], modified: [event('edited'), event('kept')] }),
      did(3, { added: [event('older')] }),
    ]
    expect(describeRestore(versions, 3)).toEqual([
      'Brings back 1 event',
      'Removes 1 event',
      'Undoes 2 edits to what remains',
    ])
  })

  it('adds the counts up when a version does not say which records it changed', () => {
    expect(describeRestore([at(3, 0), at(2, 1)], 1)).toEqual(['Removes 2 links'])
  })
})
