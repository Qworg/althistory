/**
 * Requests that change a graph whole, or by more than one entity, and so are
 * not steps of the edit history: it has to know they happened.
 */
export const BULK_WRITE_EVENT = 'graph-bulk-write'

export interface BulkWrite {
  /** What was done, as the start of a sentence. */
  what: string
  /** The graph it changed; null when the request does not say, which means the one open. */
  graphId: string | null
}

interface Request {
  method?: string
  url?: string
  data?: unknown
  headers?: unknown
}

function bodyOf(data: unknown): Record<string, unknown> {
  try {
    const body = typeof data === 'string' ? JSON.parse(data) : data
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null)

/** What a request that succeeded changed, when it is one of these. */
export function bulkWriteOf(request: Request | undefined): BulkWrite | null {
  if (request?.method?.toLowerCase() !== 'post') return null
  const path = (request.url ?? '').split('?')[0] ?? ''
  const body = bodyOf(request.data)
  if (body.dryRun === true) return null
  const scoped = text((request.headers as Record<string, unknown> | undefined)?.['X-Graph-Id'])
  if (path === '/import') {
    // A new graph's own import changes nothing of the one open.
    return body.mode === 'create-new' ? null : { what: 'Imported into this graph', graphId: text(body.targetGraphId) }
  }
  if (/^\/ingest\/jobs\/[^/]+\/approve$/.test(path)) return { what: 'Added the reviewed events', graphId: null }
  if (path === '/inference/simulate') return { what: 'Added the simulated events', graphId: scoped }
  const graph = /^\/graphs\/([^/]+)\/(merge|rollback\/[^/]+)$/.exec(path)
  if (graph) return { what: graph[2] === 'merge' ? 'Merged a graph into this one' : 'Restored an earlier version', graphId: graph[1] ?? null }
  return null
}

/** Tells the app of it (see `useKeepGraphEditHistory`). */
export function announceBulkWrite(request: Request | undefined): void {
  const write = bulkWriteOf(request)
  if (write && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(BULK_WRITE_EVENT, { detail: write }))
}
