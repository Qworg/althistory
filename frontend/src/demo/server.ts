/**
 * The API, answered in the browser, for the GitHub Pages demo.
 *
 * Two sources, in this order:
 *
 * 1. A live store of each graph's events, arcs and causal links, started from
 *    what the real backend held after seeding (`recording.json`'s `entities`)
 *    and kept in sessionStorage, so a visitor's edits last for the tab and no
 *    longer. Everything that reads or writes those three goes here, so an edit
 *    shows up everywhere the app looks.
 * 2. The real backend's recorded answers (`recording.json`'s `responses`, made
 *    by `media/src/demo/record.ts`) for every other read: graphs, versions,
 *    pressures, export stats. They describe the seeded history, not the
 *    visitor's edits; graph counts are patched from the live store.
 *
 * Branching works too: a branch made in the demo copies its parent's live
 * store under a new graph id, and the graph routes (list, active, branches,
 * versions, activate) answer for it alongside the recorded graphs. A branch's
 * parent at its branch point (`/graphs/:id/data?version=`) is a version the
 * demo holds: the recording, or one it made when it forked an edited graph.
 * A deletion can be undone: the event comes back under its own id.
 *
 * Anything else needs the server (ingestion, export, import, copying,
 * merging, simulation, keys) and is answered with a 405 that says so, which
 * the app shows like any other API error.
 */
import { AxiosError, AxiosHeaders, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios'
import recordingText from './recording.json?raw'
import { DEMO_STATE_KEY, DEMO_UNSUPPORTED, REPO_URL } from './flag'
import { compareInstants, toInstant } from '@althistory/calendar'
import { formatHistoricalDate } from '@/utils/historicalTime'

type Json = Record<string, unknown>

interface DemoEvent extends Json {
  id: string
  description: string
  actor: string
  target: string
  timestamp: string
}

interface DemoArc extends Json {
  id: string
  name: string
  start_time: string
  end_time: string
  level: number
}

interface DemoRelationship extends Json {
  id: string
  cause_event_id: string
  effect_event_id: string
  weight: number
  confidence: number
  evidence: string
  relationship_type: string
}

interface GraphState {
  events: DemoEvent[]
  arcs: DemoArc[]
  relationships: DemoRelationship[]
}

interface Recorded {
  status: number
  body: unknown
}

interface Recording {
  scenario: string
  mainGraphId: string
  branchGraphId: string
  /** The invented world, whose graph carries a calendar. */
  worldGraphId?: string
  /** Deep time, a Gregorian graph that runs far beyond a `Date`'s range. */
  deepGraphId?: string
  entities: Record<string, GraphState>
  responses: Record<string, Recorded>
}

interface DemoState {
  version: number
  active: string
  graphs: Record<string, GraphState>
  /** Branches made in the demo, as the graph routes describe them. */
  madeGraphs: Record<string, Json>
  /**
   * Versions the demo made, by graph and version number: each holds a graph's
   * contents as a branch made here found them (`forkVersion`). A tab saved
   * before these were kept has none.
   */
  versions?: Record<string, Record<string, GraphState>>
  /** Events deleted here, by graph and id, with the links that went with each: what undo brings back. */
  deleted?: Record<string, Record<string, { event: DemoEvent; links: DemoRelationship[]; outsideArc?: boolean }>>
  /** The same for arcs, with the ids of what each held, and for links. */
  deletedArcs?: Record<string, Record<string, { arc: DemoArc; events: Array<{ id: string; timestamp: string }>; childArcs: string[] }>>
  deletedLinks?: Record<string, Record<string, DemoRelationship>>
  /** The pressures kept in each graph, and those removed again. */
  keptPressures?: Record<string, Json[]>
  removedPressures?: Record<string, Json[]>
  nextId: number
}

interface Reply {
  status: number
  body: unknown
}

const recording = JSON.parse(recordingText) as Recording
const STATE_VERSION = 2

/** The graph the app last showed (`demo/install.ts` sets it for `?start=…`). */
function startingGraph(): string {
  try {
    const remembered = localStorage.getItem('active_graph_id')
    if (remembered && recording.entities[remembered]) return remembered
  } catch {
    // No storage: start on the main history.
  }
  return recording.mainGraphId
}

function initialState(): DemoState {
  return {
    version: STATE_VERSION,
    active: startingGraph(),
    graphs: structuredClone(recording.entities),
    madeGraphs: {},
    versions: {},
    nextId: 1,
  }
}

function load(): DemoState {
  try {
    const raw = sessionStorage.getItem(DEMO_STATE_KEY)
    if (raw) {
      const saved = JSON.parse(raw) as DemoState
      if (saved.version === STATE_VERSION) {
        // A tab saved before a re-recording added a graph (Vael, deep time)
        // gets it as recorded, alongside its own edits.
        for (const [id, graph] of Object.entries(recording.entities)) saved.graphs[id] ??= structuredClone(graph)
        if (saved.graphs[saved.active]) return saved
      }
    }
  } catch {
    // Storage unavailable or corrupt: start from the recording.
  }
  return initialState()
}

const state = load()
for (const graph of Object.values(state.graphs)) normalizeArcs(graph)
// A branch made in a tab saved before the demo kept versions names its parent's
// `version` counter, a version the demo does not hold. It is taken as having no
// branch point (the app then measures it against the parent as it is), so a
// later fork that makes that version cannot change what the branch started from.
for (const made of Object.values(state.madeGraphs)) {
  const point = made.branchPoint
  if (typeof point === 'number' && !contentsAt(String(made.parentGraphId), point)) made.branchPoint = null
}

function save(): void {
  try {
    sessionStorage.setItem(DEMO_STATE_KEY, JSON.stringify(state))
  } catch {
    // The demo still works for this page view without storage.
  }
}

function newId(prefix: string): string {
  const id = `${prefix}_demo_${state.nextId}`
  state.nextId += 1
  return id
}

/* --------------------------------------------------------------- replies --- */

const ok = (data: unknown, status = 200): Reply => ({ status, body: { success: true, data } })

const notFound = (what: string): Reply => ({
  status: 404,
  body: { success: false, error: { code: 'NOT_FOUND', message: `${what} not found` } },
})

const badRequest = (message: string): Reply => ({
  status: 400,
  body: { success: false, error: { code: 'VALIDATION_ERROR', message } },
})

/** What a request the demo cannot answer was trying to do, in the app's words. */
function describe(method: string, path: string): string {
  if (path.startsWith('/ingest')) return 'Bringing in history from text, Wikipedia or Wikidata'
  if (path.startsWith('/export')) return 'Exporting a graph'
  if (path.startsWith('/import')) return 'Importing an export file'
  if (path.startsWith('/graphs/copy')) return 'Copying a graph'
  if (path.includes('/merge')) return 'Merging branches'
  if (path.includes('/rollback')) return 'Restoring a version'
  if (path.endsWith('/data')) return 'Reading a graph as it stood at an earlier version'
  if (path.includes('simulat')) return 'Simulating forward'
  if (path.startsWith('/causal/suggestions')) return 'Suggesting links'
  if (path.startsWith('/inference')) return 'Running the analysis again'
  if (path.startsWith('/generate')) return 'Generating history'
  if (path.startsWith('/validate')) return 'Checking a history'
  if (path.startsWith('/keys')) return 'Managing API keys'
  if (path.startsWith('/graphs') && method === 'DELETE') return 'Deleting a graph'
  if (path.startsWith('/graphs') && method !== 'GET') return 'Creating or changing graphs'
  return 'This'
}

function unsupported(method: string, path: string): Reply {
  const message =
    `${describe(method, path)} needs the althistory server, and this demo runs entirely in your browser. ` +
    `Run althistory on your own machine to try it: ${REPO_URL}`
  // 405, not 501: the app shows a 4xx answer's own message ("needs the
  // server"), while a 5xx reads as "failed on the server, try again", which
  // would send the visitor round in circles. 401/403/404/429 each mean
  // something specific to the app, so they are out too.
  return { status: 405, body: { success: false, message, error: { code: DEMO_UNSUPPORTED, message } } }
}

/* ------------------------------------------------------------- recording --- */

function recordedReply(method: string, path: string, query: string, graph: string): Reply | undefined {
  const exact = recording.responses[`${method} ${path}${query ? `?${query}` : ''} @${graph}`]
  if (exact) return withLiveCounts(exact)
  // Same route with other parameters, preferring the same graph.
  let other: Recorded | undefined
  for (const [key, value] of Object.entries(recording.responses)) {
    const at = key.lastIndexOf(' @')
    const head = key.slice(0, at)
    if (head !== `${method} ${path}` && !head.startsWith(`${method} ${path}?`)) continue
    if (key.slice(at + 2) === graph) return withLiveCounts(value)
    other ??= value
  }
  return other ? withLiveCounts(other) : undefined
}

/** A recorded graph still says how many events it had when it was recorded. */
function withLiveCounts(recorded: Recorded): Reply {
  return patchCounts({ status: recorded.status, body: structuredClone(recorded.body) })
}

/** Rewrites every graph's counts in a reply from the live store. */
function patchCounts(reply: Reply): Reply {
  const body = reply.body
  const patch = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(patch)
    if (!node || typeof node !== 'object') return
    const object = node as Json
    const live = typeof object.id === 'string' ? state.graphs[object.id] : undefined
    const metadata = object.metadata
    if (live && metadata && typeof metadata === 'object') {
      Object.assign(metadata, {
        eventCount: live.events.length,
        arcCount: live.arcs.length,
        relationshipCount: live.relationships.length,
      })
    }
    Object.values(object).forEach(patch)
  }
  patch(body)
  return reply
}

