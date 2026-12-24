/**
 * Any sequence of writes the app accepts -- through the API, its batches and
 * transactions, the stream, the direct engine, a rollback, the restore of an event, an arc, a link or a
 * pressure, a pressure kept or removed
 * and merges with a branch that is written to as well, some of them at the same
 * moment -- leaves a graph (and its branch) whose export is written unchanged and
 * imports, which the validation routes pass, and whose live store and history
 * hold the same records. Each run is drawn from its seed, so a failure can be
 * run again: RANDOM_WRITE_SEEDS=7 runs seed 7 alone, RANDOM_WRITE_RUNS=200 more
 * of them.
 */

import { type Server, createServer } from 'http';
import { compareInstants } from '@althistory/calendar';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DirectEngine } from '@/cli/engine/DirectEngine';
import { type Body, type LocalApi, localApi } from '@/test/localApi';
import { STREAM_PATH, StreamHandler, StreamSessionManager, getStreamTokenStore, streamGraphExists } from '@/websocket';

const RUNS = Number(process.env.RANDOM_WRITE_RUNS ?? 12);
const SEEDS = process.env.RANDOM_WRITE_SEEDS?.split(',').map(Number) ?? Array.from({ length: RUNS }, (_, i) => i + 1);
const WRITES = 50;
const CHECK_EVERY = 10;

