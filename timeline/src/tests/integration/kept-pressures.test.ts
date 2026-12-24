/**
 * A pressure is a suggestion until a person keeps it: finding one writes
 * nothing, and a kept one is a record of the graph like any other, versioned,
 * linked, exported, imported, copied, removable and restorable (#174).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Body, type LocalApi, localApi } from '@/test/localApi';

let api: LocalApi;
beforeAll(async () => {
  api = await localApi();
});
afterAll(async () => api?.close());

const URL = '/api/inference/pressures';

/** An arc with a tax, a bank and a debt in it, a second arc over the same time, and a wedding later. */
async function graph(name: string): Promise<string> {
  const id = await api.newGraph(name);
  const post = async (url: string, body: Body) => api.send('post', url, id, body).expect(201);
  await post('/api/arcs', { id: 'crisis', name: 'The crisis', start_time: '1840', end_time: '1845' });
  await post('/api/arcs', { id: 'reign', name: 'The reign', start_time: '1830', end_time: '1860' });
  const event = (event: string, description: string, timestamp: string, actor: string, arcId?: string) =>
    post('/api/events', { id: event, description, timestamp, actor, target: 'All', metadata: arcId ? { arcId } : {} });
  await event('tax', 'A new tax', '1841-03-01', 'Crown', 'crisis');
  await event('bank', 'The bank closes', '1842-03-01', 'Bank', 'crisis');
  await event('debt', 'The debt grows', '1843-03-01', 'Crown', 'crisis');
  await event('wedding', 'A wedding', '1850-03-01', 'Baker');
  return id;
}

const read = async (graphId: string, query = '') =>
  (await api.send('get', `${URL}${query}`, graphId).expect(200)).body.data as Array<Body & { id: string }>;
const versionOf = async (graphId: string) =>
  (await api.container.graphRepository.getLatestVersion(graphId))?.version ?? 0;
const keep = async (graphId: string) => {
  const [suggested] = await read(graphId);
  const { body } = await api.send('post', URL, graphId, suggested).expect(201);
  return body.data as Body & { id: string };
};

