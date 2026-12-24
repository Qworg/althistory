import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { InternalAxiosRequestConfig } from 'axios'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from '@/services/api'
import { setTabGraphId } from '@/services/activeGraph'
import { useGlobalStore } from '@/stores/globalStore'
import type { Arc, CausalRelationship, Event } from '@/types'
import { useGraphEditHistory } from './useGraphEditHistory'
import { useUndoableEventDelete } from './useUndoableEventDelete'

/**
 * Random runs of changes, undos and redos, with a second writer and a switch
 * of graph, against the demo's server (the routes of the real one, in memory).
 * What is checked is what the server holds. A failure names its seed.
 */

/** Two graphs that share their ids, as a branch does with what it was made from: a step sent to the wrong one lands. */
const [HERE, THERE] = ['graph_engine_age', 'graph_clerks_prevail'] as const
const RUNS = 25
const STEPS = 30

interface Held {
  events: Event[]
  arcs: Arc[]
  links: CausalRelationship[]
}

const read = async (graphId: string): Promise<Held> => ({
  events: await apiClient.events.getAll(undefined, { graphId }),
  arcs: await apiClient.arcs.getAll(undefined, { graphId }),
  links: await apiClient.causal.getRelationships({ graphId }),
})

/** What a graph holds, by id, without what says only when it was written. */
async function contents(graphId: string) {
  const { events, arcs, links } = await read(graphId)
  const filled = (values: Record<string, unknown> | undefined) => ({ ...values })
  return {
    events: Object.fromEntries(events.map((e) => [e.id, [e.description, e.actor, e.target, e.timestamp, filled(e.metadata)]])),
    arcs: Object.fromEntries(arcs.map((a) => [a.id, [a.name, a.start_time, a.end_time, a.level, a.parent_arc_id ?? null]])),
    links: Object.fromEntries(links.map((l) => [l.id, [l.cause_event_id, l.effect_event_id, l.weight, l.evidence, l.relationship_type]])),
  }
}

function randomFrom(seed: number) {
  let at = seed * 7919 + 13
  const next = () => (at = (at * 48271) % 2147483647) / 2147483647
  return {
    chance: (p: number) => next() < p,
    below: (n: number) => Math.floor(next() * n),
    of: <V,>(from: readonly V[]): V => from[Math.floor(next() * from.length)]!,
  }
}
type Random = ReturnType<typeof randomFrom>

function open(graphId: string) {
  act(() => setTabGraphId(graphId))
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  return renderHook(
    () => {
      const history = useGraphEditHistory()
      return { history, deleteEvent: useUndoableEventDelete(history.record) }
    },
    { wrapper }
  )
}
type App = ReturnType<typeof open>

let made = 0
/** Changes one thing at random, as a view would, and records it. False when that changed nothing, which is not recorded. */
async function change(app: App, random: Random): Promise<boolean> {
  const before = await contents(HERE)
  return (await write(app, random)) && touched(before, await contents(HERE)).size > 0
}

async function write(app: App, random: Random): Promise<boolean> {
  const { events, arcs, links } = await read(HERE)
  const scope = { graphId: HERE }
  const { recorded } = app.result.current.history
  const event = random.of(events)
  const arc = random.of(arcs)
  const link = random.of(links)
  const newName = `made ${(made += 1)}`
  try {
    switch (random.below(9)) {
      case 0: {
        const created = await apiClient.events.create(
          { description: newName, actor: 'A', target: 'B', timestamp: `1${900 + random.below(90)}-01-01T00:00:00.000Z` },
          scope
        )
        const cause = random.chance(0.6)
          ? await apiClient.causal.createLink(event.id, created.id, { relationship_type: 'direct', weight: 0.4, confidence: 0.5, evidence: 'e' }, scope)
          : undefined
        act(() => recorded.eventCreated(created, cause))
        return true
      }
      case 1: {
        const updates = random.of([{ actor: newName }, { description: newName }, { metadata: { ...event.metadata, significance: random.below(100) / 100 } }])
        await apiClient.events.update(event.id, updates, scope)
        act(() => recorded.eventEdited(event, { ...event, ...updates }))
        return true
      }
      case 2: {
        const metadata = { ...event.metadata, arcId: arc.id }
        await apiClient.events.update(event.id, { metadata }, scope)
        act(() => recorded.eventEdited(event, { ...event, metadata }))
        return true
      }
      case 3:
        await act(() => app.result.current.deleteEvent(event, links, events, HERE))
        return true
      case 4: {
        const [start_time, end_time] = random.chance(0.5) ? [arc.start_time, arc.end_time] : ['1700-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z']
        const parent = start_time === arc.start_time ? { parent_arc_id: arc.id, level: arc.level + 1 } : { level: 0 }
        const created = await apiClient.arcs.create({ name: newName, description: '', start_time, end_time, ...parent }, scope)
        act(() => recorded.arcCreated(created))
        return true
      }
      case 5: {
        await apiClient.arcs.update(arc.id, { name: newName }, scope)
        act(() => recorded.arcEdited(arc, { ...arc, name: newName }))
        return true
      }
      case 6:
        await apiClient.arcs.delete(arc.id, scope)
        act(() => recorded.arcDeleted(arc))
        return true
      case 7: {
        if (random.chance(0.5)) {
          await apiClient.causal.deleteLink(link.cause_event_id, link.effect_event_id, link.id, scope)
          act(() => recorded.linkDeleted(link, 'a link'))
          return true
        }
        const effect = random.of(events.filter((other) => other.timestamp > event.timestamp))
        const created = await apiClient.causal.createLink(event.id, effect.id, { relationship_type: 'direct', weight: 0.4, confidence: 0.5, evidence: newName }, scope)
        act(() => recorded.linkCreated(created, 'a link'))
        return true
      }
      default: {
        const updates = { relationship_type: link.relationship_type, confidence: link.confidence, evidence: newName, weight: random.below(100) / 100 }
        await apiClient.causal.updateLink(link.cause_event_id, link.effect_event_id, updates, link.id, scope)
        act(() => recorded.linkEdited(link, { ...link, ...updates }, 'a link'))
        return true
      }
    }
  } catch {
    return false
  }
}

