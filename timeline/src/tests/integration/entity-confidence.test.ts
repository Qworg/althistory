/**
 * An event's or an arc's confidence is `metadata.confidence`, a number from 0
 * to 1: refused otherwise at every door that writes one, and told where it
 * belongs when it is given beside the other fields. What a graph already holds
 * loads, exports, imports and can be edited.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DirectEngine } from '@/cli/engine/DirectEngine';
import { type Body, type LocalApi, localApi } from '@/test/localApi';

let api: LocalApi;
beforeAll(async () => {
  api = await localApi();
});
afterAll(async () => api?.close());

const EVENT = { description: 'A tax', actor: 'Crown', target: 'All', timestamp: '1841-03-01' };
const ARC = { name: 'Reign', start_time: '1830-01-01', end_time: '1860-01-01' };
const BAD = [7, -0.1, '0.5', true, [0.5], {}];
const RANGE = /metadata\.confidence must be a number from 0 to 1/;
const PLACE = /confidence belongs in metadata: give it as metadata\.confidence/;

const doors = [
  ['event', '/api/events', EVENT, { description: 'Another tax' }],
  ['arc', '/api/arcs', ARC, { name: 'Another reign' }],
] as const;

/** A graph with an event and an arc whose confidence is 7, as one from before the rule may hold. */
async function oldGraph(): Promise<string> {
  const id = await api.newGraph('Old');
  await api.send('post', '/api/events', id, { ...EVENT, id: 'e' }).expect(201);
  await api.send('post', '/api/arcs', id, { ...ARC, id: 'a' }).expect(201);
  const { eventRepository, arcRepository } = await api.container.graphScopedRepositories(id);
  const metadata = { confidence: 7, note: 'n' };
  const { graphWriteVersioningService: versioning } = api.container;
  await versioning.recordEvent(id, (await eventRepository.update('e', { metadata }))!, 'update');
  await versioning.recordArc(id, (await arcRepository.update('a', { metadata }))!, 'update');
  return id;
}

