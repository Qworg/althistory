import { gated, useKeyAccess } from '@/hooks/useKeyAccess'
import { memo, useEffect, useMemo, useRef } from 'react'
import { GeneratedMarker } from '@/components/timeline/GeneratedMarker'
import type { CausalRelationship, Event } from '@/types'
import { formatEventDate } from '@/utils/historicalTime'
import { EventCausesEffects } from '@/components/timeline/EventCausesEffects'
import { causesAndEffects, eventConfidence } from '@/components/timeline/eventInspectorUtils'
import { computeRipple, RIPPLE_DEPTH } from '@/components/timeline/timelineLinks'
import { ActorLink } from '@/components/views/ActorLink'
import { formatActorTarget, truncateLabel } from './causalGraphPresentation'

export interface CausalEventInspectorProps {
  event: Event | null
  events: readonly Event[]
  relationships: readonly CausalRelationship[]
  onSelectEvent: (event: Event) => void
  onEdit: (event: Event) => void
  /**
   * Edit or delete one of the event's links. The graph's links take no
   * keyboard focus, so the inspector lists them with these actions (Req 5.2,
   * 5.4); without the callbacks the list is not shown.
   */
  onEditLink?: (relationship: CausalRelationship) => void
  /**
   * May return a promise of whether the link was deleted: false (the delete
   * was cancelled) tells the list to stop waiting for the link to go.
   */
  onDeleteLink?: (relationship: CausalRelationship) => void | Promise<boolean>
  /** Link the event to a cause or an effect, picked from a list (Draw Link needs a pointer). */
  onAddLink?: (event: Event, direction: 'cause' | 'effect') => void
  /** Clear the selection (closes the inspector beside the graph). */
  onClose?: () => void
  isLoading?: boolean
  /** Its links to events outside the drawn part of a large graph (the part's `linksOut`). */
  linksBeyond?: number
  /** Draw those events too. */
  onShowBeyond?: () => void
}

/**
 * The selected event beside the causal graph: what it is, what caused it and
 * what it caused, in the same words and order as the timeline's inspector, so
 * the two views describe one history the same way. Picking a cause or effect
 * selects it on the graph.
 */
