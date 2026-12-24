import { toInstant } from '@althistory/calendar'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dateFieldIso, dateFieldValue, isNativeDateValue, nativeBound, nativeStep, readDateFieldValue } from './dateField'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { VAEL, vael } from '@/test/fixtures/worldCalendars'

afterEach(() => useWorldCalendarStore.getState().setCalendar(null))

describe('a date field without a world calendar', () => {
  it('holds a UTC picker value, and reads it as UTC', () => {
    expect(dateFieldValue('1843-11-20T14:30:00Z', 'datetime', { calendar: null })).toBe('1843-11-20T14:30')
    expect(dateFieldValue('1843-11-20T14:30:00Z', 'date', { calendar: null })).toBe('1843-11-20')
    expect(dateFieldIso('1843-11-20T14:30', { calendar: null })).toBe('1843-11-20T14:30:00.000Z')
    // A date that does not exist is none.
    expect(dateFieldIso('2019-02-31', { calendar: null })).toBe('')
  })

  it('holds a year the picker cannot hold as year-first text, and reads that back to the millisecond', () => {
    expect(dateFieldValue('-000043-03-15T00:00:00Z', 'date', { calendar: null })).toBe('44-03-15 BCE')
    expect(dateFieldValue('+300000-06-15T00:00:00Z', 'date', { calendar: null })).toBe('300000-06-15')
    expect(dateFieldValue('-299999-06-15T00:00:00Z', 'date', { calendar: null })).toBe('300000-06-15 BCE')
    for (const iso of ['-000043-03-15T00:00:00.000Z', '+300000-06-15T00:00:00.000Z', '-299999-06-15T00:00:00.000Z', '+999999-01-01T00:00:00.000Z']) {
      expect(dateFieldIso(dateFieldValue(iso, 'date', { calendar: null }), { calendar: null }), iso).toBe(iso)
    }
    // As the field reads them, typed.
    expect(dateFieldIso('300000 BCE', { calendar: null })).toBe('-299999-01-01T00:00:00.000Z')
    expect(dateFieldIso('300000 BCE', { calendar: null, edge: 'end' })).toBe('-299999-12-31T23:59:59.999Z')
    expect(dateFieldIso('500000-06-15 14:30', { calendar: null })).toBe('+500000-06-15T14:30:00.000Z')
    // A free-text field part-way through a native date is still no date.
    // A year alone, typed, is read as the event form reads it.
    expect(dateFieldIso('1066', { calendar: null })).toBe('1066-01-01T00:00:00.000Z')
  })
})