describe('the confidence of an event and an arc', () => {
  it.each(doors)(
    'is refused by a create and an edit when it is no number from 0 to 1 (%s)',
    async (_, url, item, edit) => {
      const id = await api.newGraph();
      for (const confidence of BAD) {
        const { body } = await api.send('post', url, id, { ...item, metadata: { confidence } }).expect(400);
        expect(body.error).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringMatching(RANGE) });
      }
      for (const confidence of [0, 0.5, 1, null])
        await api.send('post', url, id, { ...item, metadata: { confidence } }).expect(201);
      const made = (await api.send('post', url, id, item).expect(201)).body.data as Body;
      for (const confidence of BAD) {
        const { body } = await api
          .send('put', `${url}/${made.id}`, id, { ...edit, metadata: { confidence } })
          .expect(400);
        expect(body.error.message).toMatch(RANGE);
      }
      await api.send('put', `${url}/${made.id}`, id, { metadata: { confidence: 0.4 } }).expect(200);
    }
  );

  it.each(doors)('is not dropped without a word beside the other fields (%s)', async (_, url, item, edit) => {
    const id = await api.newGraph();
    const refused = await api.send('post', url, id, { ...item, confidence: 0.5 }).expect(400);
    expect(refused.body.error.message).toMatch(PLACE);
    const made = (await api.send('post', url, id, item).expect(201)).body.data as Body;
    const put = await api.send('put', `${url}/${made.id}`, id, { ...edit, confidence: 0.5 }).expect(400);
    expect(put.body.error.message).toMatch(PLACE);
    // On its own, beside no field that can be changed, still says where it belongs.
    const alone = await api.send('put', `${url}/${made.id}`, id, { confidence: null }).expect(400);
    expect(alone.body.error.message).toMatch(PLACE);
  });

  it('is judged the same by the batches, item by item', async () => {
    const id = await api.newGraph();
    const items = (item: Body) => [item, { ...item, metadata: { confidence: 7 } }, { ...item, confidence: 0.5 }];
    for (const [kind, item] of [
      ['events', EVENT],
      ['arcs', ARC],
    ] as const) {
      const { body } = await api.send('post', `/api/batch/${kind}`, id, {
        [kind]: items(item),
        validation: 'skip',
        onError: 'collect',
      });
      // The arcs of a batch are made together or not at all; its events one by one.
      expect(body.created, JSON.stringify(body)).toHaveLength(kind === 'events' ? 1 : 0);
      const errorAt = (at: number) => body.failed.find(({ index }: Body) => index === at)?.error;
      expect(errorAt(1)).toMatch(RANGE);
      expect(errorAt(2)).toMatch(PLACE);
    }
  });

  it('is judged the same by a transaction’s steps', async () => {
    const id = await api.newGraph();
    await api.send('post', '/api/events', id, { ...EVENT, id: 'e' }).expect(201);
    await api.send('post', '/api/arcs', id, { ...ARC, id: 'a' }).expect(201);
    const steps = (type: string, data: Body) => [
      { type, data: { ...data, metadata: { confidence: 7 } } },
      { type, data: { ...data, confidence: 0.5 } },
    ];
    const operations = [
      ...steps('create_event', EVENT),
      ...steps('create_arc', ARC),
      ...steps('update_event', { id: 'e', actor: 'x' }),
      ...steps('update_arc', { id: 'a', name: 'x' }),
    ];
    // One at a time: the arc steps of one transaction land together or not at all.
    for (const [at, operation] of operations.entries()) {
      const { body } = await api.send('post', '/api/batch/transaction', id, { operations: [operation] }).expect(400);
      expect(JSON.stringify(body)).toMatch(at % 2 === 0 ? RANGE : PLACE);
    }
    expect((await api.send('get', '/api/events/e', id).expect(200)).body.data.actor).toBe('Crown');
    const link = {
      cause_event_id: 'e',
      effect_event_id: 'e2',
      evidence: 'x',
      relationship_type: 'direct',
      weight: 0.5,
    };
    await api.send('post', '/api/events', id, { ...EVENT, id: 'e2', timestamp: '1842' }).expect(201);
    for (const confidence of [7, '0.5']) {
      const create = { type: 'create_relationship', data: { ...link, confidence } };
      await api.send('post', '/api/batch/transaction', id, { operations: [create] }).expect(400);
      const batch = await api.send('post', '/api/batch/relationships', id, {
        relationships: [{ ...link, confidence }],
      });
      expect(batch.body.created ?? []).toEqual([]);
    }
  });

  it('is judged the same by the validation routes and the CLI’s engine', async () => {
    const id = await api.newGraph();
    const additions = { events: [{ ...EVENT, id: 'x', metadata: { confidence: 7 } }], arcs: [], relationships: [] };
    const { body } = await api.send('post', '/api/validate/incremental', id, { additions });
    expect(JSON.stringify(body)).toMatch(RANGE);
    // As an import would take it: a warning, not an error.
    const graph = await api.send('post', '/api/validate/graph', id, {
      events: additions.events,
      arcs: [],
      relationships: [],
    });
    expect(JSON.stringify(graph.body)).toMatch(RANGE);
    await expect(new DirectEngine().createEvent(id, { ...EVENT, metadata: { confidence: 7 } })).rejects.toThrow(RANGE);
  });

  it('may stay as an older graph has it, through an edit, an export and an import', async () => {
    const id = await oldGraph();
    for (const [, url, , edit] of doors) {
      const at = `${url}/${url.endsWith('arcs') ? 'a' : 'e'}`;
      const held = (await api.send('get', at, id).expect(200)).body.data as Body & { metadata?: Body; arc?: Body };
      const metadata = held.metadata ?? (held.arc as { metadata: Body }).metadata;
      expect(metadata.confidence).toBe(7);
      await api.send('put', at, id, edit).expect(200);
      await api.send('put', at, id, { metadata: { ...metadata, note: 'edited' } }).expect(200);
      await api.send('put', at, id, { metadata: { ...metadata, confidence: 8 } }).expect(400);
    }
    const operations = [
      { type: 'update_event', data: { id: 'e', metadata: { confidence: 7, note: 'again' } } },
      { type: 'update_arc', data: { id: 'a', metadata: { confidence: 7, note: 'again' } } },
    ];
    await api.send('post', '/api/batch/transaction', id, { operations }).expect(200);

    const document = await api.exportOf(id);
    const result = await api.importNew(document);
    expect(result.errors).toEqual([]);
    const said = result.warnings.filter(({ message }) => message.includes('confidence'));
    expect(said.map(({ path }) => path)).toEqual([
      '$.data.events[0].metadata.confidence',
      '$.data.arcs[0].metadata.confidence',
    ]);
    const { events, arcs } = await api.container.graphRepository.checkout(result.graphId);
    expect([events.e!.metadata, arcs.a!.metadata]).toEqual([
      expect.objectContaining({ confidence: 7 }),
      expect.objectContaining({ confidence: 7 }),
    ]);
  });

  it('is pointed to its place by an import', async () => {
    const document = await api.exportOf(await oldGraph());
    document.data.events = [{ ...document.data.events[0]!, metadata: {}, confidence: 0.5 } as never];
    document.data.arcs = [];
    document.metadata.checksum = undefined as never;
    const result = await api.importNew(document);
    expect(result.warnings).toContainEqual({
      path: '$.data.events[0].confidence',
      message: 'Event confidence is not read here: it belongs in metadata.confidence',
      code: 'INVALID_VALUE',
    });
  });
});