/* ---------------------------------------------------------------- graphs --- */

/** A graph as the graph routes describe it: recorded, or made in the demo. */
function graphObject(id: string): Json | undefined {
  const made = state.madeGraphs[id]
  if (made) return structuredClone(made)
  const recorded = recording.responses[`GET /graphs/${id} @${id}`]?.body as { data?: Json } | undefined
  return recorded?.data ? structuredClone(recorded.data) : undefined
}

/** The recorded graph whose answers stand in for a branch made in the demo. */
function recordedAncestor(id: string): string {
  let current = id
  for (let hops = 0; hops < 50 && state.madeGraphs[current]; hops++) {
    current = String(state.madeGraphs[current]?.parentGraphId ?? recording.mainGraphId)
  }
  return recording.entities[current] ? current : recording.mainGraphId
}

const madeChildren = (parent: string): Json[] =>
  Object.values(state.madeGraphs)
    .filter((g) => g.parentGraphId === parent)
    .map((g) => structuredClone(g))

function graphs(method: string, path: string, params: URLSearchParams, body: Json): Reply | undefined {
  // The demo has no server, so no language model.
  if (path === '/health' && method === 'GET') return { status: 200, body: { status: 'ok', languageModel: { configured: false } } }
  if (path === '/graphs' && method === 'GET') {
    // Nothing is deleted here, and none of the graphs is archived.
    if ((params.get('status') ?? 'active') !== 'active') return ok([])
    const recorded = recordedReply('GET', '/graphs', '', recording.mainGraphId)
    const list = ((recorded?.body as { data?: Json[] } | undefined)?.data ?? []).concat(Object.values(state.madeGraphs))
    return patchCounts(ok(list))
  }
  if (path === '/graphs/active' && method === 'GET') {
    const active = graphObject(state.active)
    return active ? patchCounts(ok(active)) : notFound('Graph')
  }
  const match = /^\/graphs\/([^/]+)(\/[a-z]+)?$/.exec(path)
  if (!match) return undefined
  const id = decodeURIComponent(match[1] ?? '')
  const action = match[2] ?? ''
  if (id === 'copy' || !state.graphs[id]) return undefined
  const made = Boolean(state.madeGraphs[id])

  if (action === '' && method === 'GET') return patchCounts(ok(graphObject(id)))
  if (action === '/activate' && method === 'POST') {
    state.active = id
    return patchCounts(ok(graphObject(id)))
  }
  if (action === '/branches' && method === 'GET') {
    const recorded = made ? undefined : recording.responses[`GET /graphs/${id}/branches @${id}`]
    const list = (((recorded?.body as { data?: Json[] } | undefined)?.data ?? []) as Json[]).concat(madeChildren(id))
    return patchCounts(ok(list))
  }
  if (action === '/versions' && method === 'GET' && made) {
    const graph = state.madeGraphs[id] as Json
    const parent = graphObject(String(graph.parentGraphId))
    return ok([
      {
        graphId: id,
        version: MADE_GRAPH_VERSION,
        timestamp: graph.createdAt,
        parentVersion: null,
        operation: 'create',
        description: `Branched from “${String(parent?.name ?? 'its parent')}”`,
        changes: { added: [], modified: [], deleted: [] },
        treeHash: '',
      },
    ])
  }
  if (action === '/branch' && method === 'POST') {
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name) return badRequest('A branch needs a name')
    const parent = graphObject(id)
    if (!parent) return notFound('Graph')
    const now = new Date().toISOString()
    const branchId = newId('graph')
    // As the server: the fork point is a version of the parent that holds what the branch copies.
    const { version } = body
    if (version !== undefined) {
      const head = headVersion(id)
      if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) {
        return badRequest('Version must be a non-negative integer')
      }
      if (head === null || version > head) return notFound(`Version ${version} of the graph`)
    }
    const branchPoint = typeof version === 'number' ? version : forkVersion(id)
    const start = contentsAt(id, branchPoint)
    // A version the recording does not hold (one before the newest).
    if (!start) return unsupported(method, `${path}/data`)
    state.graphs[branchId] = start
    // The kept pressures whose events that version holds.
    const held = new Set(start.events.map((event) => event.id))
    ;(state.keptPressures ??= {})[branchId] = structuredClone(
      (state.keptPressures[id] ?? []).filter((pressure) => ((pressure.evidence_event_ids ?? []) as string[]).every((event) => held.has(event)))
    )
    // Its own first version (the one its version list shows) is that copy.
    ;(state.versions ??= {})[branchId] = { [MADE_GRAPH_VERSION]: structuredClone(start) }
    state.madeGraphs[branchId] = {
      ...parent,
      id: branchId,
      name,
      description: typeof body.description === 'string' ? body.description : '',
      createdAt: now,
      updatedAt: now,
      version: 1,
      parentGraphId: id,
      branchPoint,
      status: 'active',
    }
    return patchCounts(ok(graphObject(branchId), 201))
  }
  return undefined
}