export const CausalEventInspector = memo(function CausalEventInspector({
  event,
  events,
  relationships,
  onSelectEvent,
  onEdit,
  onEditLink,
  onDeleteLink,
  onAddLink,
  onClose,
  isLoading = false,
  linksBeyond = 0,
  onShowBeyond,
}: CausalEventInspectorProps) {
  const editEvents = useKeyAccess('write:events')
  const editLinks = useKeyAccess('write:relationships')
  const neighbours = useMemo(
    () => (event ? causesAndEffects(event.id, relationships, events) : { causes: [], effects: [], hiddenCauseIds: [], hiddenEffectIds: [] }),
    [event, relationships, events]
  )
  const reach = useMemo(() => {
    if (!event) return 0
    const links = relationships.map((r) => ({
      id: r.id,
      causeId: r.cause_event_id,
      effectId: r.effect_event_id,
      type: r.relationship_type,
      weight: r.weight,
    }))
    return computeRipple(event.id, links).effects.size
  }, [event, relationships])
  // The event's own links, each with the event at its other end: links in,
  // then links out.
  const ownLinks = useMemo(() => {
    if (!event) return []
    const byId = new Map(events.map((e) => [e.id, e]))
    const name = (id: string) => {
      const other = byId.get(id)
      return other ? truncateLabel(other.description || formatActorTarget(other) || other.id, 60) : 'an event not shown'
    }
    return [
      ...relationships
        .filter((r) => r.effect_event_id === event.id)
        .map((r) => ({ relationship: r, direction: 'from' as const, other: name(r.cause_event_id) })),
      ...relationships
        .filter((r) => r.cause_event_id === event.id)
        .map((r) => ({ relationship: r, direction: 'to' as const, other: name(r.effect_event_id) })),
    ]
  }, [event, events, relationships])

  // A link deleted from the list takes its Delete button with it, and focus
  // fell to <body>. Once it is gone, focus moves to the link now in its place
  // (or the one before it), or to the heading when none is left.
  const listRef = useRef<HTMLUListElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const removing = useRef<{ id: string; index: number } | null>(null)
  useEffect(() => {
    const pending = removing.current
    if (!pending || ownLinks.some((link) => link.relationship.id === pending.id)) return
    removing.current = null
    const active = document.activeElement
    const focusLost = !active || active === document.body || Boolean(listRef.current?.contains(active))
    if (!focusLost) return
    const items = listRef.current?.querySelectorAll<HTMLElement>('li [data-link-action]') ?? []
    const rows = Array.from(listRef.current?.querySelectorAll<HTMLElement>('li') ?? [])
    const row = rows[Math.min(pending.index, rows.length - 1)]
    const target = row?.querySelector<HTMLElement>('[data-link-action]') ?? (items.length ? items[0] : null)
    ;(target ?? headingRef.current)?.focus({ preventScroll: true })
  }, [ownLinks])

  if (!event) {
    return (
      <aside aria-label="Selected event" className="text-sm text-ink-secondary" data-testid="causal-inspector">
        <h3 className="font-display text-xl font-semibold text-ink">Selected event</h3>
        <p className="mt-2">
          Select an event on the graph to see what caused it and what it set in motion. Its ripple stays lit; the
          rest of the graph fades back.
        </p>
      </aside>
    )
  }

  const confidence = eventConfidence(event)
  return (
    <aside aria-label="Selected event" className="space-y-4 text-sm text-ink [overflow-wrap:anywhere]" data-testid="causal-inspector">
      <div className="flex items-start justify-between gap-3">
        <h3 ref={headingRef} tabIndex={-1} className="font-display text-xl font-semibold text-ink focus:outline-none">
          Selected event
        </h3>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => onEdit(event)}
            {...gated(editEvents)}
            className="rounded-md border border-line bg-card px-2.5 py-1 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
          >
            Edit
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close the inspector (Esc)"
              title="Close (Esc)"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-ink-muted hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
            >
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          )}
        </div>
      </div>
      <GeneratedMarker event={event} />
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-3">
        <div className="col-span-2">
          <dt className="text-xs font-medium text-ink-muted">Description</dt>
          <dd>{event.description}</dd>
        </div>
        <div className="col-span-2">
          <dt className="text-xs font-medium text-ink-muted">Actor → target</dt>
          <dd>
            <ActorLink name={event.actor} /> → <ActorLink name={event.target} />
          </dd>
        </div>
        <div>
          <dt className="text-xs font-medium text-ink-muted">Date</dt>
          <dd className="font-mono-code">{formatEventDate(event)}</dd>
        </div>
        {confidence !== null && (
          <div>
            <dt className="text-xs font-medium text-ink-muted">Confidence</dt>
            <dd className="font-mono-code">{confidence.toFixed(2)}</dd>
          </div>
        )}
      </dl>
      {/* The panel is narrow, so the lists stack. */}
      <EventCausesEffects
        causes={neighbours.causes}
        effects={neighbours.effects}
        onSelectEvent={onSelectEvent}
        isLoading={isLoading}
        layout="stacked"
        hiddenCauses={neighbours.hiddenCauseIds.length}
        hiddenEffects={neighbours.hiddenEffectIds.length}
        linksBeyond={linksBeyond}
        onShowBeyond={onShowBeyond}
        onAdd={onAddLink ? (direction) => onAddLink(event, direction) : undefined}
      />
      {(onEditLink || onDeleteLink) && ownLinks.length > 0 && (
        <section aria-labelledby="causal-inspector-links">
          <h4 id="causal-inspector-links" className="text-xs font-medium text-ink-muted">
            Its links
          </h4>
          <ul ref={listRef} className="mt-1 divide-y divide-line">
            {ownLinks.map(({ relationship, direction, other }, index) => {
              const label = `the link ${direction} “${other}”`
              const crossGraph = relationship.effectGraphId || relationship.causeGraphId
              const isCross = Boolean(relationship.isCrossGraph || crossGraph)
              return (
                <li key={relationship.id} className="flex items-start justify-between gap-2 py-1.5">
                  <div className="min-w-0 break-words">
                    <p>
                      <span className="text-ink-secondary">{direction === 'from' ? 'From ' : 'To '}</span>
                      {other}
                    </p>
                    <p className="text-xs text-ink-secondary">
                      <span className="capitalize">{relationship.relationship_type}</span>
                      {' · weight '}
                      <span className="font-mono-code text-ink">{relationship.weight.toFixed(2)}</span>
                      {' · confidence '}
                      <span className="font-mono-code text-ink">{relationship.confidence.toFixed(2)}</span>
                      {isCross && (
                        <>
                          {' · '}
                          <span className="font-medium text-ink">
                            Cross-graph{crossGraph ? ` (${crossGraph.slice(0, 8)})` : ''}
                          </span>
                        </>
                      )}
                    </p>
                    {relationship.evidence && (
                      <p className="text-xs text-ink-muted" title={relationship.evidence}>
                        {truncateLabel(relationship.evidence, 120)}
                      </p>
                    )}
                  </div>
                  <span className="flex shrink-0 gap-1">
                    {onEditLink && (
                      <button
                        type="button"
                        data-link-action
                        onClick={() => onEditLink(relationship)}
                        {...gated(editLinks)}
                        aria-label={`Edit ${label}`}
                        className="rounded-md px-2 py-0.5 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
                      >
                        Edit
                      </button>
                    )}
                    {onDeleteLink && (
                      <button
                        type="button"
                        data-link-action
                        onClick={() => {
                          removing.current = { id: relationship.id, index }
                          // Cancelled (or failed and then cancelled): the link
                          // stays, and is no longer waited for. Left armed, a
                          // later change to the list moved focus on its own.
                          void Promise.resolve(onDeleteLink(relationship)).then((deleted) => {
                            if (deleted === false && removing.current?.id === relationship.id) removing.current = null
                          })
                        }}
                        {...gated(editLinks)}
                        aria-label={`Delete ${label}`}
                        className="rounded-md px-2 py-0.5 text-xs font-medium text-danger hover:bg-danger/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
                      >
                        Delete
                      </button>
                    )}
                  </span>
                </li>
              )
            })}
          </ul>
        </section>
      )}
      {reach > neighbours.effects.length && (
        <p className="text-ink-secondary" data-testid="causal-ripple-reach">
          In all, it sets <span className="font-medium text-ink">{reach} events</span> in motion within{' '}
          {RIPPLE_DEPTH} steps, lit on the graph.
        </p>
      )}
    </aside>
  )
})
