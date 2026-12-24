/**
 * What the review of the write-integrity work found: a parent named only in
 * metadata, a failed transaction that kept some of its writes, and batches
 * that did not say what they left out.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Body, type LocalApi, localApi } from '@/test/localApi';

let api: LocalApi;
beforeAll(async () => {
  api = await localApi();
});
afterAll(() => api.close());

const event = (id: string, timestamp: string, metadata?: Body): Body => ({
  id,
  description: `Event ${id}`,
  actor: 'A',
  target: 'B',
  timestamp,
  ...(metadata ? { metadata } : {}),
});
const arc = (id: string, start: string, end: string, extra: Body = {}): Body => ({
  id,
  name: `Arc ${id}`,
  start_time: start,
  end_time: end,
  ...extra,
});
const link = (causeEventId: string, effectEventId: string, evidence = 'because'): Body => ({
  causeEventId,
  effectEventId,
  relationship: { type: 'direct', strength: 0.5, confidence: 0.5, evidence },
});
const versionOf = async (graphId: string): Promise<number> =>
  (await api.container.graphRepository.getLatestVersion(graphId))?.version ?? -1;
/** Everything the live store holds, with its order left out. */
const live = async (graphId: string): Promise<unknown> => {
  const { eventRepository, arcRepository, causalService } = await api.container.graphScopedRepositories(graphId);
  const sorted = <T extends { id: string }>(list: T[]): unknown[] =>
    [...list].sort((a, b) => (a.id < b.id ? -1 : 1)).map((entity) => JSON.parse(JSON.stringify(entity)));
  return {
    events: sorted(await eventRepository.findAll()),
    arcs: sorted(await arcRepository.findAll()),
    links: sorted((await causalService.getAllRelationships()) as Array<{ id: string }>),
  };
};

describe('an arc with no parent, whose metadata names one', () => {
  for (const none of [null, '']) {
    it(`is stored with none, by every door (parent_arc_id: ${JSON.stringify(none)})`, async () => {
      const g = await api.newGraph();
      const bogus = { parent_arc_id: none, metadata: { parentArcId: 'nope', note: 'kept' }, level: 0 };
      await api.send('post', '/api/arcs', g, arc('made', '1800', '1900', bogus)).expect(201);
      await api.send('post', '/api/batch/arcs', g, { arcs: [arc('batched', '1800', '1900', bogus)] }).expect(201);
      await api
        .send('post', '/api/batch/transaction', g, {
          operations: [{ type: 'create_arc', data: arc('stepped', '1800', '1900', bogus) }],
        })
        .expect(200);
      await api.send('post', '/api/arcs', g, arc('edited', '1800', '1900', { level: 0 })).expect(201);
      await api.send('put', '/api/arcs/edited', g, bogus).expect(200);
      const { arcRepository } = await api.container.graphScopedRepositories(g);
      for (const id of ['made', 'batched', 'stepped', 'edited']) {
        const { metadata } = (await arcRepository.findById(id))!;
        expect(metadata).toMatchObject({ note: 'kept' });
        expect(metadata).not.toHaveProperty('parentArcId');
      }
      const imported = await api.importNew(await api.exportOf(g));
      expect(imported.errors).toEqual([]);
    });
  }
});

describe('an atomic transaction that fails', () => {
  const graph = async (): Promise<string> => {
    const g = await api.newGraph();
    await api.send('post', '/api/arcs', g, arc('p', '1800', '1900', { level: 0 })).expect(201);
    await api.send('post', '/api/arcs', g, arc('c', '1810', '1890', { parent_arc_id: 'p' })).expect(201);
    await api.send('post', '/api/events', g, event('a', '1820', { arcId: 'c', source: 'x' })).expect(201);
    await api.send('post', '/api/events', g, event('b', '1830', { arcId: 'p' })).expect(201);
    await api.send('post', '/api/events', g, event('d', '1840')).expect(201);
    await api.send('post', '/api/causal/link', g, link('a', 'b', 'first')).expect(201);
    await api.send('post', '/api/causal/link', g, link('a', 'b', 'second')).expect(201);
    await api.send('post', '/api/causal/link', g, link('b', 'd')).expect(201);
    return g;
  };
  const bad = { type: 'update_event', data: { id: 'nowhere', description: 'x' } };

  const cases: Record<string, unknown[]> = {
    'an update': [{ type: 'update_event', data: { id: 'a', description: 'New', timestamp: '1825', metadata: {} } }],
    'a deleted event with links': [{ type: 'delete_event', data: { id: 'b' } }],
    'a deleted link': [{ type: 'delete_relationship', data: { cause_event_id: 'a', effect_event_id: 'b' } }],
    'an event deleted and made again': [
      { type: 'delete_event', data: { id: 'd' } },
      { type: 'create_event', data: event('d', '1700') },
    ],
    'an event updated and then deleted': [
      { type: 'update_event', data: { id: 'a', description: 'New' } },
      { type: 'delete_event', data: { id: 'a' } },
    ],
    'some of everything': [
      { type: 'create_event', data: event('n', '1850') },
      { type: 'create_relationship', data: { cause_event_id: 'd', effect_event_id: 'n', evidence: 'e' } },
      { type: 'delete_event', data: { id: 'n' } },
      { type: 'delete_arc', data: { id: 'c' } },
      { type: 'update_event', data: { id: 'a', metadata: { arcId: 'p' } } },
      { type: 'delete_event', data: { id: 'b' } },
      { type: 'create_arc', data: arc('q', '1800', '1810', { level: 0 }) },
    ],
  };
  for (const [name, operations] of Object.entries(cases)) {
    it(`puts back ${name}: the live store, the versions and the export are as they were`, async () => {
      const g = await graph();
      const before = { live: await live(g), version: await versionOf(g), data: (await api.exportOf(g)).data };
      const answer = await api
        .send('post', '/api/batch/transaction', g, { operations: [...operations, bad] })
        .expect(400);
      expect(answer.body.error.code).toBe('TRANSACTION_FAILED');
      expect(answer.body.result.rollbackPerformed).toBe(true);
      expect(answer.body.result.rollbackFailures).toBeUndefined();
      expect({ live: await live(g), version: await versionOf(g), data: (await api.exportOf(g)).data }).toEqual(before);
    });
  }
});

describe('a batch of creates', () => {
  it('names every item it left out, and does not call that a success', async () => {
    const g = await api.newGraph();
    const events = [event('one', '1800'), event('two', 'not a date'), event('three', '1801')];
    for (const mode of [{ validation: 'lenient' }, { onError: 'skip' }, { onError: 'collect' }]) {
      const answer = await api.send('post', '/api/batch/events', await api.newGraph(), { events, ...mode }).expect(207);
      expect(answer.body).toMatchObject({ success: false, created: ['one', 'three'] });
      expect(answer.body.failed.map((item: { index: number }) => item.index)).toEqual([1]);
    }
    await api.send('post', '/api/batch/events', g, { events: [events[0], events[2]] }).expect(201);
    const relationships = [
      { cause_event_id: 'one', effect_event_id: 'three', evidence: 'e' },
      { cause_event_id: 'one', effect_event_id: 'three', evidence: 'e', weight: 7 },
      { cause_event_id: 'one', effect_event_id: 'gone', evidence: 'e' },
    ];
    const links = await api
      .send('post', '/api/batch/relationships', g, { relationships, validation: 'lenient', onError: 'skip' })
      .expect(207);
    expect(links.body.success).toBe(false);
    expect(links.body.failed.map((item: { index: number }) => item.index)).toEqual([1, 2]);
  });
});
