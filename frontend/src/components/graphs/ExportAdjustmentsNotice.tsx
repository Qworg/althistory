/**
 * What an export file holds differently from its graph.
 *
 * A graph can hold records from before the rules an import checks. The server
 * changes them in the file, or leaves them out, so that the file can be
 * imported, and keeps each original in the file (docs/export-format.md, "What
 * an export settles"). Said when the file is made, while the graph is at hand
 * to correct. A record nobody can read (a damaged file) is not in the file at
 * all, which is said first.
 */

import { memo } from 'react'
import type { ExportAdjustments, ExportAdjustmentCounts } from '@/types'
import { describeUnreadable } from './exportWords'

/** The most records listed by name; the file has them all. */
const MAX_LISTED = 50

const WORDS: ReadonlyArray<[keyof ExportAdjustmentCounts, one: string, many: string]> = [
  ['arcsLifted', 'arc moved to the top level', 'arcs moved to the top level'],
  ['arcsRelevelled', 'arc given the level its parent implies', 'arcs given the level their parents imply'],
  ['eventsUnplaced', 'event taken out of an arc its date is outside', 'events taken out of arcs their dates are outside'],
  ['scoresReset', 'link given the default weight or confidence', 'links given the default weight or confidence'],
  ['otherChanges', 'record with a value an import cannot read rewritten', 'records with a value an import cannot read rewritten'],
  ['eventsLeftOut', 'event left out', 'events left out'],
  ['arcsLeftOut', 'arc left out', 'arcs left out'],
  ['linksLeftOut', 'link left out', 'links left out'],
  ['pressuresLeftOut', 'pressure left out', 'pressures left out'],
]

/** The counts in words, a line each: "2 arcs moved to the top level". */
function describeAdjustments(counts: ExportAdjustmentCounts): string[] {
  return WORDS.flatMap(([name, one, many]) => {
    const count = counts[name] ?? 0
    return count > 0 ? [`${count.toLocaleString('en-US')} ${count === 1 ? one : many}`] : []
  })
}

/** The same of a document to read, which has no originals to keep and says itself how it differs. */
export function DocumentAdjustmentsNotice({ counts, className }: { counts: ExportAdjustmentCounts; className?: string }) {
  const unreadable = counts.unreadable ?? 0
  const differs = describeAdjustments(counts).length > 0
  if (unreadable === 0 && !differs) return null
  return (
    <p className={className}>
      {unreadable > 0 && `${describeUnreadable(unreadable)} This document does not have ${unreadable === 1 ? 'it' : 'them'}. `}
      {differs && `This document ${unreadable > 0 ? 'also ' : ''}differs from the graph. It says how, at its start.`}
    </p>
  )
}

interface ExportAdjustmentsNoticeProps {
  counts: ExportAdjustmentCounts
  /** The records themselves, when the file is at hand. */
  records?: Pick<ExportAdjustments, 'changed' | 'leftOut'>
}

export const ExportAdjustmentsNotice = memo(function ExportAdjustmentsNotice({
  counts,
  records,
}: ExportAdjustmentsNoticeProps) {
  const lines = describeAdjustments(counts)
  const unreadable = counts.unreadable ?? 0
  if (lines.length === 0 && unreadable === 0) return null
  const reasons = records ? [...records.changed, ...records.leftOut].map(({ reasons }) => reasons.join('. ')) : []

  return (
    <div className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-ink">
      <p className="font-medium">This file differs from the graph</p>
      {unreadable > 0 && (
        <p className="mt-1">
          {describeUnreadable(unreadable)} This file does not have {unreadable === 1 ? 'it' : 'them'}. Keep any older export or backup that does.
        </p>
      )}
      {lines.length > 0 && (
        <>
          <p className="mt-1 text-ink-secondary">
            Some records break rules that an import checks. So that the file can be imported, it has:
          </p>
          <ul className="mt-1 list-disc pl-5 text-ink-secondary">
            {lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <p className="mt-2 text-ink-secondary">
            {unreadable > 0 ? 'Nothing else is lost' : 'Nothing is lost'}: the file keeps every original, and the graph was not changed. Keep this file as the
            backup, or correct the records in the graph and export again.
          </p>
        </>
      )}
      {reasons.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer [@media(pointer:coarse)]:py-3 font-medium">What is wrong with each record</summary>
          <ul
            className="mt-1 max-h-48 list-disc overflow-y-auto break-words pl-5 text-xs text-ink-secondary"
            tabIndex={0}
            aria-label="What is wrong with each record"
          >
            {reasons.slice(0, MAX_LISTED).map((reason, index) => (
              <li key={index}>{reason}</li>
            ))}
            {reasons.length > MAX_LISTED && (
              <li>And {(reasons.length - MAX_LISTED).toLocaleString('en-US')} more, under metadata.adjustments in the file</li>
            )}
          </ul>
        </details>
      )}
    </div>
  )
})
