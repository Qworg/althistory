import type { EntityCounts } from '@/types'

/** What to do next when the events brought in have no causal links: say how to add them. */
export function NoCausesHint({ imported, skipped }: { imported: Pick<EntityCounts, 'events' | 'relationships'>; skipped?: Pick<EntityCounts, 'relationships'> }) {
  if (imported.events === 0 || imported.relationships > 0 || (skipped?.relationships ?? 0) > 0) return null
  return (
    <p className="mt-3 text-sm text-ink-secondary">
      No causes came with these events. To link them, select an event and choose Add cause or Add effect.
    </p>
  )
}
