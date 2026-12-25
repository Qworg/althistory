import { countNoun, joinList } from '@/components/branch/branchUi'
import type { EntityCounts } from '@/types'

/** "19 events, 4 arcs and 26 links", leaving out what there is none of; null when there is nothing. */
export function listed({ events, arcs, relationships, pressures }: EntityCounts): string | null {
  const said = [
    [events, 'event'],
    [arcs, 'arc'],
    [relationships, 'link'],
    [pressures, 'pressure'],
  ] as const
  return joinList(said.filter(([count]) => count > 0).map(([count, noun]) => countNoun(count, noun))) || null
}
