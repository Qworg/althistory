import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from '@/services/api'
import { useGlobalStore } from '@/stores/globalStore'
import { setTabGraphId } from '@/services/activeGraph'
import type { Arc, CausalRelationship, Event, InferredPressure } from '@/types'
import { clearMutationQueue, enqueueMutation, getQueuedMutations, removeMutation } from '@/offline/mutationQueue'
import type { QueuedWrite } from '@/offline/waiting'
import * as edits from './graphEdits'

/** A graph as a server holds it: the calls an undo makes, on maps. */
const events = new Map<string, Event>()
const arcs = new Map<string, Arc>()
const links = new Map<string, CausalRelationship>()
/** What was deleted, as the version history keeps it. */
const deleted = new Map<string, { event?: Event; arc?: Arc; link?: CausalRelationship; links: string[]; events: string[]; childArcs: string[] }>()
const ctx = { graphId: 'g1' }
let made = 0
const gone = () => Object.assign(new Error('not found'), { status: 404 })
const there = () => Object.assign(new Error('there is nothing to restore'), { status: 409 })
const held = <T,>(map: Map<string, T>, id: string): T => {
  const value = map.get(id)
  if (!value) throw gone()
  return value
}

const event = (id: string, over: Partial<Event> = {}): Event => ({
  id,
  description: `Event ${id}`,
  actor: 'A',
  target: 'B',
  timestamp: '1900-01-01T00:00:00.000Z',
  created_at: '',
  updated_at: '',
  metadata: {},
  ...over,
})
const arc = (id: string, over: Partial<Arc> = {}): Arc => ({
  id,
  name: `Arc ${id}`,
  description: '',
  start_time: '1890-01-01T00:00:00.000Z',
  end_time: '1910-01-01T00:00:00.000Z',
  level: 0,
  parent_arc_id: null,
  created_at: '',
  updated_at: '',
  ...over,
})
const link = (id: string, cause: string, effect: string, over: Partial<CausalRelationship> = {}): CausalRelationship => ({
  id,
  cause_event_id: cause,
  effect_event_id: effect,
  weight: 0.5,
  evidence: 'e',
  confidence: 0.7,
  relationship_type: 'direct',
  created_at: '',
  updated_at: '',
  ...over,
})

