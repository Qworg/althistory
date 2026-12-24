/**
 * A write that has to wait for its graph: it is answered, whatever happens.
 * A batch that ran out of time in the queue used to get no answer at all, and
 * an edit behind a long import a 408 for time it had only spent waiting.
 */

import type { Express } from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { requestTimeout } from '@/api/middleware';
import { type LocalApi, localApi } from '@/test/localApi';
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
