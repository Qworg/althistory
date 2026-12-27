import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { compareInstants, msApart, toInstant } from '@althistory/calendar'
import type { CausalRelationship, CausalRelationshipData, Event } from '@/types'
import { apiClient } from '@/services/api'
import { queryKeys, useCreateCausalLink } from '@/hooks/useAPI'
import { linkName, useGraphEditHistory } from '@/hooks/useGraphEditHistory'
import { useBoundGraphId } from '@/components/modals/useBoundGraphId'
import { useDebounce } from '@/hooks/useDebounce'
import { CausalRelationshipModal } from '@/components/modals/CausalRelationshipModal'
import { ModalBase } from '@/components/modals/ModalBase'
import { formatEventDate } from '@/utils/historicalTime'

export type LinkDirection = 'cause' | 'effect'

/** The most events listed at once; the rest are reached by typing. */
const MAX_LISTED = 50

export interface AddLinkDialogProps {
  /** The event that gets a cause or an effect. */
  event: Event
  direction: LinkDirection
  /** The events held: every one of the graph's, up to `searchServer`. */
  events: readonly Event[]
  /** The graph's links, so that a pair already linked is not offered. */
  relationships: readonly CausalRelationship[]
  /** The graph holds more events than `events`: what is typed is looked for in all of it. */
  searchServer?: boolean
  onClose: () => void
}

/** Why `other` may not be the event's cause (or effect), after its name: "is later than this event…"; null when it may. */
function notLinkable(event: Event, other: Event, direction: LinkDirection, linked: ReadonlySet<string>, reached: ReadonlySet<string>): string | null {
  const noun = direction === 'cause' ? 'cause' : 'effect'
  if (other.id === event.id) return 'is this event itself'
  if (linked.has(other.id)) return `is already its ${noun}`
  const order = compareInstants(toInstant(other.timestamp), toInstant(event.timestamp))
  if (direction === 'cause' ? order > 0 : order < 0) return `is ${order > 0 ? 'later' : 'earlier'} than this event, so it cannot be its ${noun}`
  // Two events of one moment: the only pair whose links can run in a loop.
  if (order === 0 && reached.has(other.id)) return direction === 'cause' ? 'already comes of this event, so it cannot also be its cause' : 'already leads to this event, so it cannot also be its effect'
  return null
}

/** Every event the links lead to from `id`: its effects and theirs, or with `back` its causes and theirs. */
function reachedFrom(id: string, relationships: readonly CausalRelationship[], back: boolean): Set<string> {
  const next = new Map<string, string[]>()
  for (const link of relationships) {
    const [from, to] = back ? [link.effect_event_id, link.cause_event_id] : [link.cause_event_id, link.effect_event_id]
    next.set(from, [...(next.get(from) ?? []), to])
  }
  const reached = new Set<string>()
  const queue = [id]
  for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
    for (const to of next.get(at) ?? []) {
      if (reached.has(to)) continue
      reached.add(to)
      queue.push(to)
    }
  }
  return reached
}

/**
 * Links an event to another one: first the other event, found by what it says
 * and when it was, then the link itself (its type, weight and evidence) in the
 * form every link is made in. Works by keyboard throughout: the canvas's Draw
 * Link needs a pointer.
 */
