import type { TimeRange } from '@/types'

/**
 * What each graph's timeline last showed, for this page's life: the timeline
 * is unmounted when another view opens, and coming back it shows the same
 * stretch of time (docs/specs, Req 13.2). `range` is null for the whole history,
 * which stays the whole history as it grows.
 */
export interface HeldTimelineView {
  range: TimeRange | null
  /** The filters it was showing (see Timeline's `filterKey`). */
  filterKey: string
  /** The view from before those filters, which clearing them brings back; null for the whole history. */
  beforeFilters: TimeRange | null
}

const held = new Map<string, HeldTimelineView>()

export function rememberTimelineView(key: string, view: HeldTimelineView): void {
  held.set(key, view)
}

export function recallTimelineView(key: string | undefined): HeldTimelineView | null {
  return key === undefined ? null : held.get(key) ?? null
}

/** For tests: start with nothing held. */
export function forgetTimelineViews(): void {
  held.clear()
}