/* -------------------------------------------------------------- versions --- */

/** The version a branch made in the demo has, as its version list says. */
const MADE_GRAPH_VERSION = 1

/** The newest version the recording lists for a recorded graph: what `recording.entities` holds. */
function recordedHead(id: string): number | null {
  let head: number | null = null
  for (const [key, value] of Object.entries(recording.responses)) {
    if (!key.startsWith(`GET /graphs/${id}/versions`)) continue
    for (const version of ((value.body as { data?: Array<{ version?: unknown }> } | undefined)?.data ?? [])) {
      if (typeof version.version === 'number' && (head === null || version.version > head)) head = version.version
    }
  }
  return head
}

/** A graph's latest version: the recording's newest, or a newer one the demo made. */
function headVersion(id: string): number | null {
  const made = Object.keys(state.versions?.[id] ?? {}).map(Number)
  const recorded = recordedHead(id)
  const all = recorded === null ? made : [...made, recorded]
  return all.length > 0 ? Math.max(...all) : null
}

/** A graph's events, arcs and links at a version, when the demo holds that version. */
function contentsAt(id: string, version: number): GraphState | undefined {
  const made = state.versions?.[id]?.[String(version)]
  if (made) return structuredClone(made)
  const recorded = recording.entities[id]
  if (!recorded || version !== recordedHead(id)) return undefined
  // As the live store was started from it: arcs in the server's shape.
  const contents = structuredClone(recorded)
  normalizeArcs(contents)
  return contents
}

/**
 * The version of a graph that a branch made from it now starts from: its
 * latest, when that is what it holds; otherwise a new version holding the
 * visitor's edits since (the demo does not version each edit, as the server
 * does, so it makes the version a fork needs when it forks).
 */
function forkVersion(id: string): number {
  const now = state.graphs[id] as GraphState
  const head = headVersion(id)
  const atHead = head === null ? undefined : contentsAt(id, head)
  if (head !== null && atHead && JSON.stringify(atHead) === JSON.stringify(now)) return head
  const next = (head ?? -1) + 1
  ;((state.versions ??= {})[id] ??= {})[String(next)] = structuredClone(now)
  return next
}

/**
 * `GET /graphs/:id/data?version=`: a graph's contents at a version, as the app
 * reads a branch's parent at its branch point. With no version, the graph as
 * it stands. The pressures are the ones kept, as the server's are.
 */
function graphData(method: string, path: string, params: URLSearchParams): Reply | undefined {
  const match = /^\/graphs\/([^/]+)\/data$/.exec(path)
  if (!match || method !== 'GET') return undefined
  const id = decodeURIComponent(match[1] ?? '')
  if (!state.graphs[id]) return notFound('Graph')
  const asked = params.get('version')
  let contents: GraphState | undefined = state.graphs[id]
  if (asked !== null) {
    const version = /^\d+$/.test(asked) ? Number(asked) : NaN
    if (!Number.isSafeInteger(version)) return badRequest('Version must be a non-negative integer')
    const head = headVersion(id)
    if (head === null || version > head) return notFound(`Version ${version} of the graph`)
    contents = contentsAt(id, version)
    // A version the recording does not hold (one before the newest).
    if (!contents) return unsupported(method, path)
  }
  const pressures = keptNow(id)
  return {
    status: 200,
    body: {
      success: true,
      data: { events: contents.events, arcs: contents.arcs, relationships: contents.relationships, pressures },
      counts: {
        events: contents.events.length,
        arcs: contents.arcs.length,
        relationships: contents.relationships.length,
        pressures: pressures.length,
      },
    },
  }
}

/* ------------------------------------------------------------ live store --- */

function list<T>(items: T[], params: URLSearchParams, extra: Json = {}): Reply {
  const limit = Math.max(1, Number(params.get('limit') ?? 50) || 50)
  const offset = Math.max(0, Number(params.get('offset') ?? 0) || 0)
  return {
    status: 200,
    body: {
      success: true,
      data: items.slice(offset, offset + limit),
      pagination: { limit, offset, total: items.length, hasMore: offset + limit < items.length },
      ...extra,
    },
  }
}

// By the moment, not the text: "-000100…" is before "-000043…", and "+300000…" after "2000…".
const byTime = (a: DemoEvent, b: DemoEvent) => compareInstants(toInstant(a.timestamp), toInstant(b.timestamp))

