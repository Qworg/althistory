// @vitest-environment node
/**
 * A write that has to wait for its graph: it is answered, whatever happens.
 * A batch that ran out of time in the queue used to get no answer at all, and
 * an edit behind a long import a 408 for time it had only spent waiting.
 */

import type { Express } from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { requestTimeout } from '@/api/middleware';
import { type LocalApi, localApi } from '@/test/localApi';
import { DirectEngine } from '@/cli/engine/DirectEngine';
import { RemoteEngine } from '@/cli/engine/RemoteEngine';
import { TimelineGenerator } from '@/cli/generator/TimelineGenerator';
import { GenerationCancelledError } from '@/cli/generator/GenerationHooks';
import type { SimulationStep } from '@/services/SimulationService';
import { withGraphWrite } from '@/utils/graphWriteLock';

const BUDGET_MS = 300;
const WAIT_MS = 1000;
let api: LocalApi;
let app: Express;
let graph: string;

const event = (id: string): Record<string, string> => ({
  id,
  actor: 'a',
  target: 'b',
  description: id,
  timestamp: '1900-01-01T00:00:00Z',
});

/** A write that holds the graph until it is let go. */
function hold(): { release: () => void; done: Promise<void> } {
  let release!: () => void;
  const done = withGraphWrite(graph, () => new Promise<void>((resolve) => (release = resolve)));
  return { release: () => release(), done };
}

const put = (description: string) => api.send('put', '/api/events/held', graph, { description }, app);
const batch = (id: string) => api.send('post', '/api/batch/events', graph, { events: [event(id)] }, app);
const read = (id: string) => api.send('get', `/api/events/${id}`, graph);

beforeAll(async () => {
  api = await localApi({ GRAPH_WRITE_WAIT_MS: String(WAIT_MS) });
  app = await api.appWith(requestTimeout(BUDGET_MS) as never);
  graph = await api.newGraph('busy');
  await api.send('post', '/api/events', graph, event('held')).expect(201);
});

afterAll(() => api.close());

