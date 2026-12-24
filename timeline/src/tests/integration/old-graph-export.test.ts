/**
 * A graph an older version wrote can break the importer's rules. Its export
 * still imports, loses nothing, says what it changed, and the validation
 * routes name the same records.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import type { EntityChanges } from '@/repositories/VersionRepository';
import { ImportService } from '@/services/ImportService';
import { type LocalApi, localApi } from '@/test/localApi';

type Entry = { type: 'event' | 'arc' | 'relationship' | 'pressure'; id: string; data: Record<string, unknown> };
const iso = (date: string): string => new Date(date).toISOString();
const event = (id: string, date: string, extra = {}): Entry => ({
  type: 'event',
  id,
  data: { id, description: `Event ${id}`, actor: 'A', target: 'B', timestamp: iso(date), metadata: {}, ...extra },
});
const arc = (id: string, from: string, to: string, extra = {}): Entry => ({
  type: 'arc',
  id,
  data: {
    id,
    name: `Arc ${id}`,
    description: '',
    start_time: iso(from),
    end_time: iso(to),
    level: 0,
    metadata: {},
    ...extra,
  },
});
const link = (id: string, cause: string, effect: string, extra = {}): Entry => ({
  type: 'relationship',
  id,
  data: {
    id,
    cause_event_id: cause,
    effect_event_id: effect,
    weight: 0.5,
    confidence: 0.5,
    evidence: `Why ${id}`,
    relationship_type: 'direct',
    ...extra,
  },
});

let api: LocalApi;
beforeAll(async () => {
  api = await localApi();
});
afterAll(async () => api?.close());

/** A graph holding records as an older version could have written them. */
async function oldGraph(added: Entry[]): Promise<string> {
  const graphId = await api.newGraph('Old');
  const changes = { added, modified: [], deleted: [] } as unknown as EntityChanges;
  await api.container.graphRepository.commitChanges(graphId, changes, 'update', 'An older version');
  return graphId;
}

const constraints = async (graphId: string) =>
  (await api.send('get', '/api/temporal/constraints?includeDetails=true', graphId).expect(200)).body.data;

