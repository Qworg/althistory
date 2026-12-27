import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from '@/services/api'
import { BULK_WRITE_EVENT } from '@/services/bulkWrites'
import { useGlobalStore } from '@/stores/globalStore'
import type { GenerationJob } from '@/types/generation'
import { cancelRun, dismissRun, findRuns, resetRuns, startRun, useRuns, watchRuns } from './generationJobs'
import { countsText, forgottenText, goingBackText, outcomeText, runTitle, sourceText, withoutIds } from './generationText'

const job = (values: Partial<GenerationJob> = {}): GenerationJob => ({
  id: 'gen_1',
  kind: 'timeline',
  status: 'running',
  progress: 10,
  phase: 'drafting',
  message: 'Drafting the events',
  dryRun: false,
  written: { events: 0, arcs: 0, relationships: 0 },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...values,
})

const done = (values: Partial<GenerationJob> = {}) =>
  job({
    status: 'completed',
    progress: 100,
    graphId: 'graph_2',
    source: 'template',
    written: { events: 8, arcs: 1, relationships: 13 },
    result: { graphId: 'graph_2', graphName: 'Engines at sea', source: 'template', eventCount: 8, arcCount: 1, relationshipCount: 13, arcs: [] },
    ...values,
  })

const request = { kind: 'timeline', body: { premise: 'p', divergencePoint: 'd', eventCount: 8, depth: 1 } } as const
const run = () => useRuns.getState().runs[0]!
const notices = () => useGlobalStore.getState().errors.map(({ message }) => message)
const failure = (status: number) => Object.assign(new Error(`status ${status}`), { status })

