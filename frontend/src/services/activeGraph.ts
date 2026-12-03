/**
 * The graph this tab has open.
 *
 * Held in memory, per tab. `localStorage.active_graph_id` is only where it is
 * remembered for the next page load: every tab writes it, so reading it back
 * told a tab which graph *some* tab opened last, not which one it is showing.
 *
 * The API client sends this id as `X-Graph-Id` on every graph-scoped request
 * (events, arcs, causal links, temporal queries, inference), so a tab's reads
 * and writes go to the graph it shows even after another tab, the CLI or an
 * agent has changed the server's active graph. Without the header the server
 * scopes a request to its own process-wide active graph, and this tab's edits
 * went to whichever graph was switched to last.
 *
 * `setTabGraphId` is the one way to change it; it also tells the rest of the
 * app with the `graph-switched` window event.
 */

const STORAGE_KEY = 'active_graph_id'

/** `undefined` until first read: the remembered id is read lazily. */
let current: string | null | undefined
const listeners = new Set<() => void>()

function remembered(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}

function remember(id: string | null): void {
  try {
    if (id) localStorage.setItem(STORAGE_KEY, id)
    else localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Storage refused (private mode, quota): the tab still knows its graph.
  }
}

/** The graph this tab has open, or null when none is. */
export function getTabGraphId(): string | null {
  if (current === undefined) current = remembered()
  return current
}

/**
 * Open `id` in this tab (null: no graph). Remembers it for the next page load
 * and, when it changed, notifies subscribers and dispatches `graph-switched`.
 */
export function setTabGraphId(id: string | null): void {
  const changed = getTabGraphId() !== id
  current = id
  remember(id)
  if (!changed) return
  for (const listener of listeners) listener()
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('graph-switched', { detail: { graphId: id } }))
  }
}

/** Called whenever this tab's graph changes. Returns the unsubscribe. */
export function subscribeTabGraph(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Forget the in-memory id, so the next read takes the remembered one (tests). */
export function resetTabGraphForTests(): void {
  current = undefined
}

/**
 * The paths whose requests the server scopes to one graph by `X-Graph-Id`
 * (falling back to its active graph without it). Other routes either take the
 * graph in the path (`/graphs/:id`) or refuse the header (a graph-list stream
 * token), so it is sent only to these.
 */
const GRAPH_SCOPED_PATH = /^\/(events|arcs|causal|temporal|inference)(\/|\?|$)/

export function isGraphScopedPath(url: string | undefined): boolean {
  return typeof url === 'string' && GRAPH_SCOPED_PATH.test(url)
}