function events(method: string, path: string, params: URLSearchParams, body: Json, graph: GraphState, graphId: string): Reply | undefined {
  if (path === '/events' && method === 'GET') {
    const actor = params.get('actor')
    const target = params.get('target')
    // A window of time, both ends included, as the route takes it: only with both.
    const startTime = params.get('startTime')
    const endTime = params.get('endTime')
    const window = startTime && endTime ? { start: toInstant(startTime), end: toInstant(endTime) } : null
    const inWindow = (e: DemoEvent) => {
      if (!window) return true
      const at = toInstant(e.timestamp)
      return compareInstants(window.start, at) <= 0 && compareInstants(at, window.end) <= 0
    }
    const found = graph.events
      .filter((e) => (!actor || e.actor === actor) && (!target || e.target === target) && inWindow(e))
      .sort(byTime)
    return list(found, params, { filters: { actor, target, timeRange: window ? { startTime, endTime } : null } })
  }
  if (path === '/events' && method === 'POST') {
    if (typeof body.description !== 'string' || typeof body.timestamp !== 'string') {
      return badRequest('An event needs a description and a date')
    }
    const now = new Date().toISOString()
    const event: DemoEvent = {
      actor: '',
      target: '',
      ...body,
      id: newId('event'),
      description: body.description,
      timestamp: body.timestamp,
      created_at: now,
      updated_at: now,
    } as DemoEvent
    graph.events.push(event)
    return ok(event, 201)
  }
  const restore = /^\/events\/([^/]+)\/restore$/.exec(path)
  if (restore && method === 'POST') return restoreEvent(decodeURIComponent(restore[1] ?? ''), graphId, graph)
  const match = /^\/events\/([^/]+)$/.exec(path)
  if (!match) return undefined
  const id = decodeURIComponent(match[1] ?? '')
  const index = graph.events.findIndex((e) => e.id === id)
  if (index < 0) return notFound('Event')
  if (method === 'GET') return ok(graph.events[index])
  if (method === 'PUT' || method === 'PATCH') {
    const updated = { ...graph.events[index], ...body, id, updated_at: new Date().toISOString() } as DemoEvent
    graph.events[index] = updated
    return ok(updated)
  }
  if (method === 'DELETE') {
    const [event] = graph.events.splice(index, 1)
    const touches = (r: DemoRelationship) => r.cause_event_id === id || r.effect_event_id === id
    // Kept, to be taken back by the restore route.
    ;((state.deleted ??= {})[graphId] ??= {})[id] = { event: event as DemoEvent, links: graph.relationships.filter(touches), outsideArc: !coversEvent(graph.arcs.find((arc) => arc.id === arcOf(event as DemoEvent)), event as DemoEvent) }
    graph.relationships = graph.relationships.filter((r) => !touches(r))
    return ok({ id, deleted: true })
  }
  return undefined
}

/** Whether an event lies within an arc's dates. */
function coversEvent(arc: DemoArc | undefined, event: DemoEvent): boolean {
  if (!arc) return false
  const at = toInstant(event.timestamp)
  return compareInstants(toInstant(arc.start_time), at) <= 0 && compareInstants(at, toInstant(arc.end_time)) <= 0
}

/** `POST /events/:id/restore`: a deleted event back under its own id, with the links it still can have. */
function restoreEvent(id: string, graphId: string, graph: GraphState): Reply {
  if (graph.events.some((e) => e.id === id)) return { status: 409, body: { error: `Event ${id} is in the graph: there is nothing to restore` } }
  const deleted = state.deleted?.[graphId]?.[id]
  if (!deleted) return notFound('Event')
  const event = structuredClone(deleted.event)
  const metadata = (event.metadata ?? {}) as Json
  const arc = graph.arcs.find((a) => a.id === metadata.arcId)
  // An event may be put in an arc whose dates it lies outside of: that is no reason to take it out.
  const stays = arc && (deleted.outsideArc || coversEvent(arc, event))
  const releasedFromArc = metadata.arcId && !stays ? String(metadata.arcId) : undefined
  if (releasedFromArc) {
    delete metadata.arcId
    event.metadata = metadata
  }
  graph.events.push(event)
  const has = (end: string) => graph.events.some((e) => e.id === end)
  const back = deleted.links.filter((r) => has(r.cause_event_id) && has(r.effect_event_id))
  graph.relationships.push(...structuredClone(back))
  const lostLinks = deleted.links
    .filter((r) => !back.includes(r))
    .map((r) => ({
      id: r.id,
      causeEventId: r.cause_event_id,
      effectEventId: r.effect_event_id,
      reason: 'the event at the other end no longer exists',
    }))
  delete state.deleted?.[graphId]?.[id]
  return ok({ event, links: back.map((r) => r.id), lostLinks, ...(releasedFromArc ? { releasedFromArc } : {}) }, 201)
}

/** The parent an arc names, however it names it (the field, or the metadata's `parentArcId`). */
function parentOf(arc: Json): string | undefined {
  const field = arc.parent_arc_id
  if (typeof field === 'string' && field) return field
  const recorded = (arc.metadata as Json | undefined)?.parentArcId
  return typeof recorded === 'string' && recorded ? recorded : undefined
}

/** Set every arc below `rootId` to its parent's level + 1 (a seen-set keeps a cycle finite). */
function relevel(graph: GraphState, rootId: string): void {
  const seen = new Set<string>([rootId])
  const queue = [rootId]
  while (queue.length > 0) {
    const next = queue.shift()
    const parent = graph.arcs.find((arc) => arc.id === next)
    if (!parent) continue
    for (const arc of graph.arcs) {
      if (seen.has(arc.id) || parentOf(arc) !== parent.id) continue
      seen.add(arc.id)
      arc.level = parent.level + 1
      queue.push(arc.id)
    }
  }
}

/** Why an arc cannot sit where it says (as the server refuses it), or null when it fits. */
function misplaced(graph: GraphState, arc: Json, id: string | undefined): string | null {
  const parentId = parentOf(arc)
  const level = arc.level as number
  if (!parentId) return level > 0 ? 'An arc with no parent is top level (level 0)' : null
  if (parentId === id) return 'An arc cannot be its own parent'
  const parent = graph.arcs.find((candidate) => candidate.id === parentId)
  if (!parent) return 'The parent is not an arc of this graph'
  // Its own descendants cannot be its parent.
  const seen = new Set<string>()
  for (let up: DemoArc | undefined = parent; up && !seen.has(up.id); up = graph.arcs.find((candidate) => candidate.id === parentOf(up!))) {
    if (up.id === id) return 'An arc cannot be placed under one of its own descendants'
    seen.add(up.id)
  }
  if (level !== parent.level + 1) return `A child of a level ${parent.level} arc is level ${parent.level + 1}`
  const [start, end] = [toInstant(arc.start_time as string), toInstant(arc.end_time as string)]
  const [from, to] = [toInstant(parent.start_time), toInstant(parent.end_time)]
  if (compareInstants(start, from) < 0 || compareInstants(end, to) > 0) return `An arc must lie within its parent's time span (${parent.start_time} to ${parent.end_time})`
  return null
}

