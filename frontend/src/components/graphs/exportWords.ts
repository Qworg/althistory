/** What an export is, in words: its kind of file, what was asked for, what it holds and its size. */

import { formatHistoricalDate, formatHistoricalEnd, rangeBound } from '@althistory/calendar'
import { countNoun, joinList, quoted } from '@/components/branch/branchUi'
import type { ExportCounts, ExportFilters, ExportFormat, GraphCalendar } from '@/types'

/** The files, in the order they are offered. The JSON is the only one that can be imported again. */
export const EXPORT_FORMATS: Record<ExportFormat, { extension: string; mime: string; label: string }> = {
  json: { extension: 'json', mime: 'application/json', label: 'Backup (.json)' },
  readable: { extension: 'md', mime: 'text/markdown', label: 'Readable document (.md)' },
  html: { extension: 'html', mime: 'text/html', label: 'Page to print (.html)' },
}

/** "12 events, 3 arcs and 1 link"; what there is none of is left out. */
export function describeExportCounts({ events, arcs, relationships, pressures }: ExportCounts): string {
  const said = [
    [events, 'event'],
    [arcs, 'arc'],
    [relationships, 'link'],
    [pressures, 'pressure'],
  ] as const
  return joinList(said.filter(([count]) => count > 0).map(([count, noun]) => countNoun(count, noun))) || 'no records'
}

/** What of a graph could not be read, said the same of a file made, a document made and a file to be made. */
export const describeUnreadable = (count: number) =>
  count === 1
    ? '1 record could not be read, because its file on the server is damaged or missing.'
    : `${count.toLocaleString('en-US')} records could not be read, because their files on the server are damaged or missing.`

/**
 * "Events by Ada or Babbage, from Jan 1, 1834 to Dec 31, 1835". `calendar` is
 * the graph's; undefined when the graph is gone, and with it how to say a date.
 */
export function describeExportFilters(filters: ExportFilters, calendar: GraphCalendar | null | undefined): string {
  const either = (names: readonly string[]) =>
    names.length < 2 ? names.join() : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`
  const { actors = [], targets = [], timeRange } = filters
  let said = 'Events'
  if (actors.length > 0) said += ` by ${either(actors)}`
  if (targets.length > 0) said += ` that acted on ${either(targets)}`
  if (filters.arcIds?.length) said += ` in ${countNoun(filters.arcIds.length, 'arc')}`
  if (filters.eventIds?.length) said += ' that were picked'
  const { start, end } = timeRange ?? {}
  if (!start && !end) return said
  if (calendar === undefined) return `${said}, between dates`
  // Read as the export read them: a program sends "1834", or a date in the world's notation, as often as an instant.
  const [first, last] = [rangeBound(start, 'start', calendar), rangeBound(end, 'end', calendar)]
  const from = start && `from ${isNaN(first.getTime()) ? quoted(start) : formatHistoricalDate(first, undefined, calendar)}`
  const to = end && `${start ? 'to' : 'until'} ${isNaN(last.getTime()) ? quoted(end) : formatHistoricalEnd(last, undefined, calendar)}`
  return `${said}, ${[from, to].filter(Boolean).join(' ')}`
}

/** "812 bytes", "14 KB", "3.1 MB". */
export function describeSize(bytes: number): string {
  if (bytes < 1000) return countNoun(bytes, 'byte')
  if (bytes < 1_000_000) return `${Math.round(bytes / 1000)} KB`
  return `${(bytes / 1_000_000).toFixed(1)} MB`
}