let api: LocalApi;
let engine: DirectEngine;
let server: Server;
let handler: StreamHandler;
let port: number;
beforeAll(async () => {
  api = await localApi();
  const { container } = api;
  handler = new StreamHandler({
    tokenStore: getStreamTokenStore(),
    sessionManager: new StreamSessionManager(),
    deps: {
      authService: container.authService,
      graphScopedRepositories: (graphId) => container.graphScopedRepositories(graphId),
      graphWriteVersioningService: container.graphWriteVersioningService,
      graphExists: (graphId) => streamGraphExists(container.graphRepository, graphId),
    },
  });
  server = createServer(api.app);
  handler.attach(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  engine = new DirectEngine({} as ConstructorParameters<typeof DirectEngine>[0]);
});
afterAll(async () => {
  await handler?.close();
  await new Promise((resolve) => server.close(resolve));
  await api?.close();
});

/** mulberry32: the same numbers for the same seed. */
function numbersOf(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const EVENTS = ['e0', 'e1', 'e2', 'e3', 'e4', 'e5', 'a1'];
const ARCS = ['a0', 'a1', 'a2', 'a3', 'e3', 'zz'];

/** One write after another for one graph, each drawn from the seed: right ones and wrong ones alike. */
function writerOf(
  graphId: string,
  random: () => number,
  log: string[],
  stream?: (type: string, data: Body) => Promise<string>,
  branch?: { id: string; write: () => Promise<void> }
): () => Promise<void> {
  const below = (n: number): number => Math.floor(random() * n);
  const pick = <T>(list: readonly T[]): T => list[below(list.length)]!;
  const date = () =>
    pick([
      '1800',
      '1810-05',
      '1820',
      '1830-06-15',
      '1840',
      '1850',
      '1870',
      '-000044-03-15',
      '1839-12-31T23:59:59.999Z',
    ]);
  const span = () => {
    const from = 1800 + below(8) * 10;
    return { start_time: String(from), end_time: String(from + 5 + below(80)) };
  };
  const metadata = (): unknown =>
    pick<unknown>([
      undefined,
      {},
      { note: 'x' },
      { arcId: pick(ARCS) },
      { arcId: pick(ARCS) },
      { arcId: null },
      { arc_ids: [pick(ARCS), pick(ARCS)] },
      { arc_id: pick(ARCS) },
      { arcId: 5 },
    ]);
  const score = (): unknown => pick<unknown>([0, 1, 0.3, undefined, 'x', 2]);
  const event = (): Body => ({
    id: pick(EVENTS),
    description: 'An event',
    actor: 'A',
    target: 'B',
    timestamp: date(),
    metadata: metadata(),
  });
  const arc = (): Body => ({
    id: pick(ARCS),
    name: 'An arc',
    ...span(),
    level: pick([0, 0, 1, 2, undefined]),
    ...(random() < 0.5 ? { parent_arc_id: pick([...ARCS, null, '']) } : {}),
    ...(random() < 0.2 ? { metadata: { parentArcId: pick(ARCS) } } : {}),
  });
  const eventEdit = (): Body => ({
    ...(random() < 0.6 ? { timestamp: date() } : {}),
    ...(random() < 0.4 ? { metadata: metadata() } : {}),
    ...(random() < 0.2 ? { description: `New ${below(99)}` } : {}),
  });
  const arcEdit = (): Body => ({
    ...(random() < 0.6 ? span() : {}),
    ...(random() < 0.3 ? { parent_arc_id: pick([...ARCS, null, '']) } : {}),
    ...(random() < 0.2 ? { level: below(3) } : {}),
    ...(random() < 0.2 ? { metadata: pick([{}, { note: 1 }, { parentArcId: pick(ARCS) }]) } : {}),
  });
  const link = (): Body => ({
    cause_event_id: pick(EVENTS),
    effect_event_id: pick(EVENTS),
    evidence: 'why',
    weight: score(),
    confidence: score(),
  });
  const several = <T>(make: () => T): T[] => Array.from({ length: 1 + below(4) }, make);
  /** Two of a list, not the same one twice; fewer if it has fewer. */
  const twoOf = <T>(all: readonly T[]): T[] => {
    const first = below(all.length);
    return all.length < 2 ? [...all] : [all[first]!, all[(first + 1 + below(all.length - 1)) % all.length]!];
  };
  const step = (): Body => {
    const [type, data] = pick<() => [string, Body]>([
      () => ['create_event', event()],
      () => ['create_arc', arc()],
      () => ['create_relationship', link()],
      () => ['update_event', { id: pick(EVENTS), ...eventEdit() }],
      () => ['update_arc', { id: pick(ARCS), ...arcEdit() }],
      () => ['delete_event', { id: pick(EVENTS) }],
      () => ['delete_arc', { id: pick(ARCS) }],
    ])();
    return { type, data };
  };

  const send = async (method: 'post' | 'put' | 'delete', url: string, body?: unknown): Promise<string> => {
    const { status, body: answer } = await api.send(method, url, graphId, body);
    if (status >= 500) throw new Error(`${status} ${method} ${url} ${JSON.stringify(body)}: ${JSON.stringify(answer)}`);
    return `${status} ${method} ${url} ${JSON.stringify(body)}`;
  };
  /** A write in process, whose refusal is an error. */
  const attempt = async (what: string, write: () => Promise<unknown>): Promise<string> =>
    write().then(
      () => `ok ${what}`,
      (error: Error) => `refused ${what}: ${error.message}`
    );

  const writes: Array<() => Promise<string>> = [
    () => send('post', '/api/events', event()),
    () => send('post', '/api/events', event()),
    () => send('post', '/api/arcs', arc()),
    () => send('post', '/api/arcs', arc()),
    () => send('put', `/api/events/${pick(EVENTS)}`, eventEdit()),
    () => send('put', `/api/arcs/${pick(ARCS)}`, arcEdit()),
    () => send('delete', `/api/events/${pick(EVENTS)}`),
    () => send('delete', `/api/arcs/${pick(ARCS)}`),
    () => {
      const { cause_event_id: causeEventId, effect_event_id: effectEventId, ...relationship } = link();
      const id = random() < 0.3 ? { id: pick([...EVENTS, ...ARCS, 'l1']) } : {};
      return send(pick(['post', 'post', 'put'] as const), '/api/causal/link', {
        causeEventId,
        effectEventId,
        relationship: { type: 'direct', ...relationship },
        ...id,
      });
    },
    () => {
      const [kind, make] = pick<[string, () => Body]>([
        ['events', event],
        ['arcs', arc],
        ['relationships', link],
      ]);
      return send('post', `/api/batch/${kind}`, {
        [kind]: several(make),
        validation: pick(['strict', 'lenient', 'skip']),
      });
    },
    () => send('post', '/api/batch/transaction', { operations: several(step), atomic: pick([true, false]) }),
    () => {
      const { description, timestamp, metadata: given } = event();
      const body = { description, timestamp, actor: 'A', target: 'B', metadata: given } as Parameters<
        DirectEngine['createEvent']
      >[1];
      return attempt(`direct event ${JSON.stringify(body)}`, () => engine.createEvent(graphId, body));
    },
    () => {
      const { start_time: startTime, end_time: endTime } = span();
      const body = { name: 'Direct', startTime, endTime, parentArcId: random() < 0.5 ? pick(ARCS) : undefined };
      return attempt(`direct arc ${JSON.stringify(body)}`, () => engine.createArc(graphId, body));
    },
    async () => {
      const latest = await api.container.graphRepository.getLatestVersion(graphId);
      const version = below((latest?.version ?? 0) + 1);
      return attempt(`rollback to ${version}`, () => api.container.graphService.rollbackGraph(graphId, version));
    },
  ];
  /** Takes back a deletion the graph's history has, of an event, an arc or a link, or asks for one it has not. */
  const restore = async (): Promise<string> => {
    const { versions } = await api.container.graphRepository.getVersionHistory(graphId, 1000, 0);
    const { eventRepository, arcRepository, causalService } = await api.container.graphScopedRepositories(graphId);
    const idsOf = (list: Array<{ id?: string }>) => new Set(list.map(({ id }) => id));
    const [type, url, there, others] = await pick([
      async () => ['event', '/api/events', idsOf(await eventRepository.findAll()), EVENTS] as const,
      async () => ['arc', '/api/arcs', idsOf(await arcRepository.findAll()), ARCS] as const,
      async () =>
        ['relationship', '/api/causal/link', idsOf(await causalService.getAllRelationships()), ['l1']] as const,
    ])();
    const gone = versions
      .flatMap(({ changes }) => changes.deleted)
      .filter((deleted) => deleted.type === type && !there.has(deleted.id));
    return send('post', `${url}/${gone.length > 0 ? pick(gone).id : pick(others)}/restore`);
  };
  const unlink = async (): Promise<string> => {
    const { causalService } = await api.container.graphScopedRepositories(graphId);
    const all = await causalService.getAllRelationships();
    if (all.length === 0) return 'no link to delete';
    const { id, cause_event_id: causeEventId, effect_event_id: effectEventId } = pick(all);
    return send('delete', '/api/causal/link', { id, causeEventId, effectEventId });
  };
  /** A link between two events that are there, the earlier one the cause: one drawn from any two is nearly always refused. */
  const rightLink = async (): Promise<string> => {
    const { eventRepository } = await api.container.graphScopedRepositories(graphId);
    const [one, other] = twoOf(await eventRepository.findAll());
    if (!one || !other) return 'no two events to link';
    const [cause, effect] = compareInstants(one.timestamp, other.timestamp) <= 0 ? [one, other] : [other, one];
    return send('post', '/api/causal/link', {
      causeEventId: cause.id,
      effectEventId: effect.id,
      relationship: { type: 'direct', weight: 0.5, confidence: 0.5, evidence: 'why' },
    });
  };
  /** The ids of the pressures the graph keeps. */
  const kept = async (): Promise<string[]> => api.container.graphRepository.getHeadIds(graphId, 'pressure');
  /** Keeps a pressure on some events there are, or on some that may not be. */
  const keep = async (): Promise<string> => {
    const { eventRepository } = await api.container.graphScopedRepositories(graphId);
    const there = (await eventRepository.findAll()).map(({ id }) => id);
    // Nothing to rest on yet: something to, for the next one.
    if (there.length < 2) return send('post', '/api/events', { ...event(), metadata: {} });
    return send('post', '/api/inference/pressures', {
      pressure_type: pick(['economic', 'social', 'political', 'environmental', 'political', 'cosmic']),
      description: 'A pressure',
      confidence_score: pick([0.2, 0.7, 0.9]),
      evidence_event_ids: random() < 0.8 ? twoOf(there) : [pick(EVENTS)],
      ...(random() < 0.3 ? { affected_arc_ids: [pick(ARCS)] } : {}),
      ...(random() < 0.3 ? { id: pick([...EVENTS, ...ARCS, 'p1', 'p1', 'p2']) } : {}),
    });
  };
  const unkeep = async (): Promise<string> => {
    const ids = await kept();
    return send('delete', `/api/inference/pressures/${ids.length > 0 ? pick(ids) : 'p1'}`);
  };
  const rekeep = async (): Promise<string> => {
    const { versions } = await api.container.graphRepository.getVersionHistory(graphId, 1000, 0);
    const there = new Set(await kept());
    const gone = versions.flatMap(({ changes }) => changes.deleted).filter((it) => it.type === 'pressure');
    const id = gone.find((it) => !there.has(it.id))?.id ?? 'p1';
    return send('post', `/api/inference/pressures/${id}/restore`);
  };
  writes.push(keep, keep, unkeep, rekeep, rekeep);
  writes.push(rightLink, rightLink, rightLink, unlink, restore, restore, restore, restore, restore, restore, restore);
  if (stream)
    writes.push(
      () => stream('event', event()),
      () => stream('arc', arc()),
      () => {
        const { relationship_type: _type, ...body } = link();
        return stream('relationship', body);
      }
    );
  if (branch) {
    // As the route does it, which takes ten merges a minute.
    const merge = async (target: string, sourceGraphId: string): Promise<string> => {
      const conflictResolution = pick(['keep-source', 'keep-target', 'keep-source', 'manual'] as const);
      const result = await api.container.graphService.mergeGraph(target, { sourceGraphId, conflictResolution });
      expect(result.mode).toBe('three-way');
      const why = result.success ? '' : JSON.stringify([result.anomalies, result.conflicts]).slice(0, 400);
      return `${result.success ? 'ok' : 'refused'} merge into ${target} ${conflictResolution} ${why}`;
    };
    const onBranch = async (): Promise<string> => {
      for (let writes = 1 + below(4); writes > 0; writes--) await branch.write();
      return 'wrote to the branch';
    };
    writes.push(
      onBranch,
      onBranch,
      onBranch,
      () => merge(graphId, branch.id),
      () => merge(graphId, branch.id)
    );
    writes.push(() => merge(branch.id, graphId));
  }
  return async () => {
    log.push(await pick(writes)());
  };
}

/** A stream open on one graph: sends a message and answers how it was acknowledged. */
async function openStream(
  graphId: string
): Promise<{ write: (type: string, data: Body) => Promise<string>; close: () => void }> {
  const { body } = await api.send('post', '/api/stream/token', graphId, {}).expect(201);
  const socket = new WebSocket(`ws://127.0.0.1:${port}${STREAM_PATH}?token=${body.token}`);
  const waiting = new Map<string, (answer: string) => void>();
  let sent = 0;
  await new Promise<void>((resolve, reject) => {
    socket.on('error', reject);
    socket.on('message', (raw) => {
      const message = JSON.parse(String(raw)) as {
        type: string;
        requestId?: string;
        success?: boolean;
        error?: string;
      };
      if (message.type === 'auth_result') resolve();
      if (message.type === 'ack')
        waiting.get(message.requestId!)?.(message.success ? 'ok' : `refused ${message.error}`);
    });
  });
  return {
    write: (type, data) =>
      new Promise((resolve) => {
        const requestId = `r${sent++}`;
        waiting.set(requestId, (answer) => resolve(`${answer} stream ${type} ${JSON.stringify(data)}`));
        socket.send(JSON.stringify({ type, requestId, data }));
      }),
    close: () => socket.close(),
  };
}

/** The graph exports unchanged, imports, checks clean, and is the same in both stores. */
async function expectSound(graphId: string, said: string): Promise<void> {
  const document = await api.exportOf(graphId);
  expect(document.metadata.adjustments, said).toBeUndefined();
  const imported = await api.importNew(document);
  expect(imported.errors ?? [], said).toEqual([]);
  expect(imported.success, said).toBe(true);

  const constraints = (await api.send('get', '/api/temporal/constraints', graphId)).body.data;
  expect(constraints.violations, said).toEqual([]);
  const { events, arcs, causalRelationships: relationships } = document.data;
  const checked = (await api.send('post', '/api/validate/graph', graphId, { events, arcs, relationships })).body;
  expect(checked.errors, said).toEqual({ temporal: [], causal: [], referential: [], data: [] });

  const scoped = await api.container.graphScopedRepositories(graphId);
  const idsOf = (list: Array<{ id: string }>): string[] => list.map(({ id }) => id).sort();
  expect(idsOf(await scoped.eventRepository.findAll()), said).toEqual(idsOf(events));
  expect(idsOf(await scoped.arcRepository.findAll()), said).toEqual(idsOf(arcs));
  expect(idsOf(await scoped.causalService.getAllRelationships()), said).toEqual(idsOf(relationships));

  // The pressures it keeps are read, exported and imported whole.
  const read = (await api.send('get', '/api/inference/pressures?status=kept&limit=1000', graphId)).body.data;
  const { inferredPressures } = document.data;
  expect(idsOf(read), said).toEqual(idsOf(inferredPressures));
  const back = await api.exportOf(imported.graphId!);
  const sorted = (list: typeof inferredPressures) => [...list].sort((a, b) => (a.id < b.id ? -1 : 1));
  expect(sorted(back.data.inferredPressures), said).toEqual(sorted(inferredPressures));
}

describe('any writes the app accepts', () => {
  /** How often a restore and a merge went through, over every seed. */
  const did = { events: 0, arcs: 0, links: 0, pressures: 0, kept: 0, merged: 0 };
  it.each(SEEDS)(
    'leave a graph that exports, imports and checks clean (seed %i)',
    { timeout: 60_000 },
    async (seed) => {
      const graphId = await api.newGraph(`Seed ${seed}`);
      const random = numbersOf(seed);
      const log: string[] = [];
      const stream = await openStream(graphId);
      // Its branch starts from some writes they share.
      const shared = writerOf(graphId, random, log);
      for (let i = 0; i < 12; i++) await shared();
      const { id: branchId } = await api.container.graphService.branchGraph(graphId, { name: `Branch ${seed}` });
      const branch = { id: branchId, write: writerOf(branchId, random, log) };
      const write = writerOf(graphId, random, log, stream.write, branch);
      for (let done = 1; done <= WRITES; done++) {
        if (random() < 0.25) await Promise.all([write(), write(), write()]);
        else await write();
        if (done % CHECK_EVERY !== 0) continue;
        const said = `seed ${seed}, after:\n${log.slice(-15).join('\n')}`;
        for (const id of [graphId, branchId]) await expectSound(id, said);
      }
      stream.close();
      // A run in which nearly everything is refused would prove nothing.
      expect(log.filter((line) => /^(2\d\d|ok)/.test(line)).length).toBeGreaterThan(WRITES / 5);
      const restored = (url: string) =>
        log.filter((line) => line.startsWith(`201 post /api/${url}/`) && /\/restore /.test(line)).length;
      did.events += restored('events');
      did.arcs += restored('arcs');
      did.links += restored('causal/link');
      did.pressures += restored('inference/pressures');
      did.kept += log.filter((line) => line.startsWith('201 post /api/inference/pressures {')).length;
      did.merged += log.filter((line) => /^ok merge/.test(line)).length;
    }
  );

  it.skipIf(SEEDS.length < 12)('kept pressures, restored entities and merged branches among them', () => {
    for (const kind of ['events', 'arcs', 'links', 'pressures', 'kept'] as const)
      expect(did[kind], JSON.stringify(did)).toBeGreaterThan(SEEDS.length / 2);
    expect(did.merged).toBeGreaterThan(SEEDS.length);
  });
});
