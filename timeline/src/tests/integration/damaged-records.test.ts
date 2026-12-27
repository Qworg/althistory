/**
 * @vitest-environment node
 */

/**
 * A record of the graph whose stored object is lost: an edit writes it anew
 * with what the history still has of it and says what may be gone, and a
 * deletion takes it out even when the live store no longer holds it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { rm, writeFile } from 'fs/promises';
import { createHash } from 'crypto';
import { join } from 'path';
import type { AddressInfo } from 'net';
import { DirectEngine } from '@/cli/engine/DirectEngine';
import { runCLI } from '@/cli/index';
import type { AlthistoryExport } from '@/services/ExportService';
import { ImportService } from '@/services/ImportService';
import type { EntityType } from '@/models/Graph';
import type { VersionRepository } from '@/repositories/VersionRepository';
import { type Body, type LocalApi, localApi } from '@/test/localApi';

let api: LocalApi;
beforeAll(async () => {
  api = await localApi();
});
afterAll(async () => api?.close());
afterEach(() => void vi.restoreAllMocks());

const KINDS = { event: 'events', arc: 'arcs', relationship: 'relationships' } as const;
type Kind = keyof typeof KINDS;

const repo = () => api.container.graphRepository;
const versions = () => (repo() as unknown as { versionRepository: VersionRepository }).versionRepository;
const head = async (graphId: string) => (await repo().getLatestVersion(graphId))!;
const recordOf = async (graphId: string, kind: Kind, id: string) =>
  (await repo().checkout(graphId))[KINDS[kind]][id] as Body | undefined;
const objectFile = async (graphId: string, kind: Kind, id: string): Promise<string> => {
  const tree = await repo().getTreeAt(graphId, (await head(graphId)).version);
  return join(api.dir, 'graphs', graphId, 'objects', `${tree![KINDS[kind]][id]}.json`);
};
const damage = async (graphId: string, kind: Kind, id: string) => writeFile(await objectFile(graphId, kind, id), '{');

/** A graph imported from a document that says where each record comes from; the link refers to another graph's event. */
async function imported(name: string): Promise<string> {
  const other = await api.newGraph(`${name}, the other`);
  const event = (id: string, year: string) => ({
    id,
    description: `The ${id}`,
    actor: 'Crown',
    target: 'All',
    timestamp: `${year}-01-01T00:00:00.000Z`,
  });
  await api.send('post', '/api/events', other, { ...event('elsewhere', '1839') }).expect(201);
  const id = await api.newGraph(name);
  const arc = (arcId: string, from: string, to: string, level: number, parent: string | null) => ({
    id: arcId,
    name: `The ${arcId}`,
    description: '',
    start_time: `${from}-01-01T00:00:00.000Z`,
    end_time: `${to}-01-01T00:00:00.000Z`,
    level,
    parent_arc_id: parent,
    sourceRef: `book ${arcId}`,
  });
  const empty = await api.exportOf(id);
  const data = {
    events: [
      { ...event('tax', '1841'), sourceRef: 'book tax', metadata: { arcId: 'crisis' } },
      { ...event('bank', '1842'), sourceRef: 'book bank', metadata: {} },
    ],
    arcs: [
      arc('reign', '1830', '1860', 0, null),
      arc('crisis', '1840', '1845', 1, 'reign'),
      arc('panic', '1841', '1842', 2, 'crisis'),
    ],
    causalRelationships: [
      {
        id: 'cause',
        cause_event_id: 'tax',
        effect_event_id: 'bank',
        relationship_type: 'direct',
        weight: 0.5,
        confidence: 0.7,
        evidence: 'It followed',
        sourceRef: 'book cause',
      },
    ],
    crossGraphRefs: [
      {
        localEntityId: 'cause',
        localEntityType: 'relationship',
        referencedGraphId: other,
        referencedEntityId: 'elsewhere',
        referencedEntityType: 'event',
      },
    ],
  } as unknown as AlthistoryExport['data'];
  const checksum = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const document = { ...empty, data, metadata: { ...empty.metadata, checksum } };
  const service = new ImportService({
    dataDir: api.dir,
    onHeadReplaced: async (graph, reason) => void (await api.container.liveStoreSyncService.materialize(graph, reason)),
  });
  const result = await service.executeImport(document, { graphId: id, mode: 'merge', conflictResolution: 'overwrite' });
  expect(result.errors ?? []).toEqual([]);
  return id;
}

