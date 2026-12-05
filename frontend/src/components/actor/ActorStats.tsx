import { useId } from 'react'
import { formatHistoricalDate } from '@/utils/historicalTime'
import { useWorldCalendar } from '@/stores/worldCalendarStore'
import { calendarSpan, elapsedYears, meanUnitMs, msApart, primaryCalendar, type WorldCalendarSet } from '@althistory/calendar'

export interface ActorStatsData {
  eventCount: number
  timeSpan: { start: Date; end: Date } | null
  relationshipMetrics: {
    asActor: number
    asTarget: number
    uniqueTargets: number
    uniqueActors: number
  }
  /**
   * Past a page (#106): the events loaded, of which the unique partners (and
   * the averages over them) are counted, when they are not all of the
   * actor's; `note` says which figures they are.
   */
  loaded?: { events: number; asActor: number; asTarget: number }
  note?: string
}

export interface ActorStatsProps {
  actor: string
  stats: ActorStatsData
  className?: string
}


/**
 * The span in the graph's calendar: its own years, months and days, counted
 * by the calendar (#106). As 365-day years and 30-day months, a span of
 * 800,000 Gregorian years read "800531y 11m".
 */
function formatDuration(start: Date, end: Date, calendars: WorldCalendarSet | null): string {
  const span = calendarSpan(start, end, calendars)
  if (!span) return 'N/A'
  const { years, months, days } = span
  if (years > 0) {
    if (months > 0) {
      return `${years.toLocaleString()}y ${months}m`
    }
    return `${years.toLocaleString()} year${years !== 1 ? 's' : ''}`
  } else if (months > 0) {
    if (days > 0) {
      return `${months}m ${days}d`
    }
    return `${months} month${months !== 1 ? 's' : ''}`
  } else if (days > 0) {
    return `${days} day${days !== 1 ? 's' : ''}`
  }
  return 'Same day'
}

function formatDateRange(start: Date, end: Date): string {
  // Historical dates: formatted in UTC so the viewer's time zone cannot
  // move them to a neighbouring day.
  const startStr = formatHistoricalDate(start, 'en-US')
  const endStr = formatHistoricalDate(end, 'en-US')
  return startStr === endStr ? startStr : `${startStr} - ${endStr}`
}

function formatRate(rate: number): string {
  if (rate >= 10) return rate.toFixed(0)
  if (rate >= 0.1) return rate.toFixed(1)
  return rate.toFixed(2)
}

/**
 * How often the actor appears, in the unit that gives a readable number: per
 * year over a multi-year span, otherwise per day, week or month. A sparse
 * actor used to read "0.001 Events/Day" (with a per-year figure beside it).
 * The units are the graph's calendar's (#106): its years counted as the span
 * beside it counts them, its day, week and month their own lengths, not
 * Earth's 24 hours and 365.25 days.
 */
function activityRate(stats: ActorStatsData, calendars: WorldCalendarSet | null): { value: string; unit: string } | null {
  if (!stats.timeSpan || stats.eventCount === 0) return null

  const calendar = primaryCalendar(calendars)
  const dayMs = meanUnitMs(calendar, 'day')
  const diffDays = Math.max(1, Math.floor(msApart(stats.timeSpan.start, stats.timeSpan.end) / dayMs))
  const daily = stats.eventCount / diffDays
  const years = elapsedYears(stats.timeSpan.start, stats.timeSpan.end, calendars) ?? 0

  // Past a year and a day: a span of one year reads better per month.
  if (years > 1 && diffDays * dayMs > meanUnitMs(calendar, 'year') + dayMs) {
    const yearly = stats.eventCount / years
    // Under one a year, "0.2 events per year" makes the reader do the sum:
    // say "1 event every 4 years" instead.
    if (yearly < 1) return { value: '1', unit: `event every ${Math.round(1 / yearly)} years` }
    return { value: formatRate(yearly), unit: 'events per year' }
  }
  const weekly = daily * (meanUnitMs(calendar, 'week') / dayMs)
  if (daily >= 1) return { value: formatRate(daily), unit: 'events per day' }
  if (weekly >= 1) return { value: formatRate(weekly), unit: 'events per week' }
  return { value: formatRate(daily * (meanUnitMs(calendar, 'month') / dayMs)), unit: 'events per month' }
}

function average(count: number, over: number): string {
  return over > 0 ? (count / over).toFixed(1) : '0'
}

/** Role colours, matching the actor timeline's marks and legend. */
/** Role marks, matching the actor timeline: a filled dot acts, a ring is acted on. */
const ROLE_DOT = {
  actor: 'bg-role-actor',
  target: 'border-2 border-role-target',
} as const
/** The distribution bar's fills (a bar segment cannot be a ring). */
const ROLE_FILL = { actor: 'bg-role-actor', target: 'bg-role-target' } as const

/** "2 of 3" for a handful of events (a percentage of three is false precision), else a whole percent. */
function share(count: number, total: number): string {
  if (total < 20) return `${count} of ${total}`
  return `${Math.round((count / total) * 100)}%`
}

/**
 * The actor's statistics: one flat section inside the view's card -- headline
 * figures in a rule-separated row, then the two roles side by side, then the
 * split between them. It used to be seven bordered tiles with coloured icon
 * chips inside a tinted panel inside the card.
 */