describe('a write waiting for its graph', () => {
  it('is saved once its turn comes, though it waited past its time budget', async () => {
    const { release, done } = hold();
    const waiting = Promise.all([put('after the wait').then((r) => r), batch('queued').then((r) => r)]);
    await new Promise((resolve) => setTimeout(resolve, BUDGET_MS * 2));
    release();
    await done;
    const [edited, made] = await waiting;
    expect([edited.status, made.status]).toEqual([200, 201]);
    expect((await read('held')).body.data.description).toBe('after the wait');
  });

  it('is answered 503 with a Retry-After when the wait is too long, a batch too, and writes nothing', async () => {
    const { release, done } = hold();
    const refused = await Promise.all([put('never'), batch('never')]);
    for (const answer of refused) {
      expect(answer.status).toBe(503);
      expect(answer.body.error.code).toBe('GRAPH_BUSY');
      expect(answer.body.error.message).toMatch(/busy.*Nothing was saved.*Try again/);
      expect(Number(answer.headers['retry-after'])).toBeGreaterThan(0);
    }
    release();
    await done;
    expect((await read('held')).body.data.description).toBe('after the wait');
    await read('never').expect(404);
  });

  it('is answered 408 when its own work runs out of time inside a batch', async () => {
    const scoped = await api.container.graphScopedRepositories(graph);
    const slow = vi
      .spyOn(api.container, 'graphScopedRepositories')
      .mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(scoped), BUDGET_MS * 3)));
    try {
      const answer = await batch('slow');
      expect(answer.status).toBe(408);
    } finally {
      slow.mockRestore();
    }
    await new Promise((resolve) => setTimeout(resolve, BUDGET_MS * 3));
    await read('slow').expect(404);
  });
});

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('background work and work half done', () => {
  type Job = { status: string; error?: string };
  const jobOf = async (id: string): Promise<Job> => (await api.send('get', `/api/import/jobs/${id}`, null)).body as Job;
  const startImport = async (id: string): Promise<string> => {
    const document = await api.exportOf(graph);
    delete (document.metadata as { checksum?: string }).checksum;
    document.data.events = [event(id)] as never;
    const body = { data: document, targetGraphId: graph, mode: 'merge', async: true };
    return (await api.send('post', '/api/import', graph, body, app).expect(202)).body.jobId as string;
  };

  it('an import job waits for its graph past the limit of a request, and then runs', async () => {
    const { release, done } = hold();
    const jobId = await startImport('patient');
    await pause(WAIT_MS * 1.5);
    expect((await jobOf(jobId)).status).toBe('processing');
    release();
    await done;
    await vi.waitFor(async () => expect((await jobOf(jobId)).status).toBe('completed'), { timeout: 5000 });
    await read('patient').expect(200);
  });

  it('an import job that waits past that limit still stops at once when it is cancelled', async () => {
    const { release, done } = hold();
    const jobId = await startImport('stopped');
    await pause(WAIT_MS * 1.5);
    await api.send('post', `/api/import/jobs/${jobId}/cancel`, null).expect(200);
    await vi.waitFor(async () => expect((await jobOf(jobId)).status).toBe('cancelled'), { timeout: 500 });
    release();
    await done;
    await read('stopped').expect(404);
  });

  it('a simulation that has saved a step waits for the next, and is not answered that nothing was saved', async () => {
    const simulation = api.container.simulationService;
    const simulate = simulation.simulate.bind(simulation);
    let holder: ReturnType<typeof hold> | undefined;
    const spy = vi.spyOn(simulation, 'simulate').mockImplementation((request) =>
      simulate(request, (step: SimulationStep) => {
        // Another write takes the graph between the first step and the second.
        if (step.index === 0) holder = hold();
      })
    );
    // Time for the first step on a slow machine, and less than the wait after it.
    const patient = await api.appWith(requestTimeout(WAIT_MS) as never);
    try {
      const run = api
        .send('post', '/api/inference/simulate', graph, { anchorEventId: 'held', steps: 3 }, patient)
        .then((r) => r);
      await vi.waitFor(() => expect(holder).toBeDefined(), { timeout: 5000 });
      await pause(WAIT_MS * 1.5);
      holder!.release();
      const answer = await run;
      expect(answer.status).toBe(200);
      expect(answer.body.data.events).toHaveLength(3);
    } finally {
      spy.mockRestore();
    }
  });

  it('an expansion that is cancelled while it waits writes nothing and stops at once', async () => {
    const { release, done } = hold();
    const { arcRepository } = await api.container.graphScopedRepositories(graph);
    const before = (await arcRepository.findAll()).length;
    const cancel = new AbortController();
    const window = { startTime: '1900', endTime: '1910' };
    const run = new TimelineGenerator().generateExpand({ graphId: graph, ...window }, api.container, {
      signal: cancel.signal,
    });
    const ended = expect(run).rejects.toBeInstanceOf(GenerationCancelledError);
    await pause(100);
    cancel.abort();
    await ended;
    release();
    await done;
    expect((await arcRepository.findAll()).length).toBe(before);
  });
});