beforeEach(() => {
  setTabGraphId('g1')
  events.clear()
  arcs.clear()
  links.clear()
  deleted.clear()
  useGlobalStore.setState({ errors: [] })
  vi.spyOn(apiClient.events, 'getById').mockImplementation(async (id) => held(events, id))
  vi.spyOn(apiClient.events, 'update').mockImplementation(async (id, data) => {
    const next = { ...held(events, id), ...data }
    // As the server does: a date sent without metadata is taken for a day.
    if (data.timestamp !== undefined && data.metadata === undefined) {
      next.metadata = { ...next.metadata }
      delete next.metadata.datePrecision
      delete next.metadata.dateCalendar
    }
    events.set(id, next)
    return next
  })
  vi.spyOn(apiClient.events, 'create').mockImplementation(async (data) => {
    const next = event(`new-${++made}`, data)
    events.set(next.id, next)
    return next
  })
  vi.spyOn(apiClient.events, 'delete').mockImplementation(async (id) => {
    const touching = [...links.values()].filter((other) => other.cause_event_id === id || other.effect_event_id === id)
    for (const other of touching) deleted.set(other.id, { link: other, links: [], events: [], childArcs: [] })
    deleted.set(id, { event: held(events, id), links: touching.map((other) => other.id), events: [], childArcs: [] })
    events.delete(id)
    for (const other of touching) links.delete(other.id)
  })
  vi.spyOn(apiClient.events, 'restore').mockImplementation(async (id) => {
    if (events.has(id)) throw there()
    const was = held(deleted, id)
    events.set(id, was.event!)
    const back = was.links.map((each) => held(deleted, each).link!).filter((each) => events.has(each.cause_event_id) && events.has(each.effect_event_id))
    for (const each of back) links.set(each.id, each)
    const lost = was.links.filter((each) => !links.has(each))
    return { event: was.event!, links: back.map((each) => each.id), lostLinks: lost.map((each) => ({ id: each, causeEventId: '', effectEventId: '', reason: '' })) }
  })
  vi.spyOn(apiClient.events, 'getAll').mockImplementation(async () => [...events.values()])
  vi.spyOn(apiClient.arcs, 'getById').mockImplementation(async (id) => held(arcs, id))
  vi.spyOn(apiClient.arcs, 'getAll').mockImplementation(async () => [...arcs.values()])
  vi.spyOn(apiClient.arcs, 'update').mockImplementation(async (id, data) => {
    const next = { ...held(arcs, id), ...data }
    arcs.set(id, next)
    return next
  })
  vi.spyOn(apiClient.arcs, 'create').mockImplementation(async (data) => {
    const next = arc(`new-${++made}`, { ...data, parent_arc_id: data.parent_arc_id ?? null })
    arcs.set(next.id, next)
    return next
  })
  vi.spyOn(apiClient.arcs, 'delete').mockImplementation(async (id) => {
    const lost = held(arcs, id)
    deleted.set(id, {
      arc: lost,
      links: [],
      events: [...events.values()].filter((each) => each.metadata?.arcId === id).map((each) => each.id),
      childArcs: [...arcs.values()].filter((each) => each.parent_arc_id === id).map((each) => each.id),
    })
    arcs.delete(id)
    for (const child of arcs.values()) if (child.parent_arc_id === id) arcs.set(child.id, { ...child, parent_arc_id: lost.parent_arc_id })
    for (const inside of events.values()) {
      if (inside.metadata?.arcId !== id) continue
      const metadata = { ...inside.metadata }
      delete metadata.arcId
      events.set(inside.id, { ...inside, metadata })
    }
    const { events: unassignedEvents, childArcs: movedChildArcs } = deleted.get(id)!
    return { unassignedEvents, movedChildArcs }
  })
  vi.spyOn(apiClient.arcs, 'restore').mockImplementation(async (id) => {
    if (arcs.has(id)) throw there()
    const was = held(deleted, id)
    arcs.set(id, was.arc!)
    const inside = was.events.filter((each) => events.has(each) && !events.get(each)!.metadata?.arcId)
    for (const each of inside) events.set(each, { ...events.get(each)!, metadata: { ...events.get(each)!.metadata, arcId: id } })
    const children = was.childArcs.filter((each) => arcs.get(each)?.parent_arc_id === was.arc!.parent_arc_id)
    for (const each of children) arcs.set(each, { ...arcs.get(each)!, parent_arc_id: id })
    const left = (all: string[], back: string[]) => all.filter((each) => !back.includes(each)).map((each) => ({ id: each, reason: 'moved' }))
    return { arc: was.arc!, events: inside, childArcs: children, leftEvents: left(was.events, inside), leftChildArcs: left(was.childArcs, children) }
  })
  vi.spyOn(apiClient.causal, 'getRelationships').mockImplementation(async () => [...links.values()])
  vi.spyOn(apiClient.causal, 'createLink').mockImplementation(async (cause, effect, data) => {
    held(events, cause)
    held(events, effect)
    const next = link(`new-${++made}`, cause, effect, data)
    links.set(next.id, next)
    return next
  })
  vi.spyOn(apiClient.causal, 'updateLink').mockImplementation(async (_cause, _effect, data, id) => {
    const next = { ...held(links, id!), ...data }
    links.set(next.id, next)
    return next
  })
  vi.spyOn(apiClient.causal, 'deleteLink').mockImplementation(async (_cause, _effect, id) => {
    deleted.set(id!, { link: held(links, id!), links: [], events: [], childArcs: [] })
    links.delete(id!)
  })
  vi.spyOn(apiClient.causal, 'restoreLink').mockImplementation(async (id) => {
    if (links.has(id)) throw there()
    const was = held(deleted, id).link!
    if (!events.has(was.cause_event_id) || !events.has(was.effect_event_id)) {
      throw Object.assign(new Error('The causal link cannot be restored: one of its events is no longer in the graph'), { status: 404 })
    }
    links.set(id, was)
  })
})

const standsAside = (reason: RegExp) => ({ standAside: expect.stringMatching(reason) })

