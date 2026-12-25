import { useGlobalStore } from '@/stores/globalStore'

interface Response {
  config?: { method?: string; url?: string }
  data?: unknown
}

/** The edits whose answer can carry `warnings`: of an event, an arc or a link. */
const EDITED = /^\/(events\/[^/?]+|arcs\/[^/?]+|causal\/link)$/

/**
 * Shows what the server says of an edit it made: that the record's stored
 * copy was damaged, and what may have been lost with it. The API client calls
 * it for what it sends, and `offline/offlineSync.ts` for an edit that waited in
 * the offline queue, which it sends with `fetch`.
 */
export function noticeEditWarnings({ config, data }: Response): void {
  if (config?.method?.toLowerCase() !== 'put' || !EDITED.test(config.url ?? '')) return
  const warnings = (data as { warnings?: unknown } | null | undefined)?.warnings
  if (!Array.isArray(warnings)) return
  for (const message of warnings) {
    if (typeof message === 'string' && message) useGlobalStore.getState().addError({ type: 'info', message })
  }
}