export function AddLinkDialog({ event, direction, events, relationships, searchServer = false, onClose }: AddLinkDialogProps) {
  // The graph the event is in, whatever the tab opens meanwhile.
  const graphId = useBoundGraphId(true)
  const { mutateAsync: createLink } = useCreateCausalLink()
  const { recordedIn } = useGraphEditHistory()
  const [picked, setPicked] = useState<Event | null>(null)
  const [text, setText] = useState('')
  const [active, setActive] = useState(0)
  const inputId = useId()
  const listId = useId()
  const listRef = useRef<HTMLUListElement>(null)

  const wanted = text.trim()
  const settled = useDebounce(wanted, 250)
  const found = useQuery({
    queryKey: [...queryKeys.events.all, 'link-search', graphId ?? '', settled],
    queryFn: ({ signal }) => apiClient.events.getPage({ q: settled, limit: MAX_LISTED * 2, offset: 0 }, { graphId, signal }),
    enabled: searchServer && settled !== '',
  })

  const linked = useMemo(() => {
    const ids = new Set<string>()
    for (const link of relationships) {
      if (direction === 'cause' && link.effect_event_id === event.id) ids.add(link.cause_event_id)
      if (direction === 'effect' && link.cause_event_id === event.id) ids.add(link.effect_event_id)
    }
    return ids
  }, [relationships, direction, event.id])

  // What it already leads to cannot be its cause, nor what leads to it its effect.
  const reached = useMemo(() => reachedFrom(event.id, relationships, direction === 'effect'), [event.id, relationships, direction])

  // Nearest in time first: a cause is most often what came just before. What
  // matches and cannot be linked is kept apart, to say why it is not listed.
  const { candidates, ruledOut } = useMemo(() => {
    const words = wanted.toLowerCase().split(/\s+/).filter(Boolean)
    const pool = new Map(events.map((other) => [other.id, other]))
    if (searchServer && wanted) for (const other of found.data?.events ?? []) pool.set(other.id, other)
    const at = toInstant(event.timestamp)
    const matches = [...pool.values()]
      .filter((other) => {
        const says = `${formatEventDate(other)} ${other.description} ${other.actor} ${other.target}`.toLowerCase()
        return words.every((word) => says.includes(word))
      })
      .map((other) => ({ other, away: Math.abs(msApart(at, toInstant(other.timestamp))), why: notLinkable(event, other, direction, linked, reached) }))
      .sort((a, b) => a.away - b.away)
    return { candidates: matches.filter(({ why }) => why === null).map(({ other }) => other), ruledOut: matches.filter(({ why }) => why !== null) }
  }, [events, found.data, searchServer, wanted, event, direction, linked, reached])
  const listed = candidates.slice(0, MAX_LISTED)
  const activeIndex = Math.min(active, listed.length - 1)

  useEffect(() => setActive(0), [wanted])
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex])

  const onKeyDown = (key: React.KeyboardEvent) => {
    if (key.nativeEvent.isComposing) return
    if (key.key === 'ArrowDown' || key.key === 'ArrowUp') {
      key.preventDefault()
      if (listed.length === 0) return
      const step = key.key === 'ArrowDown' ? 1 : -1
      setActive((activeIndex + step + listed.length) % listed.length)
    } else if (key.key === 'Enter' && listed[activeIndex]) {
      key.preventDefault()
      setPicked(listed[activeIndex])
    }
  }

  const cause = direction === 'cause' ? picked : event
  const effect = direction === 'cause' ? event : picked
  const handleCreate = useCallback(
    async (causeId: string, effectId: string, data: CausalRelationshipData) => {
      const link = await createLink({ causeId, effectId, relationship: data, ...(graphId ? { graphId } : {}) })
      recordedIn(graphId).linkCreated(link, linkName(cause?.description, effect?.description))
    },
    [createLink, recordedIn, graphId, cause, effect]
  )

  if (picked && cause && effect) {
    return (
      <CausalRelationshipModal
        relationship={null}
        causeEventId={cause.id}
        effectEventId={effect.id}
        graphId={graphId}
        eventPool={[event, picked]}
        isOpen
        onClose={onClose}
        onCreate={handleCreate}
      />
    )
  }

  const noun = direction === 'cause' ? 'cause' : 'effect'
  const more = candidates.length - listed.length
  return (
    <ModalBase isOpen onClose={onClose} title={direction === 'cause' ? 'Add a cause' : 'Add an effect'} size="xl">
      <p className="text-sm text-ink-secondary [overflow-wrap:anywhere]">
        {direction === 'cause' ? 'What led to ' : 'What came of '}
        <span className="font-medium text-ink">{event.description}</span>{' '}
        <span className="font-mono-code text-xs">({formatEventDate(event)})</span>?
      </p>
      <label htmlFor={inputId} className="mt-4 block text-sm font-medium text-ink-secondary">
        Find the event
      </label>
      <input
        id={inputId}
        type="text"
        role="combobox"
        aria-expanded={listed.length > 0}
        aria-controls={listed.length > 0 ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={listed[activeIndex] ? `${listId}-${activeIndex}` : undefined}
        autoComplete="off"
        data-autofocus
        value={text}
        onChange={(change) => setText(change.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Words from it, a name or a date"
        className="mt-1 block w-full rounded-md border border-line bg-card px-3 py-2 text-ink shadow-sm focus:border-selected focus:outline-none focus:ring-2 focus:ring-selected"
      />
      {listed.length > 0 && (
        // What scrolls is a Tab stop of its own in Chromium: Tab goes past the
        // list. And a press leaves the field its focus.
        <ul ref={listRef} id={listId} role="listbox" tabIndex={-1} onMouseDown={(press) => press.preventDefault()} aria-label={`Events that can be its ${noun}`} className="mt-3 max-h-72 divide-y divide-line overflow-y-auto rounded-md border border-line">
          {listed.map((other, index) => (
            <li
              key={other.id}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === activeIndex}
              onClick={() => setPicked(other)}
              className={`cursor-pointer px-3 py-2 text-sm hover:bg-subtle ${index === activeIndex ? 'bg-selected/10' : ''}`}
            >
              <span className="block text-ink [overflow-wrap:anywhere]">{other.description}</span>
              <span className="font-mono-code text-xs text-ink-muted">{formatEventDate(other)}</span>
            </li>
          ))}
        </ul>
      )}
      <p role="status" className="mt-2 text-xs text-ink-muted [overflow-wrap:anywhere]">
        {found.isFetching
          ? 'Searching the whole graph…'
          : listed.length === 0
            ? wanted
              ? ruledOut[0]
                ? `“${ruledOut[0].other.description}” (${formatEventDate(ruledOut[0].other)}) ${ruledOut[0].why}.${ruledOut.length > 1 ? ` Nor can the other ${ruledOut.length - 1} that match “${wanted}”.` : ''}`
                : `No event matches “${wanted}”.`
              : direction === 'cause'
                ? 'No event at or before its date is left to link.'
                : 'No event at or after its date is left to link.'
            : more > 0
              ? `The ${listed.length} nearest in time. Type to find the other ${more.toLocaleString()}.`
              : `${direction === 'cause' ? 'A cause cannot come after its effect' : 'An effect cannot come before its cause'}, so only events in that order are listed.`}
      </p>
    </ModalBase>
  )
}
