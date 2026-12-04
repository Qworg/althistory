/**
 * KeyUsageHistory -- a key's requests over the last day, hour by hour
 * (Req 20.4: "requests over time").
 *
 * One series, so one color and no legend: the heading names it. Each bar is a
 * clock hour, oldest on the left and the current hour on the right; hovering
 * or focusing one says its hour and count, and the same numbers are in a table
 * for a screen reader. The hours are wall-clock time, shown in the viewer's
 * own time zone.
 */

import React, { useId, useState } from 'react'
import type { ApiKeyUsageBucket } from '@/types'

export interface KeyUsageHistoryProps {
  /** The requests in each hour, oldest first (`GET /api/keys/:id/usage` `history`). */
  readonly history: readonly ApiKeyUsageBucket[]
}

const HOUR_MS = 60 * 60 * 1000

function hourLabel(start: number): string {
  const time = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  return `${time(start)}–${time(start + HOUR_MS)}`
}

const requests = (count: number) => `${count.toLocaleString()} ${count === 1 ? 'request' : 'requests'}`

export const KeyUsageHistory: React.FC<KeyUsageHistoryProps> = ({ history }) => {
  const headingId = useId()
  const [hovered, setHovered] = useState<number | null>(null)
  if (history.length === 0) return null

  const total = history.reduce((sum, bucket) => sum + bucket.count, 0)
  const peak = Math.max(...history.map((bucket) => bucket.count))
  const shown = hovered === null ? null : history[hovered]

  return (
    <figure className="mt-3" aria-labelledby={headingId}>
      <figcaption id={headingId} className="flex items-baseline justify-between gap-3 text-xs">
        <span className="font-medium text-ink-secondary">Requests, last 24 hours</span>
        <span className="font-mono-code text-ink-muted" aria-live="polite">
          {shown ? `${hourLabel(shown.start)}: ${requests(shown.count)}` : `${requests(total)} in all`}
        </span>
      </figcaption>

      {/* The bars: presentational; the table below carries the numbers. */}
      <div className="mt-1.5 flex h-12 items-end gap-0.5 border-b border-line" aria-hidden="true" onMouseLeave={() => setHovered(null)}>
        {history.map((bucket, index) => (
          <div
            key={bucket.start}
            className="flex h-full flex-1 items-end"
            title={`${hourLabel(bucket.start)}: ${requests(bucket.count)}`}
            onMouseEnter={() => setHovered(index)}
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
        <span>24 h ago</span>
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