describe('an event', () => {
  it('that was edited gets its old fields back, and nothing else', async () => {
    const before = event('e-edit', { metadata: { arcId: 'x', datePrecision: 'year' } })
    const after = { ...before, actor: 'C', metadata: { arcId: 'x' } }
    // Someone else has added to it since: not this edit's to touch.
    events.set('e-edit', { ...after, target: 'Theirs', metadata: { arcId: 'x', note: 'theirs' } })
    const entry = edits.eventEdited(ctx, before, after)!

    expect(await entry.undo()).toBe(true)
    expect(events.get('e-edit')).toMatchObject({ actor: 'A', target: 'Theirs', metadata: { arcId: 'x', note: 'theirs', datePrecision: 'year' } })
    expect(await entry.redo()).toBe(true)
    expect(events.get('e-edit')).toMatchObject({ actor: 'C', target: 'Theirs', metadata: { arcId: 'x', note: 'theirs' } })
    expect(events.get('e-edit')!.metadata).not.toHaveProperty('datePrecision')
  })

  it('that was given another date keeps how much of it is known, both ways', async () => {
    const before = event('e-year', { metadata: { datePrecision: 'year', arcId: 'x' } })
    const after = { ...before, timestamp: '1915-01-01T00:00:00.000Z' }
    events.set('e-year', after)
    const entry = edits.eventEdited(ctx, before, after)!
    expect(await entry.undo()).toBe(true)
    expect(events.get('e-year')).toMatchObject({ timestamp: before.timestamp, metadata: { datePrecision: 'year', arcId: 'x' } })
    expect(await entry.redo()).toBe(true)
    expect(events.get('e-year')).toMatchObject({ timestamp: after.timestamp, metadata: { datePrecision: 'year', arcId: 'x' } })
    // Dated to the day elsewhere since: that date is not this edit's.
    events.set('e-year', { ...after, metadata: { arcId: 'x' } })
    expect(await entry.undo()).toEqual(standsAside(/changed elsewhere/))
  })

  it('that was edited is left alone when the same field changed elsewhere since, or it is gone', async () => {
    const before = event('e-raced')
    const entry = edits.eventEdited(ctx, before, { ...before, actor: 'C' })!
    events.set('e-raced', { ...before, actor: 'Theirs' })
    expect(await entry.undo()).toEqual(standsAside(/changed elsewhere/))
    expect(events.get('e-raced')!.actor).toBe('Theirs')
    events.delete('e-raced')
    expect(await entry.undo()).toEqual(standsAside(/no longer exists/))
  })

  it('that was saved unchanged is no change to undo', () => {
    const same = event('e-same')
    expect(edits.eventEdited(ctx, same, { ...same, timestamp: '1900-01-01T00:00:00Z' })).toBeNull()
  })

  it('that was created goes, with its cause link, and both come back', async () => {
    events.set('cause', event('cause'))
    const created = event('e-new', { timestamp: '1901-01-01T00:00:00.000Z' })
    events.set('e-new', created)
    const first = link('l-new', 'cause', 'e-new')
    links.set('l-new', first)
    const entry = edits.eventCreated(ctx, created, first)

    expect(await entry.undo()).toBe(true)
    expect([...events.keys()]).toEqual(['cause'])
    expect(await entry.redo()).toBe(true)
    // The same event and the same link, not copies of them.
    expect(events.get('e-new')).toEqual(created)
    expect([...links.values()]).toEqual([first])
    expect(await entry.undo()).toBe(true)
    expect([...events.keys()]).toEqual(['cause'])
    expect(apiClient.events.create).not.toHaveBeenCalled()
    // Brought back by someone else meanwhile: what the redo is for is done.
    await apiClient.events.restore('e-new')
    expect(await entry.redo()).toBe(true)
  })

  it('that was created, and is deleted for good, stands aside', async () => {
    const entry = edits.eventCreated(ctx, event('e-never'))
    expect(await entry.redo()).toEqual({ standAside: 'Nothing was redone: "Event e-never" could not be brought back, because the graph has no record of its deletion.' })
  })

  it('that was created is kept once someone has linked to it', async () => {
    events.set('other', event('other'))
    const created = event('e-linked')
    events.set('e-linked', created)
    links.set('theirs', link('theirs', 'e-linked', 'other'))
    expect(await edits.eventCreated(ctx, created).undo()).toEqual(standsAside(/changed elsewhere/))
    expect(events.has('e-linked')).toBe(true)
  })

  it('that was created is kept when its own link was edited, or it cannot be seen what links to it', async () => {
    events.set('cause', event('cause'))
    const created = event('e-own')
    events.set('e-own', created)
    const own = link('own', 'cause', 'e-own')
    links.set('own', { ...own, evidence: 'theirs' })
    const entry = edits.eventCreated(ctx, created, own)
    expect(await entry.undo()).toEqual(standsAside(/changed elsewhere/))
    vi.mocked(apiClient.causal.getRelationships).mockRejectedValueOnce(new Error('busy'))
    expect(await entry.undo()).toBe(false)
    expect(events.has('e-own')).toBe(true)
  })
})

