import type { GraphVersionWithEntities } from '@/services/api'
import type { GraphVersion } from '@/types'
import { describeVersionChanges } from './versionSummary'

/** Edits closer together than this belong to one working session. */
export const SESSION_GAP_MS = 10 * 60 * 1000

export interface VersionSession {
  /** Newest first, like the list. */
  versions: GraphVersion[]
  start: Date
  end: Date
}

/**
 * Group a newest-first version list into working sessions: runs of versions
 * saved within SESSION_GAP_MS of each other. A named version always starts a
 * session of its own: the author marked it as a place to come back to, so it
 * is never folded away inside a run of autosaves.
 */
export function groupVersionSessions(versions: readonly GraphVersion[], gapMs = SESSION_GAP_MS): VersionSession[] {
  const sessions: VersionSession[] = []
  let current: VersionSession | null = null
  for (const version of versions) {
    const at = new Date(version.timestamp)
    const time = Number.isNaN(at.getTime()) ? 0 : at.getTime()
    const startsNew =
      current === null ||
      Boolean(version.label) ||
      Boolean(current.versions[current.versions.length - 1]?.label) ||
      current.start.getTime() - time > gapMs
    if (startsNew) {
      current = { versions: [version], start: at, end: at }
      sessions.push(current)
    } else if (current) {
      current.versions.push(version)
      current.start = at
    }
  }
  return sessions
}

/** How many of each kind, for `describeVersionChanges`. */
interface KindCounts {
  event: number
  arc: number
  relationship: number
}

/**
 * What comes back, goes and is undone when `target` is restored, by record: one
 * added and deleted since is in neither state, and counts nowhere. Null when a
 * version does not say which records it changed.
 */
function netEffect(after: readonly GraphVersionWithEntities[]): { back: KindCounts; gone: KindCounts; edits: number } | null {
  const records = new Map<string, { type: string; wasThere: boolean; isThere: boolean; edits: number }>()
  for (const { entities } of [...after].sort((a, b) => a.version - b.version)) {
    if (!entities) return null
    for (const [refs, wasThere, isThere, edits] of [
      [entities.deleted, true, false, 0],
      [entities.added, false, true, 0],
      [entities.modified, true, true, 1],
    ] as const) {
      for (const { type, id } of refs) {
        const known = records.get(`${type}:${id}`)
        if (known) Object.assign(known, { isThere, edits: known.edits + edits })
        else records.set(`${type}:${id}`, { type, wasThere, isThere, edits })
      }
    }
  }
  const back: KindCounts = { event: 0, arc: 0, relationship: 0 }
  const gone: KindCounts = { event: 0, arc: 0, relationship: 0 }
  let edits = 0
  for (const record of records.values()) {
    if (!(record.type in back)) continue
    const type = record.type as keyof KindCounts
    if (record.wasThere && !record.isThere) back[type]++
    else if (!record.wasThere && record.isThere) gone[type]++
    else if (record.wasThere) edits += record.edits
  }
  return { back, gone, edits }
}

/**
 * What restoring `target` would do, from the versions saved after it: what
 * comes back (what they deleted) and what goes (what they added).
 * "Brings back 2 events · Removes 3 links".
 */
export function describeRestore(versions: readonly GraphVersionWithEntities[], target: number): string[] {
  const after = versions.filter((v) => v.version > target)
  if (after.length === 0) return []
  const sum = (key: keyof GraphVersion['changes']) => after.reduce((n, v) => n + (Number(v.changes?.[key]) || 0), 0)
  const { back, gone, edits } = netEffect(after) ?? {
    back: { event: sum('eventsDeleted'), arc: sum('arcsDeleted'), relationship: sum('relationshipsDeleted') },
    gone: { event: sum('eventsAdded'), arc: sum('arcsAdded'), relationship: sum('relationshipsAdded') },
    edits: sum('eventsModified') + sum('arcsModified') + sum('relationshipsModified'),
  }
  const list = (counts: KindCounts) =>
    describeVersionChanges({
      eventsAdded: counts.event,
      arcsAdded: counts.arc,
      relationshipsAdded: counts.relationship,
      eventsModified: 0,
      arcsModified: 0,
      relationshipsModified: 0,
      eventsDeleted: 0,
      arcsDeleted: 0,
      relationshipsDeleted: 0,
    }).map((part) => part.replace(/ added$/, ''))
  const restores = list(back)
  const removes = list(gone)
  return [
    ...(restores.length ? [`Brings back ${restores.join(', ')}`] : []),
    ...(removes.length ? [`Removes ${removes.join(', ')}`] : []),
    ...(edits ? [`Undoes ${edits} ${edits === 1 ? 'edit' : 'edits'} to what remains`] : []),
  ]
}
