/**
 * WikidataIngestTab
 *
 * Wikidata source form for the ingestion wizard (Req 19.1). Mirrors the
 * `queryType` union the backend accepts, with the parameter each query type
 * needs.
 */

import { useEffect, useLayoutEffect, useState, type FormEvent } from 'react'
import type { WikidataIngestRequest, WikidataQueryType } from '@/types'

export interface WikidataIngestTabProps {
  onSubmit: (request: WikidataIngestRequest) => void
  isSubmitting: boolean
  /**
   * The id of the form, so the wizard's footer button can submit it. The
   * primary action lives in the dialog footer, not in the tab.
   */
  formId: string
  /** Reports whether the form can be submitted as it stands. */
  onCanSubmitChange?: (canSubmit: boolean) => void
  /** Reports whether anything was typed or pasted, which closing would lose. */
  onTypedChange?: (typed: boolean) => void
}

export function WikidataIngestTab({ onSubmit, isSubmitting, formId, onCanSubmitChange, onTypedChange }: WikidataIngestTabProps) {
  const [queryType, setQueryType] = useState<WikidataQueryType>('historical-events')
  const [personId, setPersonId] = useState('')
  const [subjectId, setSubjectId] = useState('')
  const [customQuery, setCustomQuery] = useState('')
  const [limit, setLimit] = useState(25)
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate] = useState('')

  const customInvalid = queryType === 'custom' && customQuery.trim().length === 0
  const personInvalid = queryType === 'person-timeline' && personId.trim().length === 0
  // The server takes a range or none: one end alone would be refused.
  const halfRange = Boolean(startDate.trim()) !== Boolean(endDate.trim())
  // Readiness without the request in flight: the wizard's footer disables
  // the button while it runs, and a failed request must not leave it reported
  // as unsubmittable for a render after the pending state clears.
  const ready = !customInvalid && !personInvalid && !halfRange
  const canSubmit = !isSubmitting && ready
  useEffect(() => {
    onCanSubmitChange?.(ready)
  }, [ready, onCanSubmitChange])
  const typed = [personId, subjectId, customQuery].some((field) => field.trim() !== '')
  // A layout effect, so the wizard knows before the next key: an Escape right
  // after a paste would otherwise still close it.
  useLayoutEffect(() => {
    onTypedChange?.(typed)
  }, [typed, onTypedChange])

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (!canSubmit) return

    const range =
      startDate.trim() && endDate.trim()
        ? { context: { defaultTimeRange: { start: startDate.trim(), end: endDate.trim() } } }
        : {}

    if (queryType === 'custom') {
      const trimmed = customQuery.trim()
      if (!trimmed) return
      onSubmit({ queryType, customQuery: trimmed, limit, ...range })
      return
    }

    if (queryType === 'person-timeline') {
      const trimmed = personId.trim()
      if (!trimmed) return
      onSubmit({ queryType, parameters: { person: trimmed }, limit, ...range })
      return
    }

    if (subjectId.trim()) {
      onSubmit({ queryType, parameters: { subject: subjectId.trim() }, limit, ...range })
      return
    }

    onSubmit({ queryType, limit, ...range })
  }

  return (
    <form id={formId} onSubmit={handleSubmit} className="space-y-4" noValidate>
      <div>
        <label htmlFor="ingest-wikidata-query-type" className="block text-sm font-medium text-ink">
          Query type
        </label>
        <select
          id="ingest-wikidata-query-type"
          value={queryType}
          onChange={(event) => setQueryType(event.target.value as WikidataQueryType)}
          className="mt-1 block w-full rounded-md border border-line px-3 py-2 bg-card text-ink placeholder:text-ink-muted shadow-sm focus:border-selected focus:outline-none focus:ring-1 focus:ring-selected"
        >
          <option value="historical-events">Historical events</option>
          <option value="person-timeline">Person timeline</option>
          <option value="custom">Custom SPARQL</option>
        </select>
      </div>

      {queryType === 'historical-events' && (
        <div>
          <div>
            <label htmlFor="ingest-wikidata-subject" className="block text-sm font-medium text-ink">
              Subject Wikidata ID
            </label>
            <input
              id="ingest-wikidata-subject"
              type="text"
              value={subjectId}
              onChange={(event) => setSubjectId(event.target.value)}
              placeholder="e.g. Q83224 (optional)"
              className="mt-1 block w-full rounded-md border border-line px-3 py-2 text-sm bg-card text-ink placeholder:text-ink-muted shadow-sm focus:border-selected focus:outline-none focus:ring-1 focus:ring-selected"
            />
          </div>
        </div>
      )}

      {queryType === 'person-timeline' && (
        <div>
          <label htmlFor="ingest-wikidata-person" className="block text-sm font-medium text-ink">
            Person Wikidata ID *
          </label>
          <input
            id="ingest-wikidata-person"
            type="text"
            required
            value={personId}
            onChange={(event) => setPersonId(event.target.value)}
            placeholder="e.g. Q42"
            className="mt-1 block w-full rounded-md border border-line px-3 py-2 bg-card text-ink placeholder:text-ink-muted shadow-sm focus:border-selected focus:outline-none focus:ring-1 focus:ring-selected"
          />
        </div>
      )}

      {queryType === 'custom' && (
        <div>
          <label htmlFor="ingest-wikidata-query" className="block text-sm font-medium text-ink">
            Custom SPARQL query *
          </label>
          <textarea
            id="ingest-wikidata-query"
            rows={6}
            value={customQuery}
            onChange={(event) => setCustomQuery(event.target.value)}
            className="mt-1 block w-full rounded-md border border-line px-3 py-2 font-mono-code text-sm bg-card text-ink placeholder:text-ink-muted shadow-sm focus:border-selected focus:outline-none focus:ring-1 focus:ring-selected"
          />
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor="ingest-wikidata-start" className="block text-sm font-medium text-ink">
            Time range start
          </label>
          <input
            id="ingest-wikidata-start"
            type="text"
            value={startDate}
            onChange={(event) => setStartDate(event.target.value)}
            placeholder="e.g. 1815 or 44 BCE"
            aria-describedby={halfRange ? 'ingest-wikidata-range-hint' : undefined}
            className="mt-1 block w-full rounded-md border border-line px-3 py-2 text-sm bg-card text-ink placeholder:text-ink-muted shadow-sm focus:border-selected focus:outline-none focus:ring-1 focus:ring-selected"
          />
        </div>
        <div>
          <label htmlFor="ingest-wikidata-end" className="block text-sm font-medium text-ink">
            Time range end
          </label>
          <input
            id="ingest-wikidata-end"
            type="text"
            value={endDate}
            onChange={(event) => setEndDate(event.target.value)}
            placeholder="e.g. 1871-03"
            aria-describedby={halfRange ? 'ingest-wikidata-range-hint' : undefined}
            className="mt-1 block w-full rounded-md border border-line px-3 py-2 text-sm bg-card text-ink placeholder:text-ink-muted shadow-sm focus:border-selected focus:outline-none focus:ring-1 focus:ring-selected"
          />
        </div>
      </div>
      {halfRange && (
        <p id="ingest-wikidata-range-hint" className="text-xs text-ink-secondary">
          Give both ends of the range, or neither.
        </p>
      )}

      <div>
        <label htmlFor="ingest-wikidata-limit" className="block text-sm font-medium text-ink">
          Result limit
        </label>
        <input
          id="ingest-wikidata-limit"
          type="number"
          min={1}
          value={limit}
          onChange={(event) => setLimit(Number(event.target.value))}
          className="mt-1 block w-32 rounded-md border border-line px-3 py-2 bg-card text-ink placeholder:text-ink-muted shadow-sm focus:border-selected focus:outline-none focus:ring-1 focus:ring-selected"
        />
      </div>

    </form>
  )
}

export default WikidataIngestTab