const cases: Array<{ name: string; added: Entry[]; rules: string[]; counts: Record<string, number> | undefined }> = [
  {
    name: 'a cause after its effect',
    added: [event('a', '1900'), event('b', '1800'), link('l', 'a', 'b')],
    rules: ['causal_order'],
    counts: { linksLeftOut: 1 },
  },
  {
    name: 'an arc outside its parent, with an arc under it',
    added: [
      arc('p', '1900', '1910'),
      arc('k', '1950', '1960', { level: 1, parent_arc_id: 'p', metadata: { parentArcId: 'p' } }),
      arc('kk', '1951', '1952', { level: 2, parent_arc_id: 'k' }),
      event('e', '1951-06-01', { metadata: { arcId: 'kk' } }),
    ],
    rules: ['arc_within_parent'],
    counts: { arcsLifted: 1, arcsRelevelled: 1 },
  },
  {
    name: 'an arc whose parent is gone',
    added: [arc('k', '1950', '1960', { level: 1, metadata: { parentArcId: 'gone' } })],
    rules: ['arc_parent_missing'],
    counts: { arcsLifted: 1 },
  },
  {
    name: 'an arc at the wrong level',
    added: [arc('p', '1900', '1910'), arc('k', '1901', '1902', { level: 3, metadata: { parentArcId: 'p' } })],
    rules: ['arc_level'],
    counts: { arcsRelevelled: 1 },
  },
  {
    name: 'a top arc at level 1',
    added: [arc('k', '1901', '1902', { level: 1 })],
    rules: ['arc_level'],
    counts: { arcsRelevelled: 1 },
  },
  {
    name: 'arcs that are each other’s parents',
    added: [
      arc('x', '1900', '1910', { level: 1, parent_arc_id: 'y' }),
      arc('y', '1900', '1910', { level: 2, parent_arc_id: 'x' }),
    ],
    rules: ['arc_parent_cycle'],
    counts: { arcsLifted: 1, arcsRelevelled: 1 },
  },
  {
    name: 'an arc that ends before it starts, holding an event',
    added: [arc('k', '1910', '1900'), event('e', '1905', { metadata: { arcId: 'k' } })],
    rules: ['arc_order'],
    counts: { arcsLeftOut: 1 },
  },
  {
    name: 'a link from an event to itself',
    added: [event('a', '1900'), link('l', 'a', 'a')],
    rules: ['link_self'],
    counts: { linksLeftOut: 1 },
  },
  {
    name: 'a loop of links at one moment',
    added: [event('a', '1900'), event('b', '1900'), link('l', 'a', 'b'), link('m', 'b', 'a')],
    rules: ['causal_cycle'],
    counts: { linksLeftOut: 1 },
  },
  {
    name: 'a link of an unknown type, with scores that are none',
    added: [
      event('a', '1900'),
      event('b', '1901'),
      link('l', 'a', 'b', { relationship_type: 'weird' }),
      link('m', 'a', 'b', { weight: 'banana', confidence: 7 }),
    ],
    rules: ['link_type', 'link_score', 'link_score'],
    counts: { linksLeftOut: 1, scoresReset: 1 },
  },
  {
    name: 'a link whose event is gone, and one into a graph that is gone',
    added: [event('a', '1900'), link('l', 'a', 'gone'), link('m', 'x', 'a', { causeGraphId: 'no-such-graph' })],
    rules: ['link_event_missing', 'link_graph_missing'],
    counts: { linksLeftOut: 2 },
  },
  {
    name: 'one id used by two kinds',
    added: [event('a', '1900'), event('b', '1901'), arc('a', '1900', '1902'), link('b', 'a', 'b')],
    rules: ['id_shared', 'id_shared'],
    counts: { arcsLeftOut: 1, linksLeftOut: 1 },
  },
  {
    name: 'an event outside both its arcs',
    added: [
      event('a', '1900', { metadata: { arcId: 'v', arc_id: 'v', arc_ids: ['w'], note: 'n' } }),
      arc('v', '1950', '1960'),
      arc('w', '1951', '1960'),
    ],
    rules: ['event_within_arc', 'event_within_arc'],
    counts: { eventsUnplaced: 1 },
  },
  {
    name: 'a pressure of an unknown type, and one that names records that are gone',
    added: [
      { type: 'pressure', id: 'q', data: { id: 'q', description: 'D', confidence_score: 0.5, pressure_type: 'odd' } },
      {
        type: 'pressure',
        id: 'r',
        data: {
          id: 'r',
          description: 'D',
          confidence_score: 0.5,
          pressure_type: 'social',
          evidence_event_ids: ['gone'],
          affected_arc_ids: ['gone'],
        },
      },
    ],
    rules: ['pressure_type', 'pressure_reference', 'pressure_reference'],
    counts: { pressuresLeftOut: 1, otherChanges: 1 },
  },
  {
    name: 'metadata that is no object',
    added: [event('a', '1900', { metadata: ['x'] })],
    rules: ['event_fields'],
    counts: { otherChanges: 1 },
  },
  {
    name: 'a pressure whose lists are no lists',
    added: [
      event('a', '1900'),
      {
        type: 'pressure',
        id: 'p',
        data: {
          id: 'p',
          description: 'D',
          confidence_score: 0.5,
          pressure_type: 'social',
          evidence_event_ids: 'a',
          affected_arc_ids: { v: true },
        },
      },
    ],
    rules: ['pressure_reference', 'pressure_reference'],
    counts: { otherChanges: 1 },
  },
  {
    name: 'what an import takes: ids and text no write takes now, an arc that is not there, no evidence',
    added: [
      event('a b/c', '1900', { metadata: { arcId: 'nope' } }),
      event('x'.repeat(300), '1901', { description: 'y'.repeat(60_000) }),
      event('n', '1902', { metadata: { arcId: 5 } }),
      link('l/1', 'a b/c', 'x'.repeat(300), { evidence: '' }),
    ],
    rules: [],
    counts: undefined,
  },
];