describe('a native date and time field, in every time zone (#118)', () => {
  const ZONES = ['UTC', 'America/Los_Angeles', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Asia/Kathmandu']
  /** Each zone's offset on 1 January 2023, to show the pass really ran in it. */
  const OFFSETS: Record<string, number> = { UTC: 0, 'America/Los_Angeles': 480, 'Pacific/Kiritimati': -840, 'Pacific/Pago_Pago': 660, 'Asia/Kathmandu': -345 }

  it('keeps the seconds and milliseconds it is given, so an untouched field reads back as the same instant', () => {
    try {
      for (const tz of ZONES) {
        // Node reads TZ afresh: each pass is in that zone, as the calendar package's five projects are.
        vi.stubEnv('TZ', tz)
        expect(new Date(Date.UTC(2023, 0, 1)).getTimezoneOffset(), tz).toBe(OFFSETS[tz])
        for (const edge of ['start', 'end'] as const) {
          for (const iso of ['2023-01-01T14:30:45.000Z', '2023-01-01T23:59:59.999Z', '2023-01-01T14:30:45.250Z', '2023-01-01T14:30:00.007Z', '2023-01-01T14:30:00.000Z', '0001-01-01T00:00:01.000Z']) {
            const shown = dateFieldValue(iso, 'datetime', { calendar: null, edge })
            expect(isNativeDateValue(shown), `${tz} ${shown}`).toBe(true)
            expect(dateFieldIso(shown, { calendar: null, edge }), `${tz} ${edge} ${shown}`).toBe(iso)
          }
          // Beyond what the picker holds, typed year first, also to the millisecond.
          for (const iso of ['+012000-01-01T14:30:45.250Z', '-000043-03-15T14:30:05.250Z']) {
            expect(dateFieldIso(dateFieldValue(iso, 'datetime', { calendar: null, edge }), { calendar: null, edge }), `${tz} ${iso}`).toBe(iso)
          }
        }
      }
    } finally {
      vi.unstubAllEnvs()
    }
    expect(dateFieldValue('2023-01-01T23:59:59.999Z', 'datetime', { calendar: null, edge: 'end' })).toBe('2023-01-01T23:59:59.999')
    expect(dateFieldValue('2023-01-01T14:30:45.000Z', 'datetime', { calendar: null })).toBe('2023-01-01T14:30:45')
  })

  it('asks the picker for a step fine enough for the value', () => {
    expect(nativeStep('2023-01-01T14:30')).toBeUndefined()
    expect(nativeStep('2023-01-01T14:30:45')).toBe('1')
    expect(nativeStep('2023-01-01T14:30:45.250')).toBe('0.001')
    expect(nativeStep('2023-01-01')).toBeUndefined()
  })
})

describe('a date field in a world calendar', () => {
  it("holds the world's notation, and reads it back as the same instant", () => {
    const date = vael(312, 2, 4, 6, 50)
    const text = dateFieldValue(date, 'datetime', { calendar: VAEL })
    expect(text).toBe('Thaw 4, 312 AR, 06:50')
    expect(dateFieldIso(text, { calendar: VAEL })).toBe(date.toISOString())
  })

  it('reads a month or a year as the start of it, or as an end its last moment, with its precision', () => {
    expect(readDateFieldValue('Thaw 312 AR', { calendar: VAEL })).toMatchObject({ ok: true, iso: vael(312, 2, 1).toISOString(), precision: 'month', calendar: 'reckoning' })
    expect(dateFieldIso('Thaw 312 AR', { calendar: VAEL, edge: 'end' })).toBe(new Date(vael(312, 3, 1).getTime() - 1).toISOString())
    // An end on a day's last moment is shown as the day.
    expect(dateFieldValue(new Date(vael(312, 2, 5).getTime() - 1), 'datetime', { calendar: VAEL, edge: 'end' })).toBe('Thaw 4, 312 AR')
  })

  it('says why it cannot read a date', () => {
    const read = readDateFieldValue('Thaw 31, 312 AR', { calendar: VAEL })
    expect(read.ok).toBe(false)
    if (!read.ok) expect(read.error).toBe('Thaw has 30 days that year, so no day 31.')
  })

  it("follows the open graph's calendar, and the one the viewer picked", () => {
    useWorldCalendarStore.getState().setCalendar(VAEL)
    expect(dateFieldValue(vael(312, 2, 4), 'date')).toBe('Thaw 4, 312 AR')
    useWorldCalendarStore.getState().showCalendar('tide')
    expect(dateFieldValue(vael(312, 2, 4), 'date')).toMatch(/^(Ebbing|Flooding) \d+, \d+ TC$/)
  })
})

describe('a date field without a world', () => {
  it('reads a date alone as an end as its last moment, which shows as the same date', () => {
    const end = dateFieldIso('1871-03-31', { calendar: null, edge: 'end' })
    expect(end).toBe('1871-03-31T23:59:59.999Z')
    expect(dateFieldValue(end, 'date', { calendar: null, edge: 'end' })).toBe('1871-03-31')
    expect(dateFieldIso('1871-03-31', { calendar: null, edge: 'start' })).toBe('1871-03-31T00:00:00.000Z')
    // A time names that moment, as an end too.
    expect(dateFieldIso('1871-03-31T10:00', { calendar: null, edge: 'end' })).toBe('1871-03-31T10:00:00.000Z')
  })
})

describe('a native picker\'s min and max', () => {
  const at = (iso: string) => toInstant(iso)

  it('are written at the precision of the field\'s value, rounded outward to its step', () => {
    const min = at('1851-03-01T10:15:30.250Z')
    const max = at('1871-03-18T23:59:59.999Z')
    // A value to the minute: the minute's step, min down and max up.
    expect(nativeBound(min, 'min', '1860-01-01T00:00')).toBe('1851-03-01T10:15')
    expect(nativeBound(max, 'max', '1860-01-01T00:00')).toBe('1871-03-19T00:00')
    // To the second.
    expect(nativeBound(min, 'min', '1860-01-01T00:00:05')).toBe('1851-03-01T10:15:30')
    expect(nativeBound(max, 'max', '1860-01-01T00:00:05')).toBe('1871-03-19T00:00:00')
    // To the millisecond: exact.
    expect(nativeBound(min, 'min', '1860-01-01T00:00:05.5')).toBe('1851-03-01T10:15:30.250')
    expect(nativeBound(max, 'max', '1871-03-18T23:59:59.999')).toBe('1871-03-18T23:59:59.999')
    // A bound already on the step is unchanged.
    expect(nativeBound(at('1851-03-01T10:15:00Z'), 'max', '')).toBe('1851-03-01T10:15')
  })

  it('are left out for a bound the picker cannot hold', () => {
    expect(nativeBound(at('+012000-01-01T00:00:00Z'), 'max', '')).toBeUndefined()
  })
})
