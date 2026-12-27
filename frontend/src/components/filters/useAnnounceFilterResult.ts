import { useEffect, useState } from 'react'
import { SETTLE_MS, useAnnounceSettled } from '@/components/a11y/announcer'
import { useActiveGraphId } from '@/hooks/useGraphs'
import { eventFilterKey, serverEventFilter } from '@/services/eventFilter'
import type { FilterState } from '@/types'
import { hasActiveFilters } from './filterUtils'

export interface FilterResult {
  /** How many events the view shows under the filters. */
  shown: number
  /** Of how many; null when that is not known. */
  total: number | null
  /** The answer is still being read. */
  pending?: boolean
  /** The view says it in a live line of its own (a graph drawn a part at a time). */
  saidByView?: boolean
}

const events = (n: number) => `${n.toLocaleString('en')} ${n === 1 ? 'event' : 'events'}`

export function filterResultLine(filters: FilterState, { shown, total }: FilterResult): string {
  if (!hasActiveFilters(filters)) return `No filters: showing ${total === null || shown === total ? `all ${events(shown)}` : events(shown)}`
  if (shown === 0) return 'No events match the filters'
  return total === null ? `Showing ${events(shown)} that match the filters` : `Showing ${shown.toLocaleString('en')} of ${events(total)}`
}

/** The graph whose filtered result was last on screen. */
let shownGraph: string | null = null

/**
 * Says what a change of the filters left, once it has settled: not on every
 * letter typed. And what they leave of a graph just opened: the switch is said
 * with the graph's name alone then (`announceGraph`).
 */
export function useAnnounceFilterResult(filters: FilterState, result: FilterResult): void {
  const line = result.pending ? null : result.saidByView && result.shown > 0 ? '' : filterResultLine(filters, result)
  // The dates through the server's key: a deep one is no plain Date, and JSON would drop it.
  const key = `${eventFilterKey(serverEventFilter(filters)) ?? ''}${JSON.stringify({ ...filters, dateRange: undefined })}`
  const graphId = useActiveGraphId()
  const [opened] = useState(() => shownGraph !== null && graphId !== shownGraph && hasActiveFilters(filters))
  useAnnounceSettled(key, line, undefined, opened)
  // Once that has been said, not as soon as the view is there: a graph with a
  // world calendar has its view drawn anew when the calendar is read.
  const answered = line !== null
  useEffect(() => {
    if (!graphId || !answered) return
    const timer = setTimeout(() => (shownGraph = graphId), SETTLE_MS)
    return () => clearTimeout(timer)
  }, [graphId, answered, line])
}
