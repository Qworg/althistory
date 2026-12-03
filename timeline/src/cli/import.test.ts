/**
 * `althistory import` in direct mode: the document checks it shares with the
 * server's importer (#89), the graph it writes into without -g (#89), and an
 * import that is all or nothing (#88).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DirectEngine } from './engine/DirectEngine';
import { ExitCode } from './utils/exitCodes';
import { CausalService } from '@/services/CausalService';
import { GraphWriteVersioningService } from '@/services/GraphWriteVersioningService';

type ExportDocument = {
  version: string;
  metadata: Record<string, unknown> & { checksum?: string; graphId: string };
  data: {
    events: Array<Record<string, unknown>>;
    arcs: Array<Record<string, unknown>>;
    causalRelationships: Array<Record<string, unknown>>;
  };
};

describe('althistory import (direct)', () => {
  let engine: DirectEngine;
  const made: string[] = [];

  /** A graph with two events and a link between them, and its export document. */
  async function source(): Promise<{ graphId: string; causeId: string; effectId: string; document: ExportDocument }> {
    const graph = await engine.createGraph('Import source');
    made.push(graph.id);
    const cause = await engine.createEvent(graph.id, { description: 'The cause', timestamp: '1900-01-01T00:00:00.000Z', actor: 'A', target: 'B' });
    const effect = await engine.createEvent(graph.id, { description: 'The effect', timestamp: '1901-01-01T00:00:00.000Z', actor: 'B', target: 'C' });
    await engine.createCausalLink(graph.id, { causeId: cause.id, effectId: effect.id, reasoning: 'Seen', weight: 0.5 });
    const exported = await engine.exportGraph(graph.id, 'json');
    return { graphId: graph.id, causeId: cause.id, effectId: effect.id, document: JSON.parse(exported.content!) as ExportDocument };
  }

  /** The document, edited: its checksum no longer matches, so it is dropped (it is optional). */
  const edited = (document: ExportDocument, edit: (document: ExportDocument) => void): string => {
    const copy = JSON.parse(JSON.stringify(document)) as ExportDocument;
    edit(copy);
    copy.metadata.checksum = '';
    return JSON.stringify(copy);
  };

  const graphIds = async (): Promise<string[]> => (await engine.listGraphs()).map((graph) => graph.id);

  beforeEach(() => {
    engine = new DirectEngine();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const id of made.splice(0)) {
      await engine.deleteGraph(id).catch(() => undefined);
    }
    await engine.shutdown();
  });

  describe("the server's document checks", () => {
    it('refuses a version the importer cannot read, before making a graph', async () => {
      const { document } = await source();
      const before = await graphIds();
      await expect(engine.importGraph(edited(document, (d) => (d.version = '9.9')))).rejects.toMatchObject({
        exitCode: ExitCode.VALIDATION_FAILED,
        message: expect.stringMatching(/\$\.version: Unsupported version: 9\.9.*\(VERSION_MISMATCH\)/),
      });
      expect(await graphIds()).toEqual(before);
    });

    it('refuses a checksum that does not match the data', async () => {
      const { document } = await source();
      const zeroed = { ...document, metadata: { ...document.metadata, checksum: '0'.repeat(64) } };
      await expect(engine.importGraph(JSON.stringify(zeroed))).rejects.toThrow(/CHECKSUM_MISMATCH/);
    });

    it('refuses a link whose events are not in the document, rather than skipping it', async () => {
      const { document } = await source();
      const orphan = edited(document, (d) => {
        d.data.causalRelationships[0]!.effect_event_id = 'no-such-event';
      });
      await expect(engine.importGraph(orphan)).rejects.toThrow(/ORPHAN_REFERENCE/);
    });

    it('refuses an event without a description before writing any entity, and leaves no graph behind', async () => {
      const { document } = await source();
      const before = await graphIds();
      const partial = edited(document, (d) => {
        d.data.events[1]!.description = '';
      });
      await expect(engine.importGraph(partial)).rejects.toMatchObject({ exitCode: ExitCode.VALIDATION_FAILED });
      expect(await graphIds()).toEqual(before);
    });
  });

  it('makes a new graph without -g, even when the graph the document came from exists, as the remote engine does', async () => {
    const { graphId, document } = await source();
    const result = await engine.importGraph(JSON.stringify(document));
    made.push(result.graphId);
    expect(result.graphId).not.toBe(graphId);
    expect(result.imported).toEqual({ events: 2, arcs: 0, relationships: 1 });
    // The source graph is as it was: no link added a second time.
    expect(await engine.listEvents(graphId)).toHaveLength(2);
    expect(await engine.listCausalLinks(graphId)).toHaveLength(1);
  });

  it('refuses a -g that names no graph', async () => {
    const { document } = await source();
    await expect(engine.importGraph(JSON.stringify(document), { graphId: 'no-such-graph' })).rejects.toMatchObject({ exitCode: ExitCode.NOT_FOUND });
  });

  describe('overwrite', () => {
    it('refuses a replacement link the importer would reject, and keeps the old link', async () => {
      const { graphId, document } = await source();
      const heavy = edited(document, (d) => {
        d.data.causalRelationships[0]!.weight = 5;
      });
      await expect(engine.importGraph(heavy, { graphId, strategy: 'overwrite' })).rejects.toThrow(/Weight must be a number between 0\.0 and 1\.0/);
      const links = await engine.listCausalLinks(graphId);
      expect(links).toHaveLength(1);
      expect(links[0]!.weight).toBe(0.5);
    });

    it('puts the old link back, as it was, when the service refuses its replacement', async () => {
      const { graphId, document } = await source();
      const [old] = await engine.listCausalLinks(graphId);
      vi.spyOn(CausalService.prototype, 'createCausalLink').mockRejectedValueOnce(new Error('the service said no'));
      const result = await engine.importGraph(edited(document, (d) => (d.data.causalRelationships[0]!.weight = 0.9)), { graphId, strategy: 'overwrite' });
      expect(result.skipped.relationships).toBe(1);
      expect(result.warnings).toContainEqual(expect.stringMatching(/was not imported: the service said no/));
      const links = await engine.listCausalLinks(graphId);
      expect(links).toEqual([expect.objectContaining({ id: old!.id, weight: 0.5 })]);
    });
  });

  describe('a failed import is undone', () => {
    it('removes the graph it made when a write fails', async () => {
      const { document } = await source();
      const before = await graphIds();
      vi.spyOn(GraphWriteVersioningService.prototype, 'recordBatch').mockRejectedValueOnce(new Error('disk full'));
      await expect(engine.importGraph(JSON.stringify(document))).rejects.toThrow(/disk full/);
      expect(await graphIds()).toEqual(before);
    });

    it('puts an existing graph back as it was when a write fails', async () => {
      const { graphId, causeId, document } = await source();
      const target = await engine.createGraph('Import target');
      made.push(target.id);
      const own = await engine.createEvent(target.id, { description: 'Already here', timestamp: '1850-01-01T00:00:00.000Z', actor: 'X', target: 'Y' });

      // The last write: by then the events and the link are in the graph.
      vi.spyOn(GraphWriteVersioningService.prototype, 'recordBatch').mockRejectedValueOnce(new Error('disk full'));
      await expect(engine.importGraph(JSON.stringify(document), { graphId: target.id })).rejects.toThrow(/disk full/);

      expect((await engine.listEvents(target.id)).map((event) => event.id)).toEqual([own.id]);
      expect(await engine.listCausalLinks(target.id)).toEqual([]);
      // And an overwrite that fails restores what it overwrote.
      vi.spyOn(GraphWriteVersioningService.prototype, 'recordBatch').mockRejectedValueOnce(new Error('disk full'));
      const renamed = edited(document, (d) => {
        d.data.events[0]!.description = 'Overwritten';
      });
      await expect(engine.importGraph(renamed, { graphId, strategy: 'overwrite' })).rejects.toThrow(/disk full/);
      const cause = (await engine.listEvents(graphId)).find((event) => event.id === causeId);
      expect(cause?.description).toBe('The cause');
      expect(await engine.listCausalLinks(graphId)).toEqual([expect.objectContaining({ weight: 0.5 })]);
    });
  });
});