/**
 * Record `parent` (or none) on `arc` where the server records it: in
 * `metadata.parentArcId`. The server's arc has no parent field, so one named
 * as `parent_arc_id` in a request is not kept as that field.
 */
function setParent(arc: DemoArc, parent: string | null | undefined): void {
  delete (arc as Json).parent_arc_id
  const metadata = { ...((arc.metadata as Json | undefined) ?? {}) }
  if (parent) metadata.parentArcId = parent
  else delete metadata.parentArcId
  arc.metadata = metadata
}

/**
 * The arc as the server shows it (`Arc.toJSON`): its parent in
 * `metadata.parentArcId`, whichever way it was named, and no `parent_arc_id`.
 * The client reads the parent from there (`arcFromServer`), so the demo must
 * not tidy it into the field: that hid the client reading the wrong one (#63).
 */
function canonical(arc: DemoArc): DemoArc {
  const shown = { ...arc }
  setParent(shown, parentOf(arc))
  return shown
}

/**
 * Make a graph's arcs obey the hierarchy, whatever it was recorded or saved with: a parent that is
 * not there, or that makes a cycle, is dropped; an arc with no parent is top level, and its subtree
 * is levelled from it. (An older recording, or a tab's saved state, cannot trap the demo.)
 */
function normalizeArcs(graph: GraphState): void {
  graph.arcs = graph.arcs.map(canonical)
  for (const arc of graph.arcs) {
    const parent = parentOf(arc)
    if (parent && (parent === arc.id || !graph.arcs.some((candidate) => candidate.id === parent))) setParent(arc, null)
  }
  for (const arc of graph.arcs) {
    const seen = new Set<string>([arc.id])
    // Only an arc that is itself on a cycle is cut loose; one that merely leads into a cycle keeps its parent.
    for (let up = parentOf(arc); up; up = parentOf(graph.arcs.find((candidate) => candidate.id === up) ?? {})) {
      if (up === arc.id) {
        setParent(arc, null)
        break
      }
      if (seen.has(up)) break
      seen.add(up)
    }
  }
  for (const arc of graph.arcs) {
    if (parentOf(arc)) continue
    arc.level = 0
    relevel(graph, arc.id)
  }
}

function arcs(method: string, path: string, params: URLSearchParams, body: Json, graphId: string, graph: GraphState): Reply | undefined {
  const sorted = () => [...graph.arcs].sort((a, b) => a.level - b.level || compareInstants(toInstant(a.start_time), toInstant(b.start_time)))
  if (path === '/arcs' && method === 'GET') return list(sorted(), params, { filters: { level: null, timeRange: null } })
  if (path === '/arcs' && method === 'POST') {
    if (typeof body.name !== 'string' || typeof body.start_time !== 'string' || typeof body.end_time !== 'string') {
      return badRequest('An arc needs a name, a start and an end')
    }
    // As the server: an arc with no parent is top level, a child is one level below its parent.
    const parent = parentOf(body) ? graph.arcs.find((candidate) => candidate.id === parentOf(body)) : undefined
    const arc = canonical({ ...body, level: typeof body.level === 'number' ? body.level : parent ? parent.level + 1 : 0, id: newId('arc') } as DemoArc)
    const problem = misplaced(graph, arc, undefined)
    if (problem) return badRequest(problem)
    graph.arcs.push(arc)
    return ok(arc, 201)
  }
  const restore = /^\/arcs\/([^/]+)\/restore$/.exec(path)
  if (restore && method === 'POST') return restoreArc(decodeURIComponent(restore[1] ?? ''), graphId, graph)
  const match = /^\/arcs\/([^/]+)$/.exec(path)
  if (!match) return undefined
  const id = decodeURIComponent(match[1] ?? '')
  const index = graph.arcs.findIndex((a) => a.id === id)
  if (index < 0) return notFound('Arc')
  if (method === 'GET') return ok(graph.arcs[index])
  if (method === 'PUT' || method === 'PATCH') {
    const old = graph.arcs[index]!
    const merged = { ...old, ...body, id } as DemoArc
    // The parent the edit names, by the field or the metadata (null or empty clears it); one it does not name stays.
    const bodyMeta = body.metadata as Json | undefined
    const names = 'parent_arc_id' in body || (bodyMeta !== undefined && 'parentArcId' in bodyMeta)
    const named = 'parent_arc_id' in body ? parentOf({ parent_arc_id: body.parent_arc_id }) : parentOf({ metadata: { parentArcId: bodyMeta?.parentArcId } })
    const requested = typeof body.level === 'number' ? body.level : undefined
    const oldParent = parentOf(old)
    // Level 0 promotes (the same edit naming a new parent is a contradiction the check below refuses).
    let newParent = names ? named : oldParent
    if (requested === 0 && !(named && named !== oldParent)) newParent = undefined
    const updated = { ...merged }
    setParent(updated, newParent)
    // An edit that moves an arc without a level puts it one below its new parent (the top, with none).
    if (requested === undefined && newParent !== oldParent) {
      const target = newParent ? graph.arcs.find((candidate) => candidate.id === newParent) : undefined
      updated.level = target ? target.level + 1 : 0
    }
    // Only what the edit changes is judged: an arc stored out of place can still be renamed.
    // (Dates are compared as moments: "…:00Z" and "….000Z" are the same one.)
    const sameMoment = (a: unknown, b: unknown): boolean => compareInstants(toInstant(a as string), toInstant(b as string)) === 0
    const spanChanged = !sameMoment(updated.start_time, old.start_time) || !sameMoment(updated.end_time, old.end_time)
    const changed = newParent !== oldParent || updated.level !== old.level || spanChanged
    let problem = changed ? misplaced(graph, updated, id) : null
    // A span that no longer holds one of its children is refused too, as the server does.
    if (!problem && spanChanged) {
      const [from, to] = [toInstant(updated.start_time), toInstant(updated.end_time)]
      // (A child whose dates cannot be read is skipped, as the server's check skips it.)
      const outside = (child: DemoArc): boolean => {
        const [start, end] = [toInstant(child.start_time), toInstant(child.end_time)]
        return !Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime()) && (compareInstants(start, from) < 0 || compareInstants(end, to) > 0)
      }
      const orphaned = graph.arcs.find((child) => child.id !== id && parentOf(child) === id && outside(child))
      if (orphaned) problem = `An arc must contain its child arcs: "${orphaned.name}" (${orphaned.start_time} to ${orphaned.end_time}) would fall outside it`
    }
    if (problem) return badRequest(problem)
    const moved = updated.level !== old.level || newParent !== oldParent
    graph.arcs[index] = updated
    // Its subtree moves with it.
    if (moved) relevel(graph, id)
    return ok(updated)
  }
  if (method === 'DELETE') {
    // Its child arcs are kept: they move up to its parent (or the top), each with its subtree.
    const [gone] = graph.arcs.splice(index, 1)
    const grandparent = gone ? parentOf(gone) : undefined
    // Kept, to be taken back by the restore route.
    ;((state.deletedArcs ??= {})[graphId] ??= {})[id] = {
      arc: structuredClone(gone as DemoArc),
      events: graph.events.filter((event) => arcOf(event) === id).map(({ id: eventId, timestamp }) => ({ id: eventId, timestamp })),
      childArcs: graph.arcs.filter((arc) => parentOf(arc) === id).map((arc) => arc.id),
    }
    const above = grandparent ? graph.arcs.find((arc) => arc.id === grandparent) : undefined
    for (const arc of graph.arcs) {
      if (parentOf(arc) !== id) continue
      setParent(arc, above ? above.id : null)
      arc.level = above ? above.level + 1 : 0
      relevel(graph, arc.id)
    }
    // Its events stay, without it.
    for (const event of graph.events) {
      const metadata = event.metadata as Json | undefined
      if (metadata && (metadata.arcId === id || metadata.arc_id === id)) {
        const rest = { ...metadata }
        delete rest.arcId
        delete rest.arc_id
        event.metadata = rest
      }
    }
    return ok({ id, deleted: true })
  }
  return undefined
}