describe('the export of a graph an older version wrote', () => {
  it.each(cases)('$name: imports, and keeps every record', async ({ added, rules, counts }) => {
    const graphId = await oldGraph(added);
    const document = await api.exportOf(graphId);
    const { adjustments } = document.metadata;
    expect(adjustments?.counts).toEqual(counts);

    // The streamed file is the same document, with the same checksum.
    const file = await api.container.exportService.exportToFile({ graphId, scope: 'full', includeProvenance: false });
    const streamed = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(streamed.data).toEqual(document.data);
    expect(streamed.metadata.checksum).toBe(document.metadata.checksum);
    expect(streamed.metadata.adjustments).toEqual(adjustments);

    // Every record is in the document, as it is or with what it was.
    const lists = {
      event: document.data.events,
      arc: document.data.arcs,
      relationship: document.data.causalRelationships,
      pressure: document.data.inferredPressures,
    } as unknown as Record<string, Array<{ id: string }>>;
    for (const { type, id, data } of added) {
      const left = adjustments?.leftOut.find((record) => record.type === type && record.id === id);
      if (left) {
        expect(left.record).toEqual(data);
        continue;
      }
      expect(lists[type].map((record) => record.id)).toContain(id);
      const changed = adjustments?.changed.find((record) => record.type === type && record.id === id);
      for (const [field, value] of Object.entries(changed?.original ?? {}))
        if (field !== 'parent_arc_id') expect(value).toEqual(data[field] ?? null);
    }

    const result = await api.importNew(document);
    expect(result.errors ?? []).toEqual([]);
    expect(result.success).toBe(true);
    expect(await constraints(result.graphId!)).toMatchObject({ valid: true, violations: [] });
    const again = await api.exportOf(result.graphId!);
    expect(again.metadata.adjustments).toBeUndefined();

    // What is checked names the same records, and the settled document passes.
    const checked = await constraints(graphId);
    expect(checked.violations.map((violation: { rule: string }) => violation.rule).sort()).toEqual([...rules].sort());
    const { body } = await api
      .send('post', '/api/validate/graph', graphId, {
        events: document.data.events,
        arcs: document.data.arcs,
        relationships: document.data.causalRelationships,
      })
      .expect(200);
    expect(body.errors).toEqual({ temporal: [], causal: [], referential: [], data: [] });
    expect(body.valid).toBe(true);
  });

  it('is named to the one who imports it, record by record', async () => {
    const { added } = cases[1];
    const document = await api.exportOf(await oldGraph(added));
    const { warnings } = await new ImportService({ dataDir: api.dir }).validateFormat(document);
    const said = warnings.filter(({ code }) => code === 'EXPORT_ADJUSTED').map(({ message }) => message);
    expect(said).toEqual([
      expect.stringMatching(/2 of its records\. Keep the file/),
      expect.stringMatching(/^The export changed arc "k": .*does not lie within its parent/),
      expect.stringMatching(/^The export changed arc "kk": .*moved with its parent/),
    ]);
  });

  it('is counted in the job that made it', async () => {
    const graphId = await oldGraph(cases[0].added);
    const { jobId } = await api.container.jobService.createExportJob({ graphId, scope: 'full' });
    await expect
      .poll(async () => (await api.send('get', `/api/export/jobs/${jobId}`, graphId)).body.data.result?.summary, {
        timeout: 15_000,
      })
      .toMatchObject({ adjustments: { linksLeftOut: 1 } });
  });
});

