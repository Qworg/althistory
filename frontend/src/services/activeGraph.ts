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
 *
 * Usually the tab's graph is also the server's active graph: opening one
 * activates it on the server. A key limited to some graphs may not activate
 * (that would move every other client), so such a tab opens its graph for
 * itself, and the server keeps another one active. That is the tab's own
 * choice (`isTabOwnChoice`), which the reconciler leaves alone; it is kept in
 * `sessionStorage`, so it lasts as long as the tab, reloads included.
 */

const STORAGE_KEY = 'active_graph_id'
const OWN_CHOICE_KEY = 'althistory.tab-own-graph'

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

/** `undefined` until first read: the graph this tab opened without activating it. */
let ownChoice: string | null | undefined

function rememberedOwnChoice(): string | null {
  try {
    return sessionStorage.getItem(OWN_CHOICE_KEY)
  } catch {
    return null
  }
}

function rememberOwnChoice(id: string | null): void {
  try {
    if (id) sessionStorage.setItem(OWN_CHOICE_KEY, id)
    else sessionStorage.removeItem(OWN_CHOICE_KEY)
  } catch {
    // Storage refused: the choice lasts until the page is reloaded.
  }
}

/** The graph this tab has open, or null when none is. */
export function getTabGraphId(): string | null {
  // A graph this tab opened for itself is kept in this tab's sessionStorage;
  // localStorage is shared by every tab, and another may have written it since.
  if (current === undefined) current = rememberedOwnChoice() ?? remembered()
  return current
}

function notify(): void {
  for (const listener of listeners) listener()
}

/**
 * Open `id` in this tab (null: no graph). Remembers it for the next page load
 * and, when it changed, notifies subscribers and dispatches `graph-switched`.
 *
 * `ownChoice: true` records that the tab opened it without the server
 * activating it; `false` that the server did. Left out, the record stands
 * while the tab keeps the same graph and ends when it opens another.
 */
export function setTabGraphId(id: string | null, options?: { ownChoice?: boolean }): void {
  const changed = getTabGraphId() !== id
  if (ownChoice === undefined) ownChoice = rememberedOwnChoice()
  const nextOwn = options?.ownChoice === true ? id : options?.ownChoice === false || id !== ownChoice ? null : ownChoice
  const ownChanged = nextOwn !== ownChoice
  if (ownChanged) {
    ownChoice = nextOwn
    rememberOwnChoice(nextOwn)
  }
  current = id
  remember(id)
  if (!changed) {
    if (ownChanged) notify()
    return
  }
  notify()
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('graph-switched', { detail: { graphId: id } }))
  }
}

/**
 * Whether the tab's graph is one it opened for itself, which the server did
 * not activate (a key limited to some graphs). Requests still carry it as
 * `X-Graph-Id`, so the server's active graph does not decide what it shows.
 */
export function isTabOwnChoice(): boolean {
  if (ownChoice === undefined) ownChoice = rememberedOwnChoice()
  const id = getTabGraphId()
  return id !== null && ownChoice === id
}

/**
 * End the record that the tab opened its graph for itself (the graph is gone,
 * or the key changed), so the tab follows the server's active graph again. The
 * tab keeps showing the graph until the reconciler moves it.
 */
export function clearTabOwnChoice(): void {
  if (ownChoice === undefined) ownChoice = rememberedOwnChoice()
  if (ownChoice === null) return
  ownChoice = null
  rememberOwnChoice(null)
  notify()
}

/** Called whenever this tab's graph, or whether it is the tab's own choice, changes. Returns the unsubscribe. */
export function subscribeTabGraph(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Forget the in-memory id, so the next read takes the remembered one (tests). */
export function resetTabGraphForTests(): void {
  current = undefined
  ownChoice = undefined
  rememberOwnChoice(null)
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
