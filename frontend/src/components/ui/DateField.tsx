import { useId, useState, type InputHTMLAttributes } from 'react'
import type { DateBoundEdge } from '@althistory/calendar'
import type { GraphCalendar } from '@/types'
import { useWorldCalendar } from '@/stores/worldCalendarStore'
import { type DateFieldKind, isNativeDateValue, nativeStep, readDateFieldValue } from '@/utils/dateField'

type NativeProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange'>

interface DateFieldProps extends NativeProps {
  /** The field's value, as `dateFieldValue` gives it for the open graph. */
  value: string
  onChange: (value: string) => void
  /** A date alone, or a date and a time, when the graph has no world calendar. */
  kind: DateFieldKind
  /** The calendar it is read in; the open graph's when left out. */
  calendar?: GraphCalendar | null
  /** Left out when the form says itself what is wrong with the date. */
  showError?: boolean
  /** Which end of a month or a year an untimed world date stands for. */
  edge?: DateBoundEdge
}

/**
 * A historical date in a form. Without a world calendar it is the native
 * picker, read as UTC. In a world it is text in the calendar shown ("Thaw 4,
 * 312 AR", "Thaw 312 AR, 06:30"), with what it cannot read said once the
 * field is left.
 */
export function DateField({ value, onChange, kind, calendar: given, edge = 'start', showError = true, className, onBlur, ...rest }: DateFieldProps) {
  const open = useWorldCalendar()
  const calendar = given === undefined ? open : given
  const errorId = useId()
  const [touched, setTouched] = useState(false)
  const [typed, setTyped] = useState(false)

  // Without a world, the native picker holds the years 0001 to 9999. Any date
  // can be typed instead, year first as in the event form (`1843`, `1843-11`),
  // and one outside those years (44 BCE, 300000 CE) has to be: the field is
  // text while it holds one.
  const nativeValue = value === '' || isNativeDateValue(value)
  const text = !calendar && (typed || !nativeValue)
  if (!calendar && !text) {
    return (
      <>
        <input
          // Fine enough for the seconds or milliseconds the value holds: keeps them editable, and valid where a browser enforces the step.
          step={kind === 'datetime' ? nativeStep(value) : undefined}
          {...rest}
          type={kind === 'date' ? 'date' : 'datetime-local'}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onBlur={onBlur}
          className={className}
        />
        <button
          type="button"
          className="mt-1 block text-left text-xs text-ink-muted underline"
          onClick={() => setTyped(true)}
        >
          Type the date instead (1843, 44 BCE)
        </button>
      </>
    )
  }

  const read = value.trim() === '' ? null : readDateFieldValue(value, { calendar, edge })
  const error = showError && touched && read && !read.ok ? read.error : null
  const described = [rest['aria-describedby'], error ? errorId : null].filter(Boolean).join(' ') || undefined
  return (
    <>
      <input
        {...rest}
        type="text"
        autoComplete="off"
        spellCheck={false}
        value={value}
        onChange={(event) => {
          setTouched(false)
          onChange(event.target.value)
        }}
        onBlur={(event) => {
          setTouched(true)
          onBlur?.(event)
        }}
        aria-invalid={error ? true : rest['aria-invalid']}
        aria-describedby={described}
        placeholder={calendar ? undefined : '1843, 1843-11-20, 44 BCE'}
        className={className}
      />
      {error && (
        <p id={errorId} className="mt-1 text-xs text-red-700 dark:text-red-300">
          {error}
        </p>
      )}
    </>
  )
}
