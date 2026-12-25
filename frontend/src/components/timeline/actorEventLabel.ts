import type { Event, GraphCalendar } from '@/types'
import { historicalYear } from '@/utils/historicalTime'

/** Lower case, for names and titles that differ only in how they are written. */
const fold = (text: string) => text.toLocaleLowerCase()

/** What is left of a title once the actor's name (or "The" and the name) is taken off its start; null when it starts otherwise. */
function afterName(title: string, actor: string): string | null {
  const name = actor.trim()
  if (!name) return null
  for (const start of [name, `The ${name}`]) {
    if (!fold(title).startsWith(fold(start))) continue
    const rest = title.slice(start.length)
    // "Ada" does not start "Adams falls", nor is "Babbage’s engine" about what Babbage did.
    if (rest !== '' && !/^[\s,;:.\u2013\u2014-]/.test(rest)) continue
    return rest.replace(/^[\s,;:.\u2013\u2014-]+/, '')
  }
  return null
}

/**
 * What each event is called on an actor's own timeline. Every title there
 * tends to start with the actor's name, so ninety marks read "Bank of
 * Morrow…"; the label is what comes after it. A title that is nothing but the
 * name is called by the other party and the year, and so are two events that
 * would otherwise read the same.
 */
export function actorEventLabels(
  events: ReadonlyArray<Pick<Event, 'id' | 'description' | 'actor' | 'target' | 'timestamp'>>,
  actor: string,
  calendar?: GraphCalendar | null
): Map<string, string> {
  const labels = events.map((event) => {
    const title = event.description.replace(/\s+/g, ' ').trim()
    return afterName(title, actor) ?? title
  })
  const count = new Map<string, number>()
  for (const label of labels) count.set(fold(label), (count.get(fold(label)) ?? 0) + 1)
  return new Map(
    events.map((event, i) => {
      const label = labels[i]!
      if (label && count.get(fold(label)) === 1) return [event.id, label]
      const other = event.actor === actor ? event.target : event.actor
      return [event.id, [label, other, historicalYear(event.timestamp, calendar)].filter(Boolean).join(' · ')]
    })
  )
}