describe('a pressure', () => {
  it('is only suggested by reading: the same each time, linked, tentative, and stored nowhere', async () => {
    const id = await graph('Reading');
    const before = await versionOf(id);
    const [first, ...rest] = await read(id);
    expect(rest).toEqual([]);
    expect(first).toMatchObject({
      pressure_type: 'economic',
      status: 'suggested',
      tentative: true,
      evidence_event_ids: ['tax', 'bank', 'debt'],
      affected_arc_ids: ['crisis'],
    });
    expect(await read(id)).toEqual([first]);
    expect(await versionOf(id)).toBe(before);
    expect((await api.exportOf(id)).data.inferredPressures).toEqual([]);
  });

  it('is kept as one version, and then no longer suggested', async () => {
    const id = await graph('Keeping');
    const before = await versionOf(id);
    const kept = await keep(id);
    expect(kept).toMatchObject({ status: 'kept', tentative: false, affected_arc_ids: ['crisis'] });
    expect(await read(id)).toEqual([kept]);
    expect(await versionOf(id)).toBe(before + 1);
    const { versions } = await api.container.graphRepository.getVersionHistory(id, 1, 0);
    expect(versions[0]!.description).toMatch(/^Added pressure “Economic pressure/);
    expect((await api.container.graphRepository.findById(id))?.metadata.pressureCount).toBe(1);
    await api.send('post', URL, id, kept).expect(409);
  });

  it('is removed and brought back under its id, without what has gone since', async () => {
    const id = await graph('Removing');
    const kept = await keep(id);
    await api.send('delete', `${URL}/${kept.id}`, id).expect(200);
    expect((await read(id)).map(({ status }) => status)).toEqual(['suggested']);
    await api.send('delete', `${URL}/${kept.id}`, id).expect(404);
    await api.send('delete', '/api/events/bank', id).expect(200);
    const { body } = await api.send('post', `${URL}/${kept.id}/restore`, id).expect(201);
    expect(body.data.pressure).toMatchObject({ id: kept.id, evidence_event_ids: ['tax', 'debt'], status: 'kept' });
    await api.send('post', `${URL}/${kept.id}/restore`, id).expect(409);
    await api.send('post', `${URL}/never/restore`, id).expect(404);
  });

  it('lets go of a deleted event and has it again when that is restored; its time is its events’', async () => {
    const id = await graph('Following');
    await keep(id);
    await api.send('delete', '/api/events/debt', id).expect(200);
    const without = await read(id, '?status=kept');
    expect(without[0]).toMatchObject({ evidence_event_ids: ['tax', 'bank'] });
    expect(String((without[0]!.time_range as { end: string }).end)).toMatch(/^1842/);
    await api.send('post', '/api/events/debt/restore', id).expect(201);
    expect(((await read(id, '?status=kept'))[0]!.evidence_event_ids as string[]).sort()).toEqual([
      'bank',
      'debt',
      'tax',
    ]);
  });

  it('goes through an export and an import unchanged', async () => {
    const id = await graph('Round trip');
    await keep(id);
    const document = await api.exportOf(id);
    expect(document.data.inferredPressures).toHaveLength(1);
    const imported = await api.importNew(document);
    expect(imported.errors ?? []).toEqual([]);
    expect((await api.exportOf(imported.graphId!)).data.inferredPressures).toEqual(document.data.inferredPressures);
    expect(await read(imported.graphId!, '?status=kept')).toEqual(await read(id, '?status=kept'));
  });

  it('goes with a full copy, a branch, and a copy or an export of some of its events', async () => {
    const id = await graph('Copying');
    const kept = await keep(id);
    /** What a copy keeps, once it is made. */
    const inCopy = async (body: Body): Promise<unknown> => {
      const started = await api.send('post', '/api/graphs/copy', id, { sourceGraphId: id, ...body }).expect(202);
      const url = `/api/graphs/copy/${started.body.data.id}`;
      await expect
        .poll(async () => (await api.send('get', url, null)).body.data?.status, { timeout: 20_000 })
        .toBe('completed');
      return read(started.body.data.id as string, '?status=kept');
    };
    expect(await inCopy({ targetName: 'Whole' })).toEqual([kept]);
    expect(await inCopy({ targetName: 'Crown', copyType: 'filtered', filter: { actors: ['Crown'] } })).toMatchObject([
      { id: kept.id, evidence_event_ids: ['tax', 'debt'], affected_arc_ids: ['crisis'] },
    ]);
    expect(await inCopy({ targetName: 'Baker', copyType: 'filtered', filter: { actors: ['Baker'] } })).toEqual([]);
    const { id: branch } = await api.container.graphService.branchGraph(id, { name: 'Branch' });
    expect(await read(branch, '?status=kept')).toEqual([kept]);

    const some = (
      await api.container.exportService.exportGraph({
        graphId: id,
        scope: 'filtered',
        includeProvenance: false,
        filters: { actors: ['Crown'] },
      })
    ).export!;
    expect(some.data.inferredPressures).toMatchObject([{ evidence_event_ids: ['tax', 'debt'] }]);
  });

  it('is refused when it names what the graph does not hold, or an id that is taken', async () => {
    const id = await graph('Refusing');
    const right = {
      pressure_type: 'social',
      description: 'Unrest',
      confidence_score: 0.4,
      evidence_event_ids: ['tax'],
    };
    const refused = async (change: Body, status: number) => {
      const { body } = await api.send('post', URL, id, { ...right, ...change }).expect(status);
      expect(JSON.stringify(body)).not.toMatch(/INTERNAL/);
    };
    await refused({ evidence_event_ids: ['gone'] }, 404);
    await refused({ affected_arc_ids: ['gone'] }, 404);
    await refused({ evidence_event_ids: [] }, 400);
    await refused({ evidence_event_ids: 'tax' }, 400);
    await refused({ pressure_type: 'cosmic' }, 400);
    await refused({ description: ' ' }, 400);
    await refused({ confidence_score: 2 }, 400);
    await refused({ id: 'tax' }, 400);
    await refused({ id: 'a/b' }, 400);
    await api.send('post', URL, id, { ...right, id: 'p1', affected_arc_ids: ['reign'] }).expect(201);
    // Kept with little to go on: it still says so.
    expect((await read(id, '?status=kept'))[0]).toMatchObject({ id: 'p1', tentative: true });
    // Ids are one set across a graph's document.
    const event = { id: 'p1', description: 'x', actor: 'a', target: 'b', timestamp: '1844' };
    await api.send('post', '/api/events', id, event).expect(400);
    const arc = { id: 'p1', name: 'x', start_time: '1840', end_time: '1841' };
    await api.send('post', '/api/arcs', id, arc).expect(400);
    const { body } = await api.send('post', '/api/batch/events', id, { events: [event], validation: 'skip' });
    expect(JSON.stringify(body)).toMatch(/already used by a pressure/);
  });

  it('is ranked by its confidence, whatever its status, and held to a bar only when one is set', async () => {
    const id = await graph('Ranking');
    const keepAt = (key: string, confidence: number) =>
      api
        .send('post', URL, id, {
          id: key,
          pressure_type: 'social',
          description: key,
          confidence_score: confidence,
          evidence_event_ids: ['wedding'],
        })
        .expect(201);
    await keepAt('low', 0.1);
    await keepAt('high', 0.95);
    const all = await read(id);
    expect(all.map(({ id: key }) => key)).toEqual(['high', expect.stringMatching(/^pressure_/), 'low']);
    expect((await read(id, '?minConfidence=0.5')).map(({ id: key }) => key)).not.toContain('low');
    await api.send('get', `${URL}?status=lost`, id).expect(400);
  });
});

describe('the pressures of a graph of more than 1,000 events', () => {
  it('are looked for in all of them', async () => {
    const id = await api.newGraph('Large');
    const quiet = Array.from({ length: 1_050 }, (_, i) => ({
      description: `Letter ${i}`,
      actor: 'Clerk',
      target: 'Office',
      timestamp: new Date(Date.UTC(1800, 0, 1 + i)).toISOString(),
    }));
    const late = ['A tax', 'A bank', 'A debt'].map((description, i) => ({
      description,
      actor: 'Crown',
      target: 'All',
      timestamp: new Date(Date.UTC(1802, 10, 20 + i)).toISOString(),
    }));
    for (const events of [quiet.slice(0, 525), quiet.slice(525), late]) {
      const { body } = await api.send('post', '/api/batch/events', id, { events });
      expect(body.success, JSON.stringify(body).slice(0, 300)).not.toBe(false);
    }
    const found = await read(id);
    expect(found).toHaveLength(1);
    expect(found[0]!.evidence_event_ids).toHaveLength(3);
  });
});