/** The arc an event is assigned to. */
function arcOf(event: DemoEvent): unknown {
  const metadata = event.metadata as Json | undefined
  return metadata?.arcId ?? metadata?.arc_id
}

/** `POST /arcs/:id/restore`: a deleted arc back under its own id, with what it held and nobody has moved since. */
function restoreArc(id: string, graphId: string, graph: GraphState): Reply {
  if (graph.arcs.some((a) => a.id === id)) return { status: 409, body: { error: `Arc ${id} is in the graph: there is nothing to restore` } }
  const deleted = state.deletedArcs?.[graphId]?.[id]
  if (!deleted) return notFound('Arc')
  const arc = structuredClone(deleted.arc)
  const covers = (outer: DemoArc, from: string, to: string) =>
    compareInstants(toInstant(outer.start_time), toInstant(from)) <= 0 && compareInstants(toInstant(to), toInstant(outer.end_time)) <= 0
  const wasUnder = parentOf(arc)
  const above = graph.arcs.find((a) => a.id === wasUnder)
  const parent = above && covers(above, arc.start_time, arc.end_time) ? above : undefined
  setParent(arc, parent ? parent.id : null)
  arc.level = parent ? parent.level + 1 : 0
  graph.arcs.push(arc)
  /** Whether the arc is, by now, under this one. */
  const under = (other: string) => {
    for (let up = parent, steps = 0; up && steps < graph.arcs.length; up = graph.arcs.find((a) => a.id === parentOf(up!)), steps += 1) if (up.id === other) return true
    return false
  }
  const leftChildArcs: Array<{ id: string; reason: string }> = []
  const childArcs = deleted.childArcs.filter((childId) => {
    const child = graph.arcs.find((a) => a.id === childId)
    const reason = !child
      ? 'it no longer exists'
      : parentOf(child) !== wasUnder || under(childId)
        ? 'it was moved to another place since'
        : covers(arc, child.start_time, child.end_time)
          ? null
          : 'its dates no longer lie within the arc'
    if (reason || !child) {
      leftChildArcs.push({ id: childId, reason: reason ?? '' })
      return false
    }
    setParent(child, id)
    return true
  })
  relevel(graph, id)
  const leftEvents: Array<{ id: string; reason: string }> = []
  const events = deleted.events.flatMap(({ id: eventId, timestamp }) => {
    const event = graph.events.find((e) => e.id === eventId)
    const reason = !event
      ? 'it no longer exists'
      : arcOf(event)
        ? 'it is in another arc now'
        : event.timestamp === timestamp || covers(arc, event.timestamp, event.timestamp)
          ? null
          : 'its date no longer lies within the arc'
    if (reason || !event) {
      leftEvents.push({ id: eventId, reason: reason ?? '' })
      return []
    }
    event.metadata = { ...((event.metadata ?? {}) as Json), arcId: id }
    return [eventId]
  })
  delete state.deletedArcs?.[graphId]?.[id]
  return ok({ arc, events, childArcs, leftEvents, leftChildArcs, ...(wasUnder && !parent ? { releasedFromParent: wasUnder } : {}) }, 201)
}

interface LinkBody {
  causeEventId?: string
  effectEventId?: string
  relationship?: { type?: string; relationship_type?: string; strength?: number; weight?: number; confidence?: number; evidence?: string }
}

