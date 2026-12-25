/**
 * Writes to a graph -- events made, edited, deleted and restored, arcs and links
 * deleted and restored -- while an
 * import into it, or a merge, replaces its head and rebuilds its live store. A
 * write that was answered as saved is in both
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
/** The ids of a graph's links, in the live store and in the head. */
const links = async (graphId: string): Promise<{ live: string[]; head: string[] }> => {
  const { causalService } = await api.container.graphScopedRepositories(graphId);
  const idsOf = (list: { id?: string }[]) => list.map(({ id }) => String(id)).sort();
  return {
    live: idsOf(await causalService.getAllRelationships()),
    head: idsOf((await api.exportOf(graphId)).data.causalRelationships),
  };
};
const branchOf = async (graphId: string): Promise<string> =>
  (await api.send('post', `/api/graphs/${graphId}/branch`, null, { name: 'Branch' }).expect(201)).body.data.id;

type Job = { status: string; [field: string]: unknown };
const jobOf = async (id: string): Promise<Job> => (await api.send('get', `/api/import/jobs/${id}`, null)).body as Job;
async function ended(id: string): Promise<Job> {
  for (;;) {
    const job = await jobOf(id);
    if (!['pending', 'processing'].includes(job.status)) return job;
    // Not closer: the import routes take 600 requests a minute, which a slow machine used up.
    await new Promise((resolve) => setTimeout(resolve, 50));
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
  [
    'a three-way merge of a branch',
    async (graphId) => {
      const branch = await branchOf(graphId);
      expect((await ended(await startImport(branch, 'merge'))).status).toBe('completed');
      await api.send('delete', '/api/events/old-9', branch).expect(200);
      const answer = await api.send('post', `/api/graphs/${graphId}/merge`, null, {
        sourceGraphId: branch,
        conflictResolution: 'keep-source',
      });
      expect([answer.status, answer.body.success, answer.body.mode]).toEqual([200, true, 'three-way']);
      expect((await stored(graphId)).head.has('old-9')).toBe(false);
    },
  ],
];

describe('writes while a graph is replaced', () => {
  it.each(REPLACED)('are in the live store and the head alike after %s', async (name, replace) => {
    const graphId = await target();
    const made: string[] = [];
    const edited = new Map<string, string>();
    const arcs: string[] = [];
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
        const taken = `old-${worker + 4}`;
        const deleted = await api.send('delete', `/api/events/${taken}`, graphId);
        if (deleted.status !== 200) expect([name, deleted.status]).toEqual(['a replace import', 404]);
        else expect((await api.send('post', `/api/events/${taken}/restore`, graphId)).status).toBe(201);
        const arc = await api.send('post', '/api/arcs', graphId, {
          name: description,
          start_time: '1940-01-01T00:00:00Z',
          end_time: '1960-01-01T00:00:00Z',
        });
        expect(arc.status).toBe(201);
        const arcId = arc.body.data.id as string;
        const gone = await api.send('delete', `/api/arcs/${arcId}`, graphId);
        if (gone.status !== 200) expect([name, gone.status]).toEqual(['a replace import', 404]);
        else {
          expect((await api.send('post', `/api/arcs/${arcId}/restore`, graphId)).status).toBe(201);
          arcs.push(arcId);
        }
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
    const { live: liveLinks, head: headLinks } = await links(graphId);
    expect(liveLinks).toEqual(headLinks);
    expect([...head.keys()].filter((id) => id.startsWith('new-'))).toHaveLength(EVENTS);
    if (name !== 'a replace import')
      expect([...head.keys()]).toEqual(expect.arrayContaining(['old-4', 'old-5', 'old-6']));
    // Answered once the import was over, or beside a merge at any time: still there.
    for (const id of name === 'a replace import' ? made.slice(before) : made) expect(live.has(id)).toBe(true);
    for (const [id, description] of edited) if (live.has(id)) expect(live.get(id)).toBe(description);
    const { arcRepository } = await api.container.graphScopedRepositories(graphId);
    const liveArcs = (await arcRepository.findAll()).map(({ id }) => id).sort();
    expect(liveArcs).toEqual((await api.exportOf(graphId)).data.arcs.map(({ id }) => id).sort());
    if (name !== 'a replace import') expect(liveArcs).toEqual(expect.arrayContaining(arcs));
  });
});

describe('a merge and a restore, with a write before them', () => {
  /** What `then` answers when it is asked for while a write to the graph goes on, which `written` finishes. */
  const behind = async <T>(
    graphId: string,
    written: () => Promise<unknown>,
    then: () => PromiseLike<T>
  ): Promise<T> => {
    let release!: () => void;
    const held = withGraphWrite(graphId, async () => {
      await new Promise<void>((resolve) => (release = resolve));
      await written();
    });
    const answer = Promise.resolve(then());
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await held;
    return answer;
  };
  const rewordInTurn = (graphId: string) => async () => {
    const { eventRepository } = await api.container.graphScopedRepositories(graphId);
    const event = await eventRepository.update('old-0', { description: 'before the merge' });
    await api.container.graphWriteVersioningService.recordEvent(graphId, event!, 'update');
  };

  it('refuses the merge as stale when that write moved the graph on from its preview', async () => {
    const graphId = await target();
    const branch = await branchOf(graphId);
    await api.send('put', '/api/events/old-1', branch, { description: 'the branch’s' }).expect(200);
    const merge = (body: Record<string, unknown>) =>
      api.send('post', `/api/graphs/${graphId}/merge`, null, { sourceGraphId: branch, ...body });
    const { targetVersion, sourceVersion } = (await merge({ dryRun: true }).expect(200)).body;
    const expected = { expectedTargetVersion: targetVersion, expectedSourceVersion: sourceVersion };
    const answer = await behind(graphId, rewordInTurn(graphId), () => merge(expected));
    expect([answer.status, answer.body.stale]).toEqual([409, true]);
    const { live, head } = await stored(graphId);
    expect([...live].sort()).toEqual([...head].sort());
    expect([head.get('old-0'), head.get('old-1')]).toEqual(['before the merge', 'Event 1']);
  });

  it('answers a preview at once, whoever holds the graph', async () => {
    const graphId = await target();
    const branch = await branchOf(graphId);
    let previewed = false;
    const written = async (): Promise<void> => {
      while (!previewed) await new Promise((resolve) => setTimeout(resolve, 5));
    };
    const answer = await behind(graphId, written, async () => {
      const preview = await api.send('post', `/api/graphs/${graphId}/merge`, null, {
        sourceGraphId: branch,
        dryRun: true,
      });
      previewed = true;
      return preview;
    });
    expect(answer.status).toBe(200);
  });

  it('restores an event once, however many ask, and by what the graph holds by then', async () => {
    const graphId = await target();
    await api.send('delete', '/api/events/old-3', graphId).expect(200);
    const { eventRepository } = await api.container.graphScopedRepositories(graphId);
    const removeOther = async (): Promise<void> => {
      await eventRepository.delete('old-2');
      await api.container.graphWriteVersioningService.recordDeletion(graphId, 'event', 'old-2');
    };
    const answers = await behind(graphId, removeOther, () =>
      Promise.all([1, 2, 3].map(async () => api.send('post', '/api/events/old-3/restore', graphId)))
    );
    expect(answers.map(({ status }) => status).sort()).toEqual([201, 409, 409]);
    const { data } = answers.find(({ status }) => status === 201)!.body;
    expect(data).toMatchObject({ links: ['old-link-3'], lostLinks: [{ id: 'old-link-2' }] });
    const { live, head } = await links(graphId);
    expect(live).toEqual(head);
    expect(live).toContain('old-link-3');
  });

  // Two at once each found it gone: the second was refused by its id, or made another version.
  it('restores an arc and a link once, however many ask, and by what the graph holds by then', async () => {
    const graphId = await target();
    const span = { start_time: '1899-01-01T00:00:00Z', end_time: '1901-01-01T00:00:00Z' };
    await api.send('post', '/api/arcs', graphId, { id: 'era', name: 'Era', ...span }).expect(201);
    for (const id of ['old-0', 'old-1'])
      await api.send('put', `/api/events/${id}`, graphId, { metadata: { arcId: 'era' } }).expect(200);
    await api.send('delete', '/api/arcs/era', graphId).expect(200);
    const [causeEventId, effectEventId] = ['old-5', 'old-6'];
    await api
      .send('delete', '/api/causal/link', graphId, { causeEventId, effectEventId, id: 'old-link-5' })
      .expect(200);
    const versions = async () => (await api.container.graphRepository.getLatestVersion(graphId))!.version;
    const { eventRepository } = await api.container.graphScopedRepositories(graphId);
    const removeOther = async (): Promise<void> => {
      await eventRepository.delete('old-1');
      await api.container.graphWriteVersioningService.recordDeletion(graphId, 'event', 'old-1');
    };
    const before = await versions();
    const answers = await behind(graphId, removeOther, () =>
      Promise.all(
        ['/api/arcs/era/restore', '/api/causal/link/old-link-5/restore'].flatMap((url) =>
          [1, 2, 3].map(async () => api.send('post', url, graphId))
        )
      )
    );
    const statuses = answers.map(({ status }) => status);
    expect([statuses.slice(0, 3).sort(), statuses.slice(3).sort()]).toEqual([
      [201, 409, 409],
      [201, 409, 409],
    ]);
    // One for the event removed, one for each restored.
    expect(await versions()).toBe(before + 3);
    const { data } = answers.slice(0, 3).find(({ status }) => status === 201)!.body;
    expect(data).toMatchObject({ events: ['old-0'], leftEvents: [{ id: 'old-1' }] });
    const { live, head } = await links(graphId);
    expect(live).toEqual(head);
    expect(live).toContain('old-link-5');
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
