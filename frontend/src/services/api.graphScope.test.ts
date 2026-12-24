/**
 * A write names the graph it was opened on (#156): the tab's graph can change
 * while a form is open, and the header then has to say the form's, not the tab's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from './api'
import { setTabGraphId } from './activeGraph'

type Sent = { method: string; url: string; graph: unknown }
let sent: Sent[]
const axiosClient = (apiClient as unknown as { client: { defaults: { adapter: unknown } } }).client
const realAdapter = axiosClient.defaults.adapter

beforeEach(() => {
  localStorage.clear()
  sent = []
  axiosClient.defaults.adapter = vi.fn(async (config: { method: string; url: string; headers: { get(name: string): unknown } }) => {
    sent.push({ method: config.method, url: config.url, graph: config.headers.get('X-Graph-Id') })
    return { data: { data: { id: 'x', relationship: { strength: 0.5 } } }, status: 200, statusText: 'OK', headers: {}, config }
  })
  setTabGraphId('the-other-graph')
})
afterEach(() => {
  axiosClient.defaults.adapter = realAdapter
})

const event = { description: 'x', actor: 'a', target: 'b', timestamp: '1850-01-01T00:00:00.000Z' }
const arc = { name: 'x', description: '', start_time: '1850-01-01T00:00:00.000Z', end_time: '1851-01-01T00:00:00.000Z', level: 1 }
const link = { weight: 0.5, evidence: 'e', confidence: 0.5, relationship_type: 'direct' as const }
const scope = { graphId: 'opened-on' }

const WRITES: Array<[string, (scope?: { graphId: string }) => Promise<unknown>]> = [
  ['creating an event', (s) => apiClient.events.create(event, ...(s ? [s] : []))],
  ['editing an event', (s) => apiClient.events.update('e1', { actor: 'z' }, ...(s ? [s] : []))],
  ['deleting an event', (s) => apiClient.events.delete('e1', ...(s ? [s] : []))],
  ['creating an arc', (s) => apiClient.arcs.create(arc, ...(s ? [s] : []))],
  ['editing an arc', (s) => apiClient.arcs.update('a1', { name: 'z' }, ...(s ? [s] : []))],
  ['deleting an arc', (s) => apiClient.arcs.delete('a1', ...(s ? [s] : []))],
  ['creating a link', (s) => apiClient.causal.createLink('e1', 'e2', link, ...(s ? [s] : []))],
  ['editing a link', (s) => apiClient.causal.updateLink('e1', 'e2', { weight: 1 }, undefined, ...(s ? [s] : []))],
  ['deleting a link', (s) => apiClient.causal.deleteLink('e1', 'e2', undefined, ...(s ? [s] : []))],
]

describe('a write that names its graph', () => {
  it.each(WRITES)('%s goes there, whatever graph the tab shows', async (_, write) => {
    await write(scope)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.graph).toBe('opened-on')
  })

  it.each(WRITES)('%s without one goes to the graph the tab shows', async (_, write) => {
    await write()
    expect(sent[0]!.graph).toBe('the-other-graph')
  })
})
