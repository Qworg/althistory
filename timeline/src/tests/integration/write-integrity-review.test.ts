/**
 * What the review of the write-integrity work found: a parent named only in
 * metadata, a failed transaction that kept some of its writes, and batches
 * that did not say what they left out.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AsyncResource } from 'node:async_hooks';
import { DirectEngine } from '@/cli/engine/DirectEngine';
import { TimelineGenerator } from '@/cli/generator/TimelineGenerator';
import { type Body, type LocalApi, localApi } from '@/test/localApi';
import { withGraphWrite } from '@/utils/graphWriteLock';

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

describe('an edit that changes nothing', () => {
  it('of an arc or a link says so and makes no version, even one that sends the whole record back', async () => {
    const g = await api.newGraph();
    await api.send('post', '/api/arcs', g, arc('p', '1800', '1900', { level: 0 })).expect(201);
    await api.send('post', '/api/arcs', g, arc('k', '1810', '1820', { parent_arc_id: 'p' })).expect(201);
    await api.send('post', '/api/events', g, event('a', '1800')).expect(201);
    await api.send('post', '/api/events', g, event('b', '1801')).expect(201);
    await api.send('post', '/api/causal/link', g, link('a', 'b')).expect(201);
    const before = await versionOf(g);

    const whole = (await api.send('get', '/api/arcs/k', g)).body.data;
    for (const body of [{ name: 'Arc k' }, { parent_arc_id: 'p' }, whole]) {
      const same = await api.send('put', '/api/arcs/k', g, body).expect(200);
      expect(same.body.message, JSON.stringify(body)).toMatch(/^Nothing to change/);
    }
    const same = await api.send('put', '/api/causal/link', g, link('a', 'b')).expect(200);
    expect(same.body.message).toMatch(/^Nothing to change/);
    expect(same.body.data.relationship).toMatchObject({ weight: 0.5, evidence: 'because' });
    expect(await versionOf(g)).toBe(before);

    const changed = await api.send('put', '/api/causal/link', g, link('a', 'b', 'A letter')).expect(200);
    expect(changed.body.message).toBe('Causal link updated successfully');
    expect((await api.send('put', '/api/arcs/k', g, { name: 'New' })).body.message).toBe('Arc updated successfully');
    expect(await versionOf(g)).toBe(before + 2);
  });
});

describe('a graph that is not there, in direct mode', () => {
  const engine = new DirectEngine({} as ConstructorParameters<typeof DirectEngine>[0]);
  it('is not found by validate, rollback or export (exit 4)', async () => {
    const g = await api.newGraph();
    await api.send('post', '/api/events', g, event('a', '1800')).expect(201);
    const before = await versionOf(g);
    await api.send('delete', `/api/graphs/${g}`, null).expect(200);
    for (const id of [g, 'no-such-graph']) {
      await expect(engine.validateGraph(id)).rejects.toMatchObject({ exitCode: 4 });
      await expect(engine.rollbackGraph(id, '0')).rejects.toMatchObject({ exitCode: 4 });
      await expect(engine.exportGraph(id)).rejects.toMatchObject({ exitCode: 4 });
    }
    await api.send('post', `/api/graphs/${g}/rollback`, null, { version: 0 }).expect(404);
    expect(await versionOf(g)).toBe(before);
  });
});

describe('a write that waited its turn', () => {
  /** Hold the graph, start `write`, let it read what it reads before it waits, change the graph, let go. */
  async function meanwhile<T>(graphId: string, write: () => Promise<T>, change: () => Promise<void>): Promise<T> {
    let pending: Promise<T> | undefined;
    await withGraphWrite(graphId, async () => {
      pending = detached.run(write);
      pending.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 150));
      await change();
    });
    return pending!;
  }
  // A write of its own, not a part of the one that holds the graph.
  const outside = new AsyncResource('TestWrite');
  const detached = { run: <T>(write: () => Promise<T>): Promise<T> => outside.runInAsyncScope(write) };

  it('does not link a simulated event to one that was deleted, nor before its new date', async () => {
    for (const edit of ['delete', 'move'] as const) {
      const g = await api.newGraph();
      await api.send('post', '/api/events', g, event('a', '1800')).expect(201);
      const { eventRepository } = await api.container.graphScopedRepositories(g);
      const run = meanwhile(
        g,
        () => api.container.simulationService.simulate({ graphId: g, anchorEventId: 'a', steps: 1 }),
        async () => {
          if (edit === 'delete') await eventRepository.delete('a');
          else await eventRepository.update('a', { timestamp: new Date('1950-01-01') });
        }
      );
      await expect(run).rejects.toThrow(edit === 'delete' ? /has been deleted/ : undefined);
      expect((await live(g)) as { links: unknown[] }).toMatchObject({ links: [] });
      expect(await eventRepository.findAll()).toHaveLength(edit === 'delete' ? 0 : 1);
    }
  });

  it('does not expand an arc that was deleted, and keeps to one that was moved', async () => {
    for (const edit of ['delete', 'move'] as const) {
      const g = await api.newGraph();
      await api.send('post', '/api/arcs', g, arc('p', '1800', '1900', { level: 0 })).expect(201);
      const { arcRepository, eventRepository } = await api.container.graphScopedRepositories(g);
      const run = meanwhile(
        g,
        () => new TimelineGenerator().generateExpand({ graphId: g, arcId: 'p' }, api.container),
        async () => {
          if (edit === 'delete') await arcRepository.delete('p');
          else await arcRepository.update('p', { end_time: new Date('1850-01-01') });
        }
      );
      if (edit === 'delete') {
        await expect(run).rejects.toThrow(/was deleted while it was being expanded/);
        expect(await eventRepository.findAll()).toEqual([]);
        continue;
      }
      await run;
      const made = (await arcRepository.findAll()).find(({ id }) => id !== 'p')!;
      expect(made).toMatchObject({ level: 1, metadata: { parentArcId: 'p' } });
      expect(made.end_time.toISOString()).toBe('1850-01-01T00:00:00.000Z');
      const { violations } = (await api.send('get', '/api/temporal/constraints', g)).body.data;
      expect(violations.filter(({ rule }: { rule: string }) => rule !== 'arc_level')).toEqual([]);
    }
  });

  it('is a direct import too: it does not run while another write holds its graph', async () => {
    const source = await api.newGraph();
    await api.send('post', '/api/events', source, event('n', '1800')).expect(201);
    const document = JSON.stringify(await api.exportOf(source));
    const g = await api.newGraph();
    const { eventRepository } = await api.container.graphScopedRepositories(g);
    const engine = new DirectEngine({} as ConstructorParameters<typeof DirectEngine>[0]);
    let during = -1;
    await meanwhile(
      g,
      () => engine.importGraph(document, { graphId: g }),
      async () => {
        during = (await eventRepository.findAll()).length;
      }
    );
    expect(during).toBe(0);
    expect(await eventRepository.findAll()).toHaveLength(1);
  });
});
