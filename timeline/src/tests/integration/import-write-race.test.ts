/**
 * Writes to a graph while an import into it, or a merge, replaces its head and
 * rebuilds its live store. A write that was answered as saved is in both
 * stores afterwards, or (one a replace import then removed) in neither: it
 * used to be cleared from the live store while the head kept it. And a cancel
 * is answered, and obeyed, whatever holds the graph.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AlthistoryExport } from '@/services/ExportService';
import { type LocalApi, localApi } from '@/test/localApi';
import { withGraphWrite } from '@/utils/graphWriteLock';

const EVENTS = 150;
let api: LocalApi;
beforeAll(async () => {
  api = await localApi({ GRAPH_WRITE_WAIT_MS: '60000' });
});
afterAll(() => api.close());

const documentOf = (count: number, prefix: string): AlthistoryExport =>
  ({
    version: '1.0',
    metadata: {
      graphId: 'elsewhere',
      graphName: prefix,
      exportedAt: '2024-01-01T00:00:00.000Z',
      sourceVersion: '1.0.0',
      graphVersion: 0,
    },
    data: {
      events: Array.from({ length: count }, (_, i) => ({
        id: `${prefix}-${i}`,
        description: `Event ${i}`,
        actor: 'Actor',
        target: 'Target',
        timestamp: new Date(Date.UTC(1900, 0, 1 + i)).toISOString(),
      })),
      arcs: [],
      causalRelationships: Array.from({ length: count - 1 }, (_, i) => ({
        id: `${prefix}-link-${i}`,
        cause_event_id: `${prefix}-${i}`,
        effect_event_id: `${prefix}-${i + 1}`,
        weight: 0.5,
        confidence: 0.5,
        evidence: 'x',
        relationship_type: 'direct',
      })),
      inferredPressures: [],
    },
  }) as unknown as AlthistoryExport;

const target = async (): Promise<string> => (await api.importNew(documentOf(10, 'old'))).graphId;

const stored = async (graphId: string): Promise<{ live: Map<string, string>; head: Map<string, string> }> => {
  const { eventRepository } = await api.container.graphScopedRepositories(graphId);
  const byId = (events: { id: string; description: string }[]) => new Map(events.map((e) => [e.id, e.description]));
  return { live: byId(await eventRepository.findAll()), head: byId((await api.exportOf(graphId)).data.events) };
};

type Job = { status: string; [field: string]: unknown };
const jobOf = async (id: string): Promise<Job> => (await api.send('get', `/api/import/jobs/${id}`, null)).body as Job;
async function ended(id: string): Promise<Job> {
  for (;;) {
    const job = await jobOf(id);
    if (!['pending', 'processing'].includes(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const startImport = async (graphId: string, mode: 'merge' | 'replace', count = EVENTS): Promise<string> => {
  const started = await api
    .send('post', '/api/import', graphId, {
      data: documentOf(count, 'new'),
      targetGraphId: graphId,
      mode,
      async: true,
    })
    .expect(202);
  return started.body.jobId as string;
};

const REPLACED: [string, (graphId: string) => Promise<void>][] = [
  [
    'a merge import',
    async (graphId) => expect((await ended(await startImport(graphId, 'merge'))).status).toBe('completed'),
  ],
  [
    'a replace import',
    async (graphId) => expect((await ended(await startImport(graphId, 'replace'))).status).toBe('completed'),
  ],
  [
    'a merge of graphs',
    async (graphId) => {
      const source = (await api.importNew(documentOf(EVENTS, 'new'))).graphId;
      const answer = await api.send('post', `/api/graphs/${graphId}/merge`, null, {
        sourceGraphId: source,
        conflictResolution: 'keep-source',
      });
      expect([answer.status, answer.body.success]).toEqual([200, true]);
    },
  ],
];

describe('writes while a graph is replaced', () => {
  it.each(REPLACED)('are in the live store and the head alike after %s', async (name, replace) => {
    const graphId = await target();
    const made: string[] = [];
    const edited = new Map<string, string>();
    let over = false;
    const writer = async (worker: number): Promise<void> => {
      for (let i = 0; !over; i++) {
        const description = `written ${worker}.${i}`;
        const added = await api.send('post', '/api/events', graphId, {
          description,
          actor: 'W',
          target: 'W',
          timestamp: '1950-01-01T00:00:00Z',
        });
        expect(added.status).toBe(201);
        made.push(added.body.data.id as string);
        const id = `old-${worker}`;
        const put = await api.send('put', `/api/events/${id}`, graphId, { description });
        // Only a replace import removes it.
        if (put.status === 200) edited.set(id, description);
        else expect([name, put.status]).toEqual(['a replace import', 404]);
      }
    };
    const writers = [0, 1, 2].map(writer);
    await replace(graphId);
    const before = made.length;
    while (made.length < before + 3) await new Promise((resolve) => setTimeout(resolve, 5));
    over = true;
    await Promise.all(writers);

    const { live, head } = await stored(graphId);
    expect([...live].sort()).toEqual([...head].sort());
    expect([...head.keys()].filter((id) => id.startsWith('new-'))).toHaveLength(EVENTS);
    // Answered once the import was over, or beside a merge at any time: still there.
    for (const id of name === 'a replace import' ? made.slice(before) : made) expect(live.has(id)).toBe(true);
    for (const [id, description] of edited) if (live.has(id)) expect(live.get(id)).toBe(description);
  });
});

describe('a cancel, whatever holds the graph', () => {
  it('stops an import that holds it, while a write waits behind it', async () => {
    const graphId = await target();
    const versions = api.container.graphRepository;
    const jobId = await startImport(graphId, 'merge', 100);
    while ((await jobOf(jobId)).status === 'pending') await new Promise((resolve) => setTimeout(resolve, 1));
    const write = api.send('put', '/api/events/old-0', graphId, { description: 'behind' }).then((r) => r.status);
    const cancel = await api.send('post', `/api/import/jobs/${jobId}/cancel`, null);
    const job = await ended(jobId);
    // It either stopped it, or says that it came too late.
    expect([cancel.status, job.status]).toEqual(cancel.status === 200 ? [200, 'cancelled'] : [409, 'completed']);
    expect(await write).toBe(200);
    const { live, head } = await stored(graphId);
    expect([...live].sort()).toEqual([...head].sort());
    expect(live.size).toBe(job.status === 'cancelled' ? 10 : 110);
    expect((await versions.findById(graphId))?.metadata.eventCount).toBe(live.size);
  });

  it('stops an import that still waits for it at once, and lets the next write in turn', async () => {
    const graphId = await target();
    let release!: () => void;
    const held = withGraphWrite(graphId, () => new Promise<void>((resolve) => (release = resolve)));
    const jobId = await startImport(graphId, 'replace');
    while ((await jobOf(jobId)).status === 'pending') await new Promise((resolve) => setTimeout(resolve, 1));
    const write = api.send('put', '/api/events/old-0', graphId, { description: 'behind' }).then((r) => r.status);
    await new Promise((resolve) => setTimeout(resolve, 20));

    await api.send('post', `/api/import/jobs/${jobId}/cancel`, null).expect(200);
    // The write before it is still going on.
    expect((await ended(jobId)).status).toBe('cancelled');
    expect((await stored(graphId)).live.get('old-0')).toBe('Event 0');

    release();
    await held;
    expect(await write).toBe(200);
    expect((await stored(graphId)).live.size).toBe(10);
  });
});
