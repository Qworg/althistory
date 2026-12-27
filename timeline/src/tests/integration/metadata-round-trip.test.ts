/**
 * What a graph's records say in their metadata, a link's and the references to
 * other graphs too, goes with them: out in an export and back in by either
 * importer, and into whatever is made of the graph.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'crypto';
import { DirectEngine } from '@/cli/engine/DirectEngine';
import type { AlthistoryExport } from '@/services/ExportService';
import { type Body, type LocalApi, localApi } from '@/test/localApi';

let api: LocalApi;
let elsewhere: string;
beforeAll(async () => {
  api = await localApi();
  elsewhere = await api.newGraph('Elsewhere');
});
afterAll(async () => api?.close());

type Data = AlthistoryExport['data'];
const KINDS = ['events', 'arcs', 'causalRelationships', 'inferredPressures'] as const;

const documentOf = (data: unknown): AlthistoryExport =>
  ({
    version: '1.0',
    metadata: {
      graphId: 'source',
      graphName: 'Round trip',
      exportedAt: '2026-01-01T00:00:00.000Z',
      graphVersion: 1,
      checksum: createHash('sha256').update(JSON.stringify(data)).digest('hex'),
    },
    data,
  }) as unknown as AlthistoryExport;

/**
 * The data of a document with each list as a map, since the order of the
 * records is not theirs to keep. No metadata at all and an empty one say the same.
 */
const byId = (data: Data) => ({
  ...Object.fromEntries(
    KINDS.map((kind) => [
      kind,
      Object.fromEntries(
        (data[kind] as Array<{ id: string; metadata?: object }>).map(({ metadata = {}, ...one }) => [
          one.id,
          { ...one, metadata },
        ])
      ),
    ])
  ),
  references: (data.crossGraphRefs ?? []).map((reference) => JSON.stringify(reference)).sort(),
});

const importByCli = async (document: AlthistoryExport, options?: { graphId: string; strategy: 'overwrite' }) =>
  (await new DirectEngine().importGraph(JSON.stringify(document), options)).graphId;

