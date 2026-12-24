/**
 * A write names the graph it was opened on (#156): the tab's graph can change
 * while a form is open, and the header then has to say the form's, not the tab's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from './api'
import { setTabGraphId } from './activeGraph'
import { calendarStamp, legacyCalendarSet } from '@althistory/calendar'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { onCalendarOutdated } from './graphCalendar'

type Sent = { method: string; url: string; graph: unknown; calendar: unknown }
let sent: Sent[]
const axiosClient = (apiClient as unknown as { client: { defaults: { adapter: unknown } } }).client
const realAdapter = axiosClient.defaults.adapter

beforeEach(() => {
  localStorage.clear()
  sent = []
  axiosClient.defaults.adapter = vi.fn(async (config: { method: string; url: string; headers: { get(name: string): unknown } }) => {
    sent.push({ method: config.method, url: config.url, graph: config.headers.get('X-Graph-Id'), calendar: config.headers.get('X-Graph-Calendar') })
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

describe('a write that may give a date', () => {
  const AR = legacyCalendarSet({ epochYear: 1000, eraLabel: 'AR' })
  afterEach(() => useWorldCalendarStore.getState().setCalendar(null, null))

  it('says which calendars it was read with, for the open graph alone', async () => {
    useWorldCalendarStore.getState().setCalendar(AR, 'opened-on')
    for (const [, write] of WRITES) await write(scope)
    expect(sent.map(({ method, url, calendar }) => [method, url.split('/')[1], calendar ?? null])).toEqual([
      ['post', 'events', calendarStamp(AR)],
      ['put', 'events', calendarStamp(AR)],
      ['delete', 'events', null],
      ['post', 'arcs', calendarStamp(AR)],
      ['put', 'arcs', calendarStamp(AR)],
      ['delete', 'arcs', null],
      ['post', 'causal', null],
      ['put', 'causal', null],
      ['delete', 'causal', null],
    ])
    // Another graph's calendars are not known here.
    await apiClient.events.create(event)
    expect(sent[sent.length - 1]!.calendar ?? null).toBeNull()
    useWorldCalendarStore.getState().setCalendar(null, 'opened-on')
    await apiClient.events.create(event, scope)
    expect(sent[sent.length - 1]!.calendar).toBe('gregorian')
  })

  it('tells the app when the graph has others', async () => {
    const outdated = vi.fn()
    const stop = onCalendarOutdated(outdated)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    axiosClient.defaults.adapter = async (config: unknown) =>
      Promise.reject(
        Object.assign(new Error('409'), {
          isAxiosError: true,
          config,
          request: {},
          response: { status: 409, data: { error: { code: 'CALENDAR_CHANGED', message: 'Its calendar has changed.' } }, headers: {}, config },
        })
      )
    await expect(apiClient.events.create(event, scope)).rejects.toMatchObject({ status: 409, code: 'CALENDAR_CHANGED' })
    expect(outdated).toHaveBeenCalledWith('opened-on')
    stop()
  })
})
