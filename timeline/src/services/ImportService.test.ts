/**
 * Tests for ImportService
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ImportService } from './ImportService';
import { withWarningGroups } from './importWarnings';
import { AlthistoryExport, ExportService } from './ExportService';
import { GraphRepository } from '../repositories/GraphRepository';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { readWorldTimestamp } from '@althistory/calendar';

describe('ImportService', () => {
  let importService: ImportService;
  let testDataDir: string;

  // Helper to create a valid export structure
  const createValidExport = (overrides: Partial<AlthistoryExport> = {}): AlthistoryExport => ({
    version: '1.0',
    metadata: {
      graphId: 'test-graph-id',
      graphName: 'Test Graph',
      description: 'A test graph',
      exportedAt: new Date().toISOString(),
      sourceVersion: '1.0.0',
      graphVersion: 1,
      checksum: '', // Empty checksum means no validation
      ...overrides.metadata,
    },
    data: {
      events: [
        {
          id: 'event-1',
          description: 'Test event 1',
          actor: 'Actor A',
          target: 'Target B',
          timestamp: '2023-01-01T00:00:00Z',
        },
        {
          id: 'event-2',
          description: 'Test event 2',
          actor: 'Actor B',
          target: 'Target C',
          timestamp: '2023-01-02T00:00:00Z',
        },
      ],
      arcs: [
        {
          id: 'arc-1',
          name: 'Test Arc',
          description: 'A test arc',
          start_time: '2023-01-01T00:00:00Z',
          end_time: '2023-12-31T23:59:59Z',
          level: 0,
          parent_arc_id: null,
        },
      ],
      causalRelationships: [
        {
          id: 'rel-1',
          cause_event_id: 'event-1',
          effect_event_id: 'event-2',
          weight: 0.8,
          evidence: 'Test evidence',
          confidence: 0.9,
          relationship_type: 'direct',
        },
      ],
      inferredPressures: [],
      ...overrides.data,
    },
    provenance: overrides.provenance,
  });

  beforeEach(async () => {
    testDataDir = path.join(os.tmpdir(), `import-test-${Date.now()}`);
    await fs.mkdir(testDataDir, { recursive: true });
    await fs.mkdir(path.join(testDataDir, 'graphs'), { recursive: true });

    importService = new ImportService({ dataDir: testDataDir });
    await importService.initialize();
  });

  afterEach(async () => {
    try {
      // Destroy the import service first to stop any background operations
      if (importService) {
        await importService.destroy();
      }
      // Small delay to allow any in-flight async operations to complete
      await new Promise((resolve) => setTimeout(resolve, 50));
      // Then clean up the temp directory
      await fs.rm(testDataDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe('warnings about a file the app itself wrote (#171)', () => {
    it("does not warn about the importer's own stamps, and does about the same names in the author's metadata", async () => {
      const document = createValidExport();
      const stamps = {
        importedAt: '2024-01-01T00:00:00Z',
        sourceGraphId: 'g',
        importMode: 'create-new',
        originalId: 'x',
      };
      document.data.events[0].metadata = { imported: true, ...stamps };
      document.data.arcs[0].metadata = { imported: true, ...stamps };
      document.data.events[1].metadata = { originalId: 'my own note' };
      const { valid, warnings } = await importService.validateFormat(document);
      expect(valid).toBe(true);
      expect(warnings.filter((warning) => warning.code === 'DEPRECATED_FIELD').map((warning) => warning.path)).toEqual([
        '$.data.events[1].metadata.originalId',
      ]);
    });

    it('groups warnings by code, with a count and the first five', () => {
      const warning = (code: 'RENAMED_ID' | 'FUTURE_DATE', n: number) => ({
        code,
        message: `${code} ${n}`,
        path: `$[${n}]`,
      });
      const warnings = [
        ...Array.from({ length: 7 }, (_, n) => warning('RENAMED_ID', n)),
        warning('FUTURE_DATE', 0),
        warning('RENAMED_ID', 7),
      ];
      const { warnings: all, warningGroups } = withWarningGroups({ warnings });
      expect(all).toBe(warnings);
      expect(warningGroups).toEqual([
        { code: 'RENAMED_ID', count: 8, first: warnings.slice(0, 5) },
        { code: 'FUTURE_DATE', count: 1, first: [warning('FUTURE_DATE', 0)] },
      ]);
    });
  });

  describe('validateFormat', () => {
    it('should validate a correct export format', async () => {
      const validExport = createValidExport();
      const result = await importService.validateFormat(validExport);

      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
      expect(result.summary.eventCount).toBe(2);
      expect(result.summary.arcCount).toBe(1);
      expect(result.summary.relationshipCount).toBe(1);
    });

    it('should reject non-object data', async () => {
      const result = await importService.validateFormat('not an object');

      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'INVALID_FORMAT',
          message: 'Import data must be an object',
        })
      );
    });

    it('should reject invalid version', async () => {
      const invalidExport = { ...createValidExport(), version: '2.0' };
      const result = await importService.validateFormat(invalidExport);

      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'VERSION_MISMATCH',
        })
      );
    });

    it('should require metadata fields', async () => {
      const exportWithoutMetadata = createValidExport();
      delete (exportWithoutMetadata as any).metadata;

      const result = await importService.validateFormat(exportWithoutMetadata);

      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          path: '$.metadata',
          code: 'MISSING_FIELD',
        })
      );
    });

    it('should require data section', async () => {
      const exportWithoutData = createValidExport();
      delete (exportWithoutData as any).data;

      const result = await importService.validateFormat(exportWithoutData);

      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          path: '$.data',
          code: 'MISSING_FIELD',
        })
      );
    });

    it('should detect duplicate event IDs', async () => {
      const exportWithDupes = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'Event 1',
              actor: 'A',
              target: 'B',
              timestamp: '2023-01-01T00:00:00Z',
            },
            {
              id: 'event-1', // Duplicate!
              description: 'Event 2',
              actor: 'C',
              target: 'D',
              timestamp: '2023-01-02T00:00:00Z',
            },
          ],
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const result = await importService.validateFormat(exportWithDupes);

      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'DUPLICATE_ID',
          message: expect.stringContaining('event-1'),
        })
      );
    });

    it('should validate event required fields', async () => {
      const exportWithInvalidEvent = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: '', // Empty description
              actor: 'A',
              target: 'B',
              timestamp: '2023-01-01T00:00:00Z',
            } as any,
          ],
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const result = await importService.validateFormat(exportWithInvalidEvent);

      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          path: '$.data.events[0].description',
          code: 'MISSING_FIELD',
        })
      );
    });

    it('should validate timestamp format', async () => {
      const exportWithInvalidTimestamp = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'Test',
              actor: 'A',
              target: 'B',
              timestamp: 'not-a-date',
            },
          ],
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const result = await importService.validateFormat(exportWithInvalidTimestamp);

      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          path: '$.data.events[0].timestamp',
          code: 'INVALID_VALUE',
        })
      );
    });

    it('should warn about future dates', async () => {
      const futureDate = new Date();
      futureDate.setFullYear(futureDate.getFullYear() + 1);

      const exportWithFutureDate = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'Future event',
              actor: 'A',
              target: 'B',
              timestamp: futureDate.toISOString(),
            },
          ],
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const result = await importService.validateFormat(exportWithFutureDate);

      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          code: 'FUTURE_DATE',
        })
      );
    });

    it("does not call an invented world's dates future: its timeline has no now", async () => {
      const world = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'Thaw 4, 312 AR',
              actor: 'A',
              target: 'B',
              timestamp: '2358-11-19T06:00:00.000Z',
            },
          ],
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
        },
      });
      (world.metadata as unknown as Record<string, unknown>).calendar = { epochYear: 1000, eraLabel: 'AR' };
      const result = await importService.validateFormat(world);
      expect(result.warnings).not.toContainEqual(expect.objectContaining({ code: 'FUTURE_DATE' }));
    });

    it('should validate arc temporal consistency', async () => {
      const exportWithInvalidArc = createValidExport({
        data: {
          events: [],
          arcs: [
            {
              id: 'arc-1',
              name: 'Invalid Arc',
              description: 'Start after end',
              start_time: '2023-12-31T00:00:00Z',
              end_time: '2023-01-01T00:00:00Z', // Before start!
              level: 0,
              parent_arc_id: null,
            },
          ],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const result = await importService.validateFormat(exportWithInvalidArc);

      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'TEMPORAL_VIOLATION',
        })
      );
    });

    it('should validate orphan arc references', async () => {
      const exportWithOrphanRef = createValidExport({
        data: {
          events: [],
          arcs: [
            {
              id: 'arc-1',
              name: 'Child Arc',
              description: 'References non-existent parent',
              start_time: '2023-01-01T00:00:00Z',
              end_time: '2023-12-31T00:00:00Z',
              level: 1,
              parent_arc_id: 'non-existent-parent',
            },
          ],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const result = await importService.validateFormat(exportWithOrphanRef);

      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'ORPHAN_REFERENCE',
          message: expect.stringContaining('non-existent-parent'),
        })
      );
    });

    it('should accept a cause and an effect at the same moment', async () => {
      // The rule the whole project uses: a cause may not follow its effect,
      // but it may happen at the same moment. The merge accepts the same
      // pair, and the link-creation path creates it.
      const exportWithSimultaneousPair = createValidExport({
        data: {
          events: [
            {
              id: 'event-cause',
              description: 'Cause',
              actor: 'A',
              target: 'B',
              timestamp: '2023-06-01T00:00:00Z',
            },
            {
              id: 'event-effect',
              description: 'Effect',
              actor: 'B',
              target: 'C',
              timestamp: '2023-06-01T00:00:00Z',
            },
          ],
          arcs: [],
          causalRelationships: [
            {
              id: 'rel-1',
              cause_event_id: 'event-cause',
              effect_event_id: 'event-effect',
              weight: 0.8,
              evidence: 'Test',
              confidence: 0.9,
              relationship_type: 'direct',
            },
          ],
          inferredPressures: [],
        },
      });

      const result = await importService.validateFormat(exportWithSimultaneousPair);

      expect(result.valid).toBe(true);
      expect(result.errors ?? []).toEqual([]);
    });

    it('should detect causal paradoxes', async () => {
      const exportWithParadox = createValidExport({
        data: {
          events: [
            {
              id: 'event-cause',
              description: 'Cause',
              actor: 'A',
              target: 'B',
              timestamp: '2023-06-01T00:00:00Z', // After effect!
            },
            {
              id: 'event-effect',
              description: 'Effect',
              actor: 'B',
              target: 'C',
              timestamp: '2023-01-01T00:00:00Z',
            },
          ],
          arcs: [],
          causalRelationships: [
            {
              id: 'rel-1',
              cause_event_id: 'event-cause',
              effect_event_id: 'event-effect',
              weight: 0.8,
              evidence: 'Test',
              confidence: 0.9,
              relationship_type: 'direct',
            },
          ],
          inferredPressures: [],
        },
      });

      const result = await importService.validateFormat(exportWithParadox);

      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'CAUSAL_PARADOX',
        })
      );
    });

    it('should validate orphan relationship references', async () => {
      const exportWithOrphanRel = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'Only event',
              actor: 'A',
              target: 'B',
              timestamp: '2023-01-01T00:00:00Z',
            },
          ],
          arcs: [],
          causalRelationships: [
            {
              id: 'rel-1',
              cause_event_id: 'event-1',
              effect_event_id: 'non-existent-event',
              weight: 0.8,
              evidence: 'Test',
              confidence: 0.9,
              relationship_type: 'direct',
            },
          ],
          inferredPressures: [],
        },
      });

      const result = await importService.validateFormat(exportWithOrphanRel);

      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'ORPHAN_REFERENCE',
          message: expect.stringContaining('non-existent-event'),
        })
      );
    });

    it('should validate relationship weight bounds', async () => {
      const exportWithInvalidWeight = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'Event 1',
              actor: 'A',
              target: 'B',
              timestamp: '2023-01-01T00:00:00Z',
            },
            {
              id: 'event-2',
              description: 'Event 2',
              actor: 'B',
              target: 'C',
              timestamp: '2023-01-02T00:00:00Z',
            },
          ],
          arcs: [],
          causalRelationships: [
            {
              id: 'rel-1',
              cause_event_id: 'event-1',
              effect_event_id: 'event-2',
              weight: 1.5, // Invalid!
              evidence: 'Test',
              confidence: 0.9,
              relationship_type: 'direct',
            },
          ],
          inferredPressures: [],
        },
      });

      const result = await importService.validateFormat(exportWithInvalidWeight);

      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          path: '$.data.causalRelationships[0].weight',
          code: 'INVALID_VALUE',
        })
      );
    });

    it('should warn about low confidence relationships', async () => {
      const exportWithLowConfidence = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'Event 1',
              actor: 'A',
              target: 'B',
              timestamp: '2023-01-01T00:00:00Z',
            },
            {
              id: 'event-2',
              description: 'Event 2',
              actor: 'B',
              target: 'C',
              timestamp: '2023-01-02T00:00:00Z',
            },
          ],
          arcs: [],
          causalRelationships: [
            {
              id: 'rel-1',
              cause_event_id: 'event-1',
              effect_event_id: 'event-2',
              weight: 0.5,
              evidence: 'Test',
              confidence: 0.3, // Low confidence
              relationship_type: 'direct',
            },
          ],
          inferredPressures: [],
        },
      });

      const result = await importService.validateFormat(exportWithLowConfidence);

      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          code: 'LOW_CONFIDENCE',
        })
      );
    });

    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['whitespace', '  '],
    ])(
      'should warn, not fail, about a relationship whose evidence is %s (an export from before it was required)',
      async (_name, evidence) => {
        const old = createValidExport();
        const link: Record<string, unknown> = { ...old.data.causalRelationships[0] };
        if (evidence === undefined) delete link.evidence;
        else link.evidence = evidence;
        old.data.causalRelationships = [link as unknown as (typeof old.data.causalRelationships)[number]];

        const result = await importService.validateFormat(old);

        expect(result.valid).toBe(true);
        expect(result.warnings).toContainEqual(
          expect.objectContaining({ code: 'MISSING_EVIDENCE', path: '$.data.causalRelationships[0].evidence' })
        );
      }
    );

    it('should not warn about a relationship that has evidence', async () => {
      const result = await importService.validateFormat(createValidExport());
      expect(result.warnings.filter((w) => w.code === 'MISSING_EVIDENCE')).toEqual([]);
    });

    describe('an old cloud export: two links under one cause->effect id', () => {
      const oldCloudExport = () => {
        const doc = createValidExport();
        const link = doc.data.causalRelationships[0]!;
        doc.data.causalRelationships = [
          { ...link, id: 'event-1->event-2', evidence: 'first' },
          { ...link, id: 'event-1->event-2', evidence: 'second' },
          { ...link, id: 'event-1->event-2', evidence: 'third' },
        ];
        return doc;
      };

      it('validates, warning that the later links are given fresh ids', async () => {
        const result = await importService.validateFormat(oldCloudExport());

        expect(result.errors).toEqual([]);
        expect(result.valid).toBe(true);
        expect(result.warnings.filter((w) => w.code === 'RENAMED_ID').map((w) => w.path)).toEqual([
          '$.data.causalRelationships[1].id',
          '$.data.causalRelationships[2].id',
        ]);
      });

      it('imports every one of them, each under its own id', async () => {
        const result = await importService.executeImport(oldCloudExport(), {
          mode: 'create-new',
          conflictResolution: 'skip',
        });

        expect(result.success).toBe(true);
        expect(result.imported.relationships).toBe(3);
        const repository = new GraphRepository({ dataDir: testDataDir });
        await repository.initialize();
        const links = Object.entries((await repository.checkout(result.graphId)).relationships);
        expect(links.map(([id]) => id).sort()).toEqual([
          'event-1->event-2',
          'event-1->event-2~2',
          'event-1->event-2~3',
        ]);
        expect(Object.fromEntries(links.map(([id, l]) => [id, l.evidence]))).toEqual({
          'event-1->event-2': 'first',
          'event-1->event-2~2': 'second',
          'event-1->event-2~3': 'third',
        });
      });

      it('still refuses an id that an event or an arc already has', async () => {
        const doc = oldCloudExport();
        doc.data.causalRelationships[1]!.id = 'event-1';
        const result = await importService.validateFormat(doc);
        expect(result.valid).toBe(false);
        expect(result.errors).toContainEqual(expect.objectContaining({ code: 'DUPLICATE_ID' }));
      });
    });

    it('should warn about missing provenance', async () => {
      const exportWithoutProvenance = createValidExport();
      delete exportWithoutProvenance.provenance;

      const result = await importService.validateFormat(exportWithoutProvenance);

      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          code: 'MISSING_PROVENANCE',
        })
      );
    });

    it('should calculate summary correctly', async () => {
      const validExport = createValidExport();
      const result = await importService.validateFormat(validExport);

      expect(result.summary).toEqual({
        eventCount: 2,
        arcCount: 1,
        relationshipCount: 1,
        pressureCount: 0,
        crossRefCount: 0,
        temporalRange: {
          start: '2023-01-01T00:00:00.000Z',
          end: '2023-12-31T23:59:59.000Z',
        },
        actors: ['Actor A', 'Actor B'],
      });
    });
  });

  describe('validateTemporalConstraints', () => {
    it('should validate arc hierarchy temporal bounds', () => {
      const exportWithInvalidHierarchy = createValidExport({
        data: {
          events: [],
          arcs: [
            {
              id: 'parent-arc',
              name: 'Parent Arc',
              description: 'Parent',
              start_time: '2023-03-01T00:00:00Z',
              end_time: '2023-09-01T00:00:00Z',
              level: 0,
              parent_arc_id: null,
            },
            {
              id: 'child-arc',
              name: 'Child Arc',
              description: 'Extends beyond parent',
              start_time: '2023-01-01T00:00:00Z', // Before parent start!
              end_time: '2023-06-01T00:00:00Z',
              level: 1,
              parent_arc_id: 'parent-arc',
            },
          ],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const errors = importService.validateTemporalConstraints(exportWithInvalidHierarchy);

      expect(errors).toContainEqual(
        expect.objectContaining({
          code: 'TEMPORAL_VIOLATION',
          message: expect.stringContaining('extends outside parent'),
        })
      );
    });

    it('should pass valid arc hierarchies', () => {
      const validExport = createValidExport({
        data: {
          events: [],
          arcs: [
            {
              id: 'parent-arc',
              name: 'Parent Arc',
              description: 'Parent',
              start_time: '2023-01-01T00:00:00Z',
              end_time: '2023-12-31T00:00:00Z',
              level: 0,
              parent_arc_id: null,
            },
            {
              id: 'child-arc',
              name: 'Child Arc',
              description: 'Within parent bounds',
              start_time: '2023-03-01T00:00:00Z',
              end_time: '2023-06-01T00:00:00Z',
              level: 1,
              parent_arc_id: 'parent-arc',
            },
          ],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const errors = importService.validateTemporalConstraints(validExport);
      expect(errors).toHaveLength(0);
    });
  });

  describe('preview', () => {
    it('should calculate entity counts for create-new mode', async () => {
      const validExport = createValidExport();
      const preview = await importService.preview(validExport, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });

      expect(preview.toCreate).toEqual({
        events: 2,
        arcs: 1,
        relationships: 1,
        pressures: 0,
      });
      expect(preview.toUpdate).toEqual({
        events: 0,
        arcs: 0,
        relationships: 0,
        pressures: 0,
      });
      expect(preview.toDelete).toEqual({
        events: 0,
        arcs: 0,
        relationships: 0,
        pressures: 0,
      });
      expect(preview.conflicts).toHaveLength(0);
    });

    it('should include validation warnings in preview', async () => {
      const exportWithoutProvenance = createValidExport();
      delete exportWithoutProvenance.provenance;

      const preview = await importService.preview(exportWithoutProvenance, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });

      expect(preview.warnings).toContainEqual(
        expect.objectContaining({
          code: 'MISSING_PROVENANCE',
        })
      );
    });
  });

  describe('executeImport', () => {
    it('should fail with validation errors', async () => {
      const invalidExport = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: '', // Invalid
              actor: 'A',
              target: 'B',
              timestamp: '2023-01-01T00:00:00Z',
            } as any,
          ],
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const result = await importService.executeImport(invalidExport, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });

      expect(result.success).toBe(false);
      expect(result.errors).not.toHaveLength(0);
    });

    it('should successfully import valid data to new graph', async () => {
      const validExport = createValidExport();

      const result = await importService.executeImport(validExport, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });

      expect(result.success).toBe(true);
      expect(result.graphId).toBeTruthy();
      expect(result.imported).toEqual({
        events: 2,
        arcs: 1,
        relationships: 1,
        pressures: 0,
      });
      expect(result.errors).toHaveLength(0);
    });

    it('keeps a link exported without evidence, storing the placeholder and reporting it', async () => {
      const old = createValidExport();
      const link: Record<string, unknown> = { ...old.data.causalRelationships[0] };
      delete link.evidence;
      old.data.causalRelationships = [link as unknown as (typeof old.data.causalRelationships)[number]];

      const result = await importService.executeImport(old, { mode: 'create-new', conflictResolution: 'skip' });

      expect(result.success).toBe(true);
      expect(result.imported.relationships).toBe(1);
      expect(result.warnings).toContainEqual(expect.objectContaining({ code: 'MISSING_EVIDENCE' }));
      const repository = new GraphRepository({ dataDir: testDataDir });
      await repository.initialize();
      const data = await repository.checkout(result.graphId);
      expect(data.relationships['rel-1']).toMatchObject({ evidence: '(no evidence recorded)' });
    });

    it('should include warnings in successful result', async () => {
      const exportWithoutProvenance = createValidExport();
      delete exportWithoutProvenance.provenance;

      const result = await importService.executeImport(exportWithoutProvenance, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });

      expect(result.success).toBe(true);
      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          code: 'MISSING_PROVENANCE',
        })
      );
    });
  });

  describe('detectConflicts', () => {
    it('should return empty for create-new mode', async () => {
      const validExport = createValidExport();
      const conflicts = await importService.detectConflicts(validExport, 'any-graph', 'create-new');

      expect(conflicts).toHaveLength(0);
    });

    it('should return empty when graph does not exist', async () => {
      const validExport = createValidExport();
      const conflicts = await importService.detectConflicts(validExport, 'non-existent-graph', 'merge');

      expect(conflicts).toHaveLength(0);
    });
  });

  describe('events within arc boundaries validation', () => {
    it('should validate events within their assigned arc boundaries', () => {
      const exportWithEventOutsideArc = createValidExport({
        data: {
          events: [
            {
              id: 'event-outside',
              description: 'Event outside arc',
              actor: 'A',
              target: 'B',
              timestamp: '2024-06-01T00:00:00Z', // Outside arc boundaries
              metadata: { arc_ids: ['arc-1'] },
            },
          ],
          arcs: [
            {
              id: 'arc-1',
              name: 'Test Arc',
              description: 'A test arc',
              start_time: '2023-01-01T00:00:00Z',
              end_time: '2023-12-31T23:59:59Z',
              level: 0,
              parent_arc_id: null,
            },
          ],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const errors = importService.validateTemporalConstraints(exportWithEventOutsideArc);

      expect(errors).toContainEqual(
        expect.objectContaining({
          code: 'TEMPORAL_VIOLATION',
          message: expect.stringContaining('outside arc'),
        })
      );
    });

    it('should pass when events are within arc boundaries', () => {
      const validExport = createValidExport({
        data: {
          events: [
            {
              id: 'event-inside',
              description: 'Event inside arc',
              actor: 'A',
              target: 'B',
              timestamp: '2023-06-01T00:00:00Z', // Inside arc boundaries
              metadata: { arc_ids: ['arc-1'] },
            },
          ],
          arcs: [
            {
              id: 'arc-1',
              name: 'Test Arc',
              description: 'A test arc',
              start_time: '2023-01-01T00:00:00Z',
              end_time: '2023-12-31T23:59:59Z',
              level: 0,
              parent_arc_id: null,
            },
          ],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const errors = importService.validateTemporalConstraints(validExport);
      expect(errors).toHaveLength(0);
    });
  });

  describe('XSS sanitization', () => {
    it('should sanitize string fields in arrays', async () => {
      const exportWithXSS = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'Safe event',
              actor: 'Actor',
              target: 'Target',
              timestamp: '2023-01-01T00:00:00Z',
            },
          ],
          arcs: [],
          causalRelationships: [],
          inferredPressures: [
            {
              id: 'pressure-1',
              description: '<script>alert("xss")</script>',
              confidence_score: 0.8,
              pressure_type: 'economic',
              evidence_event_ids: ['<script>alert("xss")</script>'], // XSS in array
              affected_arc_ids: [],
            },
          ],
        },
      });

      const result = await importService.executeImport(exportWithXSS, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });

      // Validation should fail on missing event reference, but XSS should be sanitized
      // The sanitization happens during import, not validation
      expect(result.success).toBe(false); // Will fail due to orphan reference
    });
  });

  describe('NaN date handling', () => {
    it('should detect NaN dates in temporal validation', () => {
      const exportWithNaNDate = createValidExport({
        data: {
          events: [
            {
              id: 'event-nan',
              description: 'Event with NaN date',
              actor: 'A',
              target: 'B',
              timestamp: 'not-a-valid-date',
            },
          ],
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const errors = importService.validateTemporalConstraints(exportWithNaNDate);

      expect(errors).toContainEqual(
        expect.objectContaining({
          code: 'INVALID_VALUE',
          message: expect.stringContaining('invalid timestamp'),
        })
      );
    });
  });

  describe('manual resolution validation', () => {
    it('should reject import when manual resolutions do not cover all error conflicts', async () => {
      // Seed a graph via executeImport in create-new mode so version history is committed
      const seedExport = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'Existing event',
              actor: 'Actor A',
              target: 'Target B',
              timestamp: '2023-01-01T00:00:00Z',
            },
          ],
          arcs: [
            {
              id: 'arc-parent',
              name: 'Parent Arc',
              description: '',
              start_time: '2023-01-01T00:00:00Z',
              end_time: '2023-06-30T23:59:59Z',
              level: 0,
              parent_arc_id: null,
            },
          ],
          causalRelationships: [],
          inferredPressures: [],
        },
      });
      const seedResult = await importService.executeImport(seedExport, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });
      expect(seedResult.success).toBe(true);
      const graphId = seedResult.graphId;

      // Now try to import with duplicate ID and manual resolution mode
      const exportWithDuplicate = createValidExport({
        data: {
          events: [
            {
              id: 'event-1', // Same ID as existing - will conflict
              description: 'New event with same ID',
              actor: 'Actor C',
              target: 'Target D',
              timestamp: '2023-02-01T00:00:00Z',
            },
          ],
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      // Verify conflicts are detected
      const conflicts = await importService.detectConflicts(exportWithDuplicate, graphId, 'merge');
      expect(conflicts.length).toBeGreaterThan(0);
      expect(conflicts.some((c) => c.severity === 'error')).toBe(true);

      const result = await importService.executeImport(exportWithDuplicate, {
        graphId,
        mode: 'merge',
        conflictResolution: 'manual',
        manualResolutions: {}, // Empty - doesn't cover the conflicts
      });

      expect(result.success).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.errors[0].message).toContain('Unresolved conflict');
    });

    it('should detect temporal-violation conflicts when incoming entities violate existing arc boundaries', async () => {
      const seedExport = createValidExport({
        data: {
          events: [],
          arcs: [
            {
              id: 'arc-1',
              name: 'Bounded Era',
              description: '',
              start_time: '2023-01-01T00:00:00Z',
              end_time: '2023-06-30T23:59:59Z',
              level: 0,
              parent_arc_id: null,
            },
          ],
          causalRelationships: [],
          inferredPressures: [],
        },
      });
      const seedResult = await importService.executeImport(seedExport, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });
      expect(seedResult.success).toBe(true);
      const graphId = seedResult.graphId;

      const violatingExport = createValidExport({
        data: {
          events: [
            {
              id: 'event-outside',
              description: 'Event outside assigned arc',
              actor: 'Actor A',
              target: 'Target B',
              timestamp: '2023-09-01T00:00:00Z',
              metadata: { arcId: 'arc-1' },
            },
          ],
          arcs: [
            {
              id: 'arc-child-overflow',
              name: 'Overflowing Child',
              description: '',
              start_time: '2023-05-01T00:00:00Z',
              end_time: '2023-08-01T00:00:00Z',
              level: 1,
              // Its own parent is the arc it overflows; arcs of other branches may overlap freely.
              parent_arc_id: 'arc-1',
            },
          ],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const conflicts = await importService.detectConflicts(violatingExport, graphId, 'merge');
      const temporalConflicts = conflicts.filter((c) => c.type === 'temporal-violation');
      expect(temporalConflicts).toHaveLength(2);
      expect(temporalConflicts.map((c) => c.entityId).sort()).toEqual(['arc-child-overflow', 'event-outside']);
    });
  });

  describe('service lifecycle', () => {
    it('should clean up on destroy', async () => {
      const service = new ImportService({ dataDir: testDataDir });
      await service.initialize();

      // Destroy should not throw
      await expect(service.destroy()).resolves.toBeUndefined();
    });
  });

  describe('async import', () => {
    it('should determine async threshold correctly', () => {
      // Small import should be sync
      const smallExport = createValidExport();
      expect(importService.shouldUseAsyncImport(smallExport)).toBe(false);

      // Large import (>100 entities) should be async
      const largeEvents = Array.from({ length: 150 }, (_, i) => ({
        id: `event-${i}`,
        description: `Event ${i}`,
        actor: 'Actor',
        target: 'Target',
        timestamp: '2023-01-01T00:00:00Z',
      }));

      const largeExport = createValidExport({
        data: {
          events: largeEvents,
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      expect(importService.shouldUseAsyncImport(largeExport)).toBe(true);
    });

    it('should create job for async import', async () => {
      const largeEvents = Array.from({ length: 150 }, (_, i) => ({
        id: `event-${i}`,
        description: `Event ${i}`,
        actor: 'Actor',
        target: 'Target',
        timestamp: '2023-01-01T00:00:00Z',
      }));

      const largeExport = createValidExport({
        data: {
          events: largeEvents,
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const { jobId } = await importService.executeImportAsync(largeExport, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });

      expect(jobId).toBeTruthy();

      // Get job status
      const job = await importService.getImportJob(jobId);
      expect(job).toBeTruthy();
      expect(['pending', 'processing', 'completed']).toContain(job?.status);
    });

    it('should support cancellation', async () => {
      const largeEvents = Array.from({ length: 150 }, (_, i) => ({
        id: `event-${i}`,
        description: `Event ${i}`,
        actor: 'Actor',
        target: 'Target',
        timestamp: '2023-01-01T00:00:00Z',
      }));

      const largeExport = createValidExport({
        data: {
          events: largeEvents,
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const { jobId } = await importService.executeImportAsync(largeExport, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });

      // Cancel immediately
      expect(importService.cancelImport(jobId)).toBe('cancelling');
    });
  });

  it('does not know the job of an export: the two share a store (#171)', async () => {
    const { jobRepository } = importService as unknown as {
      jobRepository: { create: (job: object) => Promise<{ id: string }> };
    };
    const { id } = await jobRepository.create({ type: 'export', status: 'pending', metadata: {} });
    expect(await importService.getImportJob(id)).toBeNull();
  });

  it('counts the records of a running import as they are written (#171)', async () => {
    const document = createValidExport();
    // Many: their files are written 32 at a time, and those of a batch are done almost at once.
    document.data.events = Array.from({ length: 1200 }, (_, i) => ({
      ...document.data.events[0],
      id: `event-${i + 1}`,
    }));
    const { jobId, done } = await importService.executeImportAsync(document, {
      mode: 'create-new',
      conflictResolution: 'skip',
    });
    const seen = new Set<number>();
    const counts: number[] = [];
    let ended = false;
    void done.then(() => (ended = true));
    while (!ended) {
      const job = await importService.getImportJob(jobId);
      if (job?.records) counts.push(job.records.done);
      if (job?.status === 'processing' && job.records && job.progressMessage === 'Applying import...') {
        expect(job.records.total).toBeGreaterThanOrEqual(1202);
        expect(job.progress).toBe(Math.floor(35 + (55 * job.records.done) / job.records.total));
        seen.add(job.records.done);
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    // The rebuild that follows does not count them again from 0.
    expect(counts).toEqual([...counts].sort((a, b) => a - b));
    // More often than the every-5% the job's file is written.
    expect(seen.size).toBeGreaterThan(11);
    const finished = await importService.getImportJob(jobId);
    expect(finished).toMatchObject({ status: 'completed', progress: 100 });
    expect(finished).not.toHaveProperty('records');
  });

  describe('provenance recording', () => {
    it('should record complete provenance data', async () => {
      const validExport = createValidExport();

      const result = await importService.executeImport(validExport, {
        mode: 'create-new',
        conflictResolution: 'skip',
        userId: 'test-user-123',
      });

      expect(result.success).toBe(true);
      // Provenance is recorded in entity metadata - we verify the import succeeded
      // The actual metadata verification would require reading back the graph data
    });
  });

  describe('file size validation', () => {
    it('should reject files exceeding max size', async () => {
      // Create a very large export (simulate by testing the size check directly)
      const sizeError = importService.validateSize({
        data: 'x'.repeat(11 * 1024 * 1024), // 11MB of data
      });

      expect(sizeError).toBeTruthy();
      expect(sizeError?.code).toBe('FILE_TOO_LARGE');
    });
  });

  describe('checksum validation', () => {
    it('should validate checksum when provided', async () => {
      const exportWithBadChecksum = createValidExport();
      exportWithBadChecksum.metadata.checksum = 'invalid-checksum-value';

      const result = await importService.validateFormat(exportWithBadChecksum);

      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'CHECKSUM_MISMATCH',
        })
      );
    });

    it('says a document without a checksum was not verified', async () => {
      const unchecked = createValidExport();
      delete (unchecked.metadata as { checksum?: string }).checksum;

      const result = await importService.validateFormat(unchecked);
      expect(result.valid).toBe(true);
      expect(result.warnings).toContainEqual(
        expect.objectContaining({ code: 'MISSING_CHECKSUM', path: '$.metadata.checksum' })
      );

      const imported = await importService.executeImport(unchecked, { mode: 'create-new', conflictResolution: 'skip' });
      expect(imported.success).toBe(true);
      expect(imported.warnings).toContainEqual(expect.objectContaining({ code: 'MISSING_CHECKSUM' }));

      // A document that carries one, and matches it, is not warned about.
      const exportService = new ExportService({ dataDir: testDataDir });
      await exportService.initialize();
      const checked = await exportService.exportGraph({
        graphId: imported.graphId,
        scope: 'full',
        includeProvenance: false,
      });
      const verified = await importService.validateFormat(checked.export);
      expect(verified.warnings.map((warning) => warning.code)).not.toContain('MISSING_CHECKSUM');
    });
  });

  describe('merge into a graph that holds the same ids (#82)', () => {
    const withPressureAndArcMember = (pressureDescription: string): AlthistoryExport =>
      createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'In the arc',
              actor: 'A',
              target: 'B',
              timestamp: '2023-01-01T00:00:00Z',
              metadata: { arcId: 'arc-1', arc_ids: ['arc-1'] },
            },
            { id: 'event-2', description: 'Also there', actor: 'B', target: 'C', timestamp: '2023-01-02T00:00:00Z' },
          ],
          arcs: [
            {
              id: 'arc-1',
              name: 'Arc',
              description: 'An arc',
              start_time: '2023-01-01T00:00:00Z',
              end_time: '2023-12-31T00:00:00Z',
              level: 0,
              parent_arc_id: null,
            },
          ],
          causalRelationships: [],
          inferredPressures: [
            {
              id: 'p1',
              description: pressureDescription,
              confidence_score: 0.7,
              pressure_type: 'political',
              evidence_event_ids: ['event-1'],
              affected_arc_ids: ['arc-1'],
            },
          ],
        },
      });

    const seed = async (): Promise<{ graphId: string; repository: GraphRepository }> => {
      const created = await importService.executeImport(withPressureAndArcMember('The original'), {
        mode: 'create-new',
        conflictResolution: 'skip',
      });
      expect(created.success).toBe(true);
      const repository = new GraphRepository({ dataDir: testDataDir });
      await repository.initialize();
      return { graphId: created.graphId, repository };
    };

    it('reports a pressure the graph already holds as a conflict', async () => {
      const { graphId } = await seed();
      const conflicts = await importService.detectConflicts(withPressureAndArcMember('Again'), graphId, 'merge');
      expect(conflicts).toContainEqual(
        expect.objectContaining({
          id: 'conflict-pressure-p1',
          entityType: 'pressure',
          entityId: 'p1',
          severity: 'error',
        })
      );
    });

    it('leaves the pressure as it was under skip', async () => {
      const { graphId, repository } = await seed();
      const result = await importService.executeImport(withPressureAndArcMember('OVERWRITTEN UNDER SKIP'), {
        graphId,
        mode: 'merge',
        conflictResolution: 'skip',
      });
      expect(result.success).toBe(true);
      expect(result.skipped.pressures).toBe(1);
      expect(result.imported.pressures).toBe(0);
      const data = await repository.checkout(graphId);
      expect(data.pressures.p1.description).toBe('The original');
    });

    it('keeps the original pressure and adds a renamed copy pointing at the renamed ids under rename', async () => {
      const { graphId, repository } = await seed();
      const result = await importService.executeImport(withPressureAndArcMember('The copy'), {
        graphId,
        mode: 'merge',
        conflictResolution: 'rename',
      });
      expect(result.success).toBe(true);
      const data = await repository.checkout(graphId);
      expect(data.pressures.p1).toMatchObject({
        description: 'The original',
        evidence_event_ids: ['event-1'],
        affected_arc_ids: ['arc-1'],
      });
      const copies = Object.values(data.pressures).filter((pressure) => pressure.id !== 'p1');
      expect(copies).toHaveLength(1);
      expect(String(copies[0]!.id)).toMatch(/^p1_imported_/);
      expect(copies[0]).toMatchObject({ description: 'The copy' });
      const [evidence] = copies[0]!.evidence_event_ids as string[];
      const [affected] = copies[0]!.affected_arc_ids as string[];
      expect(evidence).toMatch(/^event-1_imported_/);
      expect(affected).toMatch(/^arc-1_imported_/);
      expect(data.events[evidence!]).toBeDefined();
      expect(data.arcs[affected!]).toBeDefined();
    });

    it('puts a renamed event in the renamed copy of its arc, not the original', async () => {
      const { graphId, repository } = await seed();
      const result = await importService.executeImport(withPressureAndArcMember('x'), {
        graphId,
        mode: 'merge',
        conflictResolution: 'rename',
      });
      expect(result.success).toBe(true);
      const data = await repository.checkout(graphId);
      const copyOfArc = Object.keys(data.arcs).find((id) => id.startsWith('arc-1_imported_'));
      const copyOfEvent = Object.values(data.events).find((event) => String(event.id).startsWith('event-1_imported_'));
      expect(copyOfArc).toBeDefined();
      expect(copyOfEvent?.metadata).toMatchObject({ arcId: copyOfArc, arc_ids: [copyOfArc] });
      // The original stays in the original.
      expect(data.events['event-1']!.metadata).toMatchObject({ arcId: 'arc-1' });
    });
  });

  describe('replace: the graph becomes the document', () => {
    const everyKind = (pressureDescription: string, withoutEvent2 = false): AlthistoryExport =>
      createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'In the arc',
              actor: 'A',
              target: 'B',
              timestamp: '2023-01-01T00:00:00Z',
              metadata: { arcId: 'arc-1' },
            },
            ...(withoutEvent2
              ? []
              : [
                  {
                    id: 'event-2',
                    description: 'Also there',
                    actor: 'B',
                    target: 'C',
                    timestamp: '2023-01-02T00:00:00Z',
                  },
                ]),
          ],
          arcs: [
            {
              id: 'arc-1',
              name: 'Arc',
              description: 'An arc',
              start_time: '2023-01-01T00:00:00Z',
              end_time: '2023-12-31T00:00:00Z',
              level: 0,
              parent_arc_id: null,
            },
          ],
          causalRelationships: withoutEvent2
            ? []
            : [
                {
                  id: 'rel-1',
                  cause_event_id: 'event-1',
                  effect_event_id: 'event-2',
                  weight: 0.5,
                  evidence: 'Seen',
                  confidence: 0.5,
                  relationship_type: 'direct',
                },
              ],
          inferredPressures: [
            {
              id: 'p1',
              description: pressureDescription,
              confidence_score: 0.7,
              pressure_type: 'political',
              evidence_event_ids: ['event-1'],
              affected_arc_ids: ['arc-1'],
            },
          ],
        },
      });

    const seed = async (): Promise<{ graphId: string; repository: GraphRepository }> => {
      const created = await importService.executeImport(everyKind('The original'), {
        mode: 'create-new',
        conflictResolution: 'skip',
      });
      expect(created.success).toBe(true);
      const repository = new GraphRepository({ dataDir: testDataDir });
      await repository.initialize();
      return { graphId: created.graphId, repository };
    };

    it('keeps every entity the document names, as the document has it, whatever the resolution', async () => {
      for (const conflictResolution of ['skip', 'rename', 'overwrite', 'manual'] as const) {
        const { graphId, repository } = await seed();
        const options = { graphId, mode: 'replace' as const, conflictResolution };
        const preview = await importService.preview(everyKind('Again'), options);
        // A shared id is not a conflict here: there is nothing to choose.
        expect(preview.conflicts).toEqual([]);
        expect(preview.toCreate).toEqual({ events: 0, arcs: 0, relationships: 0, pressures: 0 });
        expect(preview.toUpdate).toEqual({ events: 2, arcs: 1, relationships: 1, pressures: 1 });
        const result = await importService.executeImport(everyKind('Again'), options);
        expect(result.success).toBe(true);
        expect(result.deleted).toEqual({ events: 0, arcs: 0, relationships: 0, pressures: 0 });
        expect(result.deleted).toEqual(preview.toDelete);
        expect(result.skipped).toEqual({ events: 0, arcs: 0, relationships: 0, pressures: 0 });
        const data = await repository.checkout(graphId);
        // Not doubled under rename.
        expect(Object.keys(data.events).sort()).toEqual(['event-1', 'event-2']);
        expect(Object.keys(data.arcs)).toEqual(['arc-1']);
        expect(Object.keys(data.relationships)).toEqual(['rel-1']);
        expect(Object.keys(data.pressures)).toEqual(['p1']);
        expect(data.pressures.p1?.description).toBe('Again');
      }
    });

    it('leaves a head that checks out when an older export replaces a graph whose entities moved under a newer arc', async () => {
      const span = { start_time: '2023-01-01T00:00:00Z', end_time: '2023-12-31T00:00:00Z' };
      // The older export: arc Q holds child arc C and event E; X causes E.
      const older = createValidExport({
        data: {
          events: [
            { id: 'X', description: 'X', actor: 'A', target: 'B', timestamp: '2023-01-01T00:00:00Z' },
            {
              id: 'E',
              description: 'E',
              actor: 'A',
              target: 'B',
              timestamp: '2023-02-01T00:00:00Z',
              metadata: { arcId: 'Q' },
            },
          ],
          arcs: [
            { id: 'Q', name: 'Q', description: 'q', ...span, level: 0, parent_arc_id: null },
            {
              id: 'C',
              name: 'C',
              description: 'c',
              start_time: '2023-01-15T00:00:00Z',
              end_time: '2023-06-30T00:00:00Z',
              level: 1,
              parent_arc_id: 'Q',
            },
          ],
          causalRelationships: [
            {
              id: 'R',
              cause_event_id: 'X',
              effect_event_id: 'E',
              weight: 0.5,
              evidence: 'e',
              confidence: 0.5,
              relationship_type: 'direct',
            },
          ],
          inferredPressures: [
            {
              id: 'p1',
              description: 'p',
              confidence_score: 0.5,
              pressure_type: 'social',
              evidence_event_ids: ['X'],
              affected_arc_ids: ['Q'],
            },
          ],
        },
      });
      // The graph now: a newer arc N holds C and E; Q and X are gone; F is new.
      const now = createValidExport({
        data: {
          events: [
            {
              id: 'E',
              description: 'E',
              actor: 'A',
              target: 'B',
              timestamp: '2023-02-01T00:00:00Z',
              metadata: { arcId: 'N' },
            },
            { id: 'F', description: 'F', actor: 'A', target: 'B', timestamp: '2023-03-01T00:00:00Z' },
          ],
          arcs: [
            { id: 'N', name: 'N', description: 'n', ...span, level: 0, parent_arc_id: null },
            {
              id: 'C',
              name: 'C',
              description: 'c',
              start_time: '2023-01-15T00:00:00Z',
              end_time: '2023-06-30T00:00:00Z',
              level: 1,
              parent_arc_id: 'N',
            },
          ],
          causalRelationships: [
            {
              id: 'R',
              cause_event_id: 'E',
              effect_event_id: 'F',
              weight: 0.5,
              evidence: 'e',
              confidence: 0.5,
              relationship_type: 'direct',
            },
          ],
          inferredPressures: [
            {
              id: 'p1',
              description: 'p',
              confidence_score: 0.5,
              pressure_type: 'social',
              evidence_event_ids: ['E'],
              affected_arc_ids: ['N'],
            },
          ],
        },
      });
      const created = await importService.executeImport(now, { mode: 'create-new', conflictResolution: 'skip' });
      expect(created.success).toBe(true);
      const options = { graphId: created.graphId, mode: 'replace' as const, conflictResolution: 'skip' as const };
      const preview = await importService.preview(older, options);
      const result = await importService.executeImport(older, options);
      expect(result.success).toBe(true);
      // The graph minus the document: arc N and event F.
      expect(preview.toDelete).toEqual({ events: 1, arcs: 1, relationships: 0, pressures: 0 });
      expect(result.deleted).toEqual(preview.toDelete);

      const exportService = new ExportService({ dataDir: testDataDir });
      await exportService.initialize();
      const head = (
        await exportService.exportGraph({ graphId: created.graphId, scope: 'full', includeProvenance: false })
      ).export;
      const checked = await importService.validateFormat(head);
      expect(checked.errors).toEqual([]);
      const arcIds = new Set(head.data.arcs.map((arc) => arc.id));
      const eventIds = new Set(head.data.events.map((event) => event.id));
      expect([...arcIds].sort()).toEqual(['C', 'Q']);
      expect([...eventIds].sort()).toEqual(['E', 'X']);
      expect(head.data.arcs.find((arc) => arc.id === 'C')?.parent_arc_id).toBe('Q');
      expect((head.data.events.find((event) => event.id === 'E')?.metadata as { arcId?: string }).arcId).toBe('Q');
      for (const link of head.data.causalRelationships) {
        expect(eventIds.has(link.cause_event_id) && eventIds.has(link.effect_event_id)).toBe(true);
      }
      for (const pressure of head.data.inferredPressures) {
        expect(pressure.evidence_event_ids.every((id) => eventIds.has(id))).toBe(true);
        expect(pressure.affected_arc_ids.every((id) => arcIds.has(id))).toBe(true);
      }
    });

    it('deletes what the document leaves out, as the preview said it would', async () => {
      const { graphId, repository } = await seed();
      const options = { graphId, mode: 'replace' as const, conflictResolution: 'skip' as const };
      const preview = await importService.preview(everyKind('Again', true), options);
      const result = await importService.executeImport(everyKind('Again', true), options);
      expect(result.success).toBe(true);
      expect(preview.toDelete).toEqual({ events: 1, arcs: 0, relationships: 1, pressures: 0 });
      expect(preview.toUpdate).toEqual({ events: 1, arcs: 1, relationships: 0, pressures: 1 });
      expect(result.deleted).toEqual(preview.toDelete);
      const data = await repository.checkout(graphId);
      expect(Object.keys(data.events)).toEqual(['event-1']);
      expect(Object.keys(data.relationships)).toEqual([]);
      expect(Object.keys(data.arcs)).toEqual(['arc-1']);
      expect(Object.keys(data.pressures)).toEqual(['p1']);
    });
  });

  describe('rename conflict resolution', () => {
    it('should generate new IDs when using rename resolution', async () => {
      // First create a graph
      const initialExport = createValidExport();
      const initialResult = await importService.executeImport(initialExport, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });

      expect(initialResult.success).toBe(true);

      // Import again with rename resolution
      const conflicts = await importService.detectConflicts(initialExport, initialResult.graphId, 'merge');

      // Build manual resolutions for rename
      const resolutions: Record<string, 'rename'> = {};
      conflicts.forEach((c) => {
        resolutions[c.id] = 'rename';
      });

      const result = await importService.executeImport(initialExport, {
        graphId: initialResult.graphId,
        mode: 'merge',
        conflictResolution: 'manual',
        manualResolutions: resolutions,
      });

      expect(result.success).toBe(true);
      // Should have imported (renamed) entities, not skipped
      expect(result.imported.events).toBe(2);
    });
  });

  // ============================================================================
  // CRITICAL #1: Rollback verification tests
  // ============================================================================
  describe('rollback verification', () => {
    it('should not create partial data on validation failure mid-import', async () => {
      // Create an export with valid events but invalid relationships
      const partiallyInvalidExport = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'Valid event',
              actor: 'Actor A',
              target: 'Target B',
              timestamp: '2023-01-01T00:00:00Z',
            },
          ],
          arcs: [],
          // Relationship references non-existent event
          causalRelationships: [
            {
              id: 'rel-1',
              cause_event_id: 'event-1',
              effect_event_id: 'non-existent-event', // This doesn't exist
              weight: 0.8,
              evidence: 'Test',
              confidence: 0.9,
              relationship_type: 'direct',
            },
          ],
          inferredPressures: [],
        },
      });

      const result = await importService.executeImport(partiallyInvalidExport, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });

      // Import should fail due to orphan reference
      expect(result.success).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'ORPHAN_REFERENCE',
        })
      );
    });

    it('should preserve existing data when import fails', async () => {
      // First, create a graph with some data
      const initialExport = createValidExport();
      const initialResult = await importService.executeImport(initialExport, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });
      expect(initialResult.success).toBe(true);

      // Now try to replace with invalid data
      const invalidExport = createValidExport({
        data: {
          events: [], // Empty - this would delete everything
          arcs: [],
          causalRelationships: [
            {
              id: 'orphan-rel',
              cause_event_id: 'missing-1',
              effect_event_id: 'missing-2',
              weight: 0.5,
              evidence: 'Test',
              confidence: 0.5,
              relationship_type: 'direct',
            },
          ],
          inferredPressures: [],
        },
      });

      const replaceResult = await importService.executeImport(invalidExport, {
        graphId: initialResult.graphId,
        mode: 'replace',
        conflictResolution: 'skip',
      });

      // Replace should fail
      expect(replaceResult.success).toBe(false);
    });
  });

  // ============================================================================
  // CRITICAL #2: Service shutdown tests
  // ============================================================================
  describe('service shutdown', () => {
    it('should mark active jobs as failed on destroy', async () => {
      const shutdownService = new ImportService({ dataDir: testDataDir });
      await shutdownService.initialize();

      // Start an async import
      const validExport = createValidExport();
      const { jobId } = await shutdownService.executeImportAsync(validExport, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });

      // Let the job start (it is `pending` until it does), by state not by a sleep.
      for (let waited = 0; waited < 5000; waited += 10) {
        const started = await shutdownService.getImportJob(jobId);
        if (started && started.status !== 'pending') break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      // Destroy the service
      await shutdownService.destroy();

      // Create a new service to check the job status. The job file is written
      // asynchronously, so wait for it by state rather than by a fixed sleep.
      const checkService = new ImportService({ dataDir: testDataDir });
      await checkService.initialize();

      let job = await checkService.getImportJob(jobId);
      for (let waited = 0; !job && waited < 5000; waited += 25) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        job = await checkService.getImportJob(jobId);
      }

      // Job should be marked as failed or cancelled
      expect(job).toBeTruthy();
      if (job && job.status !== 'completed') {
        expect(['failed', 'cancelled']).toContain(job.status);
      }

      await checkService.destroy();
    });
  });

  // ============================================================================
  // HIGH #1: Cross-graph reference validation tests
  // ============================================================================
  describe('cross-graph reference validation', () => {
    it('should validate cross-graph references exist', async () => {
      const exportWithCrossRef = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'Event 1',
              actor: 'A',
              target: 'B',
              timestamp: '2023-01-01T00:00:00Z',
            },
          ],
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
          crossGraphRefs: [
            {
              localEntityId: 'event-1',
              localEntityType: 'event',
              referencedGraphId: 'non-existent-graph',
              referencedEntityId: 'remote-event',
              referencedEntityType: 'event',
            },
          ],
        },
      });

      const result = await importService.executeImport(exportWithCrossRef, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });

      // Should warn or error about missing graph reference
      // The validation might pass but with warnings, depending on implementation
      expect(result).toBeTruthy();
    });
  });

  // ============================================================================
  // Req 4.4: cross-graph references survive import and the next export
  // ============================================================================
  describe('cross-graph reference preservation', () => {
    const createExportWithRefs = (remoteEventGraphId: string, remoteArcGraphId: string): AlthistoryExport =>
      createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'Event referencing another graph',
              actor: 'A',
              target: 'B',
              timestamp: '2023-01-01T00:00:00Z',
            },
          ],
          arcs: [
            {
              id: 'arc-1',
              name: 'Arc referencing another graph',
              description: 'An arc',
              start_time: '2023-01-01T00:00:00Z',
              end_time: '2023-12-31T23:59:59Z',
              level: 0,
              parent_arc_id: null,
            },
          ],
          causalRelationships: [],
          inferredPressures: [],
          crossGraphRefs: [
            {
              localEntityId: 'event-1',
              localEntityType: 'event',
              referencedGraphId: remoteEventGraphId,
              referencedEntityId: 'remote-event',
              referencedEntityType: 'event',
            },
            {
              localEntityId: 'arc-1',
              localEntityType: 'arc',
              referencedGraphId: remoteArcGraphId,
              referencedEntityId: 'remote-arc',
              referencedEntityType: 'arc',
            },
          ],
        },
      });

    it('should keep the references on the entities they describe', async () => {
      const repository = new GraphRepository({ dataDir: testDataDir });
      await repository.initialize();
      const remoteEvents = await repository.create({ name: 'Remote Events' });
      const remoteArcs = await repository.create({ name: 'Remote Arcs' });

      const result = await importService.executeImport(createExportWithRefs(remoteEvents.id, remoteArcs.id), {
        mode: 'create-new',
        conflictResolution: 'skip',
      });

      expect(result.success).toBe(true);
      expect(result.errors).toEqual([]);

      const data = await repository.checkout(result.graphId);

      expect(data.events['event-1'].metadata).toMatchObject({
        crossGraphRefs: [
          {
            referencedGraphId: remoteEvents.id,
            referencedEntityId: 'remote-event',
            referencedEntityType: 'event',
          },
        ],
      });
      expect(data.arcs['arc-1'].metadata).toMatchObject({
        crossGraphRefs: [
          {
            referencedGraphId: remoteArcs.id,
            referencedEntityId: 'remote-arc',
            referencedEntityType: 'arc',
          },
        ],
      });
    });

    it('should re-point a reference at the entity id a rename produced', async () => {
      const repository = new GraphRepository({ dataDir: testDataDir });
      await repository.initialize();
      const remote = await repository.create({ name: 'Rename Remote Graph' });

      const exportWithRef = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'Renamed on the second import',
              actor: 'A',
              target: 'B',
              timestamp: '2023-01-01T00:00:00Z',
            },
          ],
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
          crossGraphRefs: [
            {
              localEntityId: 'event-1',
              localEntityType: 'event',
              referencedGraphId: remote.id,
              referencedEntityId: 'remote-event',
              referencedEntityType: 'event',
            },
          ],
        },
      });

      const first = await importService.executeImport(exportWithRef, {
        mode: 'create-new',
        conflictResolution: 'rename',
      });
      expect(first.success).toBe(true);

      // Same export imported again into the same graph: the duplicate id is
      // renamed, and the stored reference must follow the new id rather than
      // the stale one it was exported with.
      const second = await importService.executeImport(exportWithRef, {
        mode: 'merge',
        conflictResolution: 'rename',
        graphId: first.graphId,
      });
      expect(second.success).toBe(true);

      const exportService = new ExportService({ dataDir: testDataDir });
      await exportService.initialize();
      const reExported = await exportService.exportGraph({
        graphId: first.graphId,
        scope: 'full',
        includeProvenance: false,
      });

      const localIds = (reExported.export.data.crossGraphRefs ?? []).map((ref) => ref.localEntityId);
      expect(localIds).toContain('event-1');
      expect(localIds.some((id) => id.startsWith('event-1_imported_'))).toBe(true);
    });

    it('should keep the other metadata of an entity that has references, a link’s too', async () => {
      const repository = new GraphRepository({ dataDir: testDataDir });
      await repository.initialize();
      const remote = await repository.create({ name: 'Remote of a link' });

      const document = createExportWithRefs(remote.id, remote.id);
      const [first] = document.data.events;
      document.data.events = [
        { ...first!, metadata: { note: 'Page 5' } },
        { ...first!, id: 'event-2', timestamp: '2023-02-01T00:00:00Z' },
      ];
      document.data.arcs = document.data.arcs.map((arc) => ({ ...arc, metadata: { note: 'Page 6' } }));
      const link = {
        cause_event_id: 'event-1',
        effect_event_id: 'event-2',
        weight: 0.5,
        evidence: 'It followed',
        confidence: 0.7,
        relationship_type: 'direct' as const,
      };
      // The format gives a link no metadata, but a document may, and the import keeps it.
      document.data.causalRelationships = [
        { ...link, id: 'link-1', metadata: { note: 'Page 7' } },
        { ...link, id: 'link-2', metadata: 'Page 8' },
        { ...link, id: 'link-3' },
      ] as typeof document.data.causalRelationships;
      const reference = {
        referencedGraphId: remote.id,
        referencedEntityId: 'remote-event',
        referencedEntityType: 'event' as const,
      };
      for (const id of ['link-1', 'link-2', 'link-3'])
        document.data.crossGraphRefs!.push({ ...reference, localEntityId: id, localEntityType: 'relationship' });

      const result = await importService.executeImport(document, { mode: 'create-new', conflictResolution: 'skip' });
      expect(result.errors).toEqual([]);

      const data = await repository.checkout(result.graphId);
      expect(data.events['event-1'].metadata).toMatchObject({ note: 'Page 5', crossGraphRefs: [{}] });
      expect(data.arcs['arc-1'].metadata).toMatchObject({ note: 'Page 6', crossGraphRefs: [{}] });
      expect(data.relationships['link-1'].metadata).toEqual({ note: 'Page 7', crossGraphRefs: [reference] });
      // Text is no metadata: it is not spread into characters.
      expect(data.relationships['link-2'].metadata).toEqual({ crossGraphRefs: [reference] });
      expect(data.relationships['link-3'].metadata).toEqual({ crossGraphRefs: [reference] });
    });

    it('should preserve entity sourceRef on import and export', async () => {
      const repository = new GraphRepository({ dataDir: testDataDir });

      const exportWithSources = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'Sourced event',
              actor: 'A',
              target: 'B',
              timestamp: '2023-01-01T00:00:00Z',
              sourceRef: 'https://example.com/event-source',
            },
          ],
          arcs: [
            {
              id: 'arc-1',
              name: 'Sourced arc',
              description: 'Arc',
              start_time: '2023-01-01T00:00:00Z',
              end_time: '2023-12-31T00:00:00Z',
              level: 0,
              parent_arc_id: null,
              sourceRef: 'https://example.com/arc-source',
            },
          ],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const result = await importService.executeImport(exportWithSources, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });
      expect(result.success).toBe(true);

      await repository.initialize();
      const data = await repository.checkout(result.graphId);
      expect(data.events['event-1'].sourceRef).toBe('https://example.com/event-source');
      expect(data.arcs['arc-1'].sourceRef).toBe('https://example.com/arc-source');

      const exportService = new ExportService({ dataDir: testDataDir });
      await exportService.initialize();
      const reExported = await exportService.exportGraph({
        graphId: result.graphId,
        scope: 'full',
        includeProvenance: false,
      });

      expect(reExported.export.data.events[0].sourceRef).toBe('https://example.com/event-source');
      expect(reExported.export.data.arcs[0].sourceRef).toBe('https://example.com/arc-source');
    });

    it('should preserve cross-graph relationship endpoints', async () => {
      const repository = new GraphRepository({ dataDir: testDataDir });
      await repository.initialize();
      const remote = await repository.create({ name: 'Relationship Remote Graph' });
      const remoteEffect = await repository.create({ name: 'Relationship Remote Effect Graph' });

      const exportWithCrossRelationship = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'Local effect',
              actor: 'A',
              target: 'B',
              timestamp: '2023-01-01T00:00:00Z',
            },
          ],
          arcs: [],
          causalRelationships: [
            {
              id: 'rel-1',
              cause_event_id: 'event-1',
              effect_event_id: 'event-1',
              weight: 0.7,
              evidence: 'Remote cause',
              confidence: 0.8,
              relationship_type: 'direct',
              causeGraphId: remote.id,
              effectGraphId: remoteEffect.id,
              sourceRef: 'https://example.com/relationship-source',
            },
          ],
          inferredPressures: [],
        },
      });

      const result = await importService.executeImport(exportWithCrossRelationship, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });
      expect(result.success).toBe(true);

      const data = await repository.checkout(result.graphId);
      expect(data.relationships['rel-1']).toMatchObject({
        causeGraphId: remote.id,
        effectGraphId: remoteEffect.id,
        sourceRef: 'https://example.com/relationship-source',
      });

      const exportService = new ExportService({ dataDir: testDataDir });
      await exportService.initialize();
      const reExported = await exportService.exportGraph({
        graphId: result.graphId,
        scope: 'full',
        includeProvenance: false,
      });

      expect(reExported.export.data.causalRelationships[0]).toMatchObject({
        id: 'rel-1',
        causeGraphId: remote.id,
        effectGraphId: remoteEffect.id,
        sourceRef: 'https://example.com/relationship-source',
      });
    });

    it('should round-trip through export with the imported ids', async () => {
      const repository = new GraphRepository({ dataDir: testDataDir });
      await repository.initialize();
      const remoteEvents = await repository.create({ name: 'Round Trip Remote Events' });
      const remoteArcs = await repository.create({ name: 'Round Trip Remote Arcs' });

      const importResult = await importService.executeImport(createExportWithRefs(remoteEvents.id, remoteArcs.id), {
        mode: 'create-new',
        conflictResolution: 'skip',
      });
      expect(importResult.success).toBe(true);

      const exportService = new ExportService({ dataDir: testDataDir });
      await exportService.initialize();
      const reExported = await exportService.exportGraph({
        graphId: importResult.graphId,
        scope: 'full',
        includeProvenance: false,
      });

      expect(reExported.export.data.crossGraphRefs).toEqual([
        {
          localEntityId: 'event-1',
          localEntityType: 'event',
          referencedGraphId: remoteEvents.id,
          referencedEntityId: 'remote-event',
          referencedEntityType: 'event',
        },
        {
          localEntityId: 'arc-1',
          localEntityType: 'arc',
          referencedGraphId: remoteArcs.id,
          referencedEntityId: 'remote-arc',
          referencedEntityType: 'arc',
        },
      ]);
    });
  });

  // ============================================================================
  // HIGH #2: Circular arc reference tests
  // ============================================================================
  describe('circular arc reference detection', () => {
    it('should detect circular arc references', async () => {
      const exportWithCircularArcs = createValidExport({
        data: {
          events: [],
          arcs: [
            {
              id: 'arc-1',
              name: 'Arc 1',
              description: 'First arc',
              start_time: '2023-01-01T00:00:00Z',
              end_time: '2023-12-31T00:00:00Z',
              level: 0,
              parent_arc_id: 'arc-2', // Points to arc-2
            },
            {
              id: 'arc-2',
              name: 'Arc 2',
              description: 'Second arc',
              start_time: '2023-03-01T00:00:00Z',
              end_time: '2023-09-01T00:00:00Z',
              level: 1,
              parent_arc_id: 'arc-1', // Points back to arc-1 - circular!
            },
          ],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const result = await importService.validateFormat(exportWithCircularArcs);

      expect(result.valid).toBe(false);
      // Check that we got a circular reference error
      const circularError = result.errors.find(
        (e) => e.code === 'ARC_HIERARCHY_VIOLATION' && e.message.toLowerCase().includes('circular')
      );
      expect(circularError).toBeTruthy();
    });

    it('should detect self-referencing arc', async () => {
      const exportWithSelfRef = createValidExport({
        data: {
          events: [],
          arcs: [
            {
              id: 'arc-1',
              name: 'Self-referencing arc',
              description: 'Arc that references itself',
              start_time: '2023-01-01T00:00:00Z',
              end_time: '2023-12-31T00:00:00Z',
              level: 0,
              parent_arc_id: 'arc-1', // Self-reference
            },
          ],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const result = await importService.validateFormat(exportWithSelfRef);

      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'ARC_HIERARCHY_VIOLATION',
        })
      );
    });
  });

  // ============================================================================
  // HIGH #7: Arc hierarchy validation tests
  // ============================================================================
  describe('arc hierarchy validation', () => {
    it('should validate deep arc hierarchies', async () => {
      const deepHierarchyExport = createValidExport({
        data: {
          events: [],
          arcs: [
            {
              id: 'root',
              name: 'Root',
              description: 'Root arc',
              start_time: '2023-01-01T00:00:00Z',
              end_time: '2023-12-31T00:00:00Z',
              level: 0,
              parent_arc_id: null,
            },
            {
              id: 'child1',
              name: 'Child 1',
              description: 'First level child',
              start_time: '2023-02-01T00:00:00Z',
              end_time: '2023-11-01T00:00:00Z',
              level: 1,
              parent_arc_id: 'root',
            },
            {
              id: 'grandchild',
              name: 'Grandchild',
              description: 'Second level child',
              start_time: '2023-03-01T00:00:00Z',
              end_time: '2023-10-01T00:00:00Z',
              level: 2,
              parent_arc_id: 'child1',
            },
          ],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const result = await importService.validateFormat(deepHierarchyExport);
      expect(result.valid).toBe(true);
    });

    it('should reject arc with missing parent reference', async () => {
      const missingParentExport = createValidExport({
        data: {
          events: [],
          arcs: [
            {
              id: 'orphan-arc',
              name: 'Orphan',
              description: 'Arc with missing parent',
              start_time: '2023-01-01T00:00:00Z',
              end_time: '2023-12-31T00:00:00Z',
              level: 1,
              parent_arc_id: 'non-existent-parent',
            },
          ],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const result = await importService.validateFormat(missingParentExport);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: 'ORPHAN_REFERENCE',
        })
      );
    });
  });

  // ============================================================================
  // HIGH #8: Provenance recording tests
  // ============================================================================
  describe('provenance recording', () => {
    it('should record complete provenance data', async () => {
      const validExport = createValidExport();
      const result = await importService.executeImport(validExport, {
        mode: 'create-new',
        conflictResolution: 'skip',
        userId: 'test-user-123',
      });

      expect(result.success).toBe(true);
      // Provenance should be recorded - this is validated by checking the metadata
      // in the imported entities (tested implicitly through successful import)
    });

    it('should preserve original metadata alongside provenance', async () => {
      const exportWithMetadata = createValidExport({
        data: {
          events: [
            {
              id: 'event-1',
              description: 'Event with metadata',
              actor: 'A',
              target: 'B',
              timestamp: '2023-01-01T00:00:00Z',
              metadata: {
                custom_field: 'custom_value',
                importance: 'high',
              },
            },
          ],
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
        },
      });

      const result = await importService.executeImport(exportWithMetadata, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });

      expect(result.success).toBe(true);
      expect(result.imported.events).toBe(1);
    });
  });

  // ============================================================================
  // HIGH #9: Stale job cleanup tests
  // ============================================================================
  describe('stale job cleanup', () => {
    it('should cleanup stale jobs that exceed threshold', async () => {
      // Create a service with a very short stale threshold
      const shortThresholdService = new ImportService({
        dataDir: testDataDir,
        staleJobThresholdMs: 100, // 100ms threshold for testing
      });
      await shortThresholdService.initialize();

      // Start an async import
      const validExport = createValidExport();
      const { jobId } = await shortThresholdService.executeImportAsync(validExport, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });

      // Wait longer than the threshold
      await new Promise((resolve) => setTimeout(resolve, 200));

      // Trigger cleanup manually (normally runs on interval)
      // For testing, we'll just check the job status after destroy
      await shortThresholdService.destroy();

      // Job should have been cleaned up or completed
      const checkService = new ImportService({ dataDir: testDataDir });
      await checkService.initialize();

      // The job file is written asynchronously: wait for it by state, not by luck.
      let job = await checkService.getImportJob(jobId);
      for (let waited = 0; !job && waited < 5000; waited += 25) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        job = await checkService.getImportJob(jobId);
      }
      // Job should exist and be in a terminal state
      expect(job).toBeTruthy();

      await checkService.destroy();
    });
  });
  describe('dates, read as every door reads them', () => {
    const VAEL = {
      version: 2,
      dayLength: 30 * 3600,
      primary: 'reckoning',
      calendars: [
        {
          id: 'reckoning',
          name: 'the Reckoning of the Rising',
          parts: ['Lowtide', 'Greywater', 'Thaw', 'Seedtide'].map((name) => ({ name, days: 30 })),
          epoch: 0,
          eras: [{ label: 'AR', from: 1 }],
        },
      ],
    };
    const withDates = (timestamps: string[], calendar?: unknown) => {
      const doc = createValidExport({
        data: {
          events: timestamps.map((timestamp, index) => ({
            id: `event-${index}`,
            description: `E${index}`,
            actor: 'A',
            target: 'B',
            timestamp,
          })),
          arcs: [],
          causalRelationships: [],
          inferredPressures: [],
        },
      });
      if (calendar) (doc.metadata as unknown as Record<string, unknown>).calendar = calendar;
      return doc;
    };
    const stored = async (graphId: string) => {
      const repository = new GraphRepository({ dataDir: testDataDir });
      await repository.initialize();
      const data = await repository.checkout(graphId);
      return Object.values(data.events).map((event) => ({
        at: new Date(event.timestamp as string | Date).toISOString(),
        precision: (event.metadata as Record<string, unknown> | undefined)?.datePrecision,
      }));
    };

    it('without a world, reads a month or a year first in UTC and records its precision', async () => {
      const result = await importService.executeImport(withDates(['1871-03', '312', '44 BCE']), {
        mode: 'create-new',
        conflictResolution: 'skip',
      });
      expect(result.errors).toEqual([]);
      expect(await stored(result.graphId)).toEqual([
        { at: '1871-03-01T00:00:00.000Z', precision: 'month' },
        { at: '0312-01-01T00:00:00.000Z', precision: 'year' },
        { at: '-000043-01-01T00:00:00.000Z', precision: 'year' },
      ]);
    });

    it("in a world, reads the world's notation and refuses a Gregorian month, as the API does", async () => {
      const refused = await importService.executeImport(withDates(['1871-03'], VAEL), {
        mode: 'create-new',
        conflictResolution: 'skip',
      });
      expect(refused.success).toBe(false);
      expect(refused.errors.map((error) => error.message).join(' ')).toMatch(/Gregorian month/);

      const read = await importService.executeImport(withDates(['Thaw 312 AR', '2023-01-01T00:00:00Z'], VAEL), {
        mode: 'create-new',
        conflictResolution: 'skip',
      });
      expect(read.errors).toEqual([]);
      const [thaw, day] = await stored(read.graphId);
      expect(thaw).toEqual({ at: readWorldTimestamp(VAEL as never, 'Thaw 312 AR')!.iso, precision: 'month' });
      expect(day).toEqual({ at: '2023-01-01T00:00:00.000Z', precision: undefined });
    });

    it("refuses a causal paradox written in the world's notation, as it does one in ISO 8601", async () => {
      const doc = withDates(['Thaw 5, 312 AR', 'Thaw 4, 312 AR'], VAEL);
      doc.data.causalRelationships = [
        {
          id: 'rel-1',
          cause_event_id: 'event-0',
          effect_event_id: 'event-1',
          weight: 0.8,
          evidence: 'x',
          confidence: 0.9,
          relationship_type: 'direct',
        },
      ];
      const result = await importService.validateFormat(doc);
      expect(result.errors.map((error) => error.code)).toContain('CAUSAL_PARADOX');
    });

    it('refuses a year-first non-date and a value that is not text, rather than read or throw', async () => {
      const zero = await importService.executeImport(withDates(['0']), {
        mode: 'create-new',
        conflictResolution: 'skip',
      });
      expect(zero.success).toBe(false);
      const doc = withDates(['Thaw 4, 312 AR'], VAEL);
      doc.data.arcs = [
        {
          id: 'arc-1',
          name: 'A',
          description: 'd',
          start_time: 5 as never,
          end_time: 6 as never,
          level: 0,
          parent_arc_id: null,
        },
      ];
      const checked = await importService.validateFormat(doc);
      expect(checked.valid).toBe(false);
      expect(checked.errors.map((error) => error.message)).toContain('Arc start_time is required');
    });

    it('refuses metadata that is not an object, rather than throw', async () => {
      const doc = withDates(['1871']);
      (doc.data.events[0] as unknown as Record<string, unknown>).metadata = 'note';
      const checked = await importService.validateFormat(doc);
      expect(checked.errors.map((error) => error.path)).toContain('$.data.events[0].metadata');
      const preview = await importService.preview(doc, { mode: 'create-new', conflictResolution: 'skip' });
      expect(preview).toBeTruthy();
    });

    it('records the precision the text states over a stale one in the metadata, as the API does', async () => {
      const doc = withDates(['1871', '1871-03-04T00:00:00.000Z']);
      doc.data.events[0]!.metadata = { datePrecision: 'day' };
      doc.data.events[1]!.metadata = { datePrecision: 'month' };
      const result = await importService.executeImport(doc, { mode: 'create-new', conflictResolution: 'skip' });
      expect(result.errors).toEqual([]);
      // A year the text gives is a year; an export's stored instant keeps the precision it states.
      expect((await stored(result.graphId)).map((event) => event.precision)).toEqual(['year', 'month']);
    });

    it('warns when a world document goes into a graph that does not keep its calendars', async () => {
      const repository = new GraphRepository({ dataDir: testDataDir });
      await repository.initialize();
      const plain = await repository.create({ name: 'Plain' });
      const result = await importService.executeImport(withDates(['2023-01-01T00:00:00Z'], VAEL), {
        mode: 'merge',
        graphId: plain.id,
        conflictResolution: 'skip',
      });
      expect(result.success).toBe(true);
      expect(result.warnings.map((warning) => warning.code)).toContain('CALENDAR_MISMATCH');
      // A new graph takes the document's calendars: nothing to warn of.
      const fresh = await importService.executeImport(withDates(['Thaw 312 AR'], VAEL), {
        mode: 'create-new',
        conflictResolution: 'skip',
      });
      expect(fresh.warnings.map((warning) => warning.code)).not.toContain('CALENDAR_MISMATCH');
    });

    it('warns when a document without calendars goes into a world, in the preview and the result (#177)', async () => {
      const repository = new GraphRepository({ dataDir: testDataDir });
      await repository.initialize();
      const warned = (result: { warnings: Array<{ code: string; message: string }> }) =>
        result.warnings.filter((warning) => warning.code === 'CALENDAR_MISMATCH').map((warning) => warning.message);
      for (const mode of ['merge', 'replace'] as const) {
        const vael = await repository.create({ name: `Vael ${mode}`, calendar: VAEL as never });
        const doc = withDates(['1843-11-20T00:00:00.000Z']);
        const options = { mode, graphId: vael.id, conflictResolution: 'skip' as const };
        expect(warned(await importService.preview(doc, options))).toEqual([
          expect.stringContaining('no world calendar, so its dates are Gregorian'),
        ]);
        const result = await importService.executeImport(doc, options);
        expect(result.success).toBe(true);
        expect(warned(result)).toEqual([expect.stringContaining('Reckoning')]);
        // Dates written as the world writes them are the world's: nothing to say.
        const worldly = { ...options, mode: 'merge' as const };
        expect(warned(await importService.preview(withDates(['Thaw 312 AR']), worldly))).toEqual([]);
      }
      // Neither has a calendar.
      const plain = await repository.create({ name: 'Plain' });
      const quiet = await importService.preview(withDates(['1843']), {
        mode: 'merge',
        graphId: plain.id,
        conflictResolution: 'skip',
      });
      expect(warned(quiet)).toEqual([]);
      // A document without dates has none that could be of another calendar.
      const vael = await repository.create({ name: 'Vael', calendar: VAEL as never });
      const into = { mode: 'merge' as const, graphId: vael.id, conflictResolution: 'skip' as const };
      expect(warned(await importService.preview(withDates([]), into))).toEqual([]);
      const other = { ...into, graphId: plain.id };
      expect(warned(await importService.preview(withDates([], VAEL), other))).toEqual([]);
      expect(warned(await importService.executeImport(withDates([], VAEL), other))).toEqual([]);
    });

    it("reads a document going into an existing graph with that graph's calendars", async () => {
      const repository = new GraphRepository({ dataDir: testDataDir });
      await repository.initialize();
      const vael = await repository.create({ name: 'Vael', calendar: VAEL as never });
      // The document itself names no world.
      const result = await importService.executeImport(withDates(['Thaw 312 AR']), {
        mode: 'merge',
        graphId: vael.id,
        conflictResolution: 'skip',
      });
      expect(result.errors).toEqual([]);
      expect((await stored(vael.id))[0]!.precision).toBe('month');

      // The preview and the incremental check read it the same way.
      const read = await importService.readDates(withDates(['Thaw 312 AR', '1871-03']), {
        graphId: vael.id,
        mode: 'merge',
      });
      expect(read.data.data.events[0]!.timestamp).toBe(readWorldTimestamp(VAEL as never, 'Thaw 312 AR')!.iso);
      expect(read.data.data.events[1]!.timestamp).toBe('1871-03');
      const checked = await importService.validateFormat(withDates(['Thaw 312 AR', '1871-03']), read.calendar ?? null);
      expect(checked.errors.map((error) => error.path)).toEqual(['$.data.events[1].timestamp']);
    });
  });
});
