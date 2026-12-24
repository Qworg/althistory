import type { Event } from '@/types'
import { eventSource } from './eventInspectorUtils'

/** Says when an event was written by a template or a model, or read by rules, so it is not taken for checked history. */
export function GeneratedMarker({ event }: { event: Event }) {
  const origin = eventSource(event)?.origin
  if (!origin) return null
  return <p className="rounded-md border border-line bg-subtle px-2 py-1 text-xs text-ink-secondary">{origin}</p>
}