describe('generation runs', () => {
  const before = useGlobalStore.getState()
  const start = vi.spyOn(apiClient.generation, 'start')
  const get = vi.spyOn(apiClient.generation, 'get')
  const cancel = vi.spyOn(apiClient.generation, 'cancel')
  const list = vi.spyOn(apiClient.generation, 'list')

  beforeEach(() => {
    vi.useFakeTimers()
    for (const mock of [start, get, cancel, list]) mock.mockReset()
    start.mockResolvedValue(job())
  })
  afterEach(() => {
    resetRuns()
    useGlobalStore.setState(before, true)
    vi.useRealTimers()
  })

  it('is followed to its end with no panel open, which a notice then tells', async () => {
    get.mockResolvedValueOnce(job({ progress: 60, message: 'Linking causes' })).mockResolvedValueOnce(done())
    const close = watchRuns()
    await startRun(request, 'Engines at sea')
    close()
    await vi.advanceTimersByTimeAsync(600)
    expect(run().job.progress).toBe(60)
    await vi.advanceTimersByTimeAsync(1100)
    expect(run().job.status).toBe('completed')
    expect(notices()).toEqual([expect.stringContaining('“Engines at sea” is ready. Wrote 8 events, 1 arc and 13 links.')])
    // It is not asked about again.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(get).toHaveBeenCalledTimes(2)
    // Opening the panel takes the notice away: the panel says the same.
    watchRuns()
    expect(notices()).toEqual([])
  })

  it('tells the undo history of events added to a graph, once, silently (the end is said already), and of a cancelled run too, and not of a new graph', async () => {
    const heard = vi.fn()
    const listen = (event: Event) => heard((event as CustomEvent).detail)
    window.addEventListener(BULK_WRITE_EVENT, listen)
    const written = { events: 2, arcs: 1, relationships: 0 }
    try {
      const expand = { kind: 'expand', graphId: 'graph_1' } as const
      const follow = async (end: GenerationJob) => {
        heard.mockClear()
        get.mockReset().mockResolvedValueOnce(job({ ...expand, written })).mockResolvedValueOnce(end)
        await startRun(request, 'More')
        await vi.advanceTimersByTimeAsync(600)
        expect(heard).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(5000)
      }
      for (const status of ['completed', 'cancelled'] as const) {
        await follow(job({ ...expand, status, written }))
        expect(heard).toHaveBeenCalledExactlyOnceWith({ what: 'Added the generated events', graphId: 'graph_1', added: true, saidThere: true })
      }
      await follow(job({ ...expand, status: 'cancelled' }))
      expect(heard).not.toHaveBeenCalled()
      await follow(done())
      expect(heard).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener(BULK_WRITE_EVENT, listen)
    }
  })

  it('says nothing beside an open panel', async () => {
    get.mockResolvedValue(done())
    watchRuns()
    await startRun(request, 'Engines at sea')
    await vi.advanceTimersByTimeAsync(600)
    expect(run().job.status).toBe('completed')
    expect(notices()).toEqual([])
  })

  it('stays with a server that is out of reach, and does not guess at one that forgot', async () => {
    get.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline')).mockRejectedValue(failure(404))
    await startRun(request, 'x')
    await vi.advanceTimersByTimeAsync(600)
    expect(run().contact).toBe('ok')
    await vi.advanceTimersByTimeAsync(2100)
    expect(run().contact).toBe('unreachable')
    await vi.advanceTimersByTimeAsync(4100)
    expect(run()).toMatchObject({ contact: 'lost', job: { status: 'running' } })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops asking with a key that may no longer read it', async () => {
    get.mockRejectedValue(failure(401))
    await startRun(request, 'x')
    await vi.advanceTimersByTimeAsync(600)
    expect(run().contact).toBe('refused')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('says a run is being cancelled until it has stopped, however long that takes, and only then what it left', async () => {
    const stopping = job({ status: 'cancelled', unwinding: true })
    cancel.mockResolvedValue(stopping)
    get.mockResolvedValue(stopping)
    await startRun(request, 'x')
    await cancelRun('gen_1')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(run().job.unwinding).toBe(true)
    expect(notices()).toEqual([])
    const asked = get.mock.calls.length
    expect(asked).toBeGreaterThan(50)

    get.mockResolvedValue(job({ status: 'cancelled', graphId: 'graph_2', written: { events: 2, arcs: 1, relationships: 0 } }))
    await vi.advanceTimersByTimeAsync(1100)
    expect(outcomeText(run())).toBe('Cancelled. What it had written stays: 2 events and 1 arc.')
    // The panel was closed: a notice tells it, once, and it is asked about no more.
    expect(notices()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(get).toHaveBeenCalledTimes(asked + 1)
  })

  it('cancels, then reads again what the run left behind', async () => {
    cancel.mockResolvedValue(job({ status: 'cancelled', graphId: 'graph_2', written: { events: 2, arcs: 0, relationships: 0 } }))
    get.mockResolvedValue(job({ status: 'cancelled', graphId: 'graph_2', written: { events: 3, arcs: 0, relationships: 0 } }))
    await startRun(request, 'x')
    await cancelRun('gen_1')
    expect(run().job.status).toBe('cancelled')
    await vi.advanceTimersByTimeAsync(1100)
    expect(outcomeText(run())).toBe('Cancelled. What it had written stays: 3 events.')
  })

  it('says when a cancel was not taken, and goes on watching', async () => {
    cancel.mockRejectedValue(new Error('No answer.'))
    get.mockResolvedValue(job({ progress: 50 }))
    await startRun(request, 'x')
    await cancelRun('gen_1')
    expect(run()).toMatchObject({ cancelling: false, cancelFailed: '“x” couldn’t be cancelled: No answer.' })
    await vi.advanceTimersByTimeAsync(1100)
    expect(run().job.progress).toBe(50)
  })

  it('finds after a reload what runs or ended lately, and not a trial, an old one or one dismissed', async () => {
    const now = Date.parse('2026-01-01T02:00:00.000Z')
    list.mockResolvedValue([
      job({ id: 'running' }),
      done({ id: 'lately', updatedAt: '2026-01-01T01:30:00.000Z' }),
      done({ id: 'old', updatedAt: '2026-01-01T00:30:00.000Z' }),
      job({ id: 'trial', dryRun: true }),
    ])
    get.mockImplementation(async (id) => (id === 'lately' ? done({ id }) : job({ id })))
    await findRuns(now)
    expect(useRuns.getState().runs.map((found) => found.job.id).sort()).toEqual(['lately', 'running'])
    dismissRun('lately')
    await findRuns(now)
    expect(useRuns.getState().runs.map((found) => found.job.id)).toEqual(['running'])
  })
})

describe('the words of a run', () => {
  const of = (values: Partial<GenerationJob>) => ({ job: values.status === 'completed' ? done(values) : job(values), contact: 'ok' as const })

  it('counts in words', () => {
    expect(countsText({ events: 1, arcs: 1, relationships: 0 })).toBe('1 event and 1 arc')
    expect(countsText({ events: 0, arcs: 0, relationships: 0 })).toBe('nothing')
  })

  it('is titled by the graph it made, then by what was asked for', () => {
    expect(runTitle({ job: done(), name: 'What if the engine worked' })).toBe('Engines at sea')
    expect(runTitle({ job: job(), name: 'What if the engine worked' })).toBe('What if the engine worked')
    expect(runTitle({ job: job() })).toBe('The new history')
    expect(runTitle({ job: done({ kind: 'expand' }), name: 'New events in Engines' })).toBe('New events in Engines')
  })

  it('claims no more than is known of a run a restart cut off', () => {
    expect(forgottenText(of({ written: { events: 2, arcs: 0, relationships: 0 } }))).toMatch(/What it had written stays: 2 events, or some more\.$/)
    expect(forgottenText(of({ kind: 'branch' }))).toMatch(/had made no graph when last heard of\. If one has appeared since/)
    expect(forgottenText(of({ graphId: 'graph_2' }))).toMatch(/The graph it had made is there/)
  })

  it('says how to take back events added to a graph, which undo does not', () => {
    expect(goingBackText(of({ status: 'completed', kind: 'expand' }))).toMatch(/Ctrl\+Z\) doesn’t take these back.*Versions/)
    expect(goingBackText(of({ status: 'cancelled', kind: 'expand', written: { events: 1, arcs: 1, relationships: 0 } }))).not.toBeNull()
    expect(goingBackText(of({ status: 'cancelled', kind: 'expand' }))).toBeNull()
    expect(goingBackText(of({ status: 'completed' }))).toBeNull()
  })

  it('says what a failure left, without ids', () => {
    expect(outcomeText(of({ status: 'failed', error: 'Event not found in graph graph_12' }))).toBe('It failed. Event not found in this graph. Nothing was written.')
    expect(withoutIds('Graph "graph_1-a" is gone')).not.toContain('graph_1')
  })

  it('says who wrote it: the model, templates, or templates because the model failed', () => {
    expect(sourceText(of({ status: 'completed' }))).toMatch(/No language model was used/)
    expect(sourceText(of({ status: 'completed', source: 'model' }))).toMatch(/language model/)
    const fell = done()
    expect(sourceText({ job: { ...fell, result: { ...fell.result!, modelError: 'overloaded' } }, contact: 'ok' })).toMatch(/overloaded/)
  })
})