describe('a write of the command line in process', () => {
  const engine = new DirectEngine();
  const state = async (): Promise<string> => JSON.stringify(await api.container.graphRepository.checkout(graph));
  const arc = { name: 'line', startTime: '1890', endTime: '1910' };
  const dated = { description: 'line', actor: 'a', target: 'b', timestamp: '1900' };
  let line: string;
  let one: string;
  let two: string;
  let three: string;

  beforeAll(async () => {
    line = (await engine.createArc(graph, arc)).id;
    one = (await engine.createEvent(graph, dated)).id;
    two = (await engine.createEvent(graph, dated)).id;
    three = (await engine.createEvent(graph, dated)).id;
    await engine.createCausalLink(graph, { causeId: one, effectId: two, reasoning: 'it led to it' });
  });

  it.each<[string, () => Promise<unknown>, changes?: boolean]>([
    ['createEvent', () => engine.createEvent(graph, { ...dated, description: 'another' })],
    ['updateEvent', () => engine.updateEvent(graph, one, { description: 'said anew' })],
    ['assignEventToArc', () => engine.assignEventToArc(graph, one, line)],
    ['createArc', () => engine.createArc(graph, { ...arc, name: 'another' })],
    ['updateArc', () => engine.updateArc(graph, line, { name: 'renamed' })],
    ['deleteCausalLink', () => engine.deleteCausalLink(graph, one, two)],
    [
      'createCausalLink',
      () => engine.createCausalLink(graph, { causeId: one, effectId: two, reasoning: 'it led to it' }),
    ],
    ['deleteEvent', () => engine.deleteEvent(graph, three)],
    ['deleteArc', () => engine.deleteArc(graph, line)],
    [
      'ingestText',
      () => engine.ingestText(graph, 'In 1905, Einstein published his papers in Bern.', { mode: 'pattern' }),
    ],
    ['a repair', () => engine.validateGraph(graph, false, true), false],
  ])('%s waits for its graph', async (_name, write, changes = true) => {
    const before = await state();
    const { release, done } = hold();
    let answered = false;
    const written = write().then(() => (answered = true));
    await pause(150);
    const during = [answered, (await state()) === before];
    release();
    await Promise.all([done, written]);
    expect(during).toEqual([false, true]);
    expect((await state()) !== before).toBe(changes);
  });
});