const IDS: Record<Kind, string> = { event: 'tax', arc: 'crisis', relationship: 'cause' };
const EDITS: Record<Kind, [string, Body, Body]> = {
  event: ['/api/events/tax', { actor: 'Bank' }, { actor: 'Bank' }],
  arc: ['/api/arcs/crisis', { description: 'Edited' }, { description: 'Edited' }],
  relationship: [
    '/api/causal/link',
    { causeEventId: 'tax', effectEventId: 'bank', relationship: { strength: 0.9 } },
    { weight: 0.9 },
  ],
};
const first = {
  event: ['/api/events/tax', { target: 'The bank' }],
  arc: ['/api/arcs/crisis', { name: 'The hunger' }],
  relationship: ['/api/causal/link', { causeEventId: 'tax', effectEventId: 'bank', relationship: { strength: 0.6 } }],
} as const;
const kinds = Object.keys(KINDS) as Kind[];
const edit = async (graphId: string, kind: Kind): Promise<Body & { warnings?: string[] }> =>
  (await api.send('put', EDITS[kind][0], graphId, EDITS[kind][1]).expect(200)).body;
const branches = (graphId: string, status: number) =>
  api.send('post', `/api/graphs/${graphId}/branch`, graphId, { name: 'What if' }).expect(status);

