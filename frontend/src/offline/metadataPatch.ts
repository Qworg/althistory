/**
 * An edit of some of an event's metadata keys, as it is kept in the offline
 * queue. The server replaces `metadata` whole, so the keys are put onto the
 * metadata the event has when the write is sent, not when it was made: a copy
 * taken earlier would undo what someone else (or an earlier queued write)
 * changed in the other keys.
 */
export interface MetadataPatch {
  set: Record<string, unknown>
  /** Named, because JSON drops a key whose value is `undefined`. */
  remove: string[]
}

/** The patch a caller gives (`undefined` removes a key), in the form that is stored. */
export function toMetadataPatch(changes: Record<string, unknown>): MetadataPatch {
  const keys = Object.keys(changes)
  return {
    set: Object.fromEntries(keys.filter((key) => changes[key] !== undefined).map((key) => [key, changes[key]])),
    remove: keys.filter((key) => changes[key] === undefined),
  }
}

/** `metadata` with the patch laid over it. */
export function applyMetadataPatch(metadata: unknown, patch: MetadataPatch): Record<string, unknown> {
  const held = typeof metadata === 'object' && metadata !== null ? (metadata as Record<string, unknown>) : {}
  const merged: Record<string, unknown> = { ...held, ...patch.set }
  for (const key of patch.remove) delete merged[key]
  return merged
}
