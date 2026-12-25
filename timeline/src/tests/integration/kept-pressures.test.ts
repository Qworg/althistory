/**
 * A pressure is a suggestion until a person keeps it: finding one writes
 * nothing, and a kept one is a record of the graph like any other, versioned,
 * linked, exported, imported, copied, removable and restorable (#174).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, readdir, rename, rmdir, writeFile } from 'fs/promises';
import { join } from 'path';
import type { AlthistoryExport } from '@/services/ExportService';
import { ImportService } from '@/services/ImportService';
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

const importInto = async (graphId: string, document: AlthistoryExport) => {
  const service = new ImportService({
    dataDir: api.dir,
    onHeadReplaced: async (id, reason) => void (await api.container.liveStoreSyncService.materialize(id, reason)),
  });
  const result = await service.executeImport(document, { graphId, mode: 'merge', conflictResolution: 'skip' });
  expect(result.errors ?? []).toEqual([]);
};

type Kind = 'events' | 'arcs' | 'relationships' | 'pressures';
/** The hash the head holds a record under. */
async function fileOf(graphId: string, kind: Kind, id: string): Promise<string> {
  const head = await api.container.graphRepository.getLatestVersion(graphId);
  const tree = await api.container.graphRepository.getTreeAt(graphId, head!.version);
  return tree![kind][id]!;
}
/** Write over a record's file, as a bad disk would, and forget what was read of it (as a restart does). */
async function damage(graphId: string, kind: Kind, id: string): Promise<void> {
  const hash = await fileOf(graphId, kind, id);
  const folder = join(api.dir, 'graphs', graphId, 'objects');
  const files = (await readdir(folder, { recursive: true })).filter((file) =>
    file.replace(/[^0-9a-f]/g, '').includes(hash)
  );
  expect(files).toHaveLength(1);
  await writeFile(join(folder, files[0]!), 'not json');
}
/** The live store and the head hold the same events, arcs and links. */
async function sameInBoth(graphId: string): Promise<void> {
  const { eventRepository, arcRepository, causalService } = await api.container.graphScopedRepositories(graphId);
  const { graphRepository } = api.container;
  const ids = (all: ReadonlyArray<{ id?: string }>) => all.map((each) => each.id).sort();
  expect(ids(await eventRepository.findAll())).toEqual((await graphRepository.getHeadIds(graphId, 'event')).sort());
  expect(ids(await arcRepository.findAll())).toEqual((await graphRepository.getHeadIds(graphId, 'arc')).sort());
  expect(ids(await causalService.getAllRelationships())).toEqual(
    (await graphRepository.getHeadIds(graphId, 'relationship')).sort()
  );
}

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

  it('says in its own words what is left of its events, and is tentative when none is', async () => {
    const id = await graph('Dwindling');
    const kept = await keep(id);
    expect(kept.description).toMatch(/from Mar 1, 1841 to Mar 1, 1843/);
    const own = { pressure_type: 'social', description: 'Unrest from 1841 to 1843', confidence_score: 0.9 };
    await api.send('post', URL, id, { ...own, id: 'own', evidence_event_ids: ['tax', 'debt'] }).expect(201);
    const now = async (key: string) => (await read(id, '?status=kept')).find((each) => each.id === key)!;

    await api.send('delete', '/api/events/debt', id).expect(200);
    expect((await now(kept.id)).description).toMatch(/from Mar 1, 1841 to Mar 1, 1842/);
    for (const event of ['tax', 'bank']) await api.send('delete', `/api/events/${event}`, id).expect(200);
    expect(await now(kept.id)).toMatchObject({
      description: 'Economic pressure: none of the events it was found in is left',
      evidence_event_ids: [],
      tentative: true,
    });
    // A person's own words are theirs.
    expect(await now('own')).toMatchObject({ description: own.description, tentative: true });
  });

  it('keeps every word a person added to the detection’s sentence, and rewrites only the sentence itself', async () => {
    const id = await graph('Own words');
    const [suggested] = await read(id);
    const added = `${suggested!.description as string} and the riots that followed`;
    await api.send('post', URL, id, { ...suggested, description: added }).expect(201);
    await api.send('delete', '/api/events/debt', id).expect(200);
    expect(await read(id, '?status=kept')).toMatchObject([{ description: added }]);
  });

  it('is exported with the words the app shows', async () => {
    const id = await graph('Exported as shown');
    await keep(id);
    await api.send('delete', '/api/events/debt', id).expect(200);
    const [shown] = await read(id, '?status=kept');
    const { data } = await api.exportOf(id);
    expect(data.inferredPressures[0]!.description).toBe(shown!.description);
    expect(shown!.description).toMatch(/to Mar 1, 1842$/);
  });

  it('is read, exported, removed and restored from a pack', async () => {
    const id = await graph('Packed');
    const kept = await keep(id);
    const at = await versionOf(id);
    await api.send('delete', `${URL}/${kept.id}`, id).expect(200);
    await api.send('post', `${URL}/${kept.id}/restore`, id).expect(201);
    for (let i = 0; i < 205; i++) await api.send('put', '/api/events/wedding', id, { description: `Wedding ${i}` });
    const versions = api.container.versionRepository;
    await versions.waitForPacking(id);
    // Neither its record nor the versions that kept, removed and restored it have a file of their own.
    await versions.gc(id);
    const objects = await readdir(join(api.dir, 'graphs', id, 'objects'));
    expect(await readdir(join(api.dir, 'graphs', id, 'packs'))).not.toHaveLength(0);
    expect(objects).not.toContain(await fileOf(id, 'pressures', kept.id));

    expect(await read(id, '?status=kept')).toEqual([kept]);
    const then = await api.send('get', `/api/graphs/${id}/data?version=${at}`, null).expect(200);
    expect(then.body.data.pressures).toMatchObject([{ id: kept.id }]);
    expect((await api.exportOf(id)).data.inferredPressures).toMatchObject([{ id: kept.id }]);
    await api.send('delete', '/api/events/debt', id).expect(200);
    expect((await read(id, '?status=kept'))[0]!.evidence_event_ids).toEqual(['tax', 'bank']);
    await api.send('delete', `${URL}/${kept.id}`, id).expect(200);
    await api.send('post', `${URL}/${kept.id}/restore`, id).expect(201);
    expect(await read(id, '?status=kept')).toHaveLength(1);
    await api.send('post', `/api/graphs/${id}/rollback/${at}`, null).expect(200);
    expect(await read(id, '?status=kept')).toEqual([kept]);
  }, 120_000);

  describe('whose record is damaged', () => {
    it('keeps no event or arc from being deleted, and can be removed', async () => {
      const id = await graph('Damaged pressure');
      const kept = await keep(id);
      await damage(id, 'pressures', kept.id);
      await api.send('delete', '/api/events/wedding', id).expect(200);
      await api.send('delete', '/api/events/tax', id).expect(200);
      await api.send('delete', '/api/arcs/reign', id).expect(200);
      await sameInBoth(id);
      await api.send('post', '/api/events/wedding/restore', id).expect(201);

      await api.send('delete', `${URL}/${kept.id}`, id).expect(200);
      expect(await api.container.graphRepository.getHeadIds(id, 'pressure')).toEqual([]);
      await api.send('delete', `${URL}/${kept.id}`, id).expect(404);
    });

    it('is named, as one that cannot be read, when it is in the way of a restore', async () => {
      const id = await graph('Damaged in the way');
      await api.send('delete', '/api/events/wedding', id).expect(200);
      const taken = {
        pressure_type: 'social',
        description: 'Unrest',
        confidence_score: 0.6,
        evidence_event_ids: ['tax'],
      };
      await api.send('post', URL, id, { ...taken, id: 'wedding' }).expect(201);
      await damage(id, 'pressures', 'wedding');
      const { body } = await api.send('post', '/api/events/wedding/restore', id).expect(400);
      expect(JSON.stringify(body)).toMatch(/a kept pressure whose record cannot be read/);
    });
  });

  // The same delete, met by damaged arcs, links and events.
  describe('a delete that meets a damaged record', () => {
    const link = (cause: string, effect: string) => ({
      causeEventId: cause,
      effectEventId: effect,
      relationship: { type: 'direct', strength: 0.5, confidence: 0.5, evidence: 'It followed' },
    });

    it('takes a damaged link of the event with it, and leaves another event’s', async () => {
      const id = await graph('Damaged link');
      await api.send('post', '/api/causal/link', id, link('tax', 'bank')).expect(201);
      await api.send('post', '/api/causal/link', id, link('bank', 'debt')).expect(201);
      const live = await (await api.container.graphScopedRepositories(id)).causalService.getAllRelationships();
      const [own, other] = ['tax', 'bank'].map((cause) => live.find((each) => each.cause_event_id === cause)!.id!);
      await damage(id, 'relationships', own!);
      await damage(id, 'relationships', other!);
      await api.send('delete', '/api/events/tax', id).expect(200);
      expect(await api.container.graphRepository.getHeadIds(id, 'relationship')).toEqual([other]);
      await sameInBoth(id);
    });

    it.each([
      ['a child arc', 'arcs', 'child'],
      ['an event of it', 'events', 'tax'],
    ] as const)('deletes no arc when %s is damaged, puts it back and names the record', async (_what, kind, record) => {
      const id = await graph(`Damaged ${record}`);
      const child = { id: 'child', name: 'Child', start_time: '1841', end_time: '1842', parent_arc_id: 'crisis' };
      await api.send('post', '/api/arcs', id, child).expect(201);
      const live = async () => {
        const { eventRepository, arcRepository } = await api.container.graphScopedRepositories(id);
        const of = (all: Array<{ id: string; toJSON(): unknown }>) =>
          Object.fromEntries(all.map((each) => [each.id, JSON.parse(JSON.stringify(each)) as Body]));
        return { events: of(await eventRepository.findAll()), arcs: of(await arcRepository.findAll()) };
      };
      const before = await live();
      await damage(id, kind, record);
      const { body } = await api.send('delete', '/api/arcs/crisis', id).expect(500);
      expect(body.error).toMatchObject({ code: 'DATA_CORRUPTION', message: expect.stringContaining(record) });
      const after = await live();
      expect(Object.keys(after.arcs).sort()).toEqual(Object.keys(before.arcs).sort());
      expect(after.events.tax!.metadata).toEqual(before.events.tax!.metadata);
      expect(after.arcs.child).toMatchObject({ level: before.arcs.child!.level });
      await sameInBoth(id);
      // The way out: the damaged record itself can be deleted, and then the arc.
      await api.send('delete', `/api/${kind}/${record}`, id).expect(200);
      await api.send('delete', '/api/arcs/crisis', id).expect(200);
      await sameInBoth(id);
    });

    it('writes a damaged record anew when it is edited, and the graph can be branched again', async () => {
      const id = await graph('Damaged and edited');
      await api.send('post', '/api/causal/link', id, link('tax', 'bank')).expect(201);
      const [linkId] = await api.container.graphRepository.getHeadIds(id, 'relationship');
      const child = { id: 'child', name: 'Child', start_time: '1841', end_time: '1842', parent_arc_id: 'crisis' };
      await api.send('post', '/api/arcs', id, child).expect(201);
      await damage(id, 'events', 'tax');
      await damage(id, 'arcs', 'child');
      await damage(id, 'relationships', linkId!);
      const branch = () => api.send('post', `/api/graphs/${id}/branch`, id, { name: 'What if' });
      await branch().expect(500);

      // The first changes nothing, and is written all the same.
      await api.send('put', '/api/events/tax', id, { description: 'A new tax' }).expect(200);
      expect((await api.container.graphRepository.getLatestVersion(id))!.description).toBe(
        'Edited event “A new tax”, whose stored record was damaged'
      );
      await api.send('put', '/api/arcs/child', id, { name: 'Child, renamed' }).expect(200);
      await api
        .send('put', '/api/causal/link', id, {
          causeEventId: 'tax',
          effectEventId: 'bank',
          relationship: { strength: 0.9 },
        })
        .expect(200);
      await sameInBoth(id);
      const { arcs, events, relationships } = await api.container.graphRepository.checkout(id, undefined, {
        strict: true,
      });
      expect(events.tax).toMatchObject({ description: 'A new tax', actor: 'Crown', metadata: { arcId: 'crisis' } });
      expect(arcs.child).toMatchObject({ name: 'Child, renamed', level: 1, metadata: { parentArcId: 'crisis' } });
      expect(relationships[linkId!]).toMatchObject({ weight: 0.9, evidence: 'It followed' });
      await branch().expect(201);
      // And then an edit that changes nothing makes no version again.
      const version = await versionOf(id);
      await api.send('put', '/api/events/tax', id, { description: 'A new tax' }).expect(200);
      expect(await versionOf(id)).toBe(version);
    });

    it('edits an arc whose place only the damaged record says when the edit names it, and not before', async () => {
      const id = await graph('Damaged parent');
      const child = { id: 'child', name: 'Child', start_time: '1841', end_time: '1842', parent_arc_id: 'crisis' };
      await api.send('post', '/api/arcs', id, child).expect(201);
      const { arcRepository } = await api.container.graphScopedRepositories(id);
      await arcRepository.update('child', { metadata: {} });
      await damage(id, 'arcs', 'child');
      const { body } = await api.send('put', '/api/arcs/child', id, { name: 'Renamed' }).expect(500);
      expect(body.error).toMatchObject({
        code: 'DATA_CORRUPTION',
        message: expect.stringMatching(/arc child\..*name its parent in the edit, or delete it\.$/),
      });
      expect((await arcRepository.findById('child'))!.name).toBe('Child');
      const placed = { name: 'Renamed', parent_arc_id: 'crisis' };
      await api.send('put', '/api/arcs/child', id, placed).expect(200);
      expect((await api.container.graphRepository.checkout(id)).arcs.child).toMatchObject(placed);
    });

    it('does not write over a record that could not be read just now', async () => {
      const id = await graph('Too many open files');
      const file = join(api.dir, 'graphs', id, 'objects', `${await fileOf(id, 'events', 'tax')}.json`);
      await rename(file, `${file}.aside`);
      // A folder in its place: reading it fails, and not because the file is gone or holds something else.
      await mkdir(file);
      const { body } = await api.send('put', '/api/events/tax', id, { description: 'Edited' }).expect(500);
      expect(body.error.code).toBe('DATA_CORRUPTION');
      await rmdir(file);
      await rename(`${file}.aside`, file);
      await sameInBoth(id);
      await api.send('put', '/api/events/tax', id, { description: 'Edited' }).expect(200);
    });

    it('undoes a batch that deletes, atomic or not, and names the record', async () => {
      const id = await graph('Damaged in a batch');
      await api.send('post', '/api/causal/link', id, link('tax', 'bank')).expect(201);
      const [linkId] = await api.container.graphRepository.getHeadIds(id, 'relationship');
      await damage(id, 'relationships', linkId!);
      for (const atomic of [true, false]) {
        const operations = [{ type: 'delete_event', data: { id: 'debt' } }];
        const { body } = await api.send('post', '/api/batch/transaction', id, { graphId: id, operations, atomic });
        expect(JSON.stringify(body)).toContain(linkId);
        await sameInBoth(id);
        await api.send('get', '/api/events/debt', id).expect(200);
      }
    });
  });

  it('never shares its id with a suggestion that says something else, and both can be kept', async () => {
    const id = await graph('Same id');
    const [suggested] = await read(id);
    // The id of the suggestion, kept as another kind.
    await api.send('post', URL, id, { ...suggested, pressure_type: 'political' }).expect(201);
    const both = await read(id);
    expect(both.map(({ status }) => status).sort()).toEqual(['kept', 'suggested']);
    expect(new Set(both.map((each) => each.id)).size).toBe(2);
    const other = both.find(({ status }) => status === 'suggested')!;
    // The same id each time it is found, and one it can be kept under.
    expect((await read(id, '?status=suggested')).map((each) => each.id)).toEqual([other.id]);
    await api.send('post', URL, id, other).expect(201);
    expect((await read(id)).map(({ pressure_type }) => pressure_type).sort()).toEqual(['economic', 'political']);
  });

  it('shares no id with a suggestion after its events were taken out and brought back by an import', async () => {
    const id = await graph('Imported back');
    const kept = await keep(id);
    const document = await api.exportOf(id);
    for (const event of ['bank', 'debt']) await api.send('delete', `/api/events/${event}`, id).expect(200);
    await importInto(id, document);
    const all = await read(id);
    expect(all.filter((each) => each.id === kept.id)).toHaveLength(1);
    expect(new Set(all.map((each) => each.id)).size).toBe(all.length);
  });

  it('is given a free id when it brings none and the one made from its events is taken', async () => {
    const id = await graph('Free id');
    const kept = await keep(id);
    for (const event of ['bank', 'debt']) await api.send('delete', `/api/events/${event}`, id).expect(200);
    const { id: _id, ...same } = kept;
    // Events under the same ids again, which the kept one no longer rests on.
    const again = { timestamp: '1842-06-01', actor: 'Bank', target: 'All', metadata: { arcId: 'crisis' } };
    await api.send('post', '/api/events', id, { ...again, id: 'bank', description: 'The bank closes' }).expect(201);
    await api.send('post', '/api/events', id, { ...again, id: 'debt', description: 'The debt grows' }).expect(201);
    const { body } = await api.send('post', URL, id, same).expect(201);
    expect(body.data.id).not.toBe(kept.id);
    // Now it says what that one says.
    await api.send('post', URL, id, same).expect(409);
  });

  it('keeps its id from an event, an arc or a link that a restore would bring back under it', async () => {
    const id = await graph('Restoring under it');
    const link = {
      causeEventId: 'tax',
      effectEventId: 'debt',
      relationship: { type: 'direct', strength: 0.5, confidence: 0.5, evidence: 'It followed' },
    };
    await api.send('post', '/api/causal/link', id, link).expect(201);
    const links = await (await api.container.graphScopedRepositories(id)).causalService.getAllRelationships();
    const linkId = links[0]!.id!;
    await api.send('delete', '/api/causal/link', id, { causeEventId: 'tax', effectEventId: 'debt' }).expect(200);
    await api.send('delete', '/api/events/wedding', id).expect(200);
    await api.send('delete', '/api/arcs/reign', id).expect(200);
    const taken = {
      pressure_type: 'social',
      description: 'Unrest',
      confidence_score: 0.6,
      evidence_event_ids: ['tax'],
    };
    for (const [key, url] of [
      ['wedding', '/api/events/wedding'],
      ['reign', '/api/arcs/reign'],
      [linkId, `/api/causal/link/${linkId}`],
    ] as const) {
      await api.send('post', URL, id, { ...taken, id: key }).expect(201);
      const { body } = await api.send('post', `${url}/restore`, id).expect(400);
      expect(JSON.stringify(body)).toMatch(
        /now used by the kept pressure “Unrest”\. Remove that pressure, then restore the (event|arc|link)/
      );
      await api.send('delete', `${URL}/${key}`, id).expect(200);
      await api.send('post', `${url}/restore`, id).expect(201);
    }
  });

  it('goes with its graph into the trash, back out, and away for good', async () => {
    const id = await graph('Trash');
    const kept = await keep(id);
    await api.send('delete', `/api/graphs/${id}`, null).expect(200);
    await api.send('post', `/api/graphs/${id}/restore`, null).expect(200);
    expect(await read(id)).toEqual([kept]);
    await api.send('delete', `/api/graphs/${id}`, null).expect(200);
    expect(await api.container.graphService.deleteGraphPermanently(id, 'Trash')).toMatchObject({ complete: true });
    const files = (await readdir(api.dir, { recursive: true })).filter((file) => file.includes(id));
    expect(files.filter((file) => /version|object|event|pressure/i.test(file))).toEqual([]);
    await api.send('post', `${URL}/${kept.id}/restore`, id).expect(404);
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
    await refused({ id: '__proto__' }, 400);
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
