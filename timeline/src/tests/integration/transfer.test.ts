/**
 * Moving a graph out and back in, over the API: the files an export is made
 * as, what is said of them before and after, and what an import reports.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AlthistoryExport } from '@/services/ExportService';
import { type LocalApi, localApi } from '@/test/localApi';

const event = (id: string, actor: string, month: number, arcId?: string) => ({
  id,
  description: `${actor} did ${id}`,
  actor,
  target: 'The Engine',
  timestamp: `1834-0${month}-10T00:00:00.000Z`,
  metadata: arcId ? { arcId } : {},
});
const arc = (id: string, name: string, level: number, parent: string | null) => ({
  id,
  name,
  start_time: '1834-01-01T00:00:00.000Z',
  end_time: '1834-12-31T23:59:59.999Z',
  level,
  parent_arc_id: parent,
  metadata: {},
});
const link = (cause: string, effect: string) => ({
  id: `${cause}-${effect}`,
  cause_event_id: cause,
  effect_event_id: effect,
  weight: 0.5,
  confidence: 0.7,
  evidence: 'So it is said.',
  relationship_type: 'direct',
  metadata: {},
});

/** Ada's two events are in the inner of two arcs; Babbage's is in an arc of his own. */
const DOCUMENT = {
  version: '1.1',
  metadata: { graphName: 'Engines', graphId: 'x', graphVersion: 1, exportedAt: '2026-01-01T00:00:00.000Z' },
  data: {
    events: [event('e1', 'Ada', 1, 'inner'), event('e2', 'Ada', 2, 'inner'), event('e3', 'Babbage', 3, 'his')],
    arcs: [arc('outer', 'Outer', 0, null), arc('inner', 'Inner', 1, 'outer'), arc('his', 'His', 0, null)],
    causalRelationships: [link('e1', 'e2'), link('e2', 'e3')],
    inferredPressures: [],
  },
} as unknown as AlthistoryExport;

const ADA = { scope: 'filtered', filters: { actors: ['Ada'] } };