describe('an arc', () => {
  it('that was deleted comes back holding what it held', async () => {
    arcs.set('top', arc('top'))
    const mid = arc('mid', { parent_arc_id: 'top' })
    arcs.set('mid', mid)
    arcs.set('leaf', arc('leaf', { parent_arc_id: 'mid' }))
    events.set('inside', event('inside', { metadata: { arcId: 'mid', confidence: 1 } }))
    await apiClient.arcs.delete('mid')
    const entry = edits.arcDeleted(ctx, mid)

    expect(await entry.undo()).toBe(true)
    expect(arcs.get('mid')).toEqual(mid)
    expect(arcs.get('leaf')!.parent_arc_id).toBe('mid')
    expect(events.get('inside')!.metadata).toEqual({ arcId: 'mid', confidence: 1 })
    expect(useGlobalStore.getState().errors).toEqual([])

    // Another event was put in it since: deleting it would let go of that one too.
    events.set('theirs', event('theirs', { metadata: { arcId: 'mid' } }))
    expect(await entry.redo()).toEqual(standsAside(/changed elsewhere/))
    events.set('theirs', event('theirs'))
    expect(await entry.redo()).toBe(true)
    expect(arcs.get('leaf')!.parent_arc_id).toBe('top')
  })

  it('that came back without all it held says so', async () => {
    const top = arc('top')
    arcs.set('top', top)
    arcs.set('leaf', arc('leaf', { parent_arc_id: 'top' }))
    arcs.set('other', arc('other'))
    events.set('inside', event('inside', { metadata: { arcId: 'top' } }))
    await apiClient.arcs.delete('top')
    events.set('inside', event('inside', { metadata: { arcId: 'other' } }))
    expect(await edits.arcDeleted(ctx, top).undo()).toBe(true)
    expect(events.get('inside')!.metadata).toEqual({ arcId: 'other' })
    expect(useGlobalStore.getState().errors.map((e) => e.message)).toEqual([
      'The arc "Arc top" is back, but 1 of the sub-arcs and events it held stays out of it: moved, changed or deleted since.',
    ])
  })

  it('that was created is kept once a sub-arc was put in it', async () => {
    const created = arc('made')
    arcs.set('made', created)
    const entry = edits.arcCreated(ctx, created)
    arcs.set('theirs', arc('theirs', { parent_arc_id: 'made' }))
    expect(await entry.undo()).toEqual(standsAside(/changed elsewhere/))
    arcs.delete('theirs')
    events.set('theirs', event('theirs', { metadata: { arc_id: 'made' } }))
    expect(await entry.undo()).toEqual(standsAside(/changed elsewhere/))
    events.delete('theirs')
    expect(await entry.undo()).toBe(true)
    expect(arcs.has('made')).toBe(false)
    expect(await entry.redo()).toBe(true)
    expect(arcs.get('made')).toEqual(created)
  })

  it('that was created without a description is still the one created: the server reads that back as none', async () => {
    arcs.set('bare', { ...arc('bare'), description: undefined } as unknown as Arc)
    expect(await edits.arcCreated(ctx, arc('bare', { description: '' })).undo()).toBe(true)
  })

  it('that was edited gets its old fields back', async () => {
    const before = arc('named')
    arcs.set('named', { ...before, name: 'Renamed' })
    const entry = edits.arcEdited(ctx, before, { ...before, name: 'Renamed' })!
    expect(await entry.undo()).toBe(true)
    expect(arcs.get('named')!.name).toBe('Arc named')
  })
})

describe('a link', () => {
  beforeEach(() => {
    events.set('a', event('a'))
    events.set('b', event('b'))
  })

  it('that was drawn, edited or deleted is taken back', async () => {
    const drawn = link('l', 'a', 'b')
    links.set('l', drawn)
    const edited = { ...drawn, weight: 0.9 }
    links.set('l', edited)

    const deletion = edits.linkDeleted(ctx, edited, 'a → b')
    await apiClient.causal.deleteLink('a', 'b', 'l')
    expect(await deletion.undo()).toBe(true)
    expect([...links.values()]).toEqual([edited])

    // The older entries name the link that came back.
    expect(await edits.linkEdited(ctx, drawn, edited, 'a → b')!.undo()).toBe(true)
    expect([...links.values()]).toMatchObject([{ weight: 0.5 }])
    expect(await edits.linkCreated(ctx, drawn, 'a → b').undo()).toBe(true)
    expect(links.size).toBe(0)
  })

  it('whose event is gone stays deleted, and says why', async () => {
    const drawn = link('l', 'a', 'b')
    links.set('l', drawn)
    await apiClient.causal.deleteLink('a', 'b', 'l')
    await apiClient.events.delete('b')
    expect(await edits.linkDeleted(ctx, drawn, 'a → b').undo()).toEqual(standsAside(/because one of its events is gone\.$/))
  })

  it('that was edited elsewhere since is left alone', async () => {
    const drawn = link('raced', 'a', 'b')
    links.set('raced', { ...drawn, evidence: 'theirs' })
    expect(await edits.linkCreated(ctx, drawn, 'a → b').undo()).toEqual(standsAside(/changed elsewhere/))
    expect(links.size).toBe(1)
  })
})