export function ActorStats({ actor, stats, className = '' }: ActorStatsProps) {
  const headingId = useId()
  const calendars = useWorldCalendar()
  const rate = activityRate(stats, calendars)
  const { asActor, asTarget, uniqueTargets, uniqueActors } = stats.relationshipMetrics
  // The averages divide the events the partners were counted in.
  const partnerActor = stats.loaded?.asActor ?? asActor
  const partnerTarget = stats.loaded?.asTarget ?? asTarget
  const actorShare = stats.eventCount > 0 ? (asActor / stats.eventCount) * 100 : 0
  const targetShare = stats.eventCount > 0 ? (asTarget / stats.eventCount) * 100 : 0

  return (
    <section aria-labelledby={headingId} className={`actor-stats ${className}`}>
      <h3 id={headingId} className="font-display text-2xl font-semibold text-ink text-balance">
        Statistics for {actor}
      </h3>
      {stats.note && (
        <p className="mt-1 text-xs text-ink-muted" data-testid="actor-stats-note">
          {stats.note}
        </p>
      )}

      {/* Headline figures */}
      <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-4 border-y border-line py-4 md:grid-cols-4">
        <div data-stat="total">
          <dt className="text-xs font-medium text-ink-muted">Total Events</dt>
          <dd className="mt-1 font-mono-code text-base font-semibold text-ink">{stats.eventCount.toLocaleString()}</dd>
        </div>

        <div data-stat="span">
          <dt className="text-xs font-medium text-ink-muted">Time Span</dt>
          <dd className="mt-1 text-base font-semibold text-ink">
            {stats.timeSpan ? formatDuration(stats.timeSpan.start, stats.timeSpan.end, calendars) : 'N/A'}
          </dd>
          {stats.timeSpan && (
            <dd className="font-mono-code text-xs text-ink-muted">
              {formatDateRange(stats.timeSpan.start, stats.timeSpan.end)}
            </dd>
          )}
        </div>

        <div data-stat="rate">
          <dt className="text-xs font-medium text-ink-muted">Activity</dt>
          <dd className="mt-1 text-base font-semibold text-ink">
            {rate ? (
              <>
                <span className="font-mono-code">{rate.value}</span>{' '}
                <span className="text-sm font-normal text-ink-secondary">{rate.unit}</span>
              </>
            ) : (
              <span className="text-sm font-normal text-ink-secondary">No events</span>
            )}
          </dd>
        </div>

        <div data-stat="roles">
          <dt className="text-xs font-medium text-ink-muted">Actor / Target</dt>
          <dd className="mt-1 font-mono-code text-base font-semibold text-ink">
            {asActor.toLocaleString()} / {asTarget.toLocaleString()}
          </dd>
        </div>
      </dl>

      {/* The two roles */}
      <div className="grid grid-cols-1 gap-x-8 gap-y-4 py-4 md:grid-cols-2">
        <div data-role="actor">
          <h4 className="flex items-center gap-2 text-sm font-semibold text-ink-secondary">
            <span className={`h-2.5 w-2.5 rounded-full ${ROLE_DOT.actor}`} aria-hidden="true" />
            As actor
          </h4>
          <dl className="mt-2 space-y-1 text-sm">
            <div className="flex justify-between gap-4">
              <dt className="text-ink-secondary">Events</dt>
              <dd className="font-mono-code text-ink">{asActor.toLocaleString()}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-ink-secondary">Unique targets</dt>
              <dd className="font-mono-code text-ink">{uniqueTargets}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-ink-secondary">Average per target</dt>
              <dd className="font-mono-code text-ink">{average(partnerActor, uniqueTargets)}</dd>
            </div>
          </dl>
        </div>

        <div data-role="target">
          <h4 className="flex items-center gap-2 text-sm font-semibold text-ink-secondary">
            <span className={`h-2.5 w-2.5 rounded-full ${ROLE_DOT.target}`} aria-hidden="true" />
            As target
          </h4>
          <dl className="mt-2 space-y-1 text-sm">
            <div className="flex justify-between gap-4">
              <dt className="text-ink-secondary">Events</dt>
              <dd className="font-mono-code text-ink">{asTarget.toLocaleString()}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-ink-secondary">Unique actors</dt>
              <dd className="font-mono-code text-ink">{uniqueActors}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-ink-secondary">Average per actor</dt>
              <dd className="font-mono-code text-ink">{average(partnerTarget, uniqueActors)}</dd>
            </div>
          </dl>
        </div>
      </div>

      {/* The split between the roles, in the timeline's role colours */}
      {asActor > 0 && asTarget > 0 && (
        <div className="border-t border-line pt-4" data-stat="distribution">
          <h4 className="text-sm font-semibold text-ink-secondary">Activity distribution</h4>
          <div className="mt-2 flex h-2 overflow-hidden rounded-full bg-subtle" aria-hidden="true">
            <div
              className={`${ROLE_FILL.actor} transition-all duration-300`}
              style={{ width: `${actorShare}%` }}
            />
            <div
              className={`${ROLE_FILL.target} transition-all duration-300`}
              style={{ width: `${targetShare}%` }}
            />
          </div>
          <div className="mt-2 flex justify-between text-xs text-ink-secondary">
            <span className="flex items-center gap-1">
              <span className={`h-2 w-2 rounded-full ${ROLE_DOT.actor}`} aria-hidden="true" />
              Actor ({share(asActor, stats.eventCount)})
            </span>
            <span className="flex items-center gap-1">
              <span className={`h-2 w-2 rounded-full ${ROLE_DOT.target}`} aria-hidden="true" />
              Target ({share(asTarget, stats.eventCount)})
            </span>
          </div>
        </div>
      )}
    </section>
  )
}
