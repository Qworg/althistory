import { describe, it, expect, beforeEach, vi } from 'vitest'
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios'
import { type WorldCalendarSet, formatInWorld } from '@althistory/calendar'
import { arcFromServer } from '@/services/api'
import type { Arc } from '@/types'

/**
 * Arcs as the app reads them: through the API client's reader, from the shape
 * the demo (like the server) sends, with the parent in `metadata.parentArcId`.
 */
const asRead = <T,>(arcs: unknown): T => (Array.isArray(arcs) ? arcs.map((arc) => arcFromServer(arc as Arc)) : arcFromServer(arcs as Arc)) as T

/** A request as the API client's axios instance would hand it to the adapter. */
function request(method: string, url: string, data?: unknown, headers: Record<string, string> = {}): InternalAxiosRequestConfig {
  return {
    method,
    url,
    baseURL: '/api',
    headers: new AxiosHeaders(headers),
    data: data === undefined ? undefined : JSON.stringify(data),
  } as InternalAxiosRequestConfig
}

async function load() {
  // The server reads sessionStorage once, when it loads: a fresh module per test.
  vi.resetModules()
  return import('./server')
}

describe('demo server', () => {
  it.each([
    ['post', '/generate/timeline', 'Generating history'],
    ['get', '/validate/graph', 'Checking a history'],
  ])('says that %s %s needs the server', async (method, url, what) => {
    const { respond } = await load()
    await expect(respond(request(method, url, method === 'post' ? {} : undefined))).rejects.toMatchObject({
      response: { status: 405, data: { error: { code: 'DEMO_UNSUPPORTED', message: expect.stringContaining(`${what} needs the althistory server`) } } },
    })
  })

  beforeEach(() => sessionStorage.clear())

  it('serves the seeded history', async () => {
    const { respond } = await load()
    const events = await respond(request('get', '/events', undefined))
    expect(events.status).toBe(200)
    expect(events.data.data).toHaveLength(19)
    const links = await respond(request('get', '/causal/relationships'))
    expect(links.data.data).toHaveLength(24)
  })

  it('lists the events of a window of time, both ends included, as the route does', async () => {
    const { respond } = await load()
    const all = (await respond(request('get', '/events'))).data.data as Array<{ timestamp: string }>
    const [, second, third, fourth] = all
    const window = await respond(
      request('get', `/events?startTime=${encodeURIComponent(second!.timestamp)}&endTime=${encodeURIComponent(fourth!.timestamp)}`)
    )
    expect((window.data.data as Array<{ timestamp: string }>).map((e) => e.timestamp)).toEqual([second, third, fourth].map((e) => e!.timestamp))
    expect(window.data.pagination.total).toBe(3)
  })

  it('keeps an edit for the tab, and every read sees it', async () => {
    const { respond } = await load()
    const created = await respond(
      request('post', '/events', { description: 'The engines reach Calcutta', actor: 'East India Company', target: 'Calcutta', timestamp: '1857-03-01T09:00:00.000Z' })
    )
    expect(created.status).toBe(201)
    const id = created.data.data.id as string

    const reloaded = await load()
    const events = await reloaded.respond(request('get', '/events'))
    expect(events.data.data.map((e: { id: string }) => e.id)).toContain(id)
    const graph = await reloaded.respond(request('get', '/graphs/active'))
    expect(graph.data.data.metadata.eventCount).toBe(20)
  })

  it('keeps a history of a million years in the order of time, and draws no NaN', async () => {
    const { respond } = await load()
    for (const [description, timestamp] of [
      ['The last city', '+300000-01-01T00:00:00.000Z'],
      ['The first hearths', '-499999-06-15T00:00:00.000Z'],
      ['Toba', '-070000-01-01T00:00:00.000Z'],
    ] as const) {
      const made = await respond(request('post', '/events', { description, actor: 'People', target: 'World', timestamp }))
      expect(made.status).toBe(201)
    }
    const events = (await respond(request('get', '/events'))).data.data as Array<{ description: string; timestamp: string }>
    const order = events.map((e) => e.description)
    expect(order[0]).toBe('The first hearths')
    expect(order[1]).toBe('Toba')
    expect(order[order.length - 1]).toBe('The last city')
  })

  it('follows causes forward from an event', async () => {
    const { respond } = await load()
    const chain = await respond(request('get', '/causal/chain/event_noteg?maxDepth=2'))
    const paths = chain.data.data.causalPaths as Array<{ events: string[]; depth: number }>
    expect(paths.length).toBeGreaterThan(0)
    expect(paths.every((p) => p.events[0] === 'event_noteg' && p.depth <= 2)).toBe(true)
    expect(paths.some((p) => p.events.includes('event_firstrun'))).toBe(true)
  })

  it('switches the active graph', async () => {
    const { respond } = await load()
    await respond(request('post', '/graphs/graph_clerks_prevail/activate', {}))
    const events = await respond(request('get', '/events'))
    expect(events.data.data).toHaveLength(21)
    // A request that names its graph still gets that graph.
    const main = await respond(request('get', '/events', undefined, { 'X-Graph-Id': 'graph_engine_age' }))
    expect(main.data.data).toHaveLength(19)
  })

  it('makes a branch from the live state, and serves it like a recorded graph', async () => {
    const { respond } = await load()
    await respond(request('post', '/events', { description: 'A late addition', actor: 'Ada Lovelace', target: 'London', timestamp: '1850-01-01T00:00:00.000Z' }))

    const made = await respond(request('post', '/graphs/graph_engine_age/branch', { name: 'Secret engines' }))
    expect(made.status).toBe(201)
    const branch = made.data.data as { id: string; parentGraphId: string; name: string; metadata: { eventCount: number } }
    expect(branch).toMatchObject({ name: 'Secret engines', parentGraphId: 'graph_engine_age' })
    // A copy of the parent as it stands, edits included.
    expect(branch.metadata.eventCount).toBe(20)

    const list = await respond(request('get', '/graphs'))
    expect(list.data.data.map((g: { id: string }) => g.id)).toContain(branch.id)
    const children = await respond(request('get', '/graphs/graph_engine_age/branches'))
    expect(children.data.data.map((g: { id: string }) => g.id)).toEqual(['graph_clerks_prevail', branch.id])

    await respond(request('post', `/graphs/${branch.id}/activate`, {}))
    const active = await respond(request('get', '/graphs/active'))
    expect(active.data.data.id).toBe(branch.id)
    const versions = await respond(request('get', `/graphs/${branch.id}/versions?limit=100`))
    expect(versions.data.data[0].description).toMatch(/^Branched from/)
    // Reads recorded for the parent stand in for the new branch.
    const pressures = await respond(request('get', '/inference/pressures?limit=500'))
    expect(pressures.status).toBe(200)

    // Its edits stay its own.
    await respond(request('post', '/events', { description: 'Only in the branch', actor: 'x', target: 'y', timestamp: '1855-01-01T00:00:00.000Z' }))
    const parentEvents = await respond(request('get', '/events', undefined, { 'X-Graph-Id': 'graph_engine_age' }))
    expect(parentEvents.data.data).toHaveLength(20)
  })

  it('keeps a recorded pressure, removes it and brings it back, and a branch has it too (#174)', async () => {
    const { respond } = await load()
    const read = async (query = '', graph = 'graph_engine_age') =>
      (await respond(request('get', `/inference/pressures?limit=500${query}`, undefined, { 'X-Graph-Id': graph }))).data.data as Array<{ id: string; status: string }>
    const all = await read()
    const first = all[0]
    expect(all.map(({ status }) => status)).toEqual(['suggested', 'suggested', 'suggested'])

    expect((await respond(request('post', '/inference/pressures', first))).status).toBe(201)
    await expect(respond(request('post', '/inference/pressures', first))).rejects.toMatchObject({ response: { status: 409 } })
    expect(await read('&status=kept')).toMatchObject([{ id: first!.id, status: 'kept' }])
    expect(await read()).toHaveLength(3)

    const branch = (await respond(request('post', '/graphs/graph_engine_age/branch', { name: 'With it' }))).data.data as { id: string }
    expect(await read('&status=kept', branch.id)).toHaveLength(1)

    await respond(request('delete', `/inference/pressures/${first!.id}`))
    expect(await read('&status=kept')).toEqual([])
    await respond(request('post', `/inference/pressures/${first!.id}/restore`))
    expect(await read('&status=kept')).toHaveLength(1)
  })

  it('says of a kept pressure what is left of its events, and shares its id with no suggestion', async () => {
    const { respond } = await load()
    type Pressure = { id: string; status: string; tentative: boolean; description: string; pressure_type: string; evidence_event_ids: string[] }
    const read = async (query = '') => (await respond(request('get', `/inference/pressures?limit=500${query}`))).data.data as Pressure[]
    const [first] = await read()
    await respond(request('post', '/inference/pressures', { ...first, pressure_type: 'environmental' }))
    const both = await read()
    expect(both).toHaveLength(4)
    expect(new Set(both.map(({ id }) => id)).size).toBe(4)

    const [gone, ...left] = first!.evidence_event_ids
    await respond(request('delete', `/events/${gone}`))
    const [less] = await read('&status=kept')
    expect(less!.evidence_event_ids).toEqual(left)
    expect(less!.description).toMatch(/pressure detected in cluster (on|from) /)
    const own = `${less!.description} and what came of it`
    await respond(request('post', '/inference/pressures', { ...less, id: 'own', description: own }))
    for (const id of left) await respond(request('delete', `/events/${id}`))
    expect((await read('&status=kept')).find(({ id }) => id === 'own')!.description).toBe(own)
    expect((await read('&status=kept')).find(({ id }) => id === first!.id)).toMatchObject({ evidence_event_ids: [], tentative: true, description: expect.stringMatching(/none of the events it was found in is left/) })
  })

  // #149: the app reads a branch's parent at its branch point (`api.graphs.getEventsAt`).
  it("answers a graph's contents at a version: the recorded branch's parent at its branch point", async () => {
    const { respond } = await load()
    const branch = (await respond(request('get', '/graphs/graph_clerks_prevail'))).data.data as { parentGraphId: string; branchPoint: number }
    expect(branch).toMatchObject({ parentGraphId: 'graph_engine_age', branchPoint: 46 })
    const recordedIds = ((await respond(request('get', '/events', undefined, { 'X-Graph-Id': 'graph_engine_age' }))).data.data as Array<{ id: string }>).map((e) => e.id).sort()

    const at = (graph: string, version: string) => respond({ ...request('get', `/graphs/${graph}/data`), params: { version } })
    const start = await at('graph_engine_age', '46')
    expect(start.status).toBe(200)
    expect((start.data.data.events as Array<{ id: string }>).map((e) => e.id).sort()).toEqual(recordedIds)
    expect(start.data.data.arcs).toHaveLength(4)
    expect(start.data.data.relationships).toHaveLength(24)
    expect(start.data.counts).toMatchObject({ events: 19, arcs: 4, relationships: 24 })

    // An edit to the parent since is not part of where the branch started (#111); the graph as it stands has it.
    await respond(request('post', '/events', { description: 'A late addition', actor: 'Ada Lovelace', target: 'London', timestamp: '1845-01-01T00:00:00.000Z' }, { 'X-Graph-Id': 'graph_engine_age' }))
    expect((await at('graph_engine_age', '46')).data.data.events).toHaveLength(19)
    expect((await respond(request('get', '/graphs/graph_engine_age/data'))).data.data.events).toHaveLength(20)

    // A version before the newest is not in the recording; one past it does not exist; a version is a number.
    const status = (version: string) => at('graph_engine_age', version).then((r) => r.status, (e: AxiosError) => e.response?.status)
    expect(await status('45')).toBe(405)
    expect(await status('47')).toBe(404)
    expect(await status('-1')).toBe(400)
    expect(await status('x')).toBe(400)
  })

  it('forks a branch made here at a version of its parent that holds what the branch copied', async () => {
    const { respond } = await load()
    const branchOf = async (graph: string, name: string) =>
      (await respond(request('post', `/graphs/${graph}/branch`, { name }))).data.data as { id: string; branchPoint: number }
    const eventsAt = async (graph: string, version: number) =>
      ((await respond({ ...request('get', `/graphs/${graph}/data`), params: { version } })).data.data.events as Array<{ description: string }>).map((e) => e.description)

    // Unedited, the parent's newest recorded version is where it forks, as the server records it.
    const first = await branchOf('graph_engine_age', 'First')
    expect(first.branchPoint).toBe(46)

    // Edited, the parent gets a version holding the edit, and a branch forks there.
    await respond(request('post', '/events', { description: 'A late addition', actor: 'Ada Lovelace', target: 'London', timestamp: '1845-01-01T00:00:00.000Z' }, { 'X-Graph-Id': 'graph_engine_age' }))
    const second = await branchOf('graph_engine_age', 'Second')
    expect(second.branchPoint).toBe(47)
    expect(await eventsAt('graph_engine_age', 47)).toContain('A late addition')
    expect(await eventsAt('graph_engine_age', 46)).not.toContain('A late addition')
    // A later edit changes neither, and a branch with nothing new since forks at the same version.
    await respond(request('post', '/events', { description: 'Later still', actor: 'x', target: 'y', timestamp: '1846-01-01T00:00:00.000Z' }, { 'X-Graph-Id': 'graph_engine_age' }))
    expect(await eventsAt('graph_engine_age', 47)).not.toContain('Later still')
    expect((await branchOf('graph_engine_age', 'Third')).branchPoint).toBe(48)
    expect((await branchOf('graph_engine_age', 'Fourth')).branchPoint).toBe(48)

    // A branch made here is at its first version, which is what it copied.
    await respond(request('post', '/events', { description: 'Only in Second', actor: 'x', target: 'y', timestamp: '1847-01-01T00:00:00.000Z' }, { 'X-Graph-Id': second.id }))
    expect(await eventsAt(second.id, 1)).toContain('A late addition')
    expect(await eventsAt(second.id, 1)).not.toContain('Only in Second')
    const nested = await branchOf(second.id, 'Nested')
    expect(nested.branchPoint).toBe(2)
    expect(await eventsAt(second.id, 2)).toContain('Only in Second')

    // The versions last for the tab, like the edits.
    const reloaded = await load()
    const reread = ((await reloaded.respond({ ...request('get', '/graphs/graph_engine_age/data'), params: { version: 47 } })).data.data.events as Array<{ description: string }>).map((e) => e.description)
    expect(reread).toContain('A late addition')
    expect(reread).not.toContain('Later still')
    // And a tab restored from storage still forks an unedited recorded graph at its newest version.
    const world = (await reloaded.respond(request('post', '/graphs/graph_vael/branch', { name: 'Restored' }))).data.data as { branchPoint: number }
    expect(world.branchPoint).toBe(20)
  })

  it('restores a deleted arc with what it held, and a deleted link, under their own ids', async () => {
    const { respond } = await load()
    type Row = { id: string; metadata?: Record<string, unknown> }
    const read = async (path: string) => (await respond(request('get', path))).data.data as Row[]
    const byId = (rows: Row[]) => [...rows].sort((a, b) => (a.id < b.id ? -1 : 1))
    const before = { arcs: byId(await read('/arcs')), events: byId(await read('/events')) }
    const id = before.events.find((e) => e.metadata?.arcId)!.metadata!.arcId as string
    await expect(respond(request('post', `/arcs/${id}/restore`, {}))).rejects.toMatchObject({ response: { status: 409 } })
    await respond(request('delete', `/arcs/${id}`))
    const restored = await respond(request('post', `/arcs/${id}/restore`, {}))
    expect(restored.status).toBe(201)
    expect(restored.data.data).toMatchObject({ arc: { id }, leftEvents: [], leftChildArcs: [] })
    expect({ arcs: byId(await read('/arcs')), events: byId(await read('/events')) }).toEqual(before)
    await expect(respond(request('post', '/arcs/never_there/restore', {}))).rejects.toMatchObject({ response: { status: 404 } })

    const links = (await read('/causal/relationships')) as Array<Row & { cause_event_id: string; effect_event_id: string }>
    const link = links[0]!
    await respond(request('delete', '/causal/link', { causeEventId: link.cause_event_id, effectEventId: link.effect_event_id, id: link.id }))
    expect((await respond(request('post', `/causal/link/${link.id}/restore`, {}))).status).toBe(201)
    expect(byId(await read('/causal/relationships'))).toEqual(byId(links))
    await expect(respond(request('post', `/causal/link/${link.id}/restore`, {}))).rejects.toMatchObject({ response: { status: 409 } })
  })

  it('restores a deleted event under its own id, with the links it can still have', async () => {
    const { respond } = await load()
    const links = async () => (await respond(request('get', '/causal/relationships'))).data.data as Array<{ id: string; cause_event_id: string; effect_event_id: string }>
    const before = await links()
    const { cause_event_id: id, effect_event_id: other } = before[0]!
    const [event] = ((await respond({ ...request('get', '/events'), params: { limit: 500 } })).data.data as Array<{ id: string }>).filter((e) => e.id === id)
    const touching = before.filter((l) => l.cause_event_id === id || l.effect_event_id === id)

    await expect(respond(request('post', `/events/${id}/restore`, {}))).rejects.toMatchObject({ response: { status: 409 } })
    await respond(request('delete', `/events/${id}`))
    expect(await links()).toHaveLength(before.length - touching.length)
    const restored = await respond(request('post', `/events/${id}/restore`, {}))
    expect(restored.status).toBe(201)
    expect(restored.data.data).toEqual({ event, links: touching.map((l) => l.id), lostLinks: [] })
    expect(await links()).toHaveLength(before.length)

    // With the other end deleted meanwhile, that link is reported lost.
    await respond(request('delete', `/events/${id}`))
    await respond(request('delete', `/events/${other}`))
    const again = await respond(request('post', `/events/${id}/restore`, {}))
    expect(again.data.data.lostLinks).toEqual([expect.objectContaining({ causeEventId: id, effectEventId: other })])
    await expect(respond(request('post', '/events/never_there/restore', {}))).rejects.toMatchObject({ response: { status: 404 } })
  })

  it('takes a branch saved before the demo kept versions as having no branch point', async () => {
    const first = await load()
    const old = (await first.respond(request('post', '/graphs/graph_engine_age/branch', { name: 'Old' }))).data.data as { id: string }
    // As a tab saved then left it: no versions, and the parent's `version` counter (47) as the branch point.
    const saved = JSON.parse(sessionStorage.getItem('althistory-demo')!) as { versions?: unknown; madeGraphs: Record<string, { branchPoint: unknown }> }
    delete saved.versions
    saved.madeGraphs[old.id]!.branchPoint = 47
    sessionStorage.setItem('althistory-demo', JSON.stringify(saved))

    const { respond } = await load()
    expect((await respond(request('get', `/graphs/${old.id}`))).data.data.branchPoint).toBeNull()
    // A fork of the edited parent makes version 47, and the old branch does not take it for its start.
    await respond(request('post', '/events', { description: 'A late addition', actor: 'x', target: 'y', timestamp: '1845-01-01T00:00:00.000Z' }, { 'X-Graph-Id': 'graph_engine_age' }))
    expect(((await respond(request('post', '/graphs/graph_engine_age/branch', { name: 'New' }))).data.data as { branchPoint: number }).branchPoint).toBe(47)
    expect((await respond(request('get', `/graphs/${old.id}`))).data.data.branchPoint).toBeNull()
  })

  it('branches from a version it holds, and refuses one that is not there or that it does not hold (#184)', async () => {
    const { respond } = await load()
    const at = { 'X-Graph-Id': 'graph_engine_age' }
    await respond(request('post', '/events', { description: 'A late addition', actor: 'x', target: 'y', timestamp: '1845-01-01T00:00:00.000Z' }, at))
    const branch = (await respond(request('post', '/graphs/graph_engine_age/branch', { name: 'Then', version: 46 }))).data.data as { id: string; branchPoint: number }
    expect(branch.branchPoint).toBe(46)
    const held = (await respond(request('get', `/graphs/${branch.id}/data`))).data.data.events as Array<{ description: string }>
    expect(held.map((e) => e.description)).not.toContain('A late addition')

    await expect(respond(request('post', '/graphs/graph_engine_age/branch', { name: 'X', version: 900 }))).rejects.toMatchObject({ response: { status: 404 } })
    await expect(respond(request('post', '/graphs/graph_engine_age/branch', { name: 'X', version: 'latest' }))).rejects.toMatchObject({ response: { status: 400 } })
    await expect(respond(request('post', '/graphs/graph_engine_age/branch', { name: 'X', version: 2 }))).rejects.toMatchObject({
      response: { status: 405, data: { message: expect.stringContaining('Reading a graph as it stood at an earlier version needs the althistory server') } },
    })
  })

  it('has no deleted graphs, and says that deleting one needs the server (#167)', async () => {
    const { respond } = await load()
    expect((await respond({ ...request('get', '/graphs'), params: { status: 'deleted' } })).data.data).toEqual([])
    await expect(respond(request('delete', '/graphs/graph_vael'))).rejects.toMatchObject({
      response: { data: { message: expect.stringContaining('Deleting a graph needs the althistory server') } },
    })
  })

  it('starts on the graph the app last showed', async () => {
    localStorage.setItem('active_graph_id', 'graph_clerks_prevail')
    try {
      const { respond } = await load()
      const active = await respond(request('get', '/graphs/active'))
      expect(active.data.data.id).toBe('graph_clerks_prevail')
    } finally {
      localStorage.removeItem('active_graph_id')
    }
  })

  it('serves the invented world with its calendar', async () => {
    const { respond } = await load()
    const list = await respond(request('get', '/graphs'))
    const vael = (list.data.data as Array<{ id: string; name: string; calendar?: unknown }>).find((g) => g.id === 'graph_vael')
    expect(vael).toMatchObject({ name: 'Vael', calendar: { version: 2, primary: 'reckoning', calendars: [{ name: 'the Reckoning of the Rising' }, { name: 'the Tide-count' }] } })

    await respond(request('post', '/graphs/graph_vael/activate', {}))
    const active = await respond(request('get', '/graphs/active'))
    expect(active.data.data).toMatchObject({ id: 'graph_vael', calendar: { version: 2, primary: 'reckoning' } })
    const events = await respond(request('get', '/events'))
    expect(events.data.data).toHaveLength(9)
    // The Rising, Thaw 4 of the Reckoning's year 1, on the timeline its days of 30 hours make.
    expect(formatInWorld(vael!.calendar as WorldCalendarSet, Date.parse(events.data.data[0].timestamp))).toBe('Thaw 4, 1 AR')
    expect((await respond(request('get', '/arcs'))).data.data).toHaveLength(3)
    expect((await respond(request('get', '/causal/relationships'))).data.data).toHaveLength(9)
  })

  it('keeps the arc hierarchy: a root is level 0, a child sits under its parent, a delete lifts, a move takes the subtree', async () => {
    const { respond } = await load()
    const make = async (body: Record<string, unknown>) => (await respond(request('post', '/arcs', { start_time: '1800-01-01T00:00:00Z', end_time: '1900-01-01T00:00:00Z', ...body }))).data.data as { id: string; level: number }
    const levels = async () => Object.fromEntries(((await respond(request('get', '/arcs'))).data.data as Array<{ id: string; level: number }>).map((arc) => [arc.id, arc.level]))
    const top = await make({ name: 'Top' })
    expect(top.level).toBe(0)
    const mid = await make({ name: 'Mid', parent_arc_id: top.id })
    const leaf = await make({ name: 'Leaf', parent_arc_id: mid.id })
    expect([mid.level, leaf.level]).toEqual([1, 2])

    // Moving Mid to the top takes Leaf with it.
    await respond(request('put', `/arcs/${mid.id}`, { level: 0, parent_arc_id: null }))
    expect(await levels()).toMatchObject({ [mid.id]: 0, [leaf.id]: 1 })

    // Deleting Mid keeps Leaf, which moves up to Mid's parent (the top: Mid has none).
    await respond(request('delete', `/arcs/${mid.id}`))
    expect(await levels()).toMatchObject({ [leaf.id]: 0 })
    expect(await levels()).not.toHaveProperty(mid.id)
  })

  it('follows the hierarchy on the path ArcDetailPanel uses: a parent named without a level, a cycle, a misfit, a delete', async () => {
    const { respond } = await load()
    const arcsNow = async () => asRead<Array<{ id: string; level: number; parent_arc_id?: string | null }>>((await respond(request('get', '/arcs'))).data.data)
    const make = async (body: Record<string, unknown>) => (await respond(request('post', '/arcs', { start_time: '1800-01-01T00:00:00Z', end_time: '1900-01-01T00:00:00Z', ...body }))).data.data as { id: string; level: number }
    const a = await make({ name: 'A' })
    const b = await make({ name: 'B', parent_arc_id: a.id })
    const c = await make({ name: 'C', parent_arc_id: b.id })
    const d = await make({ name: 'D', parent_arc_id: c.id })
    const other = await make({ name: 'Other' })
    const levels = async () => Object.fromEntries((await arcsNow()).map((arc) => [arc.id, arc.level]))

    // B goes under Other with no level: it follows its parent, and C and D (three deep) follow it.
    const moved = await respond(request('put', `/arcs/${b.id}`, { parent_arc_id: other.id }))
    expect(moved.status).toBe(200)
    expect(await levels()).toMatchObject({ [b.id]: 1, [c.id]: 2, [d.id]: 3 })
    // Cleared with no level, it is top level, and its subtree comes up.
    await respond(request('put', `/arcs/${b.id}`, { parent_arc_id: null }))
    expect(await levels()).toMatchObject({ [b.id]: 0, [c.id]: 1, [d.id]: 2 })

    // A cycle, a parent that is not there, and a level that does not fit are refused.
    await expect(respond(request('put', `/arcs/${b.id}`, { parent_arc_id: d.id }))).rejects.toMatchObject({ response: { status: 400 } })
    await expect(respond(request('put', `/arcs/${b.id}`, { parent_arc_id: 'nowhere' }))).rejects.toMatchObject({ response: { status: 400 } })
    await expect(respond(request('put', `/arcs/${c.id}`, { level: 5 }))).rejects.toMatchObject({ response: { status: 400 } })
    expect(await levels()).toMatchObject({ [b.id]: 0, [c.id]: 1, [d.id]: 2 })

    // Deleting C lifts D to B, and says so in the arc itself.
    await respond(request('delete', `/arcs/${c.id}`))
    const after = await arcsNow()
    expect(after.find((arc) => arc.id === d.id)).toMatchObject({ level: 1, parent_arc_id: b.id })
  })

  it('unassigns the events of a deleted arc, which stay', async () => {
    const { respond } = await load()
    const arc = (await respond(request('post', '/arcs', { name: 'Gone', start_time: '1800-01-01T00:00:00Z', end_time: '1900-01-01T00:00:00Z' }))).data.data as { id: string }
    const event = (await respond(request('post', '/events', { description: 'In it', actor: 'A', target: 'B', timestamp: '1850-01-01T00:00:00Z', metadata: { arcId: arc.id, note: 'kept' } }))).data.data as { id: string }
    await respond(request('delete', `/arcs/${arc.id}`))
    const kept = (await respond(request('get', `/events/${event.id}`))).data.data as { metadata?: Record<string, unknown> }
    expect(kept.metadata).toEqual({ note: 'kept' })
  })

  describe('the seeded arcs and the server\'s rules', () => {
    const refused = (promise: Promise<unknown>) => expect(promise).rejects.toMatchObject({ response: { status: 400 } })

    it('lets a visitor edit every arc the recording seeded: a rename, a resize, a panel save, a drag', async () => {
      const { respond } = await load()
      const seeded = asRead<Array<{ id: string; level: number; parent_arc_id?: string | null; start_time: string; end_time: string; name: string }>>((await respond(request('get', '/arcs'))).data.data)
      type Shown = { id: string; level: number; parent_arc_id: string | null; start_time: string; end_time: string; name: string }
      const shown = async (id: string) => asRead<Shown>((await respond(request('get', `/arcs/${id}`))).data.data)
      // The recording holds a valid hierarchy: roots at level 0, and each child one level under a seeded parent.
      expect(seeded.length).toBeGreaterThan(0)
      const byId = new Map(seeded.map((arc) => [arc.id, arc]))
      for (const arc of seeded) {
        const parentId = arc.parent_arc_id ?? null
        if (parentId === null) expect(arc.level).toBe(0)
        else expect(arc.level).toBe(byId.get(parentId)!.level + 1)
      }
      const children = seeded.filter((arc) => arc.parent_arc_id)
      expect(children.length).toBeGreaterThan(0)
      // A seeded child keeps its parent through a panel save and a resize inside the parent's span.
      for (const arc of children) {
        const parent = byId.get(arc.parent_arc_id!)!
        expect((await respond(request('put', `/arcs/${arc.id}`, { name: arc.name, description: 'd', level: arc.level, start_time: arc.start_time, end_time: arc.end_time, parent_arc_id: parent.id }))).status).toBe(200)
        expect((await respond(request('put', `/arcs/${arc.id}`, { start_time: parent.start_time }))).status).toBe(200)
        expect(await shown(arc.id)).toMatchObject({ level: arc.level, parent_arc_id: parent.id, start_time: parent.start_time })
      }
      for (const arc of seeded) {
        expect((await respond(request('put', `/arcs/${arc.id}`, { name: `${arc.name} (edited)` }))).status).toBe(200)
        expect((await respond(request('put', `/arcs/${arc.id}`, { start_time: arc.start_time, end_time: '1860-01-01T00:00:00.000Z', parent_arc_id: null }))).status).toBe(200)
        // What the arc panel sends on save: the whole arc, level and parent as it now shows.
        const now = await shown(arc.id)
        expect((await respond(request('put', `/arcs/${arc.id}`, { name: now.name, description: 'd', level: now.level, start_time: now.start_time, end_time: now.end_time, parent_arc_id: now.parent_arc_id }))).status).toBe(200)
      }
    })

    it('judges a new arc and an edit as the server does', async () => {
      const { respond } = await load()
      const make = async (body: Record<string, unknown>) => asRead<{ id: string; level: number; parent_arc_id: string | null; metadata?: Record<string, unknown> }>((await respond(request('post', '/arcs', { start_time: '1800-01-01T00:00:00Z', end_time: '1900-01-01T00:00:00Z', ...body }))).data.data)
      const sent = async (id: string) => (await respond(request('get', `/arcs/${id}`))).data.data as Record<string, unknown> & { metadata?: Record<string, unknown> }
      const get = async (id: string) => asRead<{ level: number; parent_arc_id: string | null; metadata?: Record<string, unknown> }>(await sent(id))

      // A root above level 0, a child outside its parent's span, an unknown parent: refused when made.
      await refused(respond(request('post', '/arcs', { name: 'Root3', start_time: '1800-01-01T00:00:00Z', end_time: '1900-01-01T00:00:00Z', level: 3 })))
      const parent = await make({ name: 'Parent' })
      await refused(respond(request('post', '/arcs', { name: 'Outside', start_time: '1700-01-01T00:00:00Z', end_time: '1950-01-01T00:00:00Z', parent_arc_id: parent.id })))
      await refused(respond(request('post', '/arcs', { name: 'Orphan', start_time: '1800-01-01T00:00:00Z', end_time: '1900-01-01T00:00:00Z', parent_arc_id: 'nowhere' })))

      // A parent named only in metadata is shown as the arc's parent, and judged the same way.
      const child = await make({ name: 'Child', metadata: { parentArcId: parent.id } })
      expect(await get(child.id)).toMatchObject({ level: 1, parent_arc_id: parent.id })
      // Sent as the server sends it (#63): in the metadata, with no parent field.
      expect((await sent(child.id)).metadata?.parentArcId).toBe(parent.id)
      expect(await sent(child.id)).not.toHaveProperty('parent_arc_id')
      await refused(respond(request('put', `/arcs/${child.id}`, { metadata: { parentArcId: 'nowhere' } })))
      await refused(respond(request('put', `/arcs/${parent.id}`, { parent_arc_id: parent.id })))
      // A root edited to a level above 0 is refused too.
      await refused(respond(request('put', `/arcs/${parent.id}`, { level: 2 })))

      // Level 0 promotes a child; naming a parent no longer clears it with the metadata kept behind.
      await respond(request('put', `/arcs/${child.id}`, { level: 0 }))
      expect(await get(child.id)).toMatchObject({ level: 0, parent_arc_id: null })
      await respond(request('put', `/arcs/${child.id}`, { parent_arc_id: parent.id }))
      expect(await get(child.id)).toMatchObject({ level: 1, parent_arc_id: parent.id })
      // A parent named by the field is recorded where the server records it.
      expect(await sent(child.id)).not.toHaveProperty('parent_arc_id')
      expect((await sent(child.id)).metadata?.parentArcId).toBe(parent.id)
      await respond(request('put', `/arcs/${child.id}`, { parent_arc_id: null }))
      const cleared = await get(child.id)
      expect(cleared).toMatchObject({ level: 0, parent_arc_id: null })
      expect(cleared.metadata?.parentArcId).toBeUndefined()
    })

    it('unassigns events whichever way they name the arc', async () => {
      const { respond } = await load()
      const arc = (await respond(request('post', '/arcs', { name: 'Gone', start_time: '1800-01-01T00:00:00Z', end_time: '1900-01-01T00:00:00Z' }))).data.data as { id: string }
      const snake = (await respond(request('post', '/events', { description: 'Snake', actor: 'A', target: 'B', timestamp: '1850-01-01T00:00:00Z', metadata: { arc_id: arc.id, note: 'kept' } }))).data.data as { id: string }
      await respond(request('delete', `/arcs/${arc.id}`))
      expect(((await respond(request('get', `/events/${snake.id}`))).data.data as { metadata?: Record<string, unknown> }).metadata).toEqual({ note: 'kept' })
    })
  })

  describe('arcs saved in a tab before the hierarchy was enforced', () => {
    type Saved = { active: string; graphs: Record<string, { arcs: Array<Record<string, unknown>> }> }
    const arc = (id: string, level: number, parent: string | null, extra: Record<string, unknown> = {}) => ({ id, name: id, start_time: '1800-01-01T00:00:00.000Z', end_time: '1900-01-01T00:00:00.000Z', level, parent_arc_id: parent, metadata: {}, ...extra })

    /** A tab whose saved arcs are these, read back by a freshly loaded demo. */
    async function reopenWith(arcs: Array<Record<string, unknown>>) {
      const first = await load()
      await first.respond(request('post', '/arcs', { name: 'seed the saved state', start_time: '1800-01-01T00:00:00Z', end_time: '1900-01-01T00:00:00Z' }))
      const saved = JSON.parse(sessionStorage.getItem('althistory-demo') ?? '{}') as Saved
      saved.graphs[saved.active]!.arcs = arcs
      sessionStorage.setItem('althistory-demo', JSON.stringify(saved))
      const { respond } = await load()
      const shown = asRead<Array<{ id: string; level: number; parent_arc_id: string | null }>>((await respond(request('get', '/arcs'))).data.data)
      return { respond, shown: Object.fromEntries(shown.map((a) => [a.id, [a.level, a.parent_arc_id]])) as Record<string, [number, string | null]> }
    }

    it('drops a parent that is itself, or not there, and levels the subtree from the top', async () => {
      const { shown } = await reopenWith([arc('self', 3, 'self'), arc('lost', 2, 'nowhere'), arc('below', 7, 'lost'), arc('deeper', 7, 'below'), arc('root', 5, null)])
      expect(shown).toEqual({ self: [0, null], lost: [0, null], below: [1, 'lost'], deeper: [2, 'below'], root: [0, null] })
    })

    it('cuts a cycle at an arc on it, and keeps the parent of one that only leads into it', async () => {
      const { shown } = await reopenWith([arc('cx', 1, 'cy'), arc('cy', 1, 'cx'), arc('leads', 2, 'cx')])
      // The first arc on the cycle is cut loose and the rest follow it; the chain keeps its parent.
      expect(shown).toEqual({ cx: [0, null], cy: [1, 'cx'], leads: [1, 'cx'] })
    })

    it('lets a legacy child be re-saved with its dates spelled another way (the same moments)', async () => {
      const { respond } = await reopenWith([arc('top', 0, null), arc('out', 1, 'top', { start_time: '1700-01-01T00:00:00.000Z', end_time: '1950-01-01T00:00:00.000Z' })])
      expect((await respond(request('put', '/arcs/out', { start_time: '1700-01-01T00:00:00Z', end_time: '1950-01-01T00:00:00Z' }))).status).toBe(200)
    })

    it('keeps the parent of a chain that is listed before the cycle it leads into', async () => {
      const { shown } = await reopenWith([arc('leads', 2, 'cx'), arc('cx', 1, 'cy'), arc('cy', 1, 'cx')])
      expect(shown.leads?.[1]).toBe('cx')
      expect(shown.cx?.[1]).toBeNull()
    })

    it('lets a legacy parent be renamed when a child already lies outside it, and when a child\'s dates cannot be read', async () => {
      const { respond } = await reopenWith([arc('top', 0, null), arc('out', 1, 'top', { start_time: '1700-01-01T00:00:00.000Z', end_time: '1950-01-01T00:00:00.000Z' })])
      expect((await respond(request('put', '/arcs/top', { name: 'renamed' }))).status).toBe(200)
      const unreadable = await reopenWith([arc('top', 0, null), arc('odd', 1, 'top', { start_time: 'not a date' })])
      // Its span shrinks: a child that cannot be read does not refuse it.
      expect((await unreadable.respond(request('put', '/arcs/top', { start_time: '1850-01-01T00:00:00Z' }))).status).toBe(200)
    })

    it('still lets an arc stored outside its parent be renamed, but judges a change of its dates', async () => {
      const { respond, shown } = await reopenWith([arc('top', 0, null), arc('out', 1, 'top', { start_time: '1700-01-01T00:00:00.000Z', end_time: '1950-01-01T00:00:00.000Z' })])
      expect(shown.out).toEqual([1, 'top'])
      expect((await respond(request('put', '/arcs/out', { name: 'renamed' }))).status).toBe(200)
      await expect(respond(request('put', '/arcs/out', { end_time: '1960-01-01T00:00:00.000Z' }))).rejects.toMatchObject({ response: { status: 400 } })
    })
  })

  describe('a span edit is judged as the server judges it', () => {
    const refused = (promise: Promise<unknown>) => expect(promise).rejects.toMatchObject({ response: { status: 400 } })
    async function family() {
      const { respond } = await load()
      const make = async (body: Record<string, unknown>) => (await respond(request('post', '/arcs', { start_time: '1800-01-01T00:00:00Z', end_time: '1900-01-01T00:00:00Z', ...body }))).data.data as { id: string }
      const parent = await make({ name: 'Parent' })
      const child = await make({ name: 'Child', parent_arc_id: parent.id, start_time: '1820-01-01T00:00:00Z', end_time: '1880-01-01T00:00:00Z' })
      return { respond, parent, child }
    }

    it('refuses a parent that shrinks past its children, on either end', async () => {
      const { respond, parent } = await family()
      await refused(respond(request('put', `/arcs/${parent.id}`, { end_time: '1850-01-01T00:00:00Z' })))
      await refused(respond(request('put', `/arcs/${parent.id}`, { start_time: '1850-01-01T00:00:00Z' })))
      expect((await respond(request('put', `/arcs/${parent.id}`, { start_time: '1810-01-01T00:00:00Z', end_time: '1890-01-01T00:00:00Z' }))).status).toBe(200)
    })

    it('refuses a child moved past its parent on either end', async () => {
      const { respond, child } = await family()
      await refused(respond(request('put', `/arcs/${child.id}`, { end_time: '1950-01-01T00:00:00Z' })))
      await refused(respond(request('put', `/arcs/${child.id}`, { start_time: '1700-01-01T00:00:00Z' })))
    })

    it('treats the same moment written another way as no change', async () => {
      const { respond, parent, child } = await family()
      // "…:00Z" and "….000Z" are one moment: neither is a span change (a child re-saved as the panel does).
      expect((await respond(request('put', `/arcs/${child.id}`, { start_time: '1820-01-01T00:00:00.000Z', end_time: '1880-01-01T00:00:00.000Z' }))).status).toBe(200)
      expect((await respond(request('put', `/arcs/${parent.id}`, { name: 'P', start_time: '1800-01-01T00:00:00.000Z', end_time: '1900-01-01T00:00:00.000Z' }))).status).toBe(200)
    })

    it('does not let level 0 hide naming a new parent', async () => {
      const { respond, child } = await family()
      const other = (await respond(request('post', '/arcs', { name: 'Other', start_time: '1800-01-01T00:00:00Z', end_time: '1900-01-01T00:00:00Z' }))).data.data as { id: string }
      await refused(respond(request('put', `/arcs/${child.id}`, { level: 0, parent_arc_id: other.id })))
    })
  })

  it('keeps the calendar on a branch of the world', async () => {
    const { respond } = await load()
    const made = await respond(request('post', '/graphs/graph_vael/branch', { name: 'The Last King Lives' }))
    expect(made.status).toBe(201)
    const branch = made.data.data as { id: string; parentGraphId: string; calendar?: unknown; metadata: { eventCount: number } }
    expect(branch).toMatchObject({ parentGraphId: 'graph_vael', calendar: { version: 2, primary: 'reckoning', calendars: [{ name: 'the Reckoning of the Rising' }, { name: 'the Tide-count' }] } })
    expect(branch.metadata.eventCount).toBe(9)

    // And it lasts: from the list, as the active graph, and after a reload.
    const reloaded = await load()
    await reloaded.respond(request('post', `/graphs/${branch.id}/activate`, {}))
    const active = await reloaded.respond(request('get', '/graphs/active'))
    expect(active.data.data).toMatchObject({ id: branch.id, calendar: { version: 2, primary: 'reckoning' } })
    const byId = await reloaded.respond(request('get', `/graphs/${branch.id}`))
    const world = await reloaded.respond(request('get', '/graphs/graph_vael'))
    expect(byId.data.data.calendar).toEqual(world.data.data.calendar)
    // The main history still has no calendar.
    const main = await reloaded.respond(request('get', '/graphs/graph_engine_age'))
    expect(main.data.data.calendar).toBeUndefined()
  })

  it('adds the world to a tab saved before the recording had it', async () => {
    const { respond } = await load()
    await respond(request('post', '/events', { description: 'Kept', actor: 'a', target: 'b', timestamp: '1850-01-01T00:00:00.000Z' }))
    const saved = JSON.parse(sessionStorage.getItem('althistory-demo') ?? '{}') as { graphs: Record<string, unknown> }
    delete saved.graphs.graph_vael
    sessionStorage.setItem('althistory-demo', JSON.stringify(saved))

    const reloaded = await load()
    expect((await reloaded.respond(request('get', '/events'))).data.data).toHaveLength(20)
    const world = await reloaded.respond(request('get', '/events', undefined, { 'X-Graph-Id': 'graph_vael' }))
    expect(world.data.data).toHaveLength(9)
  })

  it('says plainly when something needs the server', async () => {
    const { respond } = await load()
    const error = await respond(request('post', '/ingest/text', { text: 'On 1 May 1851 the Great Exhibition opened.' })).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AxiosError)
    const response = (error as AxiosError<{ error: { message: string } }>).response
    expect(response?.status).toBe(405)
    expect(response?.data.error.message).toMatch(/^Bringing in history .* needs the althistory server/)
  })
})
