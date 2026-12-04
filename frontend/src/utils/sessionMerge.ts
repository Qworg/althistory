/**
 * Merging the saved session of two tabs (#126).
 *
 * Every tab keeps the session (filters, view, selection, viewport, each
 * graph's causal layout) in memory and writes the whole record to one
 * localStorage key. Written as it stood, the last tab to save would put back
 * its stale copy of everything another tab had changed: a tab on graph B
 * would drop the positions just dragged on graph A in another tab.
 *
 * So a write is a three-way merge: from the record as this tab last read or
 * wrote it (`base`), this tab's record (`ours`) and the stored one
 * (`theirs`). What this tab did not change is taken from storage; what it
 * changed is its own. The merge goes down into the viewport and into the
 * causal layouts graph by graph, so two tabs that arrange two graphs keep
 * both; any other value (the filters, a selection, one graph's layout) is
 * taken whole, never stitched from two tabs.
 *
 * What a tab takes into memory from another is narrower (`SHARED_SESSION_PATHS`):
 * the causal graph's arrangements. Its filters, view, selection and viewport
 * are its own, and a transient trigger such as "fit to view" must not fire in
 * every tab.
 */

type Json = unknown

/** The paths, from the session's root, whose fields are merged one by one. */
const MERGED_BY_FIELD = new Set([
  '',
  'viewportState',
  'viewportState.timeline',
  'viewportState.causalGraph',
  'viewportState.causalGraph.causalLayouts',
  'viewportState.actorPerspective',
])

/**
 * What a tab takes into memory from another tab's save: the causal graph's
 * default layout and each graph's arrangement. The rest of the session is
 * the tab's own view of things.
 */
export const SHARED_SESSION_PATHS: readonly string[] = ['viewportState.causalGraph']

/** A record as JSON writes one: an object made by `{}` or `Object.create(null)`, not a Date, Map or array. */
function isPlainObject(value: Json): value is Record<string, Json> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** The JSON the value is stored as, its keys in order: a Date as its ISO text. */
function canonicalJson(value: Json): string | undefined {
  return JSON.stringify(value, (_key, item: Json) =>
    isPlainObject(item) ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item
  )
}

/**
 * Equal as stored: the session is written as JSON, so two values are the same
 * when they write the same JSON, whatever the key order. A Date compares by
 * its time (and equals its own ISO text, as a reloaded record holds it).
 */
export function sameJson(a: Json, b: Json): boolean {
  return a === b || canonicalJson(a) === canonicalJson(b)
}

function merge(base: Json, ours: Json, theirs: Json, path: string): Json {
  if (sameJson(ours, base)) return theirs
  if (sameJson(theirs, base)) return ours
  // Both changed it. Down into a record merged field by field; otherwise this
  // tab's value, as the one being written now.
  if (MERGED_BY_FIELD.has(path) && isPlainObject(ours) && isPlainObject(theirs)) {
    const baseRecord = isPlainObject(base) ? base : {}
    const merged: Record<string, Json> = {}
    for (const key of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
      const value = merge(baseRecord[key], ours[key], theirs[key], path ? `${path}.${key}` : key)
      if (value !== undefined) merged[key] = value
    }
    return merged
  }
  return ours
}

/**
 * The record to keep, from what this tab last read or wrote (`base`), what it
 * holds now (`ours`) and what is stored now (`theirs`).
 */
export function mergeSessionRecords<T extends object>(base: T, ours: T, theirs: T): T {
  return merge(base, ours, theirs, '') as T
}

function valueAt(record: Json, path: string): Json {
  return path.split('.').reduce<Json>((value, key) => (isPlainObject(value) ? value[key] : undefined), record)
}

function withValueAt(record: Json, keys: string[], value: Json): Json {
  const [key, ...rest] = keys
  if (key === undefined) return value
  const current = isPlainObject(record) ? record : {}
  const next = withValueAt(current[key], rest, value)
  const copy = { ...current }
  if (next === undefined) delete copy[key]
  else copy[key] = next
  return copy
}

/** `target`, with the values at `paths` taken from `source`. */
export function withPathsFrom<T extends object>(target: T, source: T, paths: readonly string[]): T {
  return paths.reduce<Json>((record, path) => withValueAt(record, path.split('.'), valueAt(source, path)), target) as T
}
