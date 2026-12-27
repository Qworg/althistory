import { expect } from 'vitest'
import { type AxisTime, type CompiledCalendar, type WorldTick, dateAt, formatWorldFields, worldLabelsDistinct } from '../index'

/**
 * That an axis's labels tell its ticks apart, as a person reads them with the
 * day its caption names first: a label that is not a date belongs to the day
 * of the dated one before it, which must be the tick's own, and no two of one
 * day read the same ("+250ms" belongs to the time before it).
 */
export function expectLabelsReadBack(calendar: CompiledCalendar, from: AxisTime | number, ticks: readonly WorldTick[]): void {
  const shown = JSON.stringify(ticks.map((tick) => tick.label))
  const at = (position: AxisTime | number, precision: 'day' | 'month' | 'year') => formatWorldFields(calendar, dateAt(calendar, position), precision)
  const byDay = new Map<string, string[]>()
  let day = at(from, 'day')
  for (const { position, label } of ticks) {
    const own = at(position, 'day')
    if (label.startsWith(own) || label === at(position, 'month') || label === at(position, 'year')) day = own
    expect(day, shown).toBe(own)
    byDay.set(day, [...(byDay.get(day) ?? []), label])
  }
  for (const labels of byDay.values()) expect(worldLabelsDistinct(labels), shown).toBe(true)
  const dated = ticks.filter(({ position, label }) => label === at(position, 'day') || label === at(position, 'month') || label === at(position, 'year'))
  expect(new Set(dated.map((tick) => tick.label)).size, shown).toBe(dated.length)
}