describe('the validation routes hold the importer’s rules', () => {
  const plain = ({ data }: Entry) => data;
  const refusals: Array<{ name: string; events?: Entry[]; arcs?: Entry[]; relationships?: Entry[] }> = [
    {
      name: 'a wrong level',
      arcs: [arc('p', '1900', '1910'), arc('k', '1901', '1902', { level: 3, parent_arc_id: 'p' })],
    },
    { name: 'a top arc at level 1', arcs: [arc('k', '1901', '1902', { level: 1 })] },
    {
      name: 'a loop of parents',
      arcs: [arc('x', '1900', '1910', { parent_arc_id: 'y' }), arc('y', '1900', '1910', { parent_arc_id: 'x' })].map(
        (entry) => ({ ...entry, data: { ...entry.data, level: undefined } })
      ),
    },
    {
      name: 'an unknown link type',
      events: [event('a', '1900'), event('b', '1901')],
      relationships: [link('l', 'a', 'b', { relationship_type: 'weird' })],
    },
    {
      name: 'a link with an event’s id',
      events: [event('a', '1900'), event('b', '1901')],
      relationships: [link('a', 'a', 'b')],
    },
    { name: 'an arc with an event’s id', events: [event('a', '1900')], arcs: [arc('a', '1900', '1910')] },
    { name: 'a link to itself', events: [event('a', '1900')], relationships: [link('l', 'a', 'a')] },
  ];

  it.each(refusals)('refuse $name', async ({ events = [], arcs = [], relationships = [] }) => {
    const graphId = await api.newGraph('Empty');
    const lists = { events: events.map(plain), arcs: arcs.map(plain), relationships: relationships.map(plain) };
    expect((await api.send('post', '/api/validate/graph', graphId, lists)).body.valid).toBe(false);
    const incremental = await api.send('post', '/api/validate/incremental', graphId, { additions: lists });
    expect(incremental.body.valid).toBe(false);
  });

  it('refuse an addition whose id the graph uses for another kind', async () => {
    const graphId = await oldGraph([
      event('a', '1900'),
      event('b', '1901'),
      arc('v', '1900', '1910'),
      link('l', 'a', 'b'),
    ]);
    await api.container.liveStoreSyncService.materialize(graphId);
    for (const additions of [
      { events: [plain(event('v', '1900'))] },
      { arcs: [plain(arc('l', '1900', '1910'))] },
      { relationships: [plain(link('a', 'a', 'b'))] },
    ]) {
      const { body } = await api.send('post', '/api/validate/incremental', graphId, { additions });
      expect(body.conflicts.map(({ message }: { message: string }) => message)).toEqual([
        expect.stringMatching(/already used by an? (arc|link|event) of the graph/),
      ]);
    }
  });
});

describe('checking a graph over and over', () => {
  it('reads each record once, and after a write only what it changed', async () => {
    const graphId = await api.newGraph('Read');
    for (let i = 0; i < 6; i++) await api.send('post', '/api/events', graphId, event(`e${i}`, '1900').data).expect(201);
    const relationship = { type: 'direct', strength: 0.5, confidence: 0.5, evidence: 'why' };
    await api
      .send('post', '/api/causal/link', graphId, { causeEventId: 'e0', effectEventId: 'e1', relationship })
      .expect(201);
    await constraints(graphId);
    const versions = (api.container.graphRepository as unknown as { versionRepository: { getObject: unknown } })
      .versionRepository as { getObject: (graphId: string, hash: string) => Promise<unknown> };
    const read = versions.getObject.bind(versions);
    let reads = 0;
    versions.getObject = (...args) => {
      reads += 1;
      return read(...args);
    };
    try {
      await constraints(graphId);
      expect(reads).toBe(0);
      await api.send('put', '/api/events/e3', graphId, { description: 'Changed' }).expect(200);
      reads = 0;
      expect((await constraints(graphId)).checked.events).toBe(6);
      expect(reads).toBeLessThanOrEqual(1);
    } finally {
      versions.getObject = read;
    }
  });
});
