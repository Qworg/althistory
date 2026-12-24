/**
 * What differs between two copies of a graph, in words: a branch and its
 * baseline (Compare branches), or a version and the graph as it is now (View
 * a version). The analysis is `utils/divergenceAnalysis`; this says it.
 */

import {
  analyzeArcDivergence,
  analyzeRelationshipDivergence,
  comparisonCalendar,
  type ComparisonCalendars,
  type EventComparisonItem,
  type FieldChange,
} from '@/utils/divergenceAnalysis'
import type { GraphContents } from '@/types'
import { fieldOf, showField, type MergeRecord } from './mergeFields'

export type DiffStatus = EventComparisonItem['status']

/**
 * "Date: Mar 2, 1838 → Jun 1, 1840 · Actor: Peel → Wellington": what differs
 * between two copies of a record, each side as its own graph shows it.
 */
export function describeChanges(
  changes: readonly FieldChange[],
  baseline: object | undefined,
  branch: object | undefined,
  names: ReadonlyMap<string, string>,
  calendars: ComparisonCalendars
): string {
  return changes
    .map(({ field: id }) => {
      if (id === 'description') return 'Reworded'
      const field = fieldOf(id)
      const show = (record: object | undefined, side: 'baseline' | 'counterfactual') =>
        showField((record ?? {}) as MergeRecord, field, names, comparisonCalendar(side, calendars))
      const label = field.label.charAt(0).toUpperCase() + field.label.slice(1)
      return `${label}: ${show(baseline, 'baseline')} → ${show(branch, 'counterfactual')}`
    })
    .join(' · ')
}

/** What the ids in the records are called; the second side's names win, as it is the one described. */
export function namesOf(...sides: ReadonlyArray<Pick<GraphContents, 'events' | 'arcs'>>): Map<string, string> {
  const known = new Map<string, string>()
  for (const { events, arcs } of sides) {
    for (const event of events) known.set(event.id, event.description)
    for (const arc of arcs) known.set(arc.id, arc.name)
  }
  return known
}

/** An arc or a causal link that is not the same in both. */
export interface OtherDifference {
  key: string
  kind: 'Arc' | 'Causal link'
  status: Exclude<DiffStatus, 'shared'>
  label: string
  /** Which fields changed, on a `modified` one. */
  changes: string
}

const STATUS_OF = {
  added: 'divergent_added',
  removed: 'baseline_only',
  modified: 'modified',
  weight_changed: 'modified',
} as const

/** The arcs and the links that differ between the two sides. */
export function describeOtherDifferences(
  arcs: ReturnType<typeof analyzeArcDivergence>,
  links: ReturnType<typeof analyzeRelationshipDivergence>,
  names: ReadonlyMap<string, string>,
  calendars: ComparisonCalendars
): OtherDifference[] {
  const nameOf = (id: string) => names.get(id) ?? id
  return [
    ...arcs.flatMap((item): OtherDifference[] =>
      item.status === 'shared'
        ? []
        : [{
            key: `arc:${item.id}`,
            kind: 'Arc',
            status: STATUS_OF[item.status],
            label: (item.counterfactualArc ?? item.baselineArc)?.name ?? item.id,
            changes: describeChanges(item.changes ?? [], item.baselineArc, item.counterfactualArc, names, calendars),
          }]
    ),
    ...links.flatMap((item): OtherDifference[] =>
      item.status === 'shared'
        ? []
        : [{
            key: `link:${item.id}`,
            kind: 'Causal link',
            status: STATUS_OF[item.status],
            label: `${nameOf(item.causeEventId)} → ${nameOf(item.effectEventId)}`,
            changes: describeChanges(item.changes ?? [], item.baselineRel, item.counterfactualRel, names, calendars),
          }]
    ),
  ]
}