describe('a pressure', () => {
  const pressure: InferredPressure = { id: 'p1', description: 'Taxes', confidence_score: 0.7, pressure_type: 'economic', evidence_event_ids: ['a'] }
  let kept: string[]
  beforeEach(() => {
    kept = ['p1']
    vi.spyOn(apiClient.inference, 'getPressures').mockImplementation(async () => kept.map((id) => ({ ...pressure, id })))
    vi.spyOn(apiClient.inference, 'removePressure').mockImplementation(async (id) => void (kept = kept.filter((each) => each !== id)))
    vi.spyOn(apiClient.inference, 'restorePressure').mockImplementation(async (id) => void kept.push(id))
  })

  it('that was kept is taken out by undo and back by redo, in the graph it was kept in', async () => {
    const entry = edits.pressureKept(ctx, pressure)
    expect(entry).toMatchObject({ needs: 'write:events', description: 'kept "Economic pressure"' })
    expect(await entry.undo()).toBe(true)
    expect(kept).toEqual([])
    expect(await entry.redo()).toBe(true)
    expect(kept).toEqual(['p1'])
    expect(apiClient.inference.restorePressure).toHaveBeenCalledWith('p1', { graphId: 'g1' })
  })

  it('that was removed comes back, and one that is gone already is said to be', async () => {
    kept = []
    expect(await edits.pressureRemoved(ctx, pressure).undo()).toBe(true)
    expect(kept).toEqual(['p1'])
    kept = []
    expect(await edits.pressureKept(ctx, pressure).undo()).toEqual(standsAside(/no longer exists/))
  })
})

it('keeps the entry, and says why, when the server fails', async () => {
  const before = event('e-fail')
  events.set('e-fail', { ...before, actor: 'C' })
  vi.mocked(apiClient.events.update).mockRejectedValueOnce(new Error('It is raining.'))
  expect(await edits.eventEdited(ctx, before, { ...before, actor: 'C' })!.undo()).toBe(false)
  expect(useGlobalStore.getState().errors.map((e) => e.message)).toEqual(['The change to "Event e-fail" could not be undone: It is raining.'])
})

it('stands aside with a plain reason when the server will not take the change back', async () => {
  const before = event('e-refused')
  events.set('e-refused', { ...before, actor: 'C' })
  const entry = edits.eventEdited(ctx, before, { ...before, actor: 'C' })!
  const refuse = (status: number, message: string) => vi.mocked(apiClient.events.update).mockRejectedValueOnce(Object.assign(new Error(message), { status }))
  refuse(400, 'Causal paradox detected: cause event "event_17_x" at 1700-01-01T00:00:00.000Z cannot occur after effect event "event_18_y"')
  expect(await entry.undo()).toEqual({ standAside: 'Nothing was undone: "Event e-refused" could not be changed back, because a cause would come after its effect.' })
  // A server that is away says nothing of the change: it is kept.
  refuse(503, 'Unavailable')
  expect(await entry.undo()).toBe(false)
})

it('reads and writes in the graph the change was made in, whatever is open', async () => {
  events.set('a', event('a'))
  events.set('b', event('b'))
  const [before, after] = [event('a'), event('a', { actor: 'C' })]
  const spot = arc('spot')
  const drawn = link('l', 'a', 'b')
  events.set('a', after)
  arcs.set('spot', { ...spot, name: 'Renamed' })
  links.set('l', { ...drawn, weight: 0.9 })
  const entries = [
    edits.linkEdited(ctx, drawn, { ...drawn, weight: 0.9 }, 'a → b')!,
    edits.linkCreated(ctx, drawn, 'a → b'),
    edits.arcEdited(ctx, spot, { ...spot, name: 'Renamed' })!,
    edits.arcCreated(ctx, spot),
    edits.eventEdited(ctx, before, after)!,
    edits.eventCreated(ctx, before),
  ]
  for (const entry of entries) expect(await entry.undo()).toBe(true)
  for (const entry of [...entries].reverse()) expect(await entry.redo()).toBe(true)
  const spied = [...Object.values(apiClient.events), ...Object.values(apiClient.arcs), ...Object.values(apiClient.causal)]
  const calls = spied.flatMap((method) => (vi.isMockFunction(method) ? method.mock.calls : []))
  expect(calls.length).toBeGreaterThan(20)
  for (const call of calls) expect(call[call.length - 1]).toEqual({ graphId: 'g1' })
})

