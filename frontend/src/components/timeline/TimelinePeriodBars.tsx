import { memo } from 'react'
import { useWorldCalendar } from '@/stores/worldCalendarStore'
import { LABEL_FONT_SIZE } from './eventLabelLayout'
import { barHeight, barText, type PeriodBar } from './timelineDensity'

/** A bar as the canvas draws it: its stretch of time, and its place on the scale. */
export interface DrawnBar extends PeriodBar {
  x: number
  width: number
}

/** The room (px) over the tallest bar for its count. */
const COUNT_ROOM = 16
/** About the width of a digit of the counts. */
const DIGIT_PX = 7.3

/** The count over a bar, as short as it must be to fit; null where nothing fits. */
function countLabel(count: number, width: number): string | null {
  const full = count.toLocaleString()
  if (full.length * DIGIT_PX <= width) return full
  const short = count.toLocaleString(undefined, { notation: 'compact' })
  return short.length * DIGIT_PX <= width ? short : null
}

/**
 * The stretches of the history that are counted, not drawn event by event
 * (see timelineDensity.ts): bars standing on `floor`. With `hollow`, each
 * counts only events that are not loaded, beside marks for those that are.
 *
 * A bar is a button: Enter, Space or a click zooms in on its stretch. It
 * takes no part in dragging, so a pan can start on it.
 */
export const TimelinePeriodBars = memo(function TimelinePeriodBars({
  bars,
  hollow,
  floor,
  height,
  tabStopKey,
  onOpen,
  onHoverEnter,
  onHoverLeave,
}: {
  bars: readonly DrawnBar[]
  hollow: boolean
  /** The bars' foot, and the room above it, in plot px. */
  floor: number
  height: number
  tabStopKey: string | null
  onOpen: (bar: PeriodBar, byPointer: boolean) => void
  onHoverEnter: (bar: PeriodBar, position: { x: number; y: number }) => void
  onHoverLeave: () => void
}) {
  // Its dates are named in the calendar shown, which can change with nothing else.
  useWorldCalendar()
  let most = 0
  for (const bar of bars) most = Math.max(most, bar.count)
  return (
    <g className="timeline-periods" data-testid="timeline-periods">
      {bars.map((bar) => {
        const tall = barHeight(bar.count, most, height - COUNT_ROOM)
        const top = floor - tall
        const { period, count } = barText(bar)
        const label = countLabel(bar.count, bar.width)
        const enter = () => onHoverEnter(bar, { x: bar.x + bar.width / 2, y: top })
        return (
          <g
            key={bar.key}
            className="timeline-period group"
            data-timeline-period={hollow ? 'missing' : 'all'}
            data-mark-key={bar.key}
            tabIndex={tabStopKey === bar.key ? 0 : -1}
            role="button"
            aria-label={`${period}: ${count}. Zoom in`}
            onClick={(event) => {
              // The second click of a double-click, or a Shift+drag that ended here, opens nothing.
              if (event.shiftKey || event.detail > 1) return
              onOpen(bar, event.detail > 0)
            }}
            onKeyDown={(event) => {
              if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              event.stopPropagation()
              onOpen(bar, false)
            }}
            onMouseEnter={enter}
            onMouseLeave={onHoverLeave}
            onFocus={enter}
            onBlur={onHoverLeave}
            style={{ cursor: 'zoom-in', outline: 'none' }}
          >
            {/* The whole column takes the pointer: a stretch of one event is a sliver. */}
            <rect x={bar.x} y={floor - height} width={bar.width} height={height} fill="transparent" />
            <rect
              className="timeline-period-bar"
              x={bar.x + 1}
              y={top}
              width={Math.max(1, bar.width - 2)}
              height={tall}
              rx={Math.min(2, tall / 2)}
              style={
                hollow
                  ? { fill: 'var(--surface-card)', stroke: 'var(--accent-baseline)' }
                  : { fill: 'var(--accent-baseline)', stroke: 'none' }
              }
              fillOpacity={hollow ? 1 : 0.8}
              strokeWidth={1.25}
              strokeDasharray={hollow ? '3 2' : undefined}
            />
            <rect
              className="timeline-period-focus opacity-0 group-focus-visible:opacity-100"
              x={bar.x + 1}
              y={top - 3}
              width={Math.max(1, bar.width - 2)}
              height={tall + 3}
              rx={3}
              fill="none"
              stroke="var(--accent-selected)"
              strokeWidth={2.5}
              pointerEvents="none"
            />
            {label && (
              <text
                x={bar.x + bar.width / 2}
                y={top - 4}
                textAnchor="middle"
                fontSize={LABEL_FONT_SIZE}
                className="font-mono-code"
                style={{ fill: 'var(--text-secondary)', stroke: 'var(--surface-card)' }}
                strokeWidth={3}
                strokeLinejoin="round"
                paintOrder="stroke"
                pointerEvents="none"
                aria-hidden="true"
              >
                {label}
              </text>
            )}
          </g>
        )
      })}
    </g>
  )
})
