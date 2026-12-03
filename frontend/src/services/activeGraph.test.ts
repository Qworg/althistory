/**
 * Each tab holds its own open graph and names it on every graph-scoped
 * request (#64). Before, the requests named no graph, the server answered for
 * its process-wide active graph, and a switch in another tab sent this tab's
 * edits to the other graph.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { apiClient } from './api'
import { getTabGraphId, isGraphScopedPath, setTabGraphId, subscribeTabGraph } from './activeGraph'

type Config = { url?: string; headers: Record<string, string> }

/** Runs the API client's request interceptor over a request to `url`. */
async function sent(url: string, headers: Record<string, string> = {}): Promise<Record<string, string>> {
  const instance = (apiClient as unknown as {
    client: { interceptors: { request: { handlers: Array<{ fulfilled: (c: Config) => Config | Promise<Config> } | null> } } }
  }).client
  const handler = instance.interceptors.request.handlers.find((h) => h !== null)
  const config = await handler!.fulfilled({ url, headers: { ...headers } })
  return config.headers
}

describe("this tab's open graph", () => {
  beforeEach(() => localStorage.clear())

  it('starts from the graph remembered by the last page load', () => {
    localStorage.setItem('active_graph_id', 'g1')
    expect(getTabGraphId()).toBe('g1')
  })

  it('is not changed by another tab writing the remembered graph', () => {
    localStorage.setItem('active_graph_id', 'g1')
    expect(getTabGraphId()).toBe('g1')
    // Another tab switches: it writes localStorage, which this tab shares.
    localStorage.setItem('active_graph_id', 'g2')
    expect(getTabGraphId()).toBe('g1')
  })

  it('remembers a switch, tells subscribers and announces it once', () => {
    localStorage.setItem('active_graph_id', 'g1')
    const listener = vi.fn()
    const announced = vi.fn()
    const unsubscribe = subscribeTabGraph(listener)
    window.addEventListener('graph-switched', announced)

    setTabGraphId('g2')
    setTabGraphId('g2')

    expect(getTabGraphId()).toBe('g2')
    expect(localStorage.getItem('active_graph_id')).toBe('g2')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(announced).toHaveBeenCalledTimes(1)
    unsubscribe()
    window.removeEventListener('graph-switched', announced)
  })

  it('forgets the remembered graph when none is open', () => {
    setTabGraphId('g1')
    setTabGraphId(null)
    expect(getTabGraphId()).toBeNull()
    expect(localStorage.getItem('active_graph_id')).toBeNull()
  })
})

describe('the API client names the tab’s graph (#64)', () => {
  beforeEach(() => localStorage.clear())

  it('on the graph-scoped routes', async () => {
    setTabGraphId('g1')
    for (const url of ['/events', '/events/e1', '/arcs?limit=5', '/arcs/hierarchy', '/causal/link', '/temporal/range', '/inference/pressures']) {
      expect((await sent(url))['X-Graph-Id'], url).toBe('g1')
    }
  })

  it('even after another tab switched the remembered graph', async () => {
    setTabGraphId('g1')
    localStorage.setItem('active_graph_id', 'g2')
    expect((await sent('/events'))['X-Graph-Id']).toBe('g1')
  })

  it('keeps a graph the caller named', async () => {
    setTabGraphId('g1')
    expect((await sent('/events', { 'X-Graph-Id': 'branch' }))['X-Graph-Id']).toBe('branch')
  })

  it('not on routes that take the graph in the path, or refuse the header', async () => {
    setTabGraphId('g1')
    for (const url of ['/graphs', '/graphs/g1', '/graphs/active', '/stream/token', '/keys', '/eventsource']) {
      expect((await sent(url))['X-Graph-Id'], url).toBeUndefined()
    }
  })

  it('names none when no graph is open (the server falls back to its active graph)', async () => {
    setTabGraphId(null)
    expect((await sent('/events'))['X-Graph-Id']).toBeUndefined()
  })

  it('recognises the scoped paths exactly', () => {
    expect(isGraphScopedPath('/events')).toBe(true)
    expect(isGraphScopedPath('/causal/relationships')).toBe(true)
    expect(isGraphScopedPath('/eventsource')).toBe(false)
    expect(isGraphScopedPath(undefined)).toBe(false)
  })
})

describe('a graph the tab opened for itself (a key limited to some graphs)', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('lasts as long as the tab, reloads included, and ends when another graph is opened', async () => {
    const before = await import('./activeGraph')
    before.setTabGraphId('gB', { ownChoice: true })
    expect(before.isTabOwnChoice()).toBe(true)

    // A reload: the module starts afresh and reads what the tab remembered.
    vi.resetModules()
    const after = await import('./activeGraph')
    expect(after.getTabGraphId()).toBe('gB')
    expect(after.isTabOwnChoice()).toBe(true)

    // Opening the same graph again (openGraphInTab) keeps the choice...
    after.setTabGraphId('gB')
    expect(after.isTabOwnChoice()).toBe(true)
    // ...opening another ends it, and so does the server activating it.
    after.setTabGraphId('gC')
    expect(after.isTabOwnChoice()).toBe(false)
    after.setTabGraphId('gB', { ownChoice: true })
    after.setTabGraphId('gB', { ownChoice: false })
    expect(after.isTabOwnChoice()).toBe(false)
    after.resetTabGraphForTests()
  })

  it('survives a reload after another tab of this browser opened another graph', async () => {
    const tabOne = await import('./activeGraph')
    tabOne.setTabGraphId('gB', { ownChoice: true })
    // Another tab opens gD: localStorage is shared, sessionStorage is not.
    localStorage.setItem('active_graph_id', 'gD')

    vi.resetModules()
    const reloaded = await import('./activeGraph')
    expect(reloaded.getTabGraphId()).toBe('gB')
    expect(reloaded.isTabOwnChoice()).toBe(true)
    reloaded.resetTabGraphForTests()
  })
})