describe('moving a graph out and in', () => {
  let api: LocalApi;
  let graphId: string;

  beforeAll(async () => {
    api = await localApi();
    graphId = (await api.importNew(DOCUMENT)).graphId;
  });
  afterAll(() => api.close());

  const finished = async (body: Record<string, unknown>, of = graphId) => {
    const made = await api.send('post', '/api/export/jobs', of, body).expect(202);
    const { jobId } = made.body.data as { jobId: string };
    for (;;) {
      const { data } = (await api.send('get', `/api/export/jobs/${jobId}`, null).expect(200)).body;
      if (data.status === 'completed') return { jobId, summary: data.result.summary };
      if (data.status !== 'pending' && data.status !== 'processing') throw new Error(JSON.stringify(data));
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  it("an actor's export holds their events' arcs and the links between them, and imports", async () => {
    const { body } = await api.send('post', '/api/export/sync', graphId, ADA).expect(200);
    const ids = (list: Array<{ id: string }>) => list.map(({ id }) => id).sort();
    expect(ids(body.data.data.events)).toEqual(['e1', 'e2']);
    expect(ids(body.data.data.arcs)).toEqual(['inner', 'outer']);
    expect(body.data.data.causalRelationships).toHaveLength(1);
    const imported = await api.importNew(body.data);
    expect(imported.success).toBe(true);
    expect(imported.created).toEqual({ events: 2, arcs: 2, relationships: 1, pressures: 0 });
  });

  it('counts what an export would hold, and makes no file', async () => {
    const count = async (body: object) =>
      (await api.send('post', '/api/export/count', graphId, body).expect(200)).body.data;
    expect(await count({ scope: 'full' })).toEqual({ events: 3, arcs: 3, relationships: 2, pressures: 0 });
    expect(await count(ADA)).toEqual({ events: 2, arcs: 2, relationships: 1, pressures: 0 });
    expect(await count({ scope: 'filtered', filters: { actors: ['Nobody'] } })).toEqual({
      events: 0,
      arcs: 0,
      relationships: 0,
      pressures: 0,
    });
    const jobs = await api.send('get', '/api/export/jobs', null).expect(200);
    expect(jobs.body.data).toEqual([]);
  });

  it('knows an actor by their name without the spaces stored around it', async () => {
    // As a file of someone's making has it: the list of actors shows it trimmed.
    const events = [event('e1', ' Ada ', 1, 'a'), event('e2', 'Ada', 2, 'a'), event('e3', 'Ada B', 3, 'a')];
    const { graphId: spaced } = await api.importNew({
      ...DOCUMENT,
      data: { events, arcs: [arc('a', 'A', 0, null)], causalRelationships: [], inferredPressures: [] },
    } as unknown as AlthistoryExport);
    for (const actor of ['Ada', ' Ada']) {
      const body = { scope: 'filtered', filters: { actors: [actor] } };
      const count = await api.send('post', '/api/export/count', spaced, body).expect(200);
      expect(count.body.data).toMatchObject({ events: 2 });
      const made = await api.send('post', '/api/export/sync', spaced, body).expect(200);
      expect(made.body.data.data.events).toHaveLength(2);
      const read = await api.send('post', '/api/export/sync', spaced, { ...body, format: 'readable' }).expect(200);
      expect(read.body.data.content).toContain('2 events');
      expect(read.body.data.content).toContain('the events by Ada.');
    }
  });

  it('counts for no one who may not export', async () => {
    const { key } = await api.container.authService.createApiKey({ name: 'Reader', permissions: ['read:events'] });
    await api.send('post', '/api/export/count', graphId, ADA).set('X-API-Key', key).expect(403);
    const { key: elsewhere } = await api.container.authService.createApiKey({
      name: 'Elsewhere',
      permissions: ['export'],
      allowedGraphs: ['another'],
    });
    await api.send('post', '/api/export/count', graphId, ADA).set('X-API-Key', elsewhere).expect(403);
  });

  it.each([
    ['readable', 'md', 'text/markdown', '# Engines'],
    ['html', 'html', 'text/html', '<h1 dir="auto">Engines</h1>'],
  ])('writes a document to read as %s, at once and by a job', async (format, extension, type, title) => {
    const direct = await api.send('get', `/api/export?format=${format}`, graphId).expect(200);
    expect(direct.headers['content-type']).toContain(type);
    expect(direct.headers['content-disposition']).toContain(`.${extension}"`);
    expect(direct.text).toContain(title);

    const sync = await api.send('post', '/api/export/sync', graphId, { ...ADA, format }).expect(200);
    expect(sync.body.data.format).toBe(format);
    expect(sync.body.data.content).toContain('the events by Ada.');
    expect(sync.body.data.content).not.toContain('Babbage');
    expect(sync.body.size).toBe(Buffer.byteLength(sync.body.data.content));

    const { jobId } = await finished({ ...ADA, format });
    const file = await api.send('get', `/api/export/jobs/${jobId}/download`, null).expect(200);
    expect(file.headers['content-type']).toContain(type);
    expect(file.headers['content-disposition']).toContain(`.${extension}"`);
    const undated = (text: string) => text.replace(/Written by Althistory on [^.]*\./, '');
    expect(undated(file.text)).toBe(undated(sync.body.data.content));
  });

  it('exports a damaged graph, and says in the counts and in every file what could not be read', async () => {
    const { graphId: damaged } = await api.importNew(DOCUMENT);
    const { tree } = (await api.container.versionRepository.getHeadTree(damaged))!;
    await fs.writeFile(path.join(api.dir, 'graphs', damaged, 'objects', `${tree.events.e3}.json`), '{"torn');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    // e3 is lost, and the link to it is left out whole.
    const counts = { events: 2, arcs: 3, relationships: 1, pressures: 0, unreadable: 1 };
    const counted = await api.send('post', '/api/export/count', damaged, { scope: 'full' }).expect(200);
    expect(counted.body.data).toEqual(counts);
    const ada = await api.send('post', '/api/export/count', damaged, ADA).expect(200);
    expect(ada.body.data).toEqual({ ...counts, arcs: 2 });

    const adjustments = { linksLeftOut: 1, unreadable: 1 };
    const json = await api.send('post', '/api/export/sync', damaged, { scope: 'full' }).expect(200);
    expect(json.body.data.metadata.adjustments.counts).toEqual(adjustments);
    for (const format of ['readable', 'html']) {
      const sync = await api.send('post', '/api/export/sync', damaged, { scope: 'full', format }).expect(200);
      expect(sync.body.data.adjustments).toEqual(adjustments);
      const { jobId, summary } = await finished({ graphId: damaged, scope: 'full', format }, damaged);
      expect(summary).toMatchObject({ counts, adjustments });
      const file = await api.send('get', `/api/export/jobs/${jobId}/download`, null).expect(200);
      for (const text of [sync.body.data.content as string, file.text]) {
        expect(text).toContain('This document is not complete.');
        expect(text).toContain('1 record of the graph could not be read');
        expect(text).toContain('but not what could not be read.');
        expect(text).not.toContain('Babbage did e3');
      }
    }
    errors.mockRestore();
  });

  it('refuses a format it does not know, and what only the JSON can hold', async () => {
    for (const body of [
      { scope: 'full', format: 'pdf' },
      { scope: 'full', format: 'readable', includeProvenance: true },
      { scope: 'full', format: 'html', embedReferences: true },
    ]) {
      await api.send('post', '/api/export/sync', graphId, body).expect(400);
      await api.send('post', '/api/export/jobs', graphId, body).expect(400);
    }
  });

  it('records with a job what its file is and holds', async () => {
    const { jobId, summary } = await finished(ADA);
    const file = await api.send('get', `/api/export/jobs/${jobId}/download`, null).expect(200);
    expect(summary).toEqual({
      graphId,
      graphName: 'Engines',
      calendar: null,
      scope: 'filtered',
      format: 'json',
      filters: { actors: ['Ada'] },
      counts: { events: 2, arcs: 2, relationships: 1, pressures: 0 },
      size: Buffer.byteLength(file.text),
    });
  });

  it('an import says what it created, updated and skipped, as its preview did', async () => {
    const target = (await api.importNew(DOCUMENT)).graphId;
    const body = {
      targetGraphId: target,
      mode: 'merge',
      conflictResolution: 'overwrite',
      data: {
        ...DOCUMENT,
        data: { ...DOCUMENT.data, events: [...DOCUMENT.data.events, event('e4', 'Ada', 4)] },
      },
    };
    const preview = await api.send('post', '/api/import/preview', null, body).expect(200);
    const result = (await api.send('post', '/api/import', null, body).expect(201)).body;
    expect(result.created.events).toBe(1);
    expect(result.created).toEqual(preview.body.toCreate);
    expect(result.updated).toEqual(preview.body.toUpdate);
    expect(result.skipped).toEqual(preview.body.toSkip);
    for (const kind of ['events', 'arcs', 'relationships', 'pressures']) {
      expect(result.imported[kind]).toBe(result.created[kind] + result.updated[kind]);
    }
  });

  it('carries a kept pressure in the words the app shows, in every file, count and preview (#174)', async () => {
    const event = (id: string, actor: string, description: string, year: number) => ({
      id,
      description,
      actor,
      target: 'All',
      timestamp: `${year}-03-01T00:00:00.000Z`,
      metadata: { arcId: 'crisis' },
    });
    const crisis = {
      ...arc('crisis', 'The crisis', 0, null),
      start_time: '1840-01-01T00:00:00.000Z',
      end_time: '1845-01-01T00:00:00.000Z',
    };
    const { graphId: source } = await api.importNew({
      ...DOCUMENT,
      data: {
        events: [
          event('tax', 'Crown', 'A new tax', 1841),
          event('bank', 'Bank', 'The bank closes', 1842),
          event('debt', 'Crown', 'The debt grows', 1843),
        ],
        arcs: [crisis],
        causalRelationships: [],
        inferredPressures: [],
      },
    } as unknown as AlthistoryExport);
    const pressures = async (query: string) =>
      (await api.send('get', `/api/inference/pressures${query}`, source).expect(200)).body.data;
    const [suggested] = await pressures('');
    await api.send('post', '/api/inference/pressures', source, suggested).expect(201);
    // What is stored still says "to Mar 1, 1843"; what is shown does not.
    await api.send('delete', '/api/events/debt', source).expect(200);
    const [{ description: shown }] = await pressures('?status=kept');
    expect(shown).not.toBe(suggested.description);

    const counts = { events: 2, arcs: 1, relationships: 0, pressures: 1 };
    const counted = await api.send('post', '/api/export/count', source, { scope: 'full' }).expect(200);
    expect(counted.body.data).toEqual(counts);
    for (const format of ['readable', 'html']) {
      const sync = await api.send('post', '/api/export/sync', source, { scope: 'full', format }).expect(200);
      const { jobId, summary } = await finished({ graphId: source, scope: 'full', format }, source);
      expect(summary.counts).toEqual(counts);
      const file = await api.send('get', `/api/export/jobs/${jobId}/download`, null).expect(200);
      for (const text of [sync.body.data.content as string, file.text]) {
        expect(text).toContain(shown);
        expect(text).not.toContain(suggested.description);
      }
    }
    // A part of the graph says it of the events that part has.
    const crown = { scope: 'filtered', filters: { actors: ['Crown'] } };
    const part = await api.send('post', '/api/export/count', source, crown).expect(200);
    expect(part.body.data).toEqual({ ...counts, events: 1 });
    const read = await api.send('post', '/api/export/sync', source, { ...crown, format: 'readable' }).expect(200);
    expect(read.body.data.content).toContain('Economic pressure detected in cluster');
    expect(read.body.data.content).not.toContain('1842');

    // Back into the graph it came from, it is the same record, and not one to settle.
    const data = await api.exportOf(source);
    const body = { targetGraphId: source, mode: 'merge', conflictResolution: 'overwrite', data };
    const preview = await api.send('post', '/api/import/preview', null, body).expect(200);
    const same = preview.body.conflicts.find((one: { entityType: string }) => one.entityType === 'pressure');
    expect(same).toMatchObject({ identical: true, existingEntity: { description: shown } });
    const imported = await api.importNew(data);
    expect(imported.created).toEqual(counts);
  });
});
