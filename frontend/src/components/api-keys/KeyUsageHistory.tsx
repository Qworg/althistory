/**
 * KeyUsageHistory -- a key's requests over the last day, hour by hour
 * (Req 20.4: "requests over time").
 *
 * One series, so one color and no legend: the heading names it. Each bar is a
 * clock hour, oldest on the left and the current hour on the right; hovering
 * or focusing one (Tab, then the arrow keys) says its hour and count, and the
 * same numbers are in a table for a screen reader. The hours are wall-clock
 * time, shown in the viewer's own time zone.
 */

import React, { useId, useRef, useState } from 'react'
import type { ApiKeyUsageBucket } from '@/types'

export interface KeyUsageHistoryProps {
  /** The requests in each hour, oldest first (`GET /api/keys/:id/usage` `history`). */
  readonly history: readonly ApiKeyUsageBucket[]
}

const HOUR_MS = 60 * 60 * 1000

const clockTime = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })

function hourLabel(start: number): string {
  return `${clockTime(start)}–${clockTime(start + HOUR_MS)}`
}

const requests = (count: number) => `${count.toLocaleString()} ${count === 1 ? 'request' : 'requests'}`

export const KeyUsageHistory: React.FC<KeyUsageHistoryProps> = ({ history }) => {
  const headingId = useId()
  const [hovered, setHovered] = useState<number | null>(null)
  // The bars are one tab stop: the arrow keys move between hours.
  const [focusable, setFocusable] = useState(() => Math.max(0, history.length - 1))
  const bars = useRef<(HTMLDivElement | null)[]>([])
  if (history.length === 0) return null

  const total = history.reduce((sum, bucket) => sum + bucket.count, 0)
  const peak = Math.max(...history.map((bucket) => bucket.count))
  const shown = hovered === null ? null : history[hovered]
  const current = Math.min(focusable, history.length - 1)

  const moveTo = (index: number) => {
    const next = Math.max(0, Math.min(history.length - 1, index))
    setFocusable(next)
    setHovered(next)
    bars.current[next]?.focus()
  }
  const onKeyDown = (event: React.KeyboardEvent, index: number) => {
    const target = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: history.length - 1 }[event.key]
    if (target === undefined) return
    event.preventDefault()
    moveTo(target)
  }

  return (
    <figure className="mt-3" aria-labelledby={headingId}>
      <figcaption id={headingId} className="text-xs font-medium text-ink-secondary">
        Requests, last 24 hours
      </figcaption>
      {/* One line, always: what the pointer or focus is on, else the total,
          so the bars below do not move as it changes. */}
      <p className="h-4 truncate text-xs leading-4 font-mono-code text-ink-muted" data-testid="usage-readout">
        {shown ? `${hourLabel(shown.start)}: ${requests(shown.count)}` : `${requests(total)} in all`}
      </p>

      {/* Each bar names its hour and count when focused; the table below
          holds every number for a screen reader's reading of the page. */}
      <div
        role="group"
        aria-label="Requests in each hour"
        className="mt-1 flex h-12 items-end gap-0.5 border-b border-line"
        onMouseLeave={() => setHovered(null)}
      >
        {history.map((bucket, index) => (
          <div
            key={bucket.start}
            ref={(element) => {
              bars.current[index] = element
            }}
            role="img"
            aria-label={`${hourLabel(bucket.start)}: ${requests(bucket.count)}`}
            tabIndex={index === current ? 0 : -1}
            className="flex h-full flex-1 items-end rounded-sm focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-selected"
            title={`${hourLabel(bucket.start)}: ${requests(bucket.count)}`}
            onMouseEnter={() => setHovered(index)}
            onFocus={() => {
              setFocusable(index)
              setHovered(index)
            }}
            onBlur={() => setHovered(null)}
            onKeyDown={(event) => onKeyDown(event, index)}
            data-testid="usage-hour"
          >
            {bucket.count > 0 && (
              <div
                className={`w-full rounded-t-sm ${hovered === index ? 'bg-selected' : 'bg-baseline'}`}
                // At least 2px, so an hour with one request still shows.
                style={{ height: `max(2px, ${(bucket.count / peak) * 100}%)` }}
              />
            )}
          </div>
        ))}
      </div>
      <div className="mt-1 flex justify-between text-[11px] text-ink-muted" aria-hidden="true">
        <span>{clockTime(history[0]!.start)}</span>
        <span>now</span>
      </div>

      <table className="sr-only">
        <caption>Requests in each hour of the last 24</caption>
        <thead>
          <tr>
            <th scope="col">Hour</th>
            <th scope="col">Requests</th>
          </tr>
        </thead>
        <tbody>
          {history.map((bucket) => (
            <tr key={bucket.start}>
              <td>{hourLabel(bucket.start)}</td>
              <td>{bucket.count}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  )
}

export default KeyUsageHistory
