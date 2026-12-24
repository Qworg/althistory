import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from '@/services/api'
import { useGlobalStore } from '@/stores/globalStore'
import type { Arc, CausalRelationship, Event } from '@/types'
import * as edits from './graphEdits'

/** A graph as a server holds it: the calls an undo makes, on maps. */
const events = new Map<string, Event>()
const arcs = new Map<string, Arc>()
const links = new Map<string, CausalRelationship>()
let made = 0
const gone = () => Object.assign(new Error('not found'), { status: 404 })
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
  events.clear()
  arcs.clear()
  links.clear()
  useGlobalStore.setState({ errors: [] })
  vi.spyOn(apiClient.events, 'getById').mockImplementation(async (id) => held(events, id))
  vi.spyOn(apiClient.events, 'update').mockImplementation(async (id, data) => {
    const next = { ...held(events, id), ...data }
    // As the server does: a date sent without metadata is taken for a day.
    if (data.timestamp !== undefined && data.metadata === undefined) {
      const { datePrecision: _precision, dateCalendar: _calendar, ...rest } = next.metadata ?? {}
      next.metadata = rest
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
    held(events, id)
    events.delete(id)
    for (const other of [...links.values()]) if (other.cause_event_id === id || other.effect_event_id === id) links.delete(other.id)
  })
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
    arcs.delete(id)
    for (const child of arcs.values()) if (child.parent_arc_id === id) arcs.set(child.id, { ...child, parent_arc_id: lost.parent_arc_id })
    for (const inside of events.values()) {
      if (inside.metadata?.arcId !== id) continue
      const metadata = { ...inside.metadata }
      delete metadata.arcId
      events.set(inside.id, { ...inside, metadata })
    }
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
    held(links, id!)
    links.delete(id!)
  })
})

const standsAside = (reason: RegExp) => ({ standAside: expect.stringMatching(reason) })

