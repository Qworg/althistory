/**
 * A write names the graph it was opened on (#156): the tab's graph can change
 * while a form is open, and the header then has to say the form's, not the tab's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from './api'
import { setTabGraphId } from './activeGraph'
import { calendarStamp, legacyCalendarSet } from '@althistory/calendar'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { onCalendarOutdated, takeCalendars } from './graphCalendar'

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

  it('says those it was made with, when that is known, though another graph is open by now', async () => {
    useWorldCalendarStore.getState().setCalendar(null, 'opened-since')
    await apiClient.events.update('e1', { timestamp: event.timestamp }, { ...scope, calendar: AR })
    await apiClient.arcs.update('a1', { start_time: arc.start_time }, { ...scope, calendar: null })
    expect(sent.map(({ calendar }) => calendar)).toEqual([calendarStamp(AR), 'gregorian'])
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

describe("a read of a graph's dates (#177)", () => {
  const AR = legacyCalendarSet({ epochYear: 1000, eraLabel: 'AR' })
  const NE = legacyCalendarSet({ epochYear: 1200, eraLabel: 'NE' })
  /** What the server has: its calendars, and a moment of them. */
  let server: { stamp: string | undefined; at: string }
  let reads: number
  const outdated = vi.fn()
  let stop: () => void

  beforeEach(() => {
    vi.useFakeTimers()
    outdated.mockClear()
    stop = onCalendarOutdated(outdated)
    reads = 0
    server = { stamp: calendarStamp(AR), at: 'old' }
    useWorldCalendarStore.getState().setCalendar(AR, 'opened-on')
    axiosClient.defaults.adapter = async (config: unknown) => {
      reads += 1
      const headers = server.stamp === undefined ? {} : { 'x-graph-calendar': server.stamp }
      return { data: { success: true, data: [{ id: 'e1', timestamp: server.at }] }, status: 200, statusText: 'OK', headers, config }
    }
  })
  afterEach(() => {
    stop()
    useWorldCalendarStore.getState().setCalendar(null, null)
    vi.useRealTimers()
  })

  /** Read the events; `shown` is what the read has given so far. */
  function read(graphId = 'opened-on') {
    const result: { shown?: unknown } = {}
    void apiClient.events.getAll(undefined, { graphId }).then((events) => (result.shown = events[0]!.timestamp))
    return result
  }
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

  it('is held back for the counts of its periods, its first view, its suggestions and where a branch departs', async () => {
    const [NEW, OLD] = [calendarStamp(NE), calendarStamp(AR)]
    const asked: string[] = []
    axiosClient.defaults.adapter = async (config: { url: string; params?: { dates?: string; spread?: unknown; q?: unknown } }) => {
      asked.push(`${config.url} ${config.params?.dates ?? ''}`.trim())
      const moment = { id: 'e1', timestamp: server.at }
      const data = config.url.endsWith('/periods')
        ? { total: 1, first: server.at, last: server.at, periods: [] }
        : config.url.endsWith('/divergence')
          ? { first: { from: null, to: moment }, onlyInBranch: [], onlyInParent: [], unreadable: [] }
          : [moment]
      return {
        data: { success: true, data, pagination: { total: 1, limit: 1, offset: 0 } },
        status: 200, statusText: 'OK', headers: { 'x-graph-calendar': server.stamp }, config,
      }
    }
    const graph = { graphId: 'opened-on' }
    const reads: Array<() => Promise<unknown>> = [
      () => apiClient.events.getPeriods({ periods: 4 }, graph).then(({ first }) => first),
      () => apiClient.events.getPage({ limit: 1, offset: 0, spread: true }, graph).then(({ events }) => events[0]!.timestamp),
      () => apiClient.events.getPage({ limit: 1, offset: 0, q: 'x' }, graph).then(({ events }) => events[0]!.timestamp),
      // The open graph as the branch, and as the parent of another.
      () => apiClient.graphs.getDivergence('opened-on', 'opened-on').then(({ first }) => first!.to!.timestamp),
      () => apiClient.graphs.getDivergence('twig', 'opened-on').then(({ first }) => first!.to!.timestamp),
    ]
    for (const make of reads) {
      server = { stamp: NEW, at: 'new' }
      useWorldCalendarStore.getState().setCalendar(AR, 'opened-on')
      let shown: unknown
      void make().then((at) => (shown = at))
      await pass(300)
      expect(shown).toBeUndefined()
      expect(outdated).toHaveBeenLastCalledWith('opened-on')
      useWorldCalendarStore.getState().setCalendar(NE, 'opened-on')
      await pass(1000)
      expect(shown).toBe('new')
    }
    expect(NEW).not.toBe(OLD)
    expect(asked).toEqual(expect.arrayContaining(['/graphs/opened-on/divergence branch', '/graphs/twig/divergence parent']))
  })

  it('is given at once in the calendars the app has, from a server that does not say, or of another graph', async () => {
    const own = read()
    await pass(0)
    expect(own.shown).toBe('old')
    server = { stamp: undefined, at: 'unsaid' }
    const unsaid = read()
    await pass(0)
    server = { stamp: 'other', at: 'elsewhere' }
    const elsewhere = read('another')
    await pass(0)
    expect([unsaid.shown, elsewhere.shown]).toEqual(['unsaid', 'elsewhere'])
    expect(outdated).not.toHaveBeenCalled()
  })

  it('is held back while the app has others, however long the graph cannot be read (M1)', async () => {
    server = { stamp: calendarStamp(NE), at: 'new' }
    const events = read()
    await pass(0)
    expect(outdated).toHaveBeenCalledWith('opened-on')
    await pass(60_000)
    expect(events.shown).toBeUndefined()
    // It asks now and then, not all the time.
    expect(reads).toBeLessThan(10)
    expect(reads).toBeGreaterThan(3)
    useWorldCalendarStore.getState().setCalendar(NE, 'opened-on')
    await pass(0)
    expect(events.shown).toBe('new')
  })

  it('is given to the reading for the calendars being taken, and not in the ones before', async () => {
    server = { stamp: calendarStamp(NE), at: 'new' }
    const events = read()
    await pass(0)
    const taken = takeCalendars('opened-on', NE)
    await pass(0)
    expect(events.shown).toBe('new')
    server = { stamp: calendarStamp(AR), at: 'late' }
    const late = read()
    await pass(100)
    expect(late.shown).toBeUndefined()
    server = { stamp: calendarStamp(NE), at: 'newer' }
    await pass(250)
    expect(late.shown).toBe('newer')
    taken()
  })

  it('is asked for again when the calendars changed while it was answered (L3)', async () => {
    server = { stamp: 'changing', at: 'of either' }
    const events = read()
    await pass(100)
    server = { stamp: calendarStamp(AR), at: 'old' }
    await pass(200)
    expect(events.shown).toBe('old')
    expect(reads).toBe(2)
  })

  it('ends when it is called off', async () => {
    server = { stamp: calendarStamp(NE), at: 'new' }
    const control = new AbortController()
    const window = apiClient.events.getPage({ limit: 1, offset: 0 }, { graphId: 'opened-on', signal: control.signal })
    const ended = expect(window).rejects.toBeDefined()
    await pass(0)
    control.abort()
    await ended
    const before = reads
    await pass(5_000)
    expect(reads).toBe(before)
  })
})
