import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { DateField } from './DateField'
import { dateFieldIso, dateFieldValue } from '@/utils/dateField'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'

/** A field holding what it is given and handing back what is typed, as a form does. */
function Form({ initial, onValue }: { initial: string; onValue?: (value: string) => void }) {
  const [value, setValue] = useState(initial)
  return (
    <DateField
      aria-label="Date"
      kind="date"
      value={value}
      onChange={(next) => {
        setValue(next)
        onValue?.(next)
      }}
    />
  )
}

afterEach(() => {
  useWorldCalendarStore.getState().setCalendar(null)
})

describe('a date field in a graph without a world calendar', () => {
  it('gives the date and time picker a step that holds the seconds and milliseconds of its value (#118)', () => {
    const { rerender } = render(<DateField aria-label="When" kind="datetime" value="2023-01-01T23:59:59.999" onChange={() => {}} />)
    const input = screen.getByLabelText('When') as HTMLInputElement
    expect(input.type).toBe('datetime-local')
    expect(input.getAttribute('step')).toBe('0.001')
    rerender(<DateField aria-label="When" kind="datetime" value="2023-01-01T14:30:45" onChange={() => {}} />)
    expect(input.getAttribute('step')).toBe('1')
    rerender(<DateField aria-label="When" kind="datetime" value="2023-01-01T14:30" onChange={() => {}} />)
    expect(input.hasAttribute('step')).toBe(false)
  })

  it('is the native picker for a date the picker holds', () => {
    render(<Form initial="1843-11-20" />)
    expect(screen.getByLabelText('Date')).toHaveAttribute('type', 'date')
  })

  it('takes 300000 BCE typed, as every other typed date is read', () => {
    const typed = vi.fn()
    render(<Form initial="" onValue={typed} />)
    fireEvent.click(screen.getByRole('button', { name: /type the date instead/i }))
    const input = screen.getByLabelText('Date')
    expect(input).toHaveAttribute('type', 'text')
    fireEvent.change(input, { target: { value: '300000 BCE' } })
    expect(typed).toHaveBeenLastCalledWith('300000 BCE')
    expect(dateFieldIso('300000 BCE', { calendar: null })).toBe('-299999-01-01T00:00:00.000Z')
    // And a field left on a date it cannot hold says why, if it is wrong.
    fireEvent.change(input, { target: { value: '300000 BCE, maybe' } })
    fireEvent.blur(input)
    expect(screen.getByLabelText('Date')).toHaveAttribute('aria-invalid', 'true')
  })

  it('takes a year or a month typed, as the event form does (#180)', () => {
    const typed = vi.fn()
    render(<Form initial="" onValue={typed} />)
    fireEvent.click(screen.getByRole('button', { name: /type the date instead/i }))
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '1843' } })
    fireEvent.blur(screen.getByLabelText('Date'))
    expect(screen.getByLabelText('Date')).not.toHaveAttribute('aria-invalid')
    expect(dateFieldIso('1843', { calendar: null })).toBe('1843-01-01T00:00:00.000Z')
    expect(dateFieldIso('1843-11', { calendar: null, edge: 'end' })).toBe('1843-11-30T23:59:59.999Z')
    expect(dateFieldIso('1843-02-31', { calendar: null })).toBe('')
  })

  it('shows a deep date as text, and reads the text back to the same moment', () => {
    const text = dateFieldValue('+300000-06-15T00:00:00.000Z', 'date', { calendar: null })
    expect(text).toBe('300000-06-15')
    render(<Form initial={text} />)
    expect(screen.getByLabelText('Date')).toHaveAttribute('type', 'text')
    expect(screen.getByLabelText('Date')).toHaveValue('300000-06-15')
    expect(dateFieldIso(text, { calendar: null })).toBe('+300000-06-15T00:00:00.000Z')
  })

  it('shows 44 BCE as text, which the picker could not hold', () => {
    render(<Form initial={dateFieldValue('-000043-03-15T00:00:00.000Z', 'date', { calendar: null })} />)
    expect(screen.getByLabelText('Date')).toHaveValue('44-03-15 BCE')
  })
})