describe('an edit of a damaged record', () => {
  it.each(kinds)(
    'takes what only the history holds of it (%s) from the version before, and knows it is all',
    async (kind) => {
      const id = await imported(`Older ${kind}`);
      await api.send('put', first[kind][0], id, first[kind][1] as Body).expect(200);
      const before = (await recordOf(id, kind, IDS[kind]))!;
      expect(before.sourceRef).toBe(`book ${IDS[kind]}`);
      if (kind === 'relationship') expect(before.metadata).toMatchObject({ crossGraphRefs: [{}] });
      await damage(id, kind, IDS[kind]);
      await branches(id, 500);

      const { warnings } = await edit(id, kind);
      expect(warnings).toBeUndefined();
      expect((await head(id)).description).toMatch(/, whose stored record was damaged$/);
      expect(await recordOf(id, kind, IDS[kind])).toEqual({ ...before, ...EDITS[kind][2] });
      await branches(id, 201);
    }
  );

  it.each(kinds)('says when a later change of that may be lost (%s)', async (kind) => {
    const id = await imported(`Changed ${kind}`);
    // An import over it, say: only the version store holds the new source.
    const record = { ...(await recordOf(id, kind, IDS[kind]))!, sourceRef: 'another book' };
    const type: EntityType = kind;
    const changes = { added: [], modified: [{ type, id: IDS[kind], data: record }], deleted: [] };
    await repo().commitChanges(id, changes, 'import', 'A new source');
    const from = (await head(id)).version - 1;
    await damage(id, kind, IDS[kind]);

    const { warnings } = await edit(id, kind);
    expect(warnings).toEqual([expect.stringContaining(`was taken from version ${from}`)]);
    expect((await head(id)).description).toMatch(new RegExp(`damaged: where .* is as in version ${from}$`));
    expect(await recordOf(id, kind, IDS[kind])).toMatchObject({
      sourceRef: `book ${IDS[kind]}`,
      ...(kind === 'relationship' ? { metadata: { crossGraphRefs: [{}] } } : {}),
      ...EDITS[kind][2],
    });
    await branches(id, 201);
  });

  it.each(kinds)(
    'takes it from the state that accounts for the lost one, not from one rolled back (%s)',
    async (kind) => {
      const id = await imported(`Rolled back ${kind}`);
      await api.send('put', first[kind][0], id, first[kind][1] as Body).expect(200);
      const { version } = await head(id);
      const before = (await recordOf(id, kind, IDS[kind]))!;
      const type: EntityType = kind;
      const changes = {
        added: [],
        modified: [{ type, id: IDS[kind], data: { ...before, sourceRef: 'another book' } }],
      };
      await repo().commitChanges(id, { ...changes, deleted: [] }, 'import', 'A new source');
      await api.container.graphService.rollbackGraph(id, version);
      expect(await recordOf(id, kind, IDS[kind])).toEqual(before);
      await damage(id, kind, IDS[kind]);

      const { warnings } = await edit(id, kind);
      expect(warnings).toBeUndefined();
      expect(await recordOf(id, kind, IDS[kind])).toEqual({ ...before, ...EDITS[kind][2] });
    }
  );

  it('takes nothing from a record that was deleted and made anew under the same id', async () => {
    const id = await imported('Made anew');
    await api.send('delete', '/api/events/tax', id).expect(200);
    const anew = { id: 'tax', description: 'Another tax', actor: 'Crown', target: 'All', timestamp: '1841-03-01' };
    await api.send('post', '/api/events', id, anew).expect(201);
    const record = { ...(await recordOf(id, 'event', 'tax'))!, sourceRef: 'another book' };
    await damage(id, 'event', 'tax');
    const changes = { added: [], modified: [{ type: 'event' as const, id: 'tax', data: record }], deleted: [] };
    await repo().commitChanges(id, changes, 'import', 'A new source');
    await damage(id, 'event', 'tax');
    const { warnings } = await edit(id, 'event');
    expect(warnings).toEqual([expect.stringContaining('No older version has a record of it that can be read')]);
    expect(await recordOf(id, 'event', 'tax')).not.toHaveProperty('sourceRef');
  });

  it('names a link by its events', async () => {
    const id = await imported('Named');
    await damage(id, 'relationship', 'cause');
    const { warnings } = await edit(id, 'relationship');
    expect(warnings).toEqual([expect.stringContaining('record of the link “The tax” → “The bank” was damaged')]);
  });

  it('is told by the CLI, on stderr and in its answer', async () => {
    const id = await imported('By the CLI');
    const lost = 'No older version has a record of it that can be read';
    const direct = new DirectEngine();
    await damage(id, 'event', 'tax');
    const event = await direct.updateEvent(id, 'tax', { actor: 'Bank' });
    expect(event.warnings).toEqual([expect.stringContaining(lost)]);
    await damage(id, 'arc', 'crisis');
    const arc = await direct.updateArc(id, 'crisis', { description: 'Edited' });
    expect(arc.warnings).toEqual([expect.stringContaining(lost)]);
    expect(await direct.updateArc(id, 'crisis', { description: 'Again' })).not.toHaveProperty('warnings');
    await damage(id, 'event', 'bank');
    const assigned = await direct.assignEventToArc(id, 'bank', 'panic');
    expect(assigned.warnings).toEqual([expect.stringContaining(lost)]);

    const other = await imported('By the CLI, over HTTP');
    const server = api.app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cli = async (...args: string[]) => {
      const [out, err]: string[][] = [[], []];
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((text) => out.push(String(text)) > 0);
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((text) => err.push(String(text)) > 0);
      const command = ['node', 'althistory', '--url', url, '--api-key', api.key, ...args, '-g', other];
      const code = await runCLI(command).finally(() => (stdout.mockRestore(), stderr.mockRestore()));
      return { code, data: JSON.parse(out.join('')).data, stderr: err.join('') };
    };
    try {
      await damage(other, 'event', 'tax');
      const put = await cli('event', 'update', 'tax', '--actor', 'Bank');
      expect(put.data.warnings).toEqual([expect.stringContaining(lost)]);
      expect(put.stderr).toContain(`Warning: ${put.data.warnings[0]}\n`);
      await damage(other, 'arc', 'crisis');
      const arcPut = await cli('arc', 'update', 'crisis', '--description', 'Edited');
      expect(arcPut.data.warnings).toEqual([expect.stringContaining(lost)]);
      expect(arcPut.stderr).toContain('Warning: ');
      await damage(other, 'event', 'bank');
      const assign = await cli('arc', 'assign', 'bank', '--arc', 'panic');
      expect(assign.data.event.warnings).toEqual([expect.stringContaining(lost)]);
      expect(assign.stderr).toContain('Warning: ');
      const whole = await cli('event', 'update', 'tax', '--actor', 'Crown');
      expect([whole.data.warnings, whole.stderr]).toEqual([undefined, '']);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it.each(kinds)('says what may be lost when no older version has it (%s)', async (kind) => {
    const id = await imported(`Alone ${kind}`);
    await damage(id, kind, IDS[kind]);
    const { warnings } = await edit(id, kind);
    expect(warnings).toEqual([expect.stringMatching(/No older version has a record of it.* if anything, is lost\.$/)]);
    expect((await head(id)).description).toMatch(/damaged: where it was imported from.*, if recorded, is lost$/);
    // All of a link's metadata is the history's, not only what it refers to elsewhere.
    if (kind === 'relationship') expect(warnings![0]).toContain('its metadata');
    const record = await recordOf(id, kind, IDS[kind]);
    expect(record).toMatchObject(EDITS[kind][2]);
    expect(record).not.toHaveProperty('sourceRef');
    await branches(id, 201);
    // Said once: the record is whole again.
    const again = await api.send('put', first[kind][0], id, first[kind][1] as Body).expect(200);
    expect(again.body).not.toHaveProperty('warnings');
  });

  it('says nothing of a loss when the live store shows that there is none', async () => {
    const id = await api.newGraph('Made here');
    const event = { id: 'tax', description: 'A tax', actor: 'Crown', target: 'All', timestamp: '1841-03-01' };
    await api.send('post', '/api/events', id, event).expect(201);
    await damage(id, 'event', 'tax');
    const { warnings } = await edit(id, 'event');
    expect(warnings).toBeUndefined();
    expect((await head(id)).description).toMatch(/, whose stored record was damaged$/);
  });

  it('keeps an arc where an older version has it, unless it is at another level now', async () => {
    const id = await imported('Placed');
    const { arcRepository } = await api.container.graphScopedRepositories(id);
    // As a release before the live store recorded the parent left it.
    await arcRepository.update('crisis', { metadata: {} });
    const record = { ...(await recordOf(id, 'arc', 'crisis'))!, sourceRef: 'another book' };
    const changes = { added: [], modified: [{ type: 'arc' as const, id: 'crisis', data: record }], deleted: [] };
    await repo().commitChanges(id, changes, 'import', 'A new source');
    await damage(id, 'arc', 'crisis');
    // Its span decides its place anew, for which the whole hierarchy is read.
    const { body } = await api.send('put', '/api/arcs/crisis', id, { start_time: '1839-01-01' }).expect(200);
    expect(body.warnings).toEqual([expect.stringContaining('and the arc it is in')]);
    expect(await recordOf(id, 'arc', 'crisis')).toMatchObject({ level: 1, parent_arc_id: 'reign' });

    await damage(id, 'arc', 'panic');
    await arcRepository.update('panic', { metadata: {} });
    await arcRepository.setHierarchy('panic', { level: 1, metadata: {} }, { validated: true });
    const refused = await api.send('put', '/api/arcs/panic', id, { description: 'Edited' }).expect(500);
    expect(refused.body.error.message).toMatch(/name its parent in the edit, or delete it\.$/);
  });

  it('finds the older record in a long, packed history without reading a version’s tree or records', async () => {
    const id = await imported('Long');
    const event = (n: number) => ({
      type: 'event' as const,
      id: 'bank',
      data: { id: 'bank', description: `Bank ${n}` },
    });
    for (let n = 0; n < 230; n++)
      await repo().commitChanges(id, { added: [], modified: [event(n)], deleted: [] }, 'update', `Edit ${n}`);
    await versions().waitForPacking(id);
    await damage(id, 'event', 'bank');
    const tax = await recordOf(id, 'event', 'tax');
    // The only record of the tax is in a pack or its own file; the bank's older one is the version before.
    const trees = vi.spyOn(versions(), 'getTree');
    const objects = vi.spyOn(versions(), 'getObject');
    const found = await versions().findOlderRecords(id, 'event', ['bank', 'tax', 'nobody']);
    expect(found.get('bank')!.older).toEqual({ version: (await head(id)).version - 1, data: event(228).data });
    expect(found.get('tax')).toEqual({ hash: expect.any(String) });
    expect(tax).toBeDefined();
    expect(found.has('nobody')).toBe(false);
    expect(trees).toHaveBeenCalledTimes(1);
    expect(objects).toHaveBeenCalledTimes(1);

    // Looking on for one that accounts for the lost record stops somewhere, with the newest.
    objects.mockClear();
    const unmatched = await versions().findOlderRecords(id, 'event', ['bank'], () => false);
    expect(unmatched).toEqual(new Map([['bank', found.get('bank')]]));
    expect(objects).toHaveBeenCalledTimes(50);
    const matched = await versions().findOlderRecords(id, 'event', ['bank'], (d) => d.description === 'Bank 210');
    expect(matched.get('bank')!.older!.data).toEqual(event(210).data);
  });

  it('stops looking for an older state of a record within its version bound, even when none touches it', async () => {
    const id = await imported('Bound');
    let yielded = 0;
    const stream = versions() as unknown as {
      versionsNewestFirst: (graphId: string) => AsyncGenerator<unknown>;
    };
    vi.spyOn(stream, 'versionsNewestFirst').mockImplementation(async function* () {
      for (let n = 0; n < 2100; n++) {
        yielded++;
        yield {
          version: 2100 - n,
          changes: { added: [], modified: [{ type: 'event', id: 'somebody-else', hash: `h${n}` }], deleted: [] },
        };
      }
    });
    const found = await versions().findOlderRecords(id, 'event', ['tax'], () => false);
    expect(found.get('tax')?.older).toBeUndefined();
    expect(yielded).toBe(2000);
  });

  it('is refused while the machine is too busy to read, with the advice to try again and no other', async () => {
    const id = await imported('Busy');
    const busy = Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
    const proto = Object.getPrototypeOf(versions()) as Record<string, unknown>;
    const file = await objectFile(id, 'event', 'tax');
    const read = proto.readOwnObject as (graphId: string, hash: string) => Promise<unknown>;
    vi.spyOn(proto as { readOwnObject: typeof read }, 'readOwnObject').mockImplementation(function (
      this: unknown,
      graphId,
      hash
    ) {
      return file.includes(hash) ? Promise.reject(busy) : read.call(this, graphId, hash);
    });
    const told = /event tax\. Its file could not be read just now: try again\.$/;
    const put = await api.send('put', '/api/events/tax', id, { actor: 'Bank' }).expect(500);
    expect(put.body.error).toMatchObject({ code: 'DATA_CORRUPTION', message: expect.stringMatching(told) });
    const operations = [{ type: 'update_event', data: { id: 'tax', actor: 'Bank' } }];
    const batch = await api.send('post', '/api/batch/transaction', id, { operations }).expect(500);
    expect(batch.body.error.message).toMatch(told);
    expect((await branches(id, 500)).body.error.message).toMatch(told);
    vi.restoreAllMocks();
    await api.send('put', '/api/events/tax', id, { actor: 'Bank' }).expect(200);
    expect(await recordOf(id, 'event', 'tax')).toMatchObject({ sourceRef: 'book tax', actor: 'Bank' });
  });

  it('is refused when an older version could not be read just now, rather than passed over', async () => {
    const id = await imported('Busy history');
    await api.send('put', '/api/events/tax', id, { target: 'The bank' }).expect(200);
    const older = await repo().getTreeAt(id, (await head(id)).version - 1);
    await damage(id, 'event', 'tax');
    const proto = Object.getPrototypeOf(versions()) as { readOwnObject(g: string, h: string): Promise<unknown> };
    const read = proto.readOwnObject;
    vi.spyOn(proto, 'readOwnObject').mockImplementation(function (this: unknown, graphId, hash) {
      return hash === older!.events.tax
        ? Promise.reject(Object.assign(new Error('EMFILE'), { code: 'EMFILE' }))
        : read.call(this, graphId, hash);
    });
    const { body } = await api.send('put', '/api/events/tax', id, { actor: 'Bank' }).expect(500);
    expect(body.error.message).toMatch(/could not be read just now: try again\.$/);
  });

  it.each(kinds)(
    'names the file and the code when it may not be read, which a deletion does not mind (%s)',
    async (kind) => {
      const id = await imported(`Forbidden ${kind}`);
      const file = await objectFile(id, kind, IDS[kind]);
      const proto = Object.getPrototypeOf(versions()) as { readOwnObject(g: string, h: string): Promise<unknown> };
      const read = proto.readOwnObject;
      vi.spyOn(proto, 'readOwnObject').mockImplementation(function (this: unknown, graphId, hash) {
        return file.includes(hash)
          ? Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES', path: file }))
          : read.call(this, graphId, hash);
      });
      const told = `could not be read (EACCES: ${file.slice(api.dir.length + 1)}), though it may be whole`;
      const put = await api.send('put', EDITS[kind][0], id, EDITS[kind][1]).expect(500);
      expect(put.body.error.message).toContain(told);
      expect(put.body.error.message).not.toContain('just now');
      const { message } = (await branches(id, 500)).body.error;
      expect(message).toContain(told);
      expect(message).toMatch(/Deleting the record on its own works without it\.$/);
      if (kind === 'relationship') await api.send('delete', '/api/causal/link', id, { id: 'cause' }).expect(200);
      else await api.send('delete', EDITS[kind][0], id).expect(200);
      await branches(id, 201);
    }
  );
});

describe('a record that only the head names, damaged when the live store was last rebuilt', () => {
  const live = async (graphId: string) => api.container.graphScopedRepositories(graphId);
  const rebuilt = async (graphId: string, ...lost: Array<[Kind, string]>) => {
    for (const [kind, id] of lost) await rm(await objectFile(graphId, kind, id));
    await api.container.liveStoreSyncService.materialize(graphId, 'sync');
  };
  const link = { causeEventId: 'tax', effectEventId: 'bank' };

  it('is deleted: an event, with its links', async () => {
    const id = await imported('Head-only event');
    await rebuilt(id, ['event', 'tax']);
    await api.send('get', '/api/events/tax', id).expect(404);
    await api.send('delete', '/api/events/nobody', id).expect(404);
    await api.send('delete', '/api/events/tax', id).expect(200);
    const { events, relationships } = await repo().checkout(id, undefined, { strict: true });
    expect([Object.keys(events), Object.keys(relationships)]).toEqual([['bank'], []]);
    await branches(id, 201);
    await api.send('delete', '/api/events/tax', id).expect(404);
  });

  it('is deleted: an arc, whose arcs go to the one it was in and whose events stay', async () => {
    const id = await imported('Head-only arc');
    // An older version says which arc it was in.
    await api.send('put', '/api/arcs/crisis', id, { description: 'Edited' }).expect(200);
    await rebuilt(id, ['arc', 'crisis']);
    const { body } = await api.send('delete', '/api/arcs/crisis', id).expect(200);
    expect(body.data).toEqual({ id: 'crisis', movedChildArcs: ['panic'], unassignedEvents: ['tax'] });
    const { arcs, events } = await repo().checkout(id, undefined, { strict: true });
    expect(Object.keys(arcs).sort()).toEqual(['panic', 'reign']);
    expect(arcs.panic).toMatchObject({ level: 1, parent_arc_id: 'reign' });
    expect(events.tax!.metadata).not.toHaveProperty('arcId');
    expect((await (await live(id)).arcRepository.findById('panic'))!.level).toBe(1);
    await branches(id, 201);
    await api.send('delete', '/api/arcs/crisis', id).expect(404);
  });

  it('is deleted: a link, by its id, or by its events when an older version has them', async () => {
    const unknown = await imported('Head-only link');
    await rebuilt(unknown, ['relationship', 'cause']);
    await api.send('delete', '/api/causal/link', unknown, link).expect(404);
    await api.send('delete', '/api/causal/link', unknown, { ...link, id: 'nobody' }).expect(404);
    const { body } = await api.send('delete', '/api/causal/link', unknown, { ...link, id: 'cause' }).expect(200);
    expect(body.data.id).toBe('cause');
    await branches(unknown, 201);

    const known = await imported('Head-only link, once edited');
    await edit(known, 'relationship');
    await rebuilt(known, ['relationship', 'cause']);
    const back = { causeEventId: 'bank', effectEventId: 'tax' };
    await api.send('delete', '/api/causal/link', known, { ...back, id: 'cause' }).expect(404);
    await api.send('delete', '/api/causal/link', known, link).expect(200);
    await branches(known, 201);
  });

  it('is deleted: a link nobody knows the events of, by the id that a refused branch gives', async () => {
    const byRoute = await imported('By its id alone');
    await rebuilt(byRoute, ['relationship', 'cause']);
    const { message } = (await branches(byRoute, 500)).body.error;
    expect(message).toMatch(/relationship cause\..*Edit or delete that record.* is deleted by its id\.$/);
    await api.send('delete', '/api/causal/link', byRoute, { id: 'nobody' }).expect(404);
    const { body } = await api.send('delete', '/api/causal/link', byRoute, { id: 'cause' }).expect(200);
    expect(body.data).toEqual({ id: 'cause', cause: null, effect: null });
    await branches(byRoute, 201);

    const byBatch = await imported('By its id alone, in a batch');
    await rebuilt(byBatch, ['relationship', 'cause']);
    const step = (data: Body) => ({ operations: [{ type: 'delete_relationship', data }] });
    const batch = (data: Body) => api.send('post', '/api/batch/transaction', byBatch, step(data));
    await batch({ id: 'nobody' }).expect(400);
    await batch({ cause_event_id: 'tax' }).expect(400);
    expect((await batch({ id: 'cause' }).expect(200)).body.results).toMatchObject([{ success: true, id: 'cause' }]);
    await branches(byBatch, 201);

    const byCli = await imported('By its id alone, from the CLI');
    await rebuilt(byCli, ['relationship', 'cause']);
    const engine = new DirectEngine();
    await expect(engine.deleteCausalLink(byCli, 'tax', undefined, 'cause')).rejects.toThrow(/by its id, or by both/);
    await engine.deleteCausalLink(byCli, undefined, undefined, 'cause');
    await branches(byCli, 201);
  });

  it('a link the graph still shows is deleted by its id alone too, and no other of its events', async () => {
    const id = await imported('Shown');
    const relationship = { type: 'direct', strength: 0.4, confidence: 0.5, evidence: 'Another reason' };
    const made = await api.send('post', '/api/causal/link', id, { ...link, relationship }).expect(201);
    const second = made.body.data.relationship.id as string;
    await api.send('delete', '/api/causal/link', id, { causeEventId: 'tax', id: second }).expect(400);
    const { body } = await api.send('delete', '/api/causal/link', id, { id: second }).expect(200);
    expect(body.data).toMatchObject({ id: second, cause: { id: 'tax' }, effect: { id: 'bank' } });
    expect(await repo().getHeadIds(id, 'relationship')).toEqual(['cause']);
    const again = await api.send('post', '/api/causal/link', id, { ...link, relationship }).expect(201);
    const operations = ['cause', again.body.data.relationship.id].map((linkId: string) => ({
      type: 'delete_relationship',
      data: { id: linkId },
    }));
    await api.send('post', '/api/batch/transaction', id, { operations }).expect(200);
    expect(await repo().getHeadIds(id, 'relationship')).toEqual([]);
  });

  it('is deleted by a batch, once, and stays when the batch is undone', async () => {
    const id = await imported('Head-only in a batch');
    await edit(id, 'relationship');
    const pair = { cause_event_id: 'tax', effect_event_id: 'bank' };
    await rebuilt(id, ['relationship', 'cause'], ['arc', 'panic']);
    const batch = (atomic: boolean, ...operations: Body[]) =>
      api.send('post', '/api/batch/transaction', id, { atomic, operations });
    const removeLink = { type: 'delete_relationship', data: pair };
    const removeArc = { type: 'delete_arc', data: { id: 'panic' } };
    const before = await head(id);
    await batch(true, removeLink, removeArc, { type: 'delete_event', data: { id: 'nobody' } }).expect(400);
    expect((await head(id)).version).toBe(before.version);

    // The arc steps land together or not at all: the lost arc is not taken out either.
    const half = await batch(false, removeLink, removeArc, { type: 'delete_arc', data: { id: 'nobody' } }).expect(207);
    expect(half.body.results.map((step: Body) => step.success)).toEqual([true, false, false]);
    expect(await repo().getHeadIds(id, 'arc')).toContain('panic');
    expect(await repo().getHeadIds(id, 'relationship')).toEqual([]);

    await batch(true, removeArc).expect(200);
    await rebuilt(id, ['event', 'tax']);
    const removeEvent = { type: 'delete_event', data: { id: 'tax' } };
    const twice = await batch(false, removeEvent, removeEvent).expect(207);
    expect(twice.body.results.map((step: Body) => step.success)).toEqual([true, false]);
    await branches(id, 201);
  });
});
