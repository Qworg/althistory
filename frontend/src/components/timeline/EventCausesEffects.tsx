import { ArrowLeftIcon, ArrowRightIcon } from '@heroicons/react/24/outline'
import type { Event } from '@/types'
import { formatEventDate } from '@/utils/historicalTime'
import { LoadFailed } from '@/components/ui/LoadFailed'
import { gated, useKeyAccess } from '@/hooks/useKeyAccess'
import type { CausalNeighbour } from './eventInspectorUtils'

export interface EventCausesEffectsProps {
  causes: CausalNeighbour[]
  effects: CausalNeighbour[]
  /** Selects an event on the timeline (the view's own select handler). */
  onSelectEvent: (event: Event) => void
  isLoading?: boolean
  /** `stacked` for a narrow panel: causes over effects, never side by side. */
  layout?: 'columns' | 'stacked'
  /**
   * Links whose other end is an event not shown (a filter hides it, or a
   * large graph's part leaves it out): counted, and said, so that "no
   * recorded causes" never stands beside a link from one.
   */
  hiddenCauses?: number
  hiddenEffects?: number
  /** Offers "Add cause" and "Add effect" beside the lists (Req 5.1). */
  onAdd?: (direction: 'cause' | 'effect') => void
  /** Bring one of those events into view; the line then offers it. */
  onShowHidden?: (direction: 'cause' | 'effect') => void
  /**
   * Its links to events outside the part of the graph that is drawn, where
   * only their number is known, not which way they run.
   */
  linksBeyond?: number
  /** Draw those too. */
  onShowBeyond?: () => void
  /** Set when the links could not be loaded: said, rather than "no recorded causes". */
  loadError?: { error: unknown; onRetry: () => void; isRetrying?: boolean } | null
}

const LINE_BUTTON =
  'rounded-sm font-medium text-ink-secondary underline underline-offset-2 hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected'

/** "2 causes are events not shown." */
function hiddenLine(count: number, direction: 'cause' | 'effect'): string {
  return count === 1 ? `1 ${direction} is an event not shown.` : `${count} ${direction}s are events not shown.`
}

function NeighbourList({
  label,
  items,
  empty,
  direction,
  onSelectEvent,
  onAdd,
  hidden = 0,
  onShowHidden,
}: {
  label: string
  items: CausalNeighbour[]
  empty: string
  direction: 'cause' | 'effect'
  onSelectEvent: (event: Event) => void
  onAdd?: (direction: 'cause' | 'effect') => void
  hidden?: number
  onShowHidden?: (direction: 'cause' | 'effect') => void
}) {
  const Icon = direction === 'cause' ? ArrowLeftIcon : ArrowRightIcon
  const linking = useKeyAccess('write:relationships')
  return (
    <div>
      <h4 className="flex items-center gap-1.5 text-base font-semibold text-ink">
        {direction === 'cause' && <Icon className="h-4 w-4 text-ink-muted" aria-hidden="true" />}
        {label}
        {direction === 'effect' && <Icon className="h-4 w-4 text-ink-muted" aria-hidden="true" />}
        <span className="font-mono-code text-xs font-normal text-ink-muted">{items.length + hidden}</span>
      </h4>
      {items.length === 0 && hidden === 0 ? (
        <p className="mt-1 text-sm text-ink-muted">{empty}</p>
      ) : items.length === 0 ? null : (
        // A container query: in a narrow panel (the causal graph's inspector)
        // the type, weight and date go under the description instead of
        // squeezing it into a sliver beside them.
        <ul className="@container mt-1 divide-y divide-line" aria-label={label}>
          {items.map(({ relationship, event }) => (
            <li key={relationship.id}>
              <button
                type="button"
                onClick={() => onSelectEvent(event)}
                className="flex w-full flex-wrap items-baseline gap-x-3 gap-y-0.5 rounded-sm py-1.5 text-left text-sm hover:bg-subtle focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected"
              >
                <span className="min-w-0 flex-1 basis-full text-ink @md:basis-0">{event.description}</span>
                <span className="shrink-0 text-xs text-ink-muted">
                  {relationship.relationship_type}{' · weight '}
                  <span className="font-mono-code" title="Causal weight, 0–1">
                    {relationship.weight.toFixed(2)}
                  </span>
                </span>
                <span className="font-mono-code shrink-0 text-xs text-ink-muted">
                  {formatEventDate(event)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {hidden > 0 && (
        <p className="mt-1 text-sm text-ink-muted">
          {hiddenLine(hidden, direction)}
          {onShowHidden && (
            <>
              {' '}
              <button type="button" onClick={() => onShowHidden(direction)} className={LINE_BUTTON}>
                {hidden === 1 ? 'Show it' : 'Show one'}
              </button>
            </>
          )}
        </p>
      )}
      {onAdd && (
        <button
          type="button"
          onClick={() => onAdd(direction)}
          {...gated(linking)}
          className="mt-1.5 rounded-md border border-line bg-card px-2.5 py-1 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
        >
          {direction === 'cause' ? 'Add cause' : 'Add effect'}
        </button>
      )}
    </div>
  )
}

/**
 * What led to the selected event and what it led to, from the graph's causal
 * links. Each entry selects that event, so a chain can be walked from the
 * inspector without leaving the timeline.
 */
export function EventCausesEffects({
  causes,
  effects,
  onSelectEvent,
  isLoading = false,
  layout = 'columns',
  hiddenCauses = 0,
  hiddenEffects = 0,
  onAdd,
  onShowHidden,
  linksBeyond = 0,
  onShowBeyond,
  loadError = null,
}: EventCausesEffectsProps) {
  if (isLoading) {
    return <p className="text-sm text-ink-muted" role="status">Loading causal links…</p>
  }
  if (loadError) {
    return (
      <LoadFailed
        what="the causal links"
        error={loadError.error}
        onRetry={loadError.onRetry}
        isRetrying={loadError.isRetrying}
      />
    )
  }
  return (
    <div className={`grid grid-cols-1 gap-x-8 gap-y-4 ${layout === 'columns' ? '@md:grid-cols-2' : ''}`}>
      <NeighbourList
        label="Causes"
        items={causes}
        empty={linksBeyond > 0 ? 'None among the events drawn.' : 'No recorded causes.'}
        direction="cause"
        onSelectEvent={onSelectEvent}
        hidden={hiddenCauses}
        onAdd={onAdd}
        onShowHidden={onShowHidden}
      />
      <NeighbourList
        label="Effects"
        items={effects}
        empty={linksBeyond > 0 ? 'None among the events drawn.' : 'No recorded effects.'}
        direction="effect"
        onSelectEvent={onSelectEvent}
        hidden={hiddenEffects}
        onAdd={onAdd}
        onShowHidden={onShowHidden}
      />
      {linksBeyond > 0 && (
        <p className="col-span-full text-sm text-ink-muted">
          {linksBeyond === 1 ? '1 of its links goes' : `${linksBeyond.toLocaleString()} of its links go`} to events not
          drawn.
          {onShowBeyond && (
            <>
              {' '}
              <button type="button" onClick={onShowBeyond} className={LINE_BUTTON}>
                Show them
              </button>
            </>
          )}
        </p>
      )}
    </div>
  )
}