describe('a repair over HTTP, one request for each change', () => {
  /** A graph with two events, each outside its arc or in one that is `gone`, as an older version could store. */
  async function brokenGraph(gone = false): Promise<string> {
    const id = await api.newGraph('broken');
    const added = ['p', 'q'].flatMap((name) => [
      {
        type: 'arc' as const,
        id: name,
        data: { name, description: '', start_time: '1900-01-01T00:00:00Z', end_time: '1910-01-01T00:00:00Z', level: 0 },
      },
      {
        type: 'event' as const,
        id: `in-${name}`,
        data: {
          ...event(`in-${name}`),
          timestamp: '1950-01-01T00:00:00Z',
          metadata: { arcId: gone ? `no-${name}` : name },
        },
      },
    ]);
    await api.container.graphRepository.commitChanges(id, { added, modified: [], deleted: [] } as never, 'update');
    await api.container.liveStoreSyncService.materialize(id);
    return id;
  }
  const repair = async (id: string, on: Express, sleep: (ms: number) => Promise<void>) => {
    const server = on.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address() as { port: number };
    try {
      return await new RemoteEngine(`http://127.0.0.1:${port}`, api.key, { sleep }).validateGraph(id, false, true);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  };
  /** The app, with every edit from the `from`th on refused as busy, `times` times. */
  const busyApp = (from: number, times: number): Promise<Express> => {
    let edits = 0;
    return api.appWith((req, res, next) => {
      if (req.method !== 'PUT') return next();
      edits += 1;
      if (edits < from || edits >= from + times) return next();
      const error = { code: 'GRAPH_BUSY', message: 'The graph is busy with another change. Nothing was saved.' };
      res.status(503).set('Retry-After', '1').json({ error });
    });
  };

  it('waits for a graph that another change holds', async () => {
    const id = await brokenGraph();
    const waits: number[] = [];
    const report = await repair(id, await busyApp(2, 3), async (ms) => void waits.push(ms));
    expect(report.repairsApplied).toHaveLength(2);
    expect(report.repairFailures).toBeUndefined();
    expect(waits).toEqual([1000, 1000, 1000]);
  });

  /** What the other change did, which the repair waited for: written as a whole import or merge is. */
  const change = async (id: string, modified: Array<{ type: string; id: string; data: Record<string, unknown> }>) => {
    await api.container.graphRepository.commitChanges(id, { added: [], modified, deleted: [] } as never, 'update');
    await api.container.liveStoreSyncService.materialize(id);
  };
  const during = async (id: string, by: (data: Head) => Parameters<typeof change>[1]) => {
    const before = await api.container.graphRepository.checkout(id);
    let changed = false;
    const report = await repair(id, await busyApp(1, 1), async () => {
      if (!changed) await change(id, by(before));
      changed = true;
    });
    expect(changed).toBe(true);
    return { report, after: await api.container.graphRepository.checkout(id) };
  };
  type Head = Awaited<ReturnType<typeof api.container.graphRepository.checkout>>;

  it('works a repair of an event out again after the change it waited for, and leaves what that put right', async () => {
    const { report, after } = await during(await brokenGraph(true), ({ events, arcs }) => [
      { type: 'event', id: 'in-p', data: { ...events['in-p'], metadata: { arcId: 'no-p', note: 'kept' } } },
      { type: 'event', id: 'in-q', data: { ...events['in-q'], metadata: { arcId: 'q', note: 'kept' } } },
      { type: 'arc', id: 'q', data: { ...arcs.q, end_time: '1960-01-01T00:00:00.000Z' } },
    ]);
    expect(report.repairsApplied).toHaveLength(1);
    expect(after.events['in-p'].metadata).toEqual({ note: 'kept' });
    expect(after.events['in-q'].metadata).toEqual({ arcId: 'q', note: 'kept' });
  });

  it('works the dates of an arc out again too', async () => {
    const { report, after } = await during(await brokenGraph(), ({ arcs }) => [
      { type: 'arc', id: 'p', data: { ...arcs.p, start_time: '1850-01-01T00:00:00.000Z' } },
      { type: 'arc', id: 'q', data: { ...arcs.q, end_time: '1960-01-01T00:00:00.000Z' } },
    ]);
    expect(report.repairsApplied).toHaveLength(1);
    expect(after.arcs.p).toMatchObject({
      start_time: '1850-01-01T00:00:00.000Z',
      end_time: '1950-01-01T00:00:00.000Z',
    });
    expect(after.arcs.q.end_time).toBe('1960-01-01T00:00:00.000Z');
  });

  it('does not turn round a link that the change an earlier repair waited for put in order', async () => {
    const id = await brokenGraph();
    const { events, arcs } = await api.container.graphRepository.checkout(id);
    const link = { cause_event_id: 'late', effect_event_id: 'early', weight: 0.5, confidence: 0.5, evidence: 'x' };
    const late = { ...events['in-p'], id: 'late', timestamp: '1905-01-01T00:00:00.000Z', metadata: {} };
    const added = [
      { type: 'event', id: 'late', data: late },
      { type: 'event', id: 'early', data: { ...late, id: 'early', timestamp: '1901-01-01T00:00:00.000Z' } },
      { type: 'relationship', id: 'l', data: { id: 'l', relationship_type: 'direct', ...link } },
    ];
    await api.container.graphRepository.commitChanges(id, { added, modified: [], deleted: [] } as never, 'update');
    await api.container.liveStoreSyncService.materialize(id);

    const end_time = '1960-01-01T00:00:00.000Z';
    const { report, after } = await during(id, () => [
      { type: 'arc', id: 'p', data: { ...arcs.p, end_time } },
      { type: 'arc', id: 'q', data: { ...arcs.q, end_time } },
      { type: 'event', id: 'late', data: { ...late, timestamp: '1900-01-01T00:00:00.000Z' } },
    ]);
    expect(report.repairsApplied).toEqual([]);
    expect(Object.values(after.relationships)).toMatchObject([link]);
  });

  it('says what it saved when it has to stop, not that nothing was', async () => {
    const id = await brokenGraph(true);
    const run = repair(id, await busyApp(2, 1000), async () => undefined);
    await expect(run).rejects.toMatchObject({ code: 'REPAIR_INCOMPLETE', details: { saved: 1 } });
    await expect(run).rejects.toThrow(/stopped part-way.*kept.*stayed busy/);
    await expect(run).rejects.not.toThrow(/Nothing was saved/);
  });
});