describe('after an attempt that failed', () => {
  const fail = (status?: number, message = 'Network Error') => Object.assign(new Error(message), { status })
  /** Lets the next call through to the graph, and loses its answer. */
  const loseAnswer = (method: unknown, status = 0) => {
    const spy = vi.mocked(method as (...args: unknown[]) => Promise<unknown>)
    const real = spy.getMockImplementation()!
    spy.mockImplementationOnce(async (...args) => {
      await real(...args)
      throw fail(status)
    })
  }
  const messages = () => useGlobalStore.getState().errors.map((e) => `${e.type}: ${e.message}`)
  /** One change of each kind, made; and the call each of its steps sends. */
  const made: Record<string, () => { entry: ReturnType<typeof edits.eventCreated>; undo: unknown; redo: unknown }> = {
    'an edited event': () => {
      events.set('a', event('a', { actor: 'C' }))
      return { entry: edits.eventEdited(ctx, event('a'), event('a', { actor: 'C' }))!, undo: apiClient.events.update, redo: apiClient.events.update }
    },
    'a created event': () => {
      events.set('b', event('b'))
      events.set('a', event('a'))
      links.set('l', link('l', 'b', 'a'))
      return { entry: edits.eventCreated(ctx, event('a'), link('l', 'b', 'a')), undo: apiClient.events.delete, redo: apiClient.events.restore }
    },
    'an edited arc': () => {
      arcs.set('r', arc('r', { name: 'New' }))
      return { entry: edits.arcEdited(ctx, arc('r'), arc('r', { name: 'New' }))!, undo: apiClient.arcs.update, redo: apiClient.arcs.update }
    },
    'a created arc': () => {
      arcs.set('r', arc('r'))
      return { entry: edits.arcCreated(ctx, arc('r')), undo: apiClient.arcs.delete, redo: apiClient.arcs.restore }
    },
    'a deleted arc': () => {
      const inside = event('in', { metadata: { arcId: 'r' } })
      arcs.set('r', arc('r'))
      events.set('in', inside)
      void apiClient.arcs.delete('r')
      return { entry: edits.arcDeleted(ctx, arc('r'), { unassignedEvents: ['in'], movedChildArcs: [] }), undo: apiClient.arcs.restore, redo: apiClient.arcs.delete }
    },
    'a drawn link': () => {
      events.set('a', event('a'))
      events.set('b', event('b'))
      links.set('l', link('l', 'a', 'b'))
      return { entry: edits.linkCreated(ctx, link('l', 'a', 'b'), 'a → b'), undo: apiClient.causal.deleteLink, redo: apiClient.causal.restoreLink }
    },
    'an edited link': () => {
      links.set('l', link('l', 'a', 'b', { weight: 0.9 }))
      return { entry: edits.linkEdited(ctx, link('l', 'a', 'b'), link('l', 'a', 'b', { weight: 0.9 }), 'a → b')!, undo: apiClient.causal.updateLink, redo: apiClient.causal.updateLink }
    },
  }
  const graph = () => JSON.stringify([events, arcs, links].map((map) => [...map.values()].map((each) => ({ ...each })).sort((a, b) => (a.id < b.id ? -1 : 1))))

  it.each(Object.keys(made))('takes %s that is already as wanted for done, when the answer was lost', async (kind) => {
    const { entry, undo, redo } = made[kind]!()
    const [there, back] = [graph(), entry.undo]
    for (const status of [0, 503]) {
      loseAnswer(undo, status)
      expect(await back()).toBe(false)
      expect(messages()).toHaveLength(1)
      const undone = graph()
      expect(await entry.undo()).toBe(true)
      expect(graph()).toBe(undone)
      expect(messages()).toEqual([])
      loseAnswer(redo, status)
      expect(await entry.redo()).toBe(false)
      expect(await entry.redo()).toBe(true)
      expect(graph()).toBe(there)
    }
  })

  it('still leaves alone what someone else changed after the answer was lost', async () => {
    const { entry, undo } = made['an edited event']!()
    loseAnswer(undo)
    await entry.undo()
    events.set('a', event('a', { actor: 'Someone else' }))
    expect(await entry.undo()).toEqual(standsAside(/changed elsewhere/))
    expect(events.get('a')!.actor).toBe('Someone else')
  })

  it('takes nothing for done when nothing was sent: it was someone else', async () => {
    const { entry } = made['a drawn link']!()
    vi.mocked(apiClient.causal.getRelationships).mockRejectedValueOnce(fail(0))
    expect(await entry.undo()).toBe(false)
    links.clear()
    expect(await entry.undo()).toEqual(standsAside(/no longer exists/))
  })

  describe('when someone else brought back what was deleted', () => {
    /** Each kind that can be brought back, with the steps that bring it back and that delete it again. */
    const kinds: Record<string, () => { restore: () => Promise<unknown>; remove: () => Promise<unknown>; there: () => boolean }> = {
      'a created event': () => {
        const { entry } = made['a created event']!()
        return { restore: () => entry.undo().then(() => apiClient.events.restore('a')).then(() => entry.redo()), remove: entry.undo, there: () => events.has('a') }
      },
      'a created arc': () => {
        const { entry } = made['a created arc']!()
        return { restore: () => entry.undo().then(() => apiClient.arcs.restore('r')).then(() => entry.redo()), remove: entry.undo, there: () => arcs.has('r') }
      },
      'a deleted arc': () => {
        const { entry } = made['a deleted arc']!()
        return { restore: () => apiClient.arcs.restore('r').then(() => entry.undo()), remove: entry.redo, there: () => arcs.has('r') }
      },
      'a drawn link': () => {
        const { entry } = made['a drawn link']!()
        return { restore: () => entry.undo().then(() => apiClient.causal.restoreLink('l')).then(() => entry.redo()), remove: entry.undo, there: () => links.has('l') }
      },
    }

    it.each(Object.keys(kinds))('deletes %s again while it is as it was', async (kind) => {
      const { restore, remove, there } = kinds[kind]!()
      expect(await restore()).toBe(true)
      expect(await remove()).toBe(true)
      expect(there()).toBe(false)
    })

    /** What they did with it after they brought it back. */
    const theirs: Array<[kind: string, what: string, change: () => void]> = [
      ['a created event', 'was edited', () => events.set('a', event('a', { actor: 'Theirs' }))],
      ['a created event', 'was given another link', () => links.set('theirs', link('theirs', 'a', 'b'))],
      ['a created event', 'had its link edited', () => links.set('l', link('l', 'b', 'a', { evidence: 'theirs' }))],
      ['a created arc', 'was renamed', () => arcs.set('r', arc('r', { name: 'Theirs' }))],
      ['a created arc', 'was given an event', () => events.set('b', event('b', { metadata: { arcId: 'r' } }))],
      ['a deleted arc', 'was renamed', () => arcs.set('r', arc('r', { name: 'Theirs' }))],
      ['a deleted arc', 'was given data of theirs', () => arcs.set('r', arc('r', { metadata: { note: 'theirs' } }))],
      ['a deleted arc', 'was given an event', () => events.set('b', event('b', { metadata: { arcId: 'r' } }))],
      ['a deleted arc', 'was given an arc', () => arcs.set('sub', arc('sub', { parent_arc_id: 'r' }))],
      ['a drawn link', 'was edited', () => links.set('l', link('l', 'a', 'b', { evidence: 'theirs' }))],
    ]
    it.each(theirs)('leaves %s that %s', async (kind, _what, change) => {
      const { restore, remove, there } = kinds[kind]!()
      // Changed as soon as they have it back, before the step finds it there.
      const restoreOf = { 'a created event': apiClient.events.restore, 'a created arc': apiClient.arcs.restore, 'a deleted arc': apiClient.arcs.restore, 'a drawn link': apiClient.causal.restoreLink }[kind] as unknown
      const spy = vi.mocked(restoreOf as (...args: unknown[]) => Promise<unknown>)
      const real = spy.getMockImplementation()!
      spy.mockImplementationOnce(async (...args) => {
        const back = await real(...args)
        change()
        return back
      })
      expect(await restore()).toBe(true)
      const now = graph()
      expect(await remove()).toEqual(standsAside(/has been changed elsewhere since/))
      expect(there()).toBe(true)
      expect(graph()).toBe(now)
    })
  })

  it('keeps the entry on the first server error, and drops it on the second, saying so', async () => {
    const { entry, undo } = made['an edited event']!()
    const refuse = () => vi.mocked(undo as typeof apiClient.events.update).mockRejectedValueOnce(fail(500, 'The server reported an error (500). Try again; if it keeps failing, check the server log.'))
    refuse()
    expect(await entry.undo()).toBe(false)
    expect(messages()).toEqual(['server: The change to "Event a" could not be undone: The server reported an error (500). Try again; if it keeps failing, check the server log.'])
    refuse()
    expect(await entry.undo()).toEqual(standsAside(/the server failed twice, so it was dropped/))
    expect(messages()).toEqual([])
  })

  it('calls a lost connection a network error, not a refusal', async () => {
    const { entry, undo } = made['an edited event']!()
    vi.mocked(undo as typeof apiClient.events.update).mockRejectedValueOnce(fail(0))
    await entry.undo()
    expect(messages()[0]).toMatch(/^network: /)
  })
})

