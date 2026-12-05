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
import { GraphService } from '@/services/GraphService';
import { ImportService } from '@/services/ImportService';
import { TEXT_LIMITS } from '@/utils/inputLimits';
import * as os from 'os';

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
    const cause = await engine.createEvent(graph.id, {
      description: 'The cause',
      timestamp: '1900-01-01T00:00:00.000Z',
      actor: 'A',
      target: 'B',
    });
    const effect = await engine.createEvent(graph.id, {
      description: 'The effect',
      timestamp: '1901-01-01T00:00:00.000Z',
      actor: 'B',
      target: 'C',
    });
    await engine.createCausalLink(graph.id, { causeId: cause.id, effectId: effect.id, reasoning: 'Seen', weight: 0.5 });
    const exported = await engine.exportGraph(graph.id, 'json');
    return {
      graphId: graph.id,
      causeId: cause.id,
      effectId: effect.id,
      document: JSON.parse(exported.content!) as ExportDocument,
    };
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

    it('refuses a cause after its effect, as the server does, and writes nothing', async () => {
      const { document } = await source();
      const before = await graphIds();
      const paradox = edited(document, (d) => {
        d.data.events[0]!.timestamp = '1950-01-01T00:00:00.000Z';
      });
      await expect(engine.importGraph(paradox)).rejects.toThrow(/CAUSAL_PARADOX/);
      expect(await graphIds()).toEqual(before);
    });

    it('refuses a link into the -g graph whose cause there comes after its effect', async () => {
      const { graphId, causeId } = await source();
      const late = {
        data: {
          events: [
            { id: 'early', description: 'Before it', timestamp: '1800-01-01T00:00:00.000Z', actor: 'A', target: 'B' },
          ],
          arcs: [],
          causalRelationships: [
            {
              cause_event_id: causeId,
              effect_event_id: 'early',
              weight: 0.5,
              confidence: 0.8,
              relationship_type: 'direct',
              evidence: 'x',
            },
          ],
        },
      };
      await expect(engine.importGraph(JSON.stringify(late), { graphId })).rejects.toThrow(/CAUSAL_PARADOX/);
      expect((await engine.listEvents(graphId)).map((event) => event.id)).not.toContain('early');
    });

    it('fails the whole import, rather than skipping the link, when the service refuses a new link', async () => {
      const { document } = await source();
      const before = await graphIds();
      vi.spyOn(CausalService.prototype, 'createCausalLink').mockRejectedValueOnce(new Error('Causal cycle detected'));
      await expect(engine.importGraph(JSON.stringify(document))).rejects.toThrow(
        /cannot be written: Causal cycle detected/
      );
      expect(await graphIds()).toEqual(before);
    });

    it("checks a link's raw fields, as the server does, instead of filling them in", async () => {
      const { document } = await source();
      const loose = edited(document, (d) => {
        const link = d.data.causalRelationships[0]!;
        link.weight = '0.5';
        link.relationship_type = 'bogus';
        delete link.confidence;
      });
      const refusal = engine.importGraph(loose);
      await expect(refusal).rejects.toThrow(/causalRelationships\[0\]\.weight.*INVALID_VALUE/);
      await expect(engine.importGraph(loose)).rejects.toThrow(/relationship_type/);
      await expect(engine.importGraph(loose)).rejects.toThrow(/confidence/);
    });

    // (A link id listed twice is not refused by the server either: it gives the
    // later link a fresh id, for exports from before links had their own.)
    it('refuses an event without an id, rather than dropping it', async () => {
      const { document } = await source();
      const anonymous = edited(document, (d) => {
        delete d.data.events[1]!.id;
      });
      await expect(engine.importGraph(anonymous)).rejects.toThrow(/Event id is required/);
    });

    it("refuses an arc's bad fields before making a graph", async () => {
      const { document } = await source();
      const before = await graphIds();
      const arc = {
        id: 'arc-1',
        name: '',
        description: 'x',
        start_time: '1950-01-01T00:00:00.000Z',
        end_time: '1900-01-01T00:00:00.000Z',
        level: 0,
        parent_arc_id: null,
        metadata: {},
      };
      await expect(engine.importGraph(edited(document, (d) => d.data.arcs.push(arc)))).rejects.toMatchObject({
        exitCode: ExitCode.VALIDATION_FAILED,
        message: expect.stringMatching(/arcs\[0\]\.name/),
      });
      expect(await graphIds()).toEqual(before);
    });

    it('refuses a checksum without a data section, or one that is not a string, with exit 2', async () => {
      const { document } = await source();
      const noData = { version: document.version, metadata: { ...document.metadata, checksum: 'a'.repeat(64) } };
      await expect(engine.importGraph(JSON.stringify(noData))).rejects.toMatchObject({
        exitCode: ExitCode.VALIDATION_FAILED,
        message: expect.stringMatching(/\$\.data/),
      });
      const numeric = { ...document, metadata: { ...document.metadata, checksum: 42 } };
      await expect(engine.importGraph(JSON.stringify(numeric))).rejects.toMatchObject({
        exitCode: ExitCode.VALIDATION_FAILED,
        message: expect.stringMatching(/checksum must be a string/),
      });
    });

    it('takes a link to an event of another graph past the reference check, and keeps it in the version as the API importer does', async () => {
      const { document } = await source();
      const other = await engine.createGraph('Other graph');
      made.push(other.id);
      const remote = await engine.createEvent(other.id, {
        description: 'Elsewhere',
        timestamp: '1890-01-01T00:00:00.000Z',
        actor: 'A',
        target: 'B',
      });
      const crossing = edited(document, (d) => {
        d.data.causalRelationships.push({
          ...d.data.causalRelationships[0]!,
          id: 'cross-1',
          cause_event_id: remote.id,
          causeGraphId: other.id,
        });
      });
      const result = await engine.importGraph(crossing);
      made.push(result.graphId);
      expect(result.imported.relationships).toBe(2);
      // In the graph's version (and its export) as a link to the other graph's
      // event; the live store, which holds this graph's events only, lists the local link alone.
      const reExported = JSON.parse((await engine.exportGraph(result.graphId, 'json')).content!) as ExportDocument;
      expect(reExported.data.causalRelationships.find((link) => link.id === 'cross-1')).toMatchObject({
        cause_event_id: remote.id,
        causeGraphId: other.id,
      });
      expect(await engine.listCausalLinks(result.graphId)).toHaveLength(1);
      // A graph that does not exist is refused, by the server's check.
      const missing = edited(document, (d) => {
        d.data.causalRelationships.push({
          ...d.data.causalRelationships[0]!,
          id: 'cross-2',
          cause_event_id: 'x',
          causeGraphId: 'no-such-graph',
        });
      });
      await expect(engine.importGraph(missing)).rejects.toThrow(/non-existent graph: no-such-graph/);
    });

    it('does not write a link that names another graph as a local one, even when this graph holds events with its ids', async () => {
      const { graphId, causeId, effectId } = await source();
      const other = await engine.createGraph('Other graph');
      made.push(other.id);
      // The graph's own link between the two is taken away, so any link after the import is the import's.
      await engine.deleteCausalLink(graphId, causeId, effectId);
      const crossing = {
        data: {
          events: [],
          arcs: [],
          causalRelationships: [
            {
              cause_event_id: causeId,
              effect_event_id: effectId,
              causeGraphId: other.id,
              weight: 0.5,
              confidence: 0.8,
              relationship_type: 'direct',
              evidence: 'x',
            },
          ],
        },
      };
      const result = await engine.importGraph(JSON.stringify(crossing), { graphId });
      expect(result.imported.relationships).toBe(1);
      // Kept as a link from the other graph's event, not as one between this graph's two events.
      expect(await engine.listCausalLinks(graphId)).toEqual([]);
      const reExported = JSON.parse((await engine.exportGraph(graphId, 'json')).content!) as ExportDocument;
      expect(reExported.data.causalRelationships).toEqual([
        expect.objectContaining({ cause_event_id: causeId, effect_event_id: effectId, causeGraphId: other.id }),
      ]);
    });

    it('checks a link that names the -g graph itself exactly as a link that names no graph', async () => {
      const { graphId, causeId } = await source();
      const link = {
        cause_event_id: causeId,
        effect_event_id: 'early',
        causeGraphId: graphId,
        weight: 0.5,
        confidence: 0.8,
        relationship_type: 'direct',
        evidence: 'x',
      };
      const early = {
        id: 'early',
        description: 'Before it',
        timestamp: '1800-01-01T00:00:00.000Z',
        actor: 'A',
        target: 'B',
      };
      // Its cause (1900) comes after its effect (1800): refused up front, as for a local link.
      await expect(
        engine.importGraph(JSON.stringify({ data: { events: [early], arcs: [], causalRelationships: [link] } }), {
          graphId,
        })
      ).rejects.toThrow(/CAUSAL_PARADOX/);
      // And an end in neither the document nor the graph is an orphan.
      const orphan = { ...link, cause_event_id: 'nowhere', effect_event_id: causeId };
      await expect(
        engine.importGraph(JSON.stringify({ data: { events: [], arcs: [], causalRelationships: [orphan] } }), {
          graphId,
        })
      ).rejects.toThrow(/ORPHAN_REFERENCE/);
      expect((await engine.listEvents(graphId)).map((event) => event.id)).not.toContain('early');
    });

    it("has the server's importer check a link that names its target graph as a local link too (remote mode)", async () => {
      const { graphId, document } = await source();
      const container = await engine.getContainer();
      const service = new ImportService({ dataDir: container.config.localExecution.dataDirectory });
      try {
        const options = { graphId, mode: 'merge' as const, conflictResolution: 'skip' as const };
        const naming = (edit: (link: Record<string, unknown>) => void): typeof document => {
          const copy = JSON.parse(edited(document, (d) => edit(d.data.causalRelationships[0]!))) as typeof document;
          copy.data.causalRelationships[0]!.causeGraphId = graphId;
          return copy;
        };
        // An end in neither the document nor anywhere else: an orphan, as for a link that names no graph.
        const orphan = await service.executeImport(
          naming((link) => (link.cause_event_id = 'nowhere')) as never,
          options
        );
        expect(orphan.errors.map((error) => error.code)).toContain('ORPHAN_REFERENCE');
        // A cause after its effect: a paradox. (Overwriting, so the document's
        // dates are the ones the import ends with: under `skip` the graph's
        // events keep theirs, and the link is judged there, as the direct
        // engine judges it.)
        const paradox = naming(() => undefined);
        paradox.data.events[0]!.timestamp = '1950-01-01T00:00:00.000Z';
        const refused = await service.executeImport(paradox as never, { ...options, conflictResolution: 'overwrite' });
        expect(refused.errors.map((error) => error.code)).toContain('CAUSAL_PARADOX');
        // The route's dry check agrees, under either resolution.
        const dry = (conflictResolution: 'skip' | 'overwrite') =>
          service.checkImport(paradox, { ...options, conflictResolution });
        expect((await dry('overwrite')).errors.map((error) => error.code)).toContain('CAUSAL_PARADOX');
        expect((await dry('skip')).errors).toEqual([]);
        expect((await service.executeImport(paradox as never, options)).errors).toEqual([]);
      } finally {
        await service.destroy();
      }
    });

    it('loads an old export whatever its text holds, over the limits new text has, in both engines (#86)', async () => {
      const { document } = await source();
      const evidence = 'x'.repeat(TEXT_LIMITS.evidence + 2000);
      const long = edited(document, (d) => {
        d.data.causalRelationships[0]!.evidence = evidence;
        d.data.events[1]!.description = 'Effect '.repeat(10000);
      });

      // Direct: the CLI importer writes the link through the causal service, which spares stored text.
      const direct = await engine.importGraph(long);
      made.push(direct.graphId);
      expect(direct.imported).toMatchObject({ events: 2, relationships: 1 });
      expect((await engine.listCausalLinks(direct.graphId)).map((link) => link.reasoning?.length)).toEqual([
        evidence.length,
      ]);

      // Remote: the server's importer, which `althistory import` reaches over HTTP.
      const target = await engine.createGraph('Import long text');
      made.push(target.id);
      const container = await engine.getContainer();
      const service = new ImportService({ dataDir: container.config.localExecution.dataDirectory });
      try {
        const result = await service.executeImport(JSON.parse(long) as never, {
          graphId: target.id,
          mode: 'merge',
          conflictResolution: 'skip',
        });
        expect(result.errors).toEqual([]);
        expect(result.imported).toMatchObject({ events: 2, relationships: 1 });
      } finally {
        await service.destroy();
      }

      // A new link with that evidence is still refused.
      const [cause, effect] = await engine.listEvents(direct.graphId);
      await expect(
        engine.createCausalLink(direct.graphId, { causeId: cause!.id, effectId: effect!.id, reasoning: evidence })
      ).rejects.toThrow(/evidence is \d+ characters long/);
    });

    it("judges a link under skip by the time of the event the graph keeps, not the document's", async () => {
      const { graphId, causeId } = await source();
      const link = (cause: string, effect: string) => ({
        cause_event_id: cause,
        effect_event_id: effect,
        weight: 0.5,
        confidence: 0.8,
        relationship_type: 'direct',
        evidence: 'x',
      });
      const at = (id: string, timestamp: string) => ({ id, description: id, timestamp, actor: 'A', target: 'B' });
      // The graph's cause is at 1900; the document says 1950, which skip leaves alone: 1900 -> 1920 is in order.
      const fine = {
        data: {
          events: [at(causeId, '1950-01-01T00:00:00.000Z'), at('later', '1920-01-01T00:00:00.000Z')],
          arcs: [],
          causalRelationships: [link(causeId, 'later')],
        },
      };
      const written = await engine.importGraph(JSON.stringify(fine), { graphId, strategy: 'skip' });
      expect(written.imported).toMatchObject({ events: 1, relationships: 1 });
      // The document says 1800, but the graph keeps 1900, after 1850: a paradox, refused before anything is written.
      const paradox = {
        data: {
          events: [at(causeId, '1800-01-01T00:00:00.000Z'), at('earlier', '1850-01-01T00:00:00.000Z')],
          arcs: [],
          causalRelationships: [link(causeId, 'earlier')],
        },
      };
      await expect(engine.importGraph(JSON.stringify(paradox), { graphId, strategy: 'skip' })).rejects.toThrow(
        /CAUSAL_PARADOX/
      );
      expect((await engine.listEvents(graphId)).map((event) => event.id)).not.toContain('earlier');
    });

    it('does not warn a fragment that it is not an export: no provenance, no events, no checksum', async () => {
      const { graphId } = await source();
      const arcsOnly = {
        data: {
          events: [],
          arcs: [
            {
              id: 'frag-arc',
              name: 'Arc',
              description: 'A span',
              start_time: '1890-01-01T00:00:00.000Z',
              end_time: '1910-01-01T00:00:00.000Z',
              level: 0,
              parent_arc_id: null,
            },
          ],
          causalRelationships: [],
        },
      };
      const written = await engine.importGraph(JSON.stringify(arcsOnly), { graphId, strategy: 'skip' });
      expect(written.imported).toMatchObject({ arcs: 1 });
      const warnings = (written.warnings ?? []).join('\n');
      expect(warnings).not.toMatch(/provenance/i);
      expect(warnings).not.toMatch(/Events array is empty/);
      expect(warnings).not.toMatch(/checksum/);
    });

    it('refuses a metadata field a fragment gives with the wrong type, with exit 2', async () => {
      const fragment = {
        metadata: { graphName: { not: 'a string' } },
        data: {
          events: [{ id: 'e1', description: 'x', timestamp: '1900-01-01T00:00:00.000Z', actor: 'A', target: 'B' }],
          arcs: [],
          causalRelationships: [],
        },
      };
      const before = await graphIds();
      await expect(engine.importGraph(JSON.stringify(fragment))).rejects.toMatchObject({
        exitCode: ExitCode.VALIDATION_FAILED,
        message: expect.stringMatching(/\$\.metadata\.graphName/),
      });
      expect(await graphIds()).toEqual(before);
    });

    it('refuses a section that is not a list with exit 2, as the server does, rather than crashing', async () => {
      for (const section of ['events', 'arcs', 'causalRelationships', 'inferredPressures']) {
        const document = {
          version: '1.1',
          metadata: { graphId: 'g', graphName: 'n', exportedAt: '2026-01-01T00:00:00Z', graphVersion: 1 },
          data: { events: [], arcs: [], causalRelationships: [], [section]: { not: 'a list' } },
        };
        await expect(engine.importGraph(JSON.stringify(document))).rejects.toMatchObject({
          exitCode: ExitCode.VALIDATION_FAILED,
          message: expect.stringContaining(`$.data.${section}: ${section} must be an array (INVALID_TYPE)`),
        });
        const service = new ImportService({ dataDir: os.tmpdir() });
        try {
          const server = await service.validateFormat(document);
          expect(server.errors).toContainEqual({
            path: `$.data.${section}`,
            message: `${section} must be an array`,
            code: 'INVALID_TYPE',
          });
        } finally {
          await service.destroy();
        }
      }
    });

    it('imports the pressures in a document, and checks them as the server does (#90)', async () => {
      const { document, causeId } = await source();
      const pressure = {
        id: 'p1',
        description: 'Grain prices',
        confidence_score: 0.6,
        pressure_type: 'economic',
        evidence_event_ids: [causeId],
        affected_arc_ids: [],
      };
      const result = await engine.importGraph(
        edited(document, (d) => {
          (d.data as Record<string, unknown>).inferredPressures = [pressure];
        })
      );
      made.push(result.graphId);
      expect(result.imported.pressures).toBe(1);
      expect(result.warnings ?? []).not.toContainEqual(expect.stringMatching(/pressure/));
      const reExported = JSON.parse((await engine.exportGraph(result.graphId, 'json')).content!) as ExportDocument & {
        data: { inferredPressures: unknown[] };
      };
      expect(reExported.data.inferredPressures).toEqual([pressure]);

      // One that names no event is refused, as the server refuses it.
      await expect(
        engine.importGraph(
          edited(document, (d) => {
            (d.data as Record<string, unknown>).inferredPressures = [{ ...pressure, evidence_event_ids: ['nowhere'] }];
          })
        )
      ).rejects.toMatchObject({ exitCode: ExitCode.VALIDATION_FAILED });
    });

    it('keeps the sources and the link ids of a document, and applies the strategy to its pressures (#90)', async () => {
      const { document, causeId } = await source();
      const pressure = {
        id: 'p1',
        description: 'Grain prices',
        confidence_score: 0.6,
        pressure_type: 'economic',
        evidence_event_ids: [causeId],
        affected_arc_ids: [],
      };
      const sourced = edited(document, (d) => {
        d.data.events[0]!.sourceRef = 'https://example.com/cause';
        d.data.causalRelationships[0]!.id = 'rel-1';
        d.data.causalRelationships[0]!.sourceRef = 'https://example.com/link';
        (d.data as Record<string, unknown>).inferredPressures = [pressure];
      });
      const first = await engine.importGraph(sourced);
      made.push(first.graphId);
      const exported = JSON.parse((await engine.exportGraph(first.graphId, 'json')).content!) as ExportDocument;
      const cause = exported.data.events.find((event) => event.id === causeId);
      expect(cause?.sourceRef).toBe('https://example.com/cause');
      expect(exported.data.causalRelationships).toEqual([
        expect.objectContaining({ id: 'rel-1', sourceRef: 'https://example.com/link' }),
      ]);

      // Again into the same graph: under skip the pressure stays as it was.
      const changed = JSON.parse(sourced) as ExportDocument & {
        data: { inferredPressures: Array<Record<string, unknown>> };
      };
      changed.data.inferredPressures[0]!.description = 'OVERWRITTEN UNDER SKIP';
      const skipped = await engine.importGraph(JSON.stringify(changed), { graphId: first.graphId, strategy: 'skip' });
      expect(skipped.skipped.pressures).toBe(1);
      // Under rename the copy points at the renamed event.
      const renamed = await engine.importGraph(JSON.stringify(changed), { graphId: first.graphId, strategy: 'rename' });
      expect(renamed.imported.pressures).toBe(1);
      const after = JSON.parse((await engine.exportGraph(first.graphId, 'json')).content!) as {
        data: { inferredPressures: Array<{ id: string; description: string; evidence_event_ids: string[] }> };
      };
      expect(after.data.inferredPressures.find((p) => p.id === 'p1')?.description).toBe('Grain prices');
      const copy = after.data.inferredPressures.find((p) => p.id !== 'p1');
      expect(copy?.description).toBe('OVERWRITTEN UNDER SKIP');
      expect(copy?.evidence_event_ids[0]).not.toBe(causeId);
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
    expect(result.imported).toEqual({ events: 2, arcs: 0, relationships: 1, pressures: 0 });
    // The source graph is as it was: no link added a second time.
    expect(await engine.listEvents(graphId)).toHaveLength(2);
    expect(await engine.listCausalLinks(graphId)).toHaveLength(1);
  });

  it('refuses a -g that names no graph', async () => {
    const { document } = await source();
    await expect(engine.importGraph(JSON.stringify(document), { graphId: 'no-such-graph' })).rejects.toMatchObject({
      exitCode: ExitCode.NOT_FOUND,
    });
  });

  describe('overwrite', () => {
    it('refuses a replacement link the importer would reject, and keeps the old link', async () => {
      const { graphId, document } = await source();
      const heavy = edited(document, (d) => {
        d.data.causalRelationships[0]!.weight = 5;
      });
      await expect(engine.importGraph(heavy, { graphId, strategy: 'overwrite' })).rejects.toThrow(
        /weight must be a number between 0 and 1 \(INVALID_VALUE\)/
      );
      const links = await engine.listCausalLinks(graphId);
      expect(links).toHaveLength(1);
      expect(links[0]!.weight).toBe(0.5);
    });

    it('fails the import, and puts the old link back as it was, when the service refuses its replacement', async () => {
      const { graphId, causeId, document } = await source();
      const [old] = await engine.listCausalLinks(graphId);
      vi.spyOn(CausalService.prototype, 'createCausalLink').mockRejectedValueOnce(new Error('the service said no'));
      const changed = edited(document, (d) => {
        d.data.events[0]!.description = 'Overwritten';
        d.data.causalRelationships[0]!.weight = 0.9;
      });
      await expect(engine.importGraph(changed, { graphId, strategy: 'overwrite' })).rejects.toMatchObject({
        exitCode: ExitCode.VALIDATION_FAILED,
        message: expect.stringMatching(/cannot be written: the service said no/),
      });
      expect(await engine.listCausalLinks(graphId)).toEqual([expect.objectContaining({ id: old!.id, weight: 0.5 })]);
      // The event the import overwrote before the link is put back too.
      expect((await engine.listEvents(graphId)).find((event) => event.id === causeId)?.description).toBe('The cause');
    });

    it('names a deleted link it could not put back, rather than losing it without a word', async () => {
      const { graphId, document } = await source();
      vi.spyOn(CausalService.prototype, 'createCausalLink').mockRejectedValueOnce(new Error('the service said no'));
      vi.spyOn(CausalService.prototype, 'restoreCausalLink').mockRejectedValueOnce(new Error('store offline'));
      await expect(
        engine.importGraph(
          edited(document, (d) => (d.data.causalRelationships[0]!.weight = 0.9)),
          { graphId, strategy: 'overwrite' }
        )
      ).rejects.toThrow(
        /The import was undone except for: the link .* was deleted and could not be put back: store offline/
      );
    });
  });

  describe('a failed import is undone', () => {
    it('names an undo step that failed, and a graph it could not remove', async () => {
      const { document } = await source();
      vi.spyOn(GraphWriteVersioningService.prototype, 'recordBatch').mockRejectedValueOnce(new Error('disk full'));
      vi.spyOn(CausalService.prototype, 'deleteCausalLinkById').mockRejectedValueOnce(new Error('link store offline'));
      const removeGraph = vi
        .spyOn(GraphService.prototype, 'removeGraph')
        .mockRejectedValueOnce(new Error('graph store offline'));
      const failure = await engine.importGraph(JSON.stringify(document)).catch((error: Error) => error);
      expect(String((failure as Error).message)).toMatch(
        /disk full\. The import was undone except for: the link .* \(to delete\): link store offline; the graph \S+ this import made was left behind: graph store offline/
      );
      const leftOver = (removeGraph.mock.calls[0] as [string])[0];
      removeGraph.mockRestore();
      made.push(leftOver);
    });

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
      const own = await engine.createEvent(target.id, {
        description: 'Already here',
        timestamp: '1850-01-01T00:00:00.000Z',
        actor: 'X',
        target: 'Y',
      });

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
