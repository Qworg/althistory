import { useCallback, useId, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { apiClient } from '@/services/api'
import { describeLoadFailure } from '@/services/failureText'
import { queryKeys } from '@/hooks/useAPI'
import { useDebounce } from '@/hooks/useDebounce'
import { formatEventDate } from '@/utils/historicalTime'
import { FIELD, QUIET_BUTTON } from '@/components/branch/branchUi'
import type { Event } from '@/types'

const SHOWN = 8

/**
 * Chooses one event of a graph of any size: the one chosen, by its description
 * and date, or a search over the whole graph.
 */
export function EventChoice({
  graphId,
  value,
  onChange,
  label,
}: {
  graphId: string
  value: string | null
  onChange: (id: string | null) => void
  label: string
}) {
  const [text, setText] = useState('')
  const q = useDebounce(text.trim(), 250)
  const searchId = useId()
  // Choosing swaps the list for the event chosen, and back: the focus goes
  // along, or a keyboard would be left at the top of the page.
  const swapped = useRef(false)
  const focusAfterSwap = useCallback((element: HTMLElement | null) => {
    if (element && swapped.current) {
      swapped.current = false
      element.focus()
    }
  }, [])
  const swapTo = (id: string | null) => {
    swapped.current = true
    onChange(id)
  }

  const chosen = useQuery({
    queryKey: queryKeys.events.detail(graphId, value ?? ''),
    queryFn: () => apiClient.events.getById(value!, { graphId }),
    enabled: value !== null,
    retry: false,
  })
  const found = useQuery({
    queryKey: [...queryKeys.events.all, 'choice', graphId, q],
    queryFn: ({ signal }) => apiClient.events.getPage({ limit: SHOWN, offset: 0, ...(q ? { q } : {}) }, { graphId, signal }),
    enabled: value === null,
    placeholderData: (previous) => previous,
  })

  if (value !== null && !chosen.isError) {
    return (
      <div>
        <p className="font-semibold text-ink">{label}</p>
        <div className="mt-1 flex items-center justify-between gap-3 rounded-md border border-line bg-subtle p-2">
          {chosen.data ? <EventLine event={chosen.data} /> : <p role="status" className="text-ink-secondary">Loading the event…</p>}
          <button ref={focusAfterSwap} type="button" onClick={() => swapTo(null)} className={`${QUIET_BUTTON} shrink-0`}>
            Change<span className="sr-only"> the event</span>
          </button>
        </div>
      </div>
    )
  }

  const { events = [], total = 0 } = found.data ?? {}
  return (
    <fieldset>
      <legend className="font-semibold text-ink">{label}</legend>
      {chosen.isError && value !== null && (
        <p role="alert" className="mt-1 text-red-700 dark:text-red-300">The event chosen before is no longer there. Choose another.</p>
      )}
      <label htmlFor={searchId} className="sr-only">Search the events</label>
      <input
        ref={focusAfterSwap}
        id={searchId}
        type="search"
        value={text}
        onChange={(event) => {
          if (value !== null) onChange(null)
          setText(event.target.value)
        }}
        placeholder="Search by description or name"
        autoComplete="off"
        className={`${FIELD} mt-1 w-full`}
      />
      <p role="status" className="mt-1 text-xs text-ink-muted">
        {found.isError
          ? `The events couldn’t be loaded. ${describeLoadFailure(found.error)}`
          : !found.data
            ? 'Loading events…'
            : total === 0
              ? q ? `No event matches “${q}”.` : 'This graph has no events yet.'
              : total > events.length
                ? `The first ${events.length} of ${total.toLocaleString()}. Search to find others.`
                : ''}
      </p>
      {events.length > 0 && (
        <ul className="mt-1 max-h-64 divide-y divide-line overflow-y-auto rounded-md border border-line">
          {events.map((event) => (
            <li key={event.id}>
              <button
                type="button"
                onClick={() => swapTo(event.id)}
                className="block min-h-11 w-full p-2 text-left hover:bg-subtle focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-selected"
              >
                <EventLine event={event} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </fieldset>
  )
}

function EventLine({ event }: { event: Event }) {
  return (
    <span className="min-w-0">
      <span className="block break-words text-ink">{event.description}</span>
      <span className="block font-mono-code text-xs text-ink-muted">{formatEventDate(event)}</span>
    </span>
  )
}
