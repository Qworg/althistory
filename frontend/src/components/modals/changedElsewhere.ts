/** A form's fields as text (or whatever is compared by identity). */
type Fields = Record<string, unknown>

/**
 * What an open form does when the thing it edits is changed elsewhere (#158).
 * A field the person has not touched takes the new value; one they have edited
 * keeps theirs, and is named so they know what a save replaces.
 *
 * @param form what the form holds now
 * @param base what it was filled with
 * @param next what it would be filled with now
 */
export function followChange<T extends object>(
  form: T,
  base: T,
  next: T
): { form: T; followed: Array<keyof T & string>; kept: Array<keyof T & string> } {
  const result = { ...form }
  const followed: Array<keyof T & string> = []
  const kept: Array<keyof T & string> = []
  for (const key of Object.keys(next) as Array<keyof T & string>) {
    if (Object.is(next[key], base[key])) continue
    if (Object.is(form[key], next[key])) continue
    if (Object.is(form[key], base[key])) {
      result[key] = next[key]
      followed.push(key)
    } else {
      kept.push(key)
    }
  }
  return { form: result, followed, kept }
}

/** The fields whose value differs from what the form was filled with. */
export function changedFields<T extends object>(form: T, base: T): Array<keyof T & string> {
  return (Object.keys(form) as Array<keyof T & string>).filter(
    (key) => !Object.is((form as Fields)[key], (base as Fields)[key])
  )
}

/** Of the fields whose edit was never saved, those the form still has otherwise than what it was read as now. */
export function stillLost<T extends object>(lost: string[], form: T, base: T): string[] {
  const changed: string[] = changedFields(form, base)
  return lost.every((field) => changed.includes(field)) ? lost : lost.filter((field) => changed.includes(field))
}

/** What the notice in the form says: the fields that took a new value, and those whose edit was kept, with the value now stored. */
export interface ElsewhereChange {
  deleted: boolean
  followed: string[]
  kept: Array<{ field: string; now: string }>
}

export const NO_CHANGE_ELSEWHERE: ElsewhereChange = { deleted: false, followed: [], kept: [] }

/** What was said, without a word of these fields: a graph's new calendar moved its dates, and nobody changed them. */
export function withoutFields(before: ElsewhereChange, fields: readonly string[]): ElsewhereChange {
  return {
    ...before,
    followed: before.followed.filter((field) => !fields.includes(field)),
    kept: before.kept.filter(({ field }) => !fields.includes(field)),
  }
}

/** Said in a form when the graph was given another calendar while the form was open. */
export const newCalendarNote = (typed: boolean, both = false): string =>
  typed
    ? 'This graph has a new calendar. The date you typed is kept, and is read in the new calendar: check it before you save.'
    : `This graph has a new calendar. The ${both ? 'dates are' : 'date is'} shown in it.`

/** A later change joins what was already said; a kept field shows the latest value. */
export function withChange(
  before: ElsewhereChange,
  followed: string[],
  kept: Array<{ field: string; now: string }>
): ElsewhereChange {
  const keptNow = [...before.kept.filter((k) => !kept.some((n) => n.field === k.field)), ...kept]
  return {
    deleted: before.deleted,
    followed: [...new Set([...before.followed, ...followed])],
    kept: keptNow,
  }
}