/** What the second writer did and the graph must go on saying, until this tab itself is told to change it. */
interface Theirs {
  /** What it is about: a direct change here to one of these ends it. */
  ids: string[]
  says: string
  holds: (now: Held) => boolean
}

async function writeElsewhere(random: Random): Promise<Theirs | null> {
  const { events, arcs, links } = await read(HERE)
  const scope = { graphId: HERE }
  const event = random.of(events)
  const arc = random.of(arcs)
  const link = random.of(links)
  const theirs = `theirs ${(made += 1)}`
  const find = <T extends { id: string }>(from: T[], id: string) => from.find((each) => each.id === id)
  try {
    switch (random.below(7)) {
      case 0:
        await apiClient.events.update(event.id, { actor: theirs }, scope)
        return { ids: [event.id], says: `${event.id} has the actor ${theirs}`, holds: (now) => find(now.events, event.id)?.actor === theirs }
      case 1:
        await apiClient.events.update(event.id, { metadata: { ...event.metadata, arcId: arc.id } }, scope)
        return { ids: [event.id, arc.id], says: `${event.id} is in ${arc.id}`, holds: (now) => find(now.events, event.id)?.metadata?.arcId === arc.id && Boolean(find(now.arcs, arc.id)) }
      case 2: {
        const effect = random.of(events.filter((other) => other.timestamp > event.timestamp))
        const created = await apiClient.causal.createLink(event.id, effect.id, { relationship_type: 'direct', weight: 0.4, confidence: 0.5, evidence: theirs }, scope)
        return { ids: [event.id, effect.id, created.id], says: `${created.id} joins ${event.id} and ${effect.id}`, holds: (now) => find(now.links, created.id)?.evidence === theirs }
      }
      case 3: {
        await apiClient.causal.updateLink(link.cause_event_id, link.effect_event_id, { ...link, evidence: theirs }, link.id, scope)
        return { ids: [link.id, link.cause_event_id, link.effect_event_id], says: `${link.id} says ${theirs}`, holds: (now) => find(now.links, link.id)?.evidence === theirs }
      }
      case 4: {
        const created = await apiClient.arcs.create({ name: theirs, description: '', start_time: arc.start_time, end_time: arc.end_time, parent_arc_id: arc.id, level: arc.level + 1 }, scope)
        return { ids: [arc.id, created.id], says: `${created.id} is under ${arc.id}`, holds: (now) => find(now.arcs, created.id)?.parent_arc_id === arc.id }
      }
      case 5:
        await apiClient.events.delete(event.id, scope)
        return { ids: [event.id], says: `${event.id} is gone`, holds: (now) => !find(now.events, event.id) }
      default:
        await apiClient.arcs.delete(arc.id, scope)
        return { ids: [arc.id], says: `${arc.id} is gone`, holds: (now) => !find(now.arcs, arc.id) }
    }
  } catch {
    return null
  }
}

