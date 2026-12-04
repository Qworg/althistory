/**
 * Merging the saved session of two tabs (#126).
 *
 * Every tab keeps the session (filters, view, selection, viewport, each
 * graph's causal layout) in memory and writes the whole record to one
 * localStorage key. Written as it stood, the last tab to save would put back
 * its stale copy of everything another tab had changed: a tab on graph B
 * would drop the positions just dragged on graph A in another tab.
 *
 * So a write, and a change seen from another tab, is a three-way merge: from
 * the record as this tab last read or wrote it (`base`), this tab's record
 * (`ours`) and the stored one (`theirs`). What this tab did not change is
 * taken from storage; what it changed is its own. The merge goes down into
 * the viewport and into the causal layouts graph by graph, so two tabs that
 * arrange two graphs keep both; any other value (the filters, a selection,
 * one graph's layout) is taken whole, never stitched from two tabs.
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

function isPlainObject(value: Json): value is Record<string, Json> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Equal as JSON (the session is only ever JSON), whatever the key order. */
export function sameJson(a: Json, b: Json): boolean {
  if (a === b) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameJson(item, b[i]))
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)].filter((key) => a[key] !== undefined || b[key] !== undefined))
    for (const key of keys) {
      if (!sameJson(a[key], b[key])) return false
    }
    return true
  }
  return false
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