describe('while a change waits in the offline queue and the browser is online', () => {
  beforeEach(() => clearMutationQueue())
  const [t0, t1] = [{ timestamp: '1900-01-01T00:00:00.000Z' }, { timestamp: '1910-01-01T00:00:00.000Z' }]
  /** A write to an event, queued as the app's own are. */
  const queue = (id: string, graphId = 'g1') => ({
    delivery: 'queued' as const,
    mutation: enqueueMutation({ method: 'PUT', url: `/events/${id}`, entityKey: `event:${id}`, graphId }),
  })
  const move = (outcome: unknown, write: (current: Event, to: edits.EventMoment) => Promise<unknown>) =>
    edits.eventMoved(ctx, event('a'), t0, t1, 'moved', { outcome, copy: () => events.get('a'), write })
  const fate = (result: unknown) => (result as { queued: QueuedWrite }).queued
  const queuedLine = (result: unknown) => fate(result).waits()

  it('undoes and redoes a move that is not sent yet behind it, without asking the server', async () => {
    // The server has the date from before the move.
    events.set('a', event('a'))
    const write = vi.fn<(current: Event, to: edits.EventMoment) => Promise<unknown>>(async () => queue('a'))
    const entry = move(queue('a'), write)
    expect(entry.queued!.waits()).toBe('It is not sent yet')
    expect(queuedLine(await entry.undo())).toBe('It is not sent yet')
    expect(queuedLine(await entry.redo())).toBe('It is not sent yet')
    expect(write.mock.calls.map(([, to]) => to)).toEqual([t0, t1])
    expect(apiClient.events.getById).not.toHaveBeenCalled()
    for (const { id } of getQueuedMutations()) removeMutation(id, { sent: true })
    expect(entry.queued!.waits()).toBeNull()
    expect(entry.queued!.dropped()).toBe(false)
  })

  it('takes a move that was refused or discarded for not made, not for changed elsewhere', async () => {
    events.set('a', event('a'))
    const write = vi.fn(async () => queue('a'))
    const entry = move(queue('a'), write)
    clearMutationQueue()
    expect(entry.queued!.dropped()).toBe(true)
    // It is where the undo would put it: nothing to send, and it can be made again.
    expect(await entry.undo()).toBe(true)
    expect(write).not.toHaveBeenCalled()
    const again = await entry.redo()
    expect(write).toHaveBeenCalledOnce()
    clearMutationQueue()
    expect(fate(again).dropped()).toBe(true)
    // Made on top of another that was not saved either: it is not there to be taken back.
    events.set('a', event('a', { timestamp: '1890-01-01T00:00:00.000Z' }))
    expect(await entry.undo()).toEqual(standsAside(/the change to "Event a" was not saved/))
  })

  it('knows a move for standing when its undo was not saved', async () => {
    events.set('a', event('a', t1))
    queue('a')
    const entry = move(undefined, vi.fn(async () => queue('a')))
    const undone = await entry.undo()
    expect(entry.stands!()).toBe(false)
    clearMutationQueue()
    expect(fate(undone).dropped()).toBe(true)
    expect(entry.stands!()).toBe(true)
  })

  it('gives an undo the event as its queued changes make it, with the precision they set', async () => {
    events.set('a', event('a'))
    const mutation = enqueueMutation({
      method: 'PUT', url: '/events/a', entityKey: 'event:a', graphId: 'g1', body: t1, metadataPatch: { set: { datePrecision: 'year' }, remove: [] },
    })
    const write = vi.fn<(current: Event, to: edits.EventMoment) => Promise<unknown>>(async () => queue('a'))
    await move({ delivery: 'queued', mutation }, write).undo()
    expect(write.mock.calls[0]![0].metadata).toEqual({ datePrecision: 'year' })
  })

  it('still asks the server about an event none of whose changes wait', async () => {
    events.set('a', event('a', { timestamp: '1931-01-01T00:00:00.000Z' }))
    queue('b')
    queue('a', 'another graph')
    const write = vi.fn(async () => ({ delivery: 'sent', value: event('a') }))
    expect(await move(undefined, write).undo()).toEqual(standsAside(/changed elsewhere/))
    expect(write).not.toHaveBeenCalled()
  })

  it.each([
    ['an edit', () => edits.eventEdited(ctx, event('a'), event('a', { actor: 'C' }))!],
    ['a new event', () => edits.eventCreated(ctx, event('a', { actor: 'C' }))],
  ])('does not send the undo of %s ahead of what waits, and keeps it', async (_what, make) => {
    events.set('a', event('a', { actor: 'C' }))
    queue('a')
    const entry = make()
    expect(await entry.undo()).toBe(false)
    expect(useGlobalStore.getState().errors.map((e) => e.message)).toEqual(['Earlier changes are still waiting to be sent, so this cannot be undone yet.'])
    expect(events.get('a')!.actor).toBe('C')
    expect(getQueuedMutations()).toHaveLength(1)
    clearMutationQueue()
    expect(await entry.undo()).toBe(true)
    expect(useGlobalStore.getState().errors).toEqual([])
  })
})
