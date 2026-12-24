import React, { useState, useCallback, useEffect, useRef } from 'react'
import { TimeRange } from '@/types'
import type { EventSpan } from '@/services/api'
import { formatHistoricalTimestamp } from '@/utils/historicalTime'
import { DateField } from '@/components/ui/DateField'
import { useWorldCalendar } from '@/stores/worldCalendarStore'
import { dateFieldIso, dateFieldValue, nativeBound } from '@/utils/dateField'
import { compareInstants, instantOfAxisTime, toAxisTime, toInstant, yearBefore } from '@althistory/calendar'

/** The moment halfway between two, in exact milliseconds (a double's midpoint of deep moments is off by more than one). */
function midpointOf(a: Date, b: Date): Date {
  const from = toAxisTime(a)
  const to = toAxisTime(b)
  return (from !== null && to !== null ? instantOfAxisTime(from + (to - from) / 2n) : null) ?? a
}

interface TimeRangeSelectorProps {
  value: TimeRange | null
  /**
   * The graph's first and last events and how many it holds (`useEventSpan`):
   * the presets and the "available data" line are drawn from them. Without
   * it there are no presets. Not the event list, which stops at a thousand,
   * so "All events" would have stopped at the thousandth.
   */
  span?: EventSpan | null
  /** Set when the span could not be read: said, so no presets look like the whole graph. */
  spanError?: Error | null
  onChange: (range: TimeRange | null) => void
  className?: string
  disabled?: boolean
  showPresets?: boolean
}