function causal(method: string, path: string, params: URLSearchParams, body: Json, graphId: string, graph: GraphState): Reply | undefined {
  if (path === '/causal/relationships' && method === 'GET') return ok(graph.relationships)
  if (path === '/causal/link') {
    const { causeEventId, effectEventId, relationship = {} } = body as LinkBody
    if (!causeEventId || !effectEventId) return badRequest('A link needs a cause and an effect')
    const cause = graph.events.find((e) => e.id === causeEventId)
    const effect = graph.events.find((e) => e.id === effectEventId)
    if (!cause || !effect) return notFound('Event')
    const named = (body as { id?: string }).id
    // POST refuses a pair that is linked already; PUT and DELETE name the link by id when they have one.
    const index = graph.relationships.findIndex(
      (r) => r.cause_event_id === causeEventId && r.effect_event_id === effectEventId && (method === 'POST' || !named || r.id === named)
    )
    const now = new Date().toISOString()
    if (method === 'POST') {
      // The real server refuses a link without evidence; so does the demo.
      if (typeof relationship.evidence !== 'string' || !relationship.evidence.trim()) {
        return badRequest('evidence is required: say why the cause led to the effect, as a non-empty string')
      }
      if (index >= 0) return { status: 409, body: { success: false, error: { code: 'CONFLICT', message: 'Those events are already linked' } } }
      const link: DemoRelationship = {
        id: newId('link'),
        cause_event_id: causeEventId,
        effect_event_id: effectEventId,
        weight: relationship.strength ?? relationship.weight ?? 0.5,
        confidence: relationship.confidence ?? 0.5,
        evidence: relationship.evidence.trim(),
        relationship_type: relationship.type ?? relationship.relationship_type ?? 'direct',
        created_at: now,
        updated_at: now,
      }
      graph.relationships.push(link)
      return ok({ cause, effect, relationship: { ...link, type: link.relationship_type, strength: link.weight } }, 201)
    }
    if (index < 0) return notFound('Link')
    const current = graph.relationships[index] as DemoRelationship
    if (method === 'PUT') {
      if (relationship.evidence !== undefined && !relationship.evidence.trim()) {
        return badRequest('evidence is required: say why the cause led to the effect, as a non-empty string')
      }
      const updated: DemoRelationship = {
        ...current,
        weight: relationship.weight ?? relationship.strength ?? current.weight,
        confidence: relationship.confidence ?? current.confidence,
        evidence: relationship.evidence ?? current.evidence,
        relationship_type: relationship.type ?? relationship.relationship_type ?? current.relationship_type,
        updated_at: now,
      }
      graph.relationships[index] = updated
      return ok({ cause, effect, relationship: updated })
    }
    if (method === 'DELETE') {
      graph.relationships.splice(index, 1)
      // Kept, to be taken back by the restore route.
      ;((state.deletedLinks ??= {})[graphId] ??= {})[current.id] = current
      return ok({ deleted: true })
    }
    return undefined
  }
  const restore = /^\/causal\/link\/([^/]+)\/restore$/.exec(path)
  if (restore && method === 'POST') {
    const id = decodeURIComponent(restore[1] ?? '')
    if (graph.relationships.some((r) => r.id === id)) return { status: 409, body: { error: `Causal link ${id} is in the graph: there is nothing to restore` } }
    const link = state.deletedLinks?.[graphId]?.[id]
    if (!link) return notFound('Link')
    const [from, to] = [link.cause_event_id, link.effect_event_id].map((end) => graph.events.find((e) => e.id === end))
    if (!from || !to) return { status: 404, body: { error: 'The causal link cannot be restored: one of its events is no longer in the graph' } }
    if (compareInstants(toInstant(from.timestamp), toInstant(to.timestamp)) > 0) return badRequest('Causal paradox detected: the cause cannot occur after its effect')
    graph.relationships.push(link)
    delete state.deletedLinks?.[graphId]?.[id]
    return ok({ relationship: link }, 201)
  }
  const chain = /^\/causal\/chain\/([^/]+)$/.exec(path)
  if (chain && method === 'GET') {
    const startId = decodeURIComponent(chain[1] ?? '')
    const startEvent = graph.events.find((e) => e.id === startId)
    if (!startEvent) return notFound('Event')
    const maxDepth = Math.min(10, Math.max(1, Number(params.get('maxDepth') ?? 3) || 3))
    return ok({ startEvent, causalPaths: causalPaths(graph, startId, maxDepth), maxDepth })
  }
  return undefined
}

/** Every path forward from an event, up to `maxDepth` links long. */
function causalPaths(graph: GraphState, start: string, maxDepth: number) {
  const paths: Array<{
    events: string[]
    relationships: Array<Pick<DemoRelationship, 'weight' | 'evidence' | 'confidence' | 'relationship_type'>>
    total_strength: number
    relationship_weights: number[]
    depth: number
  }> = []
  const walk = (events: string[], links: DemoRelationship[]) => {
    if (links.length >= maxDepth) return
    const last = events[events.length - 1]
    for (const link of graph.relationships) {
      if (link.cause_event_id !== last || events.includes(link.effect_event_id)) continue
      const nextEvents = [...events, link.effect_event_id]
      const nextLinks = [...links, link]
      paths.push({
        events: nextEvents,
        relationships: nextLinks.map(({ weight, evidence, confidence, relationship_type }) => ({
          weight,
          evidence,
          confidence,
          relationship_type,
        })),
        total_strength: nextLinks.reduce((product, l) => product * l.weight, 1),
        relationship_weights: nextLinks.map((l) => l.weight),
        depth: nextLinks.length,
      })
      walk(nextEvents, nextLinks)
    }
  }
  walk([start], [])
  return paths
}

/* ------------------------------------------------------------- pressures --- */

/** The detection's own sentence, and no more: a person's words after it stay (the server's isClusterText). */
const DETECTED_TEXT = (() => {
  const date = '[A-Z][a-z]{2} \\d{1,2}, [\\d,]*\\d(?: BCE| BC)?'
  return new RegExp(`^(\\w+ pressure) detected in cluster (?:on ${date}|from ${date} to ${date})$`)
})()

/** The kept pressures as they stand: resting on the events that are left, and saying so (the server's keptRecord). */
function keptNow(graphId: string): Json[] {
  const events = new Map((state.graphs[graphId]?.events ?? []).map((event) => [String(event.id), event]))
  return (state.keptPressures?.[graphId] ?? []).map((pressure) => {
    const all = (pressure.evidence_event_ids ?? []) as string[]
    const left = all.filter((id) => events.has(id))
    if (left.length === all.length) return pressure
    const times = left.map((id) => toInstant(String(events.get(id)!.timestamp))).sort(compareInstants)
    const [start, end] = [times[0], times[times.length - 1]]
    const [from, to] = [start && formatHistoricalDate(start), end && formatHistoricalDate(end)]
    const words = DETECTED_TEXT.exec(String(pressure.description))?.[1]
    return {
      ...pressure,
      evidence_event_ids: left,
      tentative: pressure.tentative === true || left.length === 0,
      ...{ time_range: start && end ? { start: start.toISOString(), end: end.toISOString() } : undefined },
      ...(words
        ? {
            description:
              from && to
                ? `${words} detected in cluster ${from === to ? `on ${from}` : `from ${from} to ${to}`}`
                : `${words}: none of the events it was found in is left`,
          }
        : {}),
    }
  })
}

