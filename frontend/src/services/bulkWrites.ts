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
  /** The panel that did it says what came of it, aloud too. */
  saidThere?: boolean
  /** It added events a few at a time, so in more than one version. */
  added?: true
}

interface Response {
  config?: Request
  data?: unknown
  status?: number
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

/** What a request changes, when it is one of these. */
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
  if (/^\/ingest\/jobs\/[^/]+\/approve$/.test(path)) {
    // With a name, they went into a new graph.
    return body.graphName === undefined ? { what: 'Added the reviewed events', graphId: scoped } : null
  }
  if (path === '/inference/simulate') return { what: 'Added the simulated events', graphId: scoped, added: true }
  const graph = /^\/graphs\/([^/]+)\/(merge|rollback\/[^/]+)$/.exec(path)
  if (graph) return { what: graph[2] === 'merge' ? 'Merged a graph into this one' : 'Restored an earlier version', graphId: graph[1] ?? null, saidThere: true }
  return null
}

/** The imports the server took on but has not finished, by job id: they change the graph when they end. */
const importing = new Map<string, BulkWrite>()

/** The bulk write a response says is done: a large import's is, once its job has completed. */
function finishedBulkWrite({ config, data, status }: Response): BulkWrite | null {
  const answer = bodyOf(data)
  const write = bulkWriteOf(config)
  if (write && (status === 202 || answer.async === true)) {
    if (text(answer.jobId)) importing.set(String(answer.jobId), write)
    return null
  }
  if (write) return write
  const job = /^\/import\/jobs\/([^/]+)$/.exec((config?.url ?? '').split('?')[0] ?? '')?.[1]
  const started = job ? importing.get(job) : undefined
  if (!job || !started || config?.method?.toLowerCase() !== 'get') return null
  const { status: state } = answer
  if (state === 'completed' || state === 'failed' || state === 'cancelled') importing.delete(job)
  // One that failed or was cancelled imported nothing.
  return state === 'completed' ? started : null
}

/** Tells the app of one (see `useKeepGraphEditHistory`). */
export function tellBulkWrite(write: BulkWrite): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(BULK_WRITE_EVENT, { detail: write }))
}

/** Tells the app of the one a response says is done, if it does. */
export function announceBulkWrite(response: Response): void {
  const write = finishedBulkWrite(response)
  if (write) tellBulkWrite(write)
}

/** The same for a merge whose own answer was lost, once it is known to have been made. */
export function announceLateMerge(graphId: string): void {
  const write = bulkWriteOf({ method: 'post', url: `/graphs/${graphId}/merge` })
  if (write) tellBulkWrite(write)
}