describe('an event', () => {
  it('that was edited gets its old fields back, and nothing else', async () => {
    const before = event('e-edit', { metadata: { arcId: 'x', datePrecision: 'year' } })
    const after = { ...before, actor: 'C', metadata: { arcId: 'x' } }
    // Someone else has added to it since: not this edit's to touch.
    events.set('e-edit', { ...after, target: 'Theirs', metadata: { arcId: 'x', note: 'theirs' } })
    const entry = edits.eventEdited({}, before, after)!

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
    const entry = edits.eventEdited({}, before, after)!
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
    const entry = edits.eventEdited({}, before, { ...before, actor: 'C' })!
    events.set('e-raced', { ...before, actor: 'Theirs' })
    expect(await entry.undo()).toEqual(standsAside(/changed elsewhere/))
    expect(events.get('e-raced')!.actor).toBe('Theirs')
    events.delete('e-raced')
    expect(await entry.undo()).toEqual(standsAside(/no longer exists/))
  })

  it('that was saved unchanged is no change to undo', () => {
    const same = event('e-same')
    expect(edits.eventEdited({}, same, { ...same, timestamp: '1900-01-01T00:00:00Z' })).toBeNull()
  })

  it('that was created goes, with its cause link, and both come back', async () => {
    events.set('cause', event('cause'))
    const created = event('e-new', { timestamp: '1901-01-01T00:00:00.000Z' })
    events.set('e-new', created)
    const first = link('l-new', 'cause', 'e-new')
    links.set('l-new', first)
    const entry = edits.eventCreated({}, created, first)

    expect(await entry.undo()).toBe(true)
    expect([...events.keys()]).toEqual(['cause'])
    expect(await entry.redo()).toBe(true)
    expect(links.size).toBe(1)
    // Under its new id, and gone again.
    expect(await entry.undo()).toBe(true)
    expect([...events.keys()]).toEqual(['cause'])
  })

  it('that was created is kept once someone has linked to it', async () => {
    events.set('other', event('other'))
    const created = event('e-linked')
    events.set('e-linked', created)
    links.set('theirs', link('theirs', 'e-linked', 'other'))
    expect(await edits.eventCreated({}, created).undo()).toEqual(standsAside(/changed elsewhere/))
    expect(events.has('e-linked')).toBe(true)
  })

  it('brought back under another id is still reached by an older entry', async () => {
    const before = event('e-old')
    const entry = edits.eventEdited({}, before, { ...before, actor: 'C' })!
    edits.noteReplaced('e-old', 'e-copy')
    events.set('e-copy', event('e-copy', { actor: 'C' }))
    expect(await entry.undo()).toBe(true)
    expect(events.get('e-copy')!.actor).toBe('A')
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
    const entry = edits.arcDeleted({}, mid, ['leaf'], ['inside'])

    expect(await entry.undo()).toBe(true)
    const back = [...arcs.values()].find((other) => other.name === 'Arc mid')!
    expect(back.parent_arc_id).toBe('top')
    expect(arcs.get('leaf')!.parent_arc_id).toBe(back.id)
    expect(events.get('inside')!.metadata).toEqual({ arcId: back.id, confidence: 1 })
    expect(useGlobalStore.getState().errors).toEqual([])

    expect(await entry.redo()).toBe(true)
    expect(arcs.get('leaf')!.parent_arc_id).toBe('top')
  })

  it('that was created is kept once a sub-arc was put in it', async () => {
    const created = arc('made')
    arcs.set('made', created)
    const entry = edits.arcCreated({}, created)
    arcs.set('theirs', arc('theirs', { parent_arc_id: 'made' }))
    expect(await entry.undo()).toEqual(standsAside(/changed elsewhere/))
    arcs.delete('theirs')
    expect(await entry.undo()).toBe(true)
    expect(arcs.has('made')).toBe(false)
  })

  it('that was edited gets its old fields back', async () => {
    const before = arc('named')
    arcs.set('named', { ...before, name: 'Renamed' })
    const entry = edits.arcEdited({}, before, { ...before, name: 'Renamed' })!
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

    const deletion = edits.linkDeleted({}, edited, 'a → b')
    await apiClient.causal.deleteLink('a', 'b', 'l')
    expect(await deletion.undo()).toBe(true)
    expect([...links.values()]).toMatchObject([{ weight: 0.9 }])

    // The older entries reach the link that came back.
    expect(await edits.linkEdited({}, drawn, edited, 'a → b')!.undo()).toBe(true)
    expect([...links.values()]).toMatchObject([{ weight: 0.5 }])
    expect(await edits.linkCreated({}, drawn, 'a → b').undo()).toBe(true)
    expect(links.size).toBe(0)
  })

  it('that was edited elsewhere since is left alone', async () => {
    const drawn = link('raced', 'a', 'b')
    links.set('raced', { ...drawn, evidence: 'theirs' })
    expect(await edits.linkCreated({}, drawn, 'a → b').undo()).toEqual(standsAside(/changed elsewhere/))
    expect(links.size).toBe(1)
  })
})

it('keeps the entry, and says why, when the server fails', async () => {
  const before = event('e-fail')
  events.set('e-fail', { ...before, actor: 'C' })
  vi.mocked(apiClient.events.update).mockRejectedValueOnce(new Error('It is raining.'))
  expect(await edits.eventEdited({}, before, { ...before, actor: 'C' })!.undo()).toBe(false)
  expect(useGlobalStore.getState().errors.map((e) => e.message)).toEqual(['The change to "Event e-fail" could not be undone: It is raining.'])
})

it('stands aside with a plain reason when the server will not take the change back', async () => {
  const before = event('e-refused')
  events.set('e-refused', { ...before, actor: 'C' })
  const entry = edits.eventEdited({}, before, { ...before, actor: 'C' })!
  const refuse = (status: number, message: string) => vi.mocked(apiClient.events.update).mockRejectedValueOnce(Object.assign(new Error(message), { status }))
  refuse(400, 'Causal paradox detected: cause event "event_17_x" at 1700-01-01T00:00:00.000Z cannot occur after effect event "event_18_y"')
  expect(await entry.undo()).toEqual({ standAside: 'Nothing was undone: "Event e-refused" could not be changed back, because a cause would come after its effect.' })
  refuse(500, 'Internal server error')
  expect(await entry.undo()).toEqual(standsAside(/because Internal server error\.$/))
  // A server that is away says nothing of the change: it is kept.
  refuse(503, 'Unavailable')
  expect(await entry.undo()).toBe(false)
})