/** The ids whose own content or place differ between two states: what a direct change here was about. */
function touched(before: Awaited<ReturnType<typeof contents>>, after: Awaited<ReturnType<typeof contents>>): Set<string> {
  const ids = new Set<string>()
  for (const kind of ['events', 'arcs', 'links'] as const) {
    for (const id of new Set([...Object.keys(before[kind]), ...Object.keys(after[kind])])) {
      if (JSON.stringify(before[kind][id]) !== JSON.stringify(after[kind][id])) ids.add(id)
    }
  }
  return ids
}

describe('undo and redo, against what the server holds', () => {
  beforeEach(async () => {
    sessionStorage.clear()
    useGlobalStore.setState({ errors: [] })
    vi.resetModules()
    const { respond } = await import('@/demo/server')
    const http = (apiClient as unknown as { client: { defaults: { adapter: unknown } } }).client
    http.defaults.adapter = (config: InternalAxiosRequestConfig) => respond(config)
  })

  const seeds = Array.from({ length: RUNS }, (_, seed) => seed)

  it.each(seeds)('goes back and forth through every state (seed %i)', async (seed) => {
    const random = randomFrom(seed)
    const elsewhere = await contents(THERE)
    const app = open(HERE)
    /** The state before the first change, and after each that was made and not undone, or that can be redone. */
    let states = [await contents(HERE)]
    let at = 0
    for (let step = 0; step < STEPS; step += 1) {
      if (at > 0 && random.chance(0.4)) {
        await act(() => app.result.current.history.undo())
        at -= 1
      } else if (at < states.length - 1 && random.chance(0.6)) {
        await act(() => app.result.current.history.redo())
        at += 1
      } else if (await change(app, random)) {
        states = [...states.slice(0, at + 1), await contents(HERE)]
        at += 1
      }
      expect(await contents(HERE), `step ${step}: ${app.result.current.history.lastMessage}`).toEqual(states[at])
    }
    while (at > 0) {
      await act(() => app.result.current.history.undo())
      expect(await contents(HERE)).toEqual(states[(at -= 1)])
    }
    expect(useGlobalStore.getState().errors).toEqual([])
    expect(await contents(THERE)).toEqual(elsewhere)
    app.unmount()
  })

  it.each(seeds)('never undoes what someone else did (seed %i)', async (seed) => {
    const random = randomFrom(seed + 1000)
    const app = open(HERE)
    let theirs: Theirs[] = []
    let applied = 0
    let stoodAside = 0
    for (let step = 0; step < STEPS * 2; step += 1) {
      const before = await contents(HERE)
      const { history } = app.result.current
      if (random.chance(0.25)) {
        const written = await writeElsewhere(random)
        const about = touched(before, await contents(HERE))
        if (!written || about.size === 0) continue
        // Their later change to the same thing takes the place of their earlier one.
        theirs = [...theirs.filter(({ ids }) => !ids.some((id) => about.has(id))), written]
        continue
      }
      if ((history.canUndo && random.chance(0.45)) || (history.canRedo && random.chance(0.4))) {
        const back = history.canUndo && (!history.canRedo || random.chance(0.6))
        await act(() => (back ? history.undo() : history.redo()))
        const said = app.result.current.history.lastMessage ?? ''
        const now = await contents(HERE)
        if (/^Nothing was/.test(said)) {
          stoodAside += 1
          expect(now, said).toEqual(before)
        } else applied += 1
        const held = await read(HERE)
        for (const each of theirs) expect(each.holds(held), `step ${step}, ${said}: ${each.says}`).toBe(true)
        continue
      }
      await change(app, random)
      const about = touched(before, await contents(HERE))
      theirs = theirs.filter(({ ids }) => !ids.some((id) => about.has(id)))
    }
    expect(applied + stoodAside).toBeGreaterThan(5)
    app.unmount()
  })

  it.each(seeds)('writes to the graph the change was made in when another is opened midway (seed %i)', async (seed) => {
    const random = randomFrom(seed + 2000)
    const elsewhere = await contents(THERE)
    const app = open(HERE)
    const states = [await contents(HERE)]
    while (states.length < 6) if (await change(app, random)) states.push(await contents(HERE))
    await act(() => app.result.current.history.undo())
    const redo = random.chance(0.5)
    const { history } = app.result.current
    const running = redo ? history.redo() : history.undo()
    // More asked for while it runs, and the switch after some of its requests.
    void history.undo()
    for (let ticks = random.below(12); ticks > 0; ticks -= 1) await Promise.resolve()
    act(() => setTabGraphId(THERE))
    await act(() => running)
    // The step under way is finished whole, in its graph; those that waited are not begun.
    expect(await contents(HERE)).toEqual(states[redo ? 5 : 3])
    expect(app.result.current.history.canUndo).toBe(false)
    await act(() => app.result.current.history.undo())
    expect(await contents(THERE)).toEqual(elsewhere)
    app.unmount()
  })
})