/** A small seeded generator, so a failure names the graph that broke. */
function generator(seed: number): (below: number) => number {
  let state = seed >>> 0;
  return (below) => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

/** A random graph: arcs in arcs, events in them, links, and metadata, sources and references on any of them. */
function randomData(seed: number): Data {
  const next = generator(seed);
  const value = (depth: number): unknown => {
    const plain = ['', 'Page 5', '“Ünïcode” \n→ 🏛', 0, -1.5, 1e21, true, false, null];
    const kind = next(depth > 2 ? 9 : 12);
    if (kind < 9) return plain[kind];
    return kind === 9 ? Array.from({ length: next(4) }, () => value(depth + 1)) : object(depth + 1);
  };
  const object = (depth = 0): Body =>
    Object.fromEntries(Array.from({ length: next(4) }, () => [`key ${next(9)}`, value(depth)]));
  const crossGraphRefs: Body[] = [];
  const said = (id: string, type: string): Body => {
    if (next(3) === 0)
      crossGraphRefs.push({
        localEntityId: id,
        localEntityType: type,
        referencedGraphId: elsewhere,
        referencedEntityId: `there ${next(9)}`,
        referencedEntityType: next(2) ? 'event' : 'arc',
      });
    return { ...(next(3) ? { sourceRef: `source ${next(99)}` } : {}), metadata: object() };
  };
  // An arc's parent and an event's arc are in their metadata too, as an import records them.
  const alsoIn = (record: Body, extra: Body): Body => ({
    ...record,
    metadata: { ...(record.metadata as Body), ...extra },
  });
  const arcs = Array.from({ length: 1 + next(4) }, (_, n) => {
    const arc = {
      id: `arc-${n}`,
      name: `Arc ${n}`,
      description: `Arc ${n} description`,
      start_time: `1${n}00-01-01T00:00:00.000Z`,
      end_time: '1900-01-01T00:00:00.000Z',
      level: n,
      parent_arc_id: n === 0 ? null : `arc-${n - 1}`,
      ...said(`arc-${n}`, 'arc'),
    };
    return n === 0 ? arc : alsoIn(arc, { parentArcId: `arc-${n - 1}` });
  });
  const events = Array.from({ length: 2 + next(6) }, (_, n) => {
    const id = `event-${n}`;
    const event = { id, description: id, actor: 'A', target: 'B', timestamp: `185${n}-01-01T00:00:00.000Z` };
    const whole = { ...event, ...said(id, 'event') };
    return next(2) ? alsoIn(whole, { arcId: `arc-${next(arcs.length)}` }) : whole;
  });
  const causalRelationships = Array.from({ length: 1 + next(6) }, (_, n) => {
    const cause = next(events.length - 1);
    const away = next(4) === 0;
    return {
      id: `link-${n}`,
      cause_event_id: `event-${cause}`,
      effect_event_id: away ? 'there' : `event-${cause + 1 + next(events.length - 1 - cause)}`,
      weight: next(11) / 10,
      evidence: 'It followed',
      confidence: next(11) / 10,
      relationship_type: ['direct', 'indirect', 'contributory'][next(3)],
      ...(away ? { effectGraphId: elsewhere } : {}),
      ...said(`link-${n}`, 'relationship'),
    };
  });
  return {
    events,
    arcs,
    causalRelationships,
    inferredPressures: [],
    ...(crossGraphRefs.length > 0 ? { crossGraphRefs } : {}),
  } as unknown as Data;
}

describe('an export imported into a new graph', () => {
  it.each(Array.from({ length: 12 }, (_, n) => n + 1))('is the graph it was made of (seed %i)', async (seed) => {
    const given = randomData(seed);
    const made = await api.importNew(documentOf(given));
    expect(made.errors ?? []).toEqual([]);
    const first = await api.exportOf(made.graphId);
    expect(byId(first.data)).toEqual(byId(given));

    const again = await api.importNew(first);
    expect((await api.exportOf(again.graphId)).metadata.checksum).toBe(first.metadata.checksum);
    expect(byId((await api.exportOf(await importByCli(first))).data)).toEqual(byId(given));
  });
});

describe('the metadata of a link', () => {
  const event = (id: string, year: string) => ({
    id,
    description: id,
    actor: 'A',
    target: 'B',
    timestamp: `${year}-01-01T00:00:00.000Z`,
  });
  const link = (metadata?: unknown) => ({
    id: 'link',
    cause_event_id: 'tax',
    effect_event_id: 'bank',
    weight: 0.5,
    evidence: 'It followed',
    confidence: 0.7,
    relationship_type: 'direct',
    ...(metadata === undefined ? {} : { metadata }),
  });
  const reference = { referencedGraphId: '', referencedEntityId: 'there', referencedEntityType: 'event' };
  const document = (metadata?: unknown, refers = true) =>
    documentOf({
      events: [event('tax', '1841'), event('bank', '1842')],
      arcs: [],
      causalRelationships: [link(metadata)],
      inferredPressures: [],
      ...(refers
        ? {
            crossGraphRefs: [
              { localEntityId: 'link', localEntityType: 'relationship', ...reference, referencedGraphId: elsewhere },
            ],
          }
        : {}),
    });
  const said = async (graphId: string) => {
    const { data } = await api.exportOf(graphId);
    return [data.causalRelationships[0]?.metadata, (data.crossGraphRefs ?? []).length];
  };
  const note = { note: 'Page 7' };

  it('is in a branch, a copy, a merge, after an edit and a rollback, and in a queued or partial export', async () => {
    const { graphId } = await api.importNew(document(note));
    const branch = await api.send('post', `/api/graphs/${graphId}/branch`, graphId, { name: 'Branch' }).expect(201);
    const branchId = branch.body.data.id as string;
    expect(await said(branchId)).toEqual([note, 1]);

    const copy = await api.send('post', '/api/graphs/copy', null, { sourceGraphId: graphId, targetName: 'Copy' });
    const copyId = copy.body.data.id as string;
    await expect
      .poll(async () => (await api.send('get', `/api/graphs/copy/${copyId}`, null)).body.data.status, {
        timeout: 30000,
      })
      .toBe('completed');
    expect(await said(copyId)).toEqual([note, 1]);

    const { version } = (await api.container.graphRepository.getLatestVersion(graphId))!;
    const edit = { causeEventId: 'tax', effectEventId: 'bank', relationship: { strength: 0.9 } };
    await api.send('put', '/api/causal/link', branchId, edit).expect(200);
    expect(await said(branchId)).toEqual([note, 1]);
    await api
      .send('post', `/api/graphs/${graphId}/merge`, graphId, { sourceGraphId: branchId, conflictResolution: 'manual' })
      .expect(200);
    expect((await api.exportOf(graphId)).data.causalRelationships[0]).toMatchObject({ weight: 0.9, metadata: note });
    expect(await said(graphId)).toEqual([note, 1]);

    await api.send('delete', '/api/causal/link', graphId, { id: 'link' }).expect(200);
    const old = await api.container.exportService.exportGraph({ graphId, scope: 'full', version } as never);
    expect(old.export.data.causalRelationships[0]!.metadata).toEqual(note);
    await api.container.graphService.rollbackGraph(graphId, version);
    expect(await said(graphId)).toEqual([note, 1]);

    const part = { scope: 'filtered', filters: { timeRange: { start: '1840-01-01', end: '1850-01-01' } } };
    const { body } = await api.send('post', '/api/export/sync', graphId, part).expect(200);
    expect(body.data.data.causalRelationships[0].metadata).toEqual(note);
    const job = (await api.send('post', '/api/export/jobs', graphId, { scope: 'full' }).expect(202)).body.data.jobId;
    await expect
      .poll(async () => (await api.send('get', `/api/export/jobs/${job}`, null)).body.data.status, { timeout: 30000 })
      .toBe('completed');
    const file = await api.send('get', `/api/export/jobs/${job}/download`, null).buffer(true);
    const queued = JSON.parse(file.text ?? JSON.stringify(file.body)) as AlthistoryExport;
    expect(queued.data.causalRelationships[0]!.metadata).toEqual(note);
    expect((await api.importNew(queued)).errors ?? []).toEqual([]);
  });

  it.each(['merge', 'replace', 'by the CLI'])('is replaced whole by an import over it (%s)', async (mode) => {
    const { graphId } = await api.importNew(document(note));
    const over = async (given: AlthistoryExport) => {
      if (mode === 'by the CLI') return void (await importByCli(given, { graphId, strategy: 'overwrite' }));
      const body = { data: given, mode, targetGraphId: graphId, conflictResolution: 'overwrite' };
      await api.send('post', '/api/import', graphId, body).expect(201);
    };
    await over(document({ page: 8 }));
    expect(await said(graphId)).toEqual([{ page: 8 }, 1]);
    await over(document(undefined, false));
    expect(await said(graphId)).toEqual([undefined, 0]);
  });

  it('makes a link differ from the graph’s', async () => {
    const { graphId } = await api.importNew(document(note));
    const conflicts = async (metadata?: unknown) => {
      const body = { data: document(metadata), mode: 'merge', targetGraphId: graphId };
      const { body: answer } = await api.send('post', '/api/import/preview', graphId, body).expect(200);
      const found = answer.conflicts as Array<{ entityId: string; identical?: boolean }>;
      return found.find(({ entityId }) => entityId === 'link')?.identical ?? false;
    };
    expect(await conflicts(note)).toBe(true);
    expect(await conflicts({ note: 'Page 8' })).toBe(false);
  });

  it('that is not an object is left out, and said to be', async () => {
    const made = await api.importNew(document('Page 8'));
    expect(made.warnings).toContainEqual(expect.objectContaining({ path: '$.data.causalRelationships[0].metadata' }));
    expect(await said(made.graphId)).toEqual([undefined, 1]);
    const byCli = await new DirectEngine().importGraph(JSON.stringify(document('Page 8')));
    expect(byCli.warnings).toContainEqual(expect.stringContaining('metadata must be an object'));
    expect(await said(byCli.graphId)).toEqual([undefined, 1]);

    // As an earlier release stored it.
    const data = { ...link('Page 8') };
    const changes = { added: [], modified: [{ type: 'relationship' as const, id: 'link', data }], deleted: [] };
    await api.container.graphRepository.commitChanges(made.graphId, changes, 'import', 'Text for metadata');
    const { metadata, data: exported } = await api.exportOf(made.graphId);
    expect(exported.causalRelationships[0]!.metadata).toEqual({});
    expect(metadata.adjustments!.changed).toMatchObject([{ id: 'link', original: { metadata: 'Page 8' } }]);
  });
});
