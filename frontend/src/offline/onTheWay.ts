import { applyMetadataPatch, type MetadataPatch } from './metadataPatch'

/**
 * The edits of events and arcs that are on their way to the server, or have
 * just been answered: laid over what was read from it, as the edits in the
 * offline queue are (`queuedEdits.ts`), so that a mark is where it was put
 * from the moment it is put there, and the next edit starts from there. One
 * that fails is taken off. One that is saved stays until the records are read
 * again (`answeredAt` says since when a read has it).
 */
export interface LaidEdit {
  /** `event:<id>` or `arc:<id>`. */
  entityKey: string
  graphId: string | null
  body?: unknown
  metadataPatch?: MetadataPatch
}

export interface EditOnTheWay extends LaidEdit {
  answeredAt?: number
}

/** Oldest first. A new list for each change: the views compare it. */
let laid: readonly EditOnTheWay[] = []
const listeners = new Set<() => void>()
/** An answered edit is not needed longer than any read takes. */
const KEEP_ANSWERED_MS = 5 * 60_000

function set(next: readonly EditOnTheWay[]): void {
  laid = next
  for (const listener of [...listeners]) listener()
}

export const editsOnTheWay = (): readonly EditOnTheWay[] => laid

export function subscribeEditsOnTheWay(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export interface Laid {
  /** Takes `edit` in its place, over every other. */
  replace: (edit: LaidEdit) => void
  /** The server took it. */
  answered: () => void
  /** It failed, or something else shows it now. */
  drop: () => void
}

export function layEdit(edit: LaidEdit): Laid {
  let mine: EditOnTheWay = { ...edit }
  const without = () => laid.filter((other) => other !== mine)
  set([...laid, mine])
  return {
    replace: (next) => {
      const rest = without()
      mine = { ...next }
      set([...rest, mine])
    },
    answered: () => {
      const now = Date.now()
      const rest = laid.filter((other) => other !== mine && !(other.answeredAt !== undefined && now - other.answeredAt > KEEP_ANSWERED_MS))
      const at = laid.indexOf(mine)
      if (at < 0) return
      mine = { ...mine, answeredAt: now }
      // In its place: a later edit stays over it.
      set([...rest.filter((other) => laid.indexOf(other) < at), mine, ...rest.filter((other) => laid.indexOf(other) > at)])
    },
    drop: () => {
      const rest = without()
      if (rest.length !== laid.length) set(rest)
    },
  }
}

/** `record` with `edits` laid over it, oldest first. */
export function withEdits<T extends { metadata?: unknown }>(record: T, edits: readonly Pick<LaidEdit, 'body' | 'metadataPatch'>[]): T {
  return edits.reduce<T>((shown, { body, metadataPatch }) => {
    const next = { ...shown, ...(typeof body === 'object' ? body : null) }
    if (metadataPatch) next.metadata = applyMetadataPatch(next.metadata, metadataPatch)
    return next
  }, record)
}

/** The last write under way to each entity: the next one waits for it. */
const last = new Map<string, Promise<unknown>>()
/** Those among them that have gone out: what they had to read first, they have read. */
const gone = new Set<Promise<unknown>>()
const turnOf = (graphId: string | null, entityKey: string) => `${graphId ?? ''}\u0000${entityKey}`

/** Whether the latest write to an entity has gone out: a page that closes now does not take it along. */
export function hasGoneOut(graphId: string | null, entityKey: string): boolean {
  const write = last.get(turnOf(graphId, entityKey))
  return write === undefined || gone.has(write)
}

/**
 * Sends a write of an event or an arc: laid over what is drawn meanwhile, and
 * never before an earlier one to the same entity has been answered, so that
 * the last one made is the last one the server gets. One that goes to the
 * offline queue instead is shown by that. `send` calls `goesOut` as the write
 * itself is made, after anything it has to read for it.
 */
export async function sendInTurn<T extends { delivery: 'sent' | 'queued' }>(edit: LaidEdit, send: (goesOut: () => void) => Promise<T>): Promise<T> {
  const key = turnOf(edit.graphId, edit.entityKey)
  const shown = layEdit(edit)
  // It may go out before there is a promise of its answer to note it by.
  const turn: { out: boolean; write?: Promise<T> } = { out: false }
  const goesOut = () => {
    turn.out = true
    if (turn.write) gone.add(turn.write)
  }
  const before = last.get(key)
  const write = before ? before.then(() => send(goesOut), () => send(goesOut)) : send(goesOut)
  turn.write = write
  if (turn.out) gone.add(write)
  last.set(key, write)
  try {
    const outcome = await write
    if (outcome.delivery === 'sent') shown.answered()
    else shown.drop()
    return outcome
  } catch (error) {
    shown.drop()
    throw error
  } finally {
    gone.delete(write)
    if (last.get(key) === write) last.delete(key)
  }
}

export function resetEditsOnTheWayForTests(): void {
  last.clear()
  set([])
}