/** The pressures of a graph: those kept here, then the recorded suggestions that are not, the surest first. */
function pressuresOf(graphId: string): Json[] {
  const kept = keptNow(graphId)
  const recorded = recordedReply('GET', '/inference/pressures', '', recordedAncestor(graphId))?.body as { data?: Json[] } | undefined
  const eventsOf = (pressure: Json) => (pressure.evidence_event_ids ?? []) as string[]
  const suggested: Json[] = (recorded?.data ?? [])
    // Not suggested again while one is kept that shares half its events, as on the server.
    .filter((pressure) => !kept.some((one) => {
      const [held, found] = [eventsOf(one), eventsOf(pressure)]
      const shared = found.filter((id) => held.includes(id)).length
      return one.pressure_type === pressure.pressure_type && shared * 2 >= found.length
    }))
    .map((pressure) => ({
      ...pressure,
      id: kept.some(({ id }) => id === pressure.id) ? `${String(pressure.id)}_2` : pressure.id,
      status: 'suggested',
      tentative: true,
    }))
  return [...kept, ...suggested].sort((a, b) => Number(b.confidence_score) - Number(a.confidence_score))
}

/** `/inference/pressures`: what the server suggests is what was recorded; keeping one, and taking that back, is live. */
function pressures(method: string, path: string, params: URLSearchParams, body: Json, graphId: string): Reply | undefined {
  if (path === '/inference/pressures' && method === 'GET') {
    const [status, type] = [params.get('status'), params.get('type')]
    const data = pressuresOf(graphId).filter((pressure) => (!status || pressure.status === status) && (!type || pressure.pressure_type === type))
    const limit = Number(params.get('limit') ?? 50)
    return { status: 200, body: { success: true, data: data.slice(0, limit), pagination: { limit, offset: 0, total: data.length, hasMore: data.length > limit } } }
  }
  const kept = ((state.keptPressures ??= {})[graphId] ??= [])
  const removed = ((state.removedPressures ??= {})[graphId] ??= [])
  const conflict: Reply = { status: 409, body: { error: 'The pressure is kept already' } }
  if (path === '/inference/pressures' && method === 'POST') {
    if (kept.some(({ id }) => id === body.id)) return conflict
    const suggested = pressuresOf(graphId).find(({ id }) => id === body.id)
    const pressure = { ...suggested, ...body, status: 'kept', tentative: Number(body.confidence_score) < 0.5 }
    kept.push(pressure)
    return ok(pressure, 201)
  }
  const one = /^\/inference\/pressures\/([^/]+)(\/restore)?$/.exec(path)
  if (!one) return undefined
  const id = decodeURIComponent(one[1] ?? '')
  const [from, to] = one[2] ? [removed, kept] : [kept, removed]
  if (method !== (one[2] ? 'POST' : 'DELETE')) return undefined
  if (one[2] && kept.some((pressure) => pressure.id === id)) return conflict
  const at = from.findIndex((pressure) => pressure.id === id)
  if (at < 0) return notFound('Pressure')
  const [pressure] = from.splice(at, 1)
  to.push(pressure as Json)
  return ok({ pressure }, one[2] ? 201 : 200)
}

/* ---------------------------------------------------------------- router --- */

function route(method: string, path: string, params: URLSearchParams, body: Json, headerGraph: string | undefined): Reply {
  const graphId = headerGraph && state.graphs[headerGraph] ? headerGraph : state.active
  const graph = state.graphs[graphId] as GraphState
  const query = (() => {
    const sorted = new URLSearchParams(params)
    sorted.sort()
    return sorted.toString()
  })()

  const live =
    graphs(method, path, params, body) ??
    graphData(method, path, params) ??
    events(method, path, params, body, graph, graphId) ??
    arcs(method, path, params, body, graphId, graph) ??
    causal(method, path, params, body, graphId, graph) ??
    pressures(method, path, params, body, graphId)
  if (live) {
    if (method !== 'GET') save()
    return live
  }

  if (method === 'GET') {
    // A branch made here answers with what was recorded for its ancestor.
    const recordedPath = path.replace(graphId, recordedAncestor(graphId))
    const recorded = recordedReply(method, recordedPath, query, recordedAncestor(graphId))
    if (recorded) return recorded
  }
  return unsupported(method, path)
}

function headerValue(config: InternalAxiosRequestConfig, name: string): string | undefined {
  const value = AxiosHeaders.from(config.headers).get(name)
  return typeof value === 'string' && value ? value : undefined
}

/** The axios adapter: one request in, one response (or AxiosError) out. */
export async function respond(config: InternalAxiosRequestConfig): Promise<AxiosResponse> {
  const method = (config.method ?? 'get').toUpperCase()
  const url = new URL(config.url ?? '/', 'http://demo.invalid/')
  const path = url.pathname.replace(/^\/api(?=\/)/, '')
  const params = new URLSearchParams(url.search)
  for (const [key, value] of Object.entries((config.params ?? {}) as Record<string, unknown>)) {
    if (value === undefined || value === null) continue
    for (const item of Array.isArray(value) ? value : [value]) params.append(key, String(item))
  }
  let body: Json = {}
  try {
    const raw: unknown = typeof config.data === 'string' && config.data ? JSON.parse(config.data) : config.data
    if (raw && typeof raw === 'object') body = raw as Json
  } catch {
    // A non-JSON body: no write the demo answers takes one.
  }

  const reply = route(method, path, params, body, headerValue(config, 'X-Graph-Id'))
  const response: AxiosResponse = {
    data: structuredClone(reply.body),
    status: reply.status,
    statusText: String(reply.status),
    headers: new AxiosHeaders({ 'content-type': 'application/json' }),
    config,
    request: {},
  }
  const valid = config.validateStatus ? config.validateStatus(reply.status) : reply.status >= 200 && reply.status < 300
  if (!valid) {
    throw new AxiosError(
      `Request failed with status code ${reply.status}`,
      reply.status >= 500 ? AxiosError.ERR_BAD_RESPONSE : AxiosError.ERR_BAD_REQUEST,
      config,
      {},
      response
    )
  }
  return response
}