export const TimeRangeSelector: React.FC<TimeRangeSelectorProps> = ({
  value,
  span = null,
  spanError = null,
  onChange,
  className = '',
  disabled = false,
  showPresets = true
}) => {
  // The open graph's world calendar, subscribed so the range and hints follow it.
  const worldCalendar = useWorldCalendar()
  
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate] = useState('')
  const [rangeError, setRangeError] = useState<string | null>(null)
  // The range these fields last sent: when it comes back as `value`, the
  // fields already say it, as typed, and are not written over.
  const sentRef = useRef<TimeRange | null | undefined>(undefined)
  const shownCalendarRef = useRef(worldCalendar)

  // Update local state when value changes: a UTC picker's value, or the
  // world's notation in the calendar shown.
  useEffect(() => {
    const calendarChanged = shownCalendarRef.current !== worldCalendar
    shownCalendarRef.current = worldCalendar
    if (!calendarChanged && value === sentRef.current) return
    sentRef.current = undefined
    setRangeError(null)
    if (value) {
      setStartDate(dateFieldValue(value.start, 'datetime', { calendar: worldCalendar, edge: 'start' }))
      setEndDate(dateFieldValue(value.end, 'datetime', { calendar: worldCalendar, edge: 'end' }))
    } else {
      setStartDate('')
      setEndDate('')
    }
  }, [value, worldCalendar])

  // The span of the graph's events, from its first and last.
  const eventDateRange = React.useMemo(() => {
    if (!span?.first || !span.last) return null
    // Compared exactly: past 2^53 ms a double cannot hold an odd millisecond, so
    // a min/max through getTime() could round the range inward and drop an event.
    const a = toInstant(span.first.timestamp)
    const b = toInstant(span.last.timestamp)
    return compareInstants(a, b) <= 0 ? { min: a, max: b } : { min: b, max: a }
  }, [span])
  const eventTotal = span?.total ?? 0

  // Sent when the user changes a field, never when the fields are filled
  // from `value` (which would send it straight back).
  const send = useCallback((range: TimeRange | null) => {
    sentRef.current = range
    onChange(range)
  }, [onChange])

  const commit = useCallback((startText: string, endText: string) => {
    setRangeError(null)
    if (startText && endText) {
      // The fields hold UTC wall-clock times, as every historical date is
      // (read in the browser's zone they moved by its offset on each round
      // trip through `value`), or dates in the world's notation. A value
      // that is not a real date sends no range, rather than an invalid one
      // or (in Chrome) the day it rolls over into.
      const startIso = dateFieldIso(startText, { calendar: worldCalendar, edge: 'start' })
      const endIso = dateFieldIso(endText, { calendar: worldCalendar, edge: 'end' })
      // A range sent before is taken back: the copy must not use dates no longer shown.
      if (!startIso || !endIso) {
        send(null)
        return
      }
      const start = toInstant(startIso)
      const end = toInstant(endIso)
      // Each field names its own edge (a start's first moment, an end's
      // last), so a reversed range is said, not swapped: the user may be
      // part-way through typing the end.
      if (compareInstants(start, end) > 0) {
        setRangeError('The end is before the start.')
        send(null)
        return
      }
      send({ start, end })
    } else {
      send(null)
    }
  }, [send, worldCalendar])

  const handlePresetSelect = useCallback((preset: string) => {
    if (!eventDateRange) return

    let start: Date
    let end: Date

    switch (preset) {
      case 'last_year': {
        // The last year OF THE GRAPH, up to its last event: the year before
        // today is empty for a history (#95). A year of the world's own
        // calendar when it has one (its days and years are not Gregorian).
        // Never before the first event.
        end = eventDateRange.max
        const back = yearBefore(end, worldCalendar)
        start = Number.isNaN(back.getTime()) || compareInstants(back, eventDateRange.min) < 0
          ? eventDateRange.min
          : back
        break
      }
      case 'all_events':
        start = eventDateRange.min
        end = eventDateRange.max
        break
      case 'first_half':
        start = eventDateRange.min
        {
          end = midpointOf(eventDateRange.min, eventDateRange.max)
        }
        break
      case 'second_half':
        {
          start = midpointOf(eventDateRange.min, eventDateRange.max)
        }
        end = eventDateRange.max
        break
      default:
        return
    }

    onChange({ start, end })
  }, [eventDateRange, onChange, worldCalendar])

  const handleClear = useCallback(() => {
    setStartDate('')
    setEndDate('')
    setRangeError(null)
    onChange(null)
  }, [onChange])

  // A historical range: in UTC, and in the graph's world calendar when it has one.
  const formatDateForDisplay = (date: Date) => formatHistoricalTimestamp(date, undefined, worldCalendar)

  return (
    <div className={`space-y-4 ${className}`}>
      {/* Date Inputs */}
      <div className="grid grid-cols-2 gap-4">
        <div>
          <label htmlFor="startDate" className="block text-sm font-medium text-ink-secondary mb-1">
            Start Date & Time
          </label>
          <DateField
            id="startDate"
            kind="datetime"
            edge="start"
            value={startDate}
            onChange={(text) => {
              setStartDate(text)
              commit(text, endDate)
            }}
            aria-describedby={rangeError ? 'timeRangeError' : undefined}
            className="w-full px-3 py-2 border border-line bg-card text-ink rounded-md focus:outline-none focus:ring-2 focus:ring-selected focus:border-transparent"
            disabled={disabled}
            min={eventDateRange ? nativeBound(eventDateRange.min, 'min', startDate) : undefined}
            max={eventDateRange ? nativeBound(eventDateRange.max, 'max', startDate) : undefined}
          />
        </div>
        <div>
          <label htmlFor="endDate" className="block text-sm font-medium text-ink-secondary mb-1">
            End Date & Time
          </label>
          <DateField
            id="endDate"
            kind="datetime"
            edge="end"
            value={endDate}
            onChange={(text) => {
              setEndDate(text)
              commit(startDate, text)
            }}
            aria-invalid={rangeError ? true : undefined}
            aria-describedby={rangeError ? 'timeRangeError' : undefined}
            className="w-full px-3 py-2 border border-line bg-card text-ink rounded-md focus:outline-none focus:ring-2 focus:ring-selected focus:border-transparent"
            disabled={disabled}
            min={eventDateRange ? nativeBound(eventDateRange.min, 'min', endDate) : undefined}
            max={eventDateRange ? nativeBound(eventDateRange.max, 'max', endDate) : undefined}
          />
        </div>
      </div>

      {rangeError && (
        <p id="timeRangeError" role="alert" className="text-sm text-red-600 dark:text-red-400">
          {rangeError}
        </p>
      )}

      {/* Current Selection Display */}
      {value && (
        <div className="p-3 bg-selected/10 border border-selected/40 rounded-md">
          <div className="flex justify-between items-center">
            <div className="text-sm text-ink">
              <strong>Selected Range:</strong><br />
              {formatDateForDisplay(value.start)} → {formatDateForDisplay(value.end)}
            </div>
            <button
              type="button"
              onClick={handleClear}
              className="text-ink-secondary hover:text-ink text-sm underline"
              disabled={disabled}
            >
              Clear
            </button>
          </div>
        </div>
      )}

      {/* Preset Buttons */}
      {showPresets && eventDateRange && (
        <div>
          <p id="timeRangePresets" className="block text-sm font-medium text-ink-secondary mb-2">
            Quick presets
          </p>
          <div role="group" aria-labelledby="timeRangePresets" className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => handlePresetSelect('all_events')}
              className="px-3 py-2 text-sm font-medium border border-line bg-card text-ink-secondary hover:text-ink hover:bg-subtle rounded-md transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-selected disabled:cursor-not-allowed disabled:opacity-50"
              disabled={disabled}
            >
              All Events
            </button>
            <button
              type="button"
              onClick={() => handlePresetSelect('first_half')}
              className="px-3 py-2 text-sm font-medium border border-line bg-card text-ink-secondary hover:text-ink hover:bg-subtle rounded-md transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-selected disabled:cursor-not-allowed disabled:opacity-50"
              disabled={disabled}
            >
              First Half
            </button>
            <button
              type="button"
              onClick={() => handlePresetSelect('second_half')}
              className="px-3 py-2 text-sm font-medium border border-line bg-card text-ink-secondary hover:text-ink hover:bg-subtle rounded-md transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-selected disabled:cursor-not-allowed disabled:opacity-50"
              disabled={disabled}
            >
              Second Half
            </button>
            <button
              type="button"
              onClick={() => handlePresetSelect('last_year')}
              className="px-3 py-2 text-sm font-medium border border-line bg-card text-ink-secondary hover:text-ink hover:bg-subtle rounded-md transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-selected disabled:cursor-not-allowed disabled:opacity-50"
              disabled={disabled}
              title="The year up to the graph's last event, in its own calendar"
            >
              Last Year
            </button>
          </div>
        </div>
      )}

      {spanError && !eventDateRange && (
        <p role="status" className="text-xs text-ink-muted p-2 bg-subtle rounded">
          The span of this graph&apos;s events could not be read ({spanError.message.replace(/[.\s]+$/, '')}), so there are no presets. Type the range instead.
        </p>
      )}

      {/* Data Range Info */}
      {eventDateRange && (
        <div className="text-xs text-ink-muted p-2 bg-subtle rounded">
          <strong>Available Data Range:</strong><br />
          {formatDateForDisplay(eventDateRange.min)} → {formatDateForDisplay(eventDateRange.max)}
          <br />
          <span className="text-ink-muted">({eventTotal} {eventTotal === 1 ? 'event' : 'events'} total)</span>
        </div>
      )}
    </div>
  )
}
