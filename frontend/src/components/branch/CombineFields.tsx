import { useEffect, useMemo, useRef, useState } from 'react'
import type { GraphCalendar, MergeConflict } from '@/types'
import { DateField } from '@/components/ui/DateField'
import { dateFieldValue, readDateFieldValue } from '@/utils/dateField'
import { FIELD } from './branchUi'
import {
  differingFields,
  fieldValue,
  showField,
  startingSide,
  takeDate,
  takeField,
  type MergeField,
  type MergeRecord,
} from './mergeFields'

type Pick = { side: 'target' | 'source' } | { own: string }

interface CombineFieldsProps {
  conflict: MergeConflict
  /** What the ids in the records are called. */
  names: ReadonlyMap<string, string>
  /** Each graph's world calendar; the merged record is in the baseline's. */
  calendars: { baseline?: GraphCalendar | null; counterfactual?: GraphCalendar | null }
  /** The combined record, or null while a value in it cannot be used. */
  onChange: (value: MergeRecord | null) => void
}

const RANGED = new Set(['weight', 'confidence', 'confidence_score'])

/** Why a value the user typed cannot be used, or the record with it. */
function takeOwn(
  into: MergeRecord,
  field: MergeField,
  text: string,
  calendar: GraphCalendar | null | undefined
): { record: MergeRecord } | { problem: string } {
  if (field.kind === 'date' || field.kind === 'end-date') {
    if (text.trim() === '') return { problem: 'Give a date.' }
    const read = readDateFieldValue(text, { calendar, edge: field.kind === 'end-date' ? 'end' : 'start' })
    return read.ok ? { record: takeDate(into, field, read) } : { problem: read.error }
  }
  if (field.kind === 'number') {
    const value = text.trim() === '' ? NaN : Number(text)
    if (!Number.isFinite(value)) return { problem: 'Give a number.' }
    if (RANGED.has(field.id) && (value < 0 || value > 1)) return { problem: 'Give a number from 0 to 1.' }
    if (field.id === 'level' && (!Number.isInteger(value) || value < 0)) return { problem: 'Give a whole number, 0 or more.' }
    return { record: { ...into, [field.id]: value } }
  }
  if (text.trim() === '') return { problem: `The ${field.label} can’t be blank.` }
  return { record: { ...into, [field.id]: text } }
}

/** "Combine fields": each field that differs, from either side or as the user writes it. */
export function CombineFields({ conflict, names, calendars, onChange }: CombineFieldsProps) {
  const { targetVersion, sourceVersion } = conflict
  const fields = useMemo(() => differingFields(conflict), [conflict])
  const [picks, setPicks] = useState<Record<string, Pick>>(() =>
    Object.fromEntries(fields.map((field) => [field.id, { side: startingSide(conflict, field) }]))
  )

  const { value, problems } = useMemo(() => {
    const target = targetVersion ?? {}
    const source = sourceVersion ?? {}
    let record: MergeRecord = { ...source, ...target, id: conflict.entityId }
    const found: Record<string, string> = {}
    for (const field of fields) {
      const pick = picks[field.id] ?? { side: 'target' }
      if ('side' in pick) {
        record = takeField(record, field, pick.side === 'target' ? target : source)
        continue
      }
      const taken = takeOwn(record, field, pick.own, calendars.baseline)
      if ('problem' in taken) found[field.id] = taken.problem
      else record = taken.record
    }
    return { value: record, problems: found }
  }, [picks, fields, targetVersion, sourceVersion, conflict.entityId, calendars.baseline])

  // Told of each change of the value, not of a new callback, nor of the same
  // conflict sent again: an answer clears what was found wrong with the last.
  const told = useRef<string | null>(null)
  useEffect(() => {
    const next = Object.keys(problems).length > 0 ? null : value
    const text = JSON.stringify(next)
    if (told.current === text) return
    told.current = text
    onChange(next)
  }, [value, problems, onChange])

  if (!targetVersion || !sourceVersion) return null

  const choice = (selected: boolean) =>
    `max-w-full break-words px-2 py-1 rounded-md text-xs border transition-colors text-left ${
      selected
        ? 'bg-selected/10 border-selected text-ink font-semibold'
        : 'bg-card border-line text-ink-secondary hover:bg-subtle'
    }`

  return (
    <div className="mt-3 p-3 bg-subtle rounded-md space-y-2">
      <h4 className="text-base font-semibold">Choose each field</h4>
      {fields.map((field) => {
        const pick = picks[field.id] ?? { side: 'target' as const }
        const side = 'side' in pick ? pick.side : null
        const choose = (next: Pick) => setPicks((before) => ({ ...before, [field.id]: next }))
        const problem = problems[field.id]
        const problemId = `${conflict.entityId}-${field.id}-problem`
        const isDate = field.kind === 'date' || field.kind === 'end-date'
        const shown = side === 'source' ? sourceVersion : targetVersion
        const input = {
          'aria-label': `Custom value for ${field.label}`,
          'aria-invalid': problem ? (true as const) : undefined,
          'aria-describedby': problem ? problemId : undefined,
          className: `${FIELD} w-full text-xs py-1 ${isDate ? 'sm:w-52' : 'sm:w-36'}`,
        }
        return (
          <div
            key={field.id}
            className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 text-xs py-1 border-b border-line last:border-0"
          >
            <span className="text-ink-secondary font-semibold first-letter:uppercase">{field.label}</span>
            <div className="flex min-w-0 flex-wrap items-center gap-2 sm:justify-end">
              <button
                type="button"
                aria-pressed={side === 'target'}
                onClick={() => choose({ side: 'target' })}
                className={choice(side === 'target')}
              >
                Baseline: {showField(targetVersion, field, names, calendars.baseline)}
              </button>
              <button
                type="button"
                aria-pressed={side === 'source'}
                onClick={() => choose({ side: 'source' })}
                className={choice(side === 'source')}
              >
                Branch: {showField(sourceVersion, field, names, calendars.counterfactual)}
              </button>
              {/* A value of the user's own, for a compromise that is neither
                  side; not for what names another record, or has parts. */}
              {isDate ? (
                <div className="w-full sm:w-auto">
                  <DateField
                    {...input}
                    kind="datetime"
                    showError={false}
                    calendar={calendars.baseline}
                    edge={field.kind === 'end-date' ? 'end' : 'start'}
                    value={
                      'own' in pick
                        ? pick.own
                        : dateFieldValue(fieldValue(shown, field.id) as string | null, 'datetime', {
                            calendar: calendars.baseline,
                            edge: field.kind === 'end-date' ? 'end' : 'start',
                          })
                    }
                    onChange={(own) => choose({ own })}
                  />
                </div>
              ) : field.kind === 'text' || field.kind === 'number' ? (
                <input
                  {...input}
                  type={field.kind === 'number' ? 'number' : 'text'}
                  step={field.kind === 'number' ? (field.id === 'level' ? 1 : 'any') : undefined}
                  placeholder="Your own value"
                  value={'own' in pick ? pick.own : String(fieldValue(shown, field.id) ?? '')}
                  onChange={(event) => choose({ own: event.target.value })}
                />
              ) : null}
              {problem && (
                <p id={problemId} className="w-full text-xs text-red-700 dark:text-red-300">
                  {problem}
                </p>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}
