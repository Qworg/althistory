import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { DirectEngine } from './engine/DirectEngine';
import { GraphValidator, ScopedGraphServices } from './validation/GraphValidator';
import { Event } from '@/models';
import { ExitCode } from './utils/exitCodes';
import { runCLI } from './index';
import { noApp } from '@/test/noApp';
import { placeInStore, redateInStore } from '@/test/redateInStore';

describe('CLI Phase 5: Validation, Self-Healing & Export/Import Engine', () => {
  let engine: DirectEngine;
  let testGraphId: string;
  const tempDir = path.join(process.cwd(), 'data', 'test-temp-export');

  beforeEach(async () => {
    engine = new DirectEngine();
    const graph = await engine.createGraph(
      'Validation Test Timeline',
      'Timeline for testing validation, self-healing, and exports'
    );
    testGraphId = graph.id;

    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }
  });

  afterEach(async () => {
    try {
      await engine.deleteGraph(testGraphId);
    } catch {
      // Best-effort cleanup
    }
    await engine.shutdown();

    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('Validation & Self-Healing', () => {
    it('validates a clean, consistent graph as valid with zero errors', async () => {
      // Create arc
      const arc = await engine.createArc(testGraphId, {
        name: 'The Renaissance',
        startTime: '1400-01-01T00:00:00.000Z',
        endTime: '1600-01-01T00:00:00.000Z',
      });

      // Create two chronological events associated with the arc
      const evt1 = await engine.createEvent(testGraphId, {
        description: 'Invention of the Printing Press',
        timestamp: '1440-01-01T00:00:00.000Z',
        actor: 'Johannes Gutenberg',
        target: 'Mainz',
        metadata: { arcId: arc.id },
      });

      const evt2 = await engine.createEvent(testGraphId, {
        description: 'Publication of Gutenberg Bible',
        timestamp: '1455-01-01T00:00:00.000Z',
        actor: 'Johannes Gutenberg',
        target: 'Europe',
        metadata: { arcId: arc.id },
      });

      // Link cause -> effect (1440 -> 1455)
      await engine.createCausalLink(testGraphId, {
        reasoning: 'Test evidence',
        causeId: evt1.id,
        effectId: evt2.id,
        weight: 0.9,
        type: 'direct',
      });

      const report = await engine.validateGraph(testGraphId);
      expect(report.valid).toBe(true);
      expect(report.errorCount).toBe(0);
      expect(report.issues.filter((i) => i.severity === 'error')).toHaveLength(0);
    });

    it('detects temporal paradox in causal relationship (cause occurs after effect)', async () => {
      const evt1 = await engine.createEvent(testGraphId, {
        description: 'Sputnik Launch',
        timestamp: '1957-10-04T19:28:00.000Z',
      });

      const evt2 = await engine.createEvent(testGraphId, {
        description: 'First Moon Landing',
        timestamp: '1969-07-20T20:17:00.000Z',
      });

      // Initially link cause (1957) -> effect (1969)
      await engine.createCausalLink(testGraphId, {
        reasoning: 'Test evidence',
        causeId: evt1.id,
        effectId: evt2.id,
        weight: 0.8,
      });

      // The cause later moved after its effect (temporal paradox). The engine
      // refuses that move now (#59); a graph from before it can hold one.
      await redateInStore(testGraphId, evt1.id, '1975-01-01T00:00:00.000Z');

      const report = await engine.validateGraph(testGraphId);
      expect(report.valid).toBe(false);
      expect(report.errorCount).toBeGreaterThanOrEqual(1);
      const paradoxIssue = report.issues.find((i) => i.type === 'causal_direction');
      expect(paradoxIssue).toBeDefined();
      expect(paradoxIssue?.severity).toBe('error');
    });

    it('accepts a cause and an effect at the same moment', async () => {
      // The rule the whole project uses: a cause may not follow its effect,
      // but it may happen at the same moment. The importer and the merge
      // accept the same pair, and the link-creation path creates it.
      const evt1 = await engine.createEvent(testGraphId, {
        description: 'Treaty of Versailles Signed',
        timestamp: '1919-06-28T00:00:00.000Z',
      });

      const evt2 = await engine.createEvent(testGraphId, {
        description: 'Treaty of Versailles Ratified',
        timestamp: '1919-06-28T00:00:00.000Z',
      });

      await engine.createCausalLink(testGraphId, {
        reasoning: 'Test evidence',
        causeId: evt1.id,
        effectId: evt2.id,
        weight: 0.8,
      });

      const report = await engine.validateGraph(testGraphId);
      expect(report.valid).toBe(true);
      expect(report.issues.filter((i) => i.type === 'causal_direction')).toHaveLength(0);
    });

    it('auto-repairs every temporal paradox it reports', async () => {
      const evt1 = await engine.createEvent(testGraphId, {
        description: 'Sputnik Launch',
        timestamp: '1957-10-04T19:28:00.000Z',
      });

      const evt2 = await engine.createEvent(testGraphId, {
        description: 'First Moon Landing',
        timestamp: '1969-07-20T20:17:00.000Z',
      });

      await engine.createCausalLink(testGraphId, {
        reasoning: 'Test evidence',
        causeId: evt1.id,
        effectId: evt2.id,
        weight: 0.8,
      });

      // The cause after the effect (as a graph from before #59 can hold it): the validator reports it.
      await redateInStore(testGraphId, evt1.id, '1975-01-01T00:00:00.000Z');

      const before = await engine.validateGraph(testGraphId);
      expect(before.valid).toBe(false);
      expect(before.issues.some((i) => i.type === 'causal_direction')).toBe(true);

      // The repair has to clear what the validator reported: after it, the
      // graph must be clean.
      const after = await engine.validateGraph(testGraphId, false, true);
      expect(after.errorCount).toBe(0);

      const revalidated = await engine.validateGraph(testGraphId);
      expect(revalidated.valid).toBe(true);
      expect(revalidated.issues.filter((i) => i.severity === 'error')).toHaveLength(0);
    });

    it('removes the inverted link before it adds the reversed one', async () => {
      // The shape matters here. `r1` comes first in the store, so the graph
      // is walked from B, and the cycle that the pair forms is broken at
      // B -> A -- the link the repair itself would have added. A repair that
      // only adds the reversed link would then have its own new link removed
      // and the inverted one would survive.
      const validator = new GraphValidator();
      const mockEvents = [
        new Event({ id: 'c1', description: 'Event Alpha', timestamp: new Date('2003-01-01'), actor: 'A', target: 'B' }),
        new Event({ id: 'c2', description: 'Event Beta', timestamp: new Date('2001-01-01'), actor: 'A', target: 'B' }),
        new Event({ id: 'c3', description: 'Event Gamma', timestamp: new Date('2002-01-01'), actor: 'A', target: 'B' }),
      ];
      let rels: Array<{
        id: string;
        cause_event_id: string;
        effect_event_id: string;
        weight: number;
        confidence: number;
        evidence: string;
        relationship_type: 'direct' | 'indirect' | 'contributory';
      }> = [
        {
          id: 'r1',
          cause_event_id: 'c2',
          effect_event_id: 'c3',
          weight: 0.9,
          confidence: 0.9,
          evidence: 'e1',
          relationship_type: 'direct',
        },
        {
          id: 'r2',
          cause_event_id: 'c1',
          effect_event_id: 'c2',
          weight: 0.5,
          confidence: 0.5,
          evidence: 'e2',
          relationship_type: 'direct',
        },
      ];

      const scopedMock: ScopedGraphServices = {
        eventRepository: {
          findAll: async () => mockEvents,
          findById: async (id) => mockEvents.find((e) => e.id === id) || null,
          update: async () => null,
          delete: async () => true,
        },
        arcRepository: {
          findAll: async () => [],
          findById: async () => null,
          update: async () => null,
          delete: async () => true,
        },
        causalService: {
          getAllRelationships: async () => rels,
          createCausalLink: async (cause, effect, relationship) => {
            rels = [
              ...rels,
              {
                id: `r${rels.length + 1}`,
                cause_event_id: cause.id,
                effect_event_id: effect.id,
                weight: relationship.weight,
                confidence: relationship.confidence,
                evidence: relationship.evidence,
                relationship_type: relationship.relationship_type,
              },
            ];
          },
          deleteCausalLink: async (causeId, effectId) => {
            rels = rels.filter((r) => !(r.cause_event_id === causeId && r.effect_event_id === effectId));
            return true;
          },
        },
      };

      const repaired = await validator.validate('mock-graph', scopedMock, { autoRepair: true });

      expect(repaired.repairsApplied?.some((r) => r.includes('Reversed temporally inverted'))).toBe(true);
      // The inverted link is gone, and the reversed one is in its place.
      expect(rels.some((r) => r.cause_event_id === 'c1' && r.effect_event_id === 'c2')).toBe(false);
      expect(rels.some((r) => r.cause_event_id === 'c2' && r.effect_event_id === 'c1')).toBe(true);

      // And the graph validates clean afterwards.
      const postReport = await validator.validate('mock-graph', scopedMock, { autoRepair: false });
      expect(postReport.valid).toBe(true);
    });

    it('detects causal DAG cycles and auto-repairs them by breaking the cycle', async () => {
      const validator = new GraphValidator();
      const mockEvents = [
        new Event({ id: 'c1', description: 'Event Alpha', timestamp: new Date('2000-01-01'), actor: 'A', target: 'B' }),
        new Event({ id: 'c2', description: 'Event Beta', timestamp: new Date('2001-01-01'), actor: 'A', target: 'B' }),
        new Event({ id: 'c3', description: 'Event Gamma', timestamp: new Date('2002-01-01'), actor: 'A', target: 'B' }),
      ];
      let rels = [
        {
          id: 'r1',
          cause_event_id: 'c1',
          effect_event_id: 'c2',
          weight: 0.9,
          confidence: 0.9,
          evidence: 'e1',
          relationship_type: 'direct',
        },
        {
          id: 'r2',
          cause_event_id: 'c2',
          effect_event_id: 'c3',
          weight: 0.9,
          confidence: 0.9,
          evidence: 'e2',
          relationship_type: 'direct',
        },
        {
          id: 'r3',
          cause_event_id: 'c3',
          effect_event_id: 'c1',
          weight: 0.3,
          confidence: 0.3,
          evidence: 'e3',
          relationship_type: 'direct',
        },
      ];

      const scopedMock: ScopedGraphServices = {
        eventRepository: {
          findAll: async () => mockEvents,
          findById: async (id) => mockEvents.find((e) => e.id === id) || null,
          update: async () => null,
          delete: async () => true,
        },
        arcRepository: {
          findAll: async () => [],
          findById: async () => null,
          update: async () => null,
          delete: async () => true,
        },
        causalService: {
          getAllRelationships: async () => rels,
          // The store really holds the new link, so the repair's result can
          // be seen in the graph afterwards.
          createCausalLink: async (cause, effect, relationship) => {
            rels = [
              ...rels,
              {
                id: `r${rels.length + 1}`,
                cause_event_id: cause.id,
                effect_event_id: effect.id,
                weight: relationship.weight,
                confidence: relationship.confidence,
                evidence: relationship.evidence,
                relationship_type: relationship.relationship_type,
              },
            ];
          },
          deleteCausalLink: async (causeId, effectId) => {
            rels = rels.filter((r) => !(r.cause_event_id === causeId && r.effect_event_id === effectId));
            return true;
          },
        },
      };

      // 1. Without auto-repair: validation detects cycle
      const unRepaired = await validator.validate('mock-graph', scopedMock, { autoRepair: false });
      expect(unRepaired.valid).toBe(false);
      const cycleIssue = unRepaired.issues.find((i) => i.type === 'causal_cycle');
      expect(cycleIssue).toBeDefined();

      // 2. With auto-repair: cycle is broken
      const repaired = await validator.validate('mock-graph', scopedMock, { autoRepair: true });
      expect(repaired.repaired).toBe(true);
      // The cycle ran through c3 -> c1, whose cause is after its effect, so
      // the repair removed that link and put it back the right way round.
      expect(repaired.repairsApplied?.some((r) => r.includes('Reversed temporally inverted'))).toBe(true);

      // Verify that after auto-repair, no cycle remains
      const postReport = await validator.validate('mock-graph', scopedMock, { autoRepair: false });
      const postCycles = postReport.issues.filter((i) => i.type === 'causal_cycle');
      expect(postCycles).toHaveLength(0);
    });

    it('auto-repairs arc containment by expanding boundaries to enclose events', async () => {
      const arc = await engine.createArc(testGraphId, {
        name: 'Classical Antiquity',
        startTime: '1000-01-01T00:00:00.000Z',
        endTime: '1100-01-01T00:00:00.000Z',
      });

      // Event at 1150 (outside arc 1000-1100) referencing arc in metadata
      const crusade = await engine.createEvent(testGraphId, {
        description: 'Late Crusades event',
        timestamp: '1150-01-01T00:00:00.000Z',
        actor: 'Crusaders',
        target: 'Levant',
      });
      await placeInStore(testGraphId, crusade.id, arc.id);

      // Without repair: containment error
      const report = await engine.validateGraph(testGraphId);
      expect(report.valid).toBe(false);
      const containmentIssue = report.issues.find((i) => i.type === 'containment');
      expect(containmentIssue).toBeDefined();

      // With auto-repair: arc boundaries expanded
      const repairedReport = await engine.validateGraph(testGraphId, false, true);
      expect(repairedReport.repaired).toBe(true);
      expect(repairedReport.repairsApplied?.some((r) => r.includes('Expanded arc'))).toBe(true);

      // Verify arc end_time was expanded
      const updatedArc = await engine.getArc(testGraphId, arc.id);
      expect(new Date(updatedArc.endTime).getTime()).toBeGreaterThanOrEqual(
        new Date('1150-01-01T00:00:00.000Z').getTime()
      );
    });
  });

  describe('Export Subsystem (JSON, Markdown, Graphviz DOT)', () => {
    beforeEach(async () => {
      const arc = await engine.createArc(testGraphId, {
        name: 'Space Age Arc',
        startTime: '1950-01-01T00:00:00.000Z',
        endTime: '1980-01-01T00:00:00.000Z',
      });

      const e1 = await engine.createEvent(testGraphId, {
        description: 'Yuri Gagarin orbits Earth',
        timestamp: '1961-04-12T06:07:00.000Z',
        actor: 'Soviet Union',
        target: 'Space',
        metadata: { arcId: arc.id },
      });

      const e2 = await engine.createEvent(testGraphId, {
        description: 'Apollo 11 lands on Moon',
        timestamp: '1969-07-20T20:17:00.000Z',
        actor: 'United States',
        target: 'Moon',
        metadata: { arcId: arc.id },
      });

      await engine.createCausalLink(testGraphId, {
        causeId: e1.id,
        effectId: e2.id,
        weight: 0.95,
        type: 'direct',
        reasoning: 'Space Race escalation triggered Moon landing program',
      });
    });

    it('exports standard Althistory JSON schema with checksum and full entity counts', async () => {
      const result = await engine.exportGraph(testGraphId, 'json');
      expect(result.format).toBe('json');
      expect(result.content).toBeDefined();

      const parsed = JSON.parse(result.content || '{}');
      expect(parsed.version).toBe('1.0');
      expect(parsed.metadata.graphId).toBe(testGraphId);
      expect(parsed.metadata.checksum).toBeDefined();
      expect(parsed.data.events).toHaveLength(2);
      expect(parsed.data.arcs).toHaveLength(1);
      expect(parsed.data.causalRelationships).toHaveLength(1);
    });

    it('exports LLM-optimized Markdown with narrative arcs table and chronological timeline', async () => {
      const result = await engine.exportGraph(testGraphId, 'markdown');
      expect(result.format).toBe('markdown');
      expect(result.content).toContain('# Timeline Context');
      expect(result.content).toContain('## Narrative Arcs');
      expect(result.content).toContain('Space Age Arc');
      expect(result.content).toContain('## Chronological Events');
      expect(result.content).toContain('Yuri Gagarin orbits Earth');
      expect(result.content).toContain('Apollo 11 lands on Moon');
      expect(result.content).toContain('## Causal Link Details');
    });

    it('exports Graphviz DOT syntax with clusters and causal edges', async () => {
      const result = await engine.exportGraph(testGraphId, 'dot');
      expect(result.format).toBe('dot');
      expect(result.content).toContain('digraph');
      expect(result.content).toContain('subgraph "cluster_');
      expect(result.content).toContain('Yuri Gagarin');
      expect(result.content).toContain('->');
    });

    it('exports GraphML with the events, the arcs and the causal links', async () => {
      const result = await engine.exportGraph(testGraphId, 'graphml');
      expect(result.format).toBe('graphml');
      expect(result.content).toContain('<?xml version="1.0" encoding="UTF-8"?>');
      expect(result.content).toContain('<graphml');
      expect(result.content).toContain('Yuri Gagarin orbits Earth');
      expect(result.content).toContain('<edge source=');
      expect(result.content).toContain('</graphml>');
    });

    it('writes export to disk when outputPath is supplied', async () => {
      const filePath = path.join(tempDir, 'exported-timeline.md');
      const result = await engine.exportGraph(testGraphId, 'markdown', filePath);
      expect(result.outputPath).toBe(filePath);
      expect(fs.existsSync(filePath)).toBe(true);

      const diskContent = fs.readFileSync(filePath, 'utf8');
      expect(diskContent).toContain('Space Age Arc');
      expect(result.bytesWritten).toBe(Buffer.byteLength(diskContent, 'utf8'));
    });
  });

  describe('dates in a graph without a world', () => {
    async function antiquity(): Promise<{ caesar: string; gaul: string; march: string; arc: string }> {
      const arc = await engine.createArc(testGraphId, {
        name: 'The Late Republic',
        startTime: '100 BCE',
        endTime: '50 BCE',
      });
      const caesar = await engine.createEvent(testGraphId, {
        description: 'Caesar is killed',
        timestamp: '44-03-15 BCE',
        actor: 'Senate',
        target: 'Caesar',
      });
      const gaul = await engine.createEvent(testGraphId, {
        description: 'Gaul is conquered',
        timestamp: '50 BCE',
        actor: 'Caesar',
        target: 'Gaul',
      });
      const march = await engine.createEvent(testGraphId, {
        description: 'The Commune rises',
        timestamp: '1871-03',
        actor: 'Paris',
        target: 'Versailles',
      });
      await placeInStore(testGraphId, caesar.id, arc.id);
      return { caesar: caesar.id, gaul: gaul.id, march: march.id, arc: arc.id };
    }

    it('are exported to Markdown and DOT as they were typed, at their precision, not as ISO instants', async () => {
      await antiquity();
      const markdown = (await engine.exportGraph(testGraphId, 'markdown')).content!;
      expect(markdown).toContain('| 44-03-15 BCE |');
      expect(markdown).toContain('| 50 BCE |');
      expect(markdown).toContain('| 1871-03 |');
      // An arc's end is the day it ends.
      expect(markdown).toContain('| 100-01-01 BCE to 50-12-31 BCE |');
      expect(markdown).not.toMatch(/-0000(43|49)|1871-03-01/);

      const dot = (await engine.exportGraph(testGraphId, 'dot')).content!;
      expect(dot).toContain('label="44-03-15 BCE\\nCaesar is killed');
      expect(dot).toContain('label="1871-03\\nThe Commune rises');
    });

    it('are named as they were typed in what the validator reports, and when a later cause is refused', async () => {
      const { caesar, gaul } = await antiquity();
      const report = await engine.validateGraph(testGraphId);
      const outside = report.issues.find((issue) => /falls outside arc/.test(issue.message));
      expect(outside?.message).toContain(
        '44-03-15 BCE) falls outside arc "The Late Republic" bounds (100-01-01 BCE - 50-12-31 BCE)'
      );

      await expect(
        engine.createCausalLink(testGraphId, { reasoning: 'Test evidence', causeId: caesar, effectId: gaul })
      ).rejects.toThrow('cause timestamp (44-03-15 BCE) must not be after effect timestamp (50 BCE)');
    });
  });

  describe('Import Subsystem', () => {
    it('imports graph from exported JSON file with strategy: skip', async () => {
      await engine.createEvent(testGraphId, {
        description: 'Genesis Event',
        timestamp: '1900-01-01T00:00:00.000Z',
      });
      const exportRes = await engine.exportGraph(testGraphId, 'json');

      const jsonPath = path.join(tempDir, 'export-to-import.json');
      fs.writeFileSync(jsonPath, exportRes.content!, 'utf8');

      // Create a target graph using engine
      const targetGraph = await engine.createGraph('Import Target Graph');

      const importResult = await engine.importGraph(jsonPath, {
        strategy: 'skip',
        graphId: targetGraph.id,
      });

      expect(importResult.graphId).toBe(targetGraph.id);
      expect(importResult.imported.events).toBe(1);

      // Re-importing same file with skip should skip the duplicate
      const secondImport = await engine.importGraph(jsonPath, {
        strategy: 'skip',
        graphId: targetGraph.id,
      });
      expect(secondImport.skipped.events).toBe(1);
      expect(secondImport.conflicts).toBe(1);

      await engine.deleteGraph(targetGraph.id);
    });

    it('imports a link exported without evidence, keeping it with a placeholder and a warning (#31)', async () => {
      const a = await engine.createEvent(testGraphId, {
        description: 'Old cause',
        timestamp: '1900-01-01T00:00:00.000Z',
      });
      const b = await engine.createEvent(testGraphId, {
        description: 'Old effect',
        timestamp: '1901-01-01T00:00:00.000Z',
      });
      await engine.createCausalLink(testGraphId, { causeId: a.id, effectId: b.id, reasoning: 'Seen' });
      const exportRes = await engine.exportGraph(testGraphId, 'json');
      // An export from before evidence was required: the field is not there.
      const old = JSON.parse(exportRes.content!);
      for (const rel of old.data.causalRelationships) delete rel.evidence;
      old.metadata.checksum = '';
      const jsonPath = path.join(tempDir, 'old-export.json');
      fs.writeFileSync(jsonPath, JSON.stringify(old), 'utf8');

      const target = await engine.createGraph('Old import target');
      try {
        // The target has the same events (by id) only after the import creates them.
        const imported = await engine.importGraph(jsonPath, { strategy: 'skip', graphId: target.id });
        expect(imported.imported.relationships).toBe(1);
        expect(imported.warnings?.some((w) => /no evidence/.test(w) && /\(no evidence recorded\)/.test(w))).toBe(true);
        const links = await engine.listCausalLinks(target.id);
        expect(links).toHaveLength(1);
        expect(links[0]!.reasoning).toBe('(no evidence recorded)');
      } finally {
        await engine.deleteGraph(target.id);
      }
    });

    it('imports with strategy: rename to avoid ID collisions', async () => {
      const evt = await engine.createEvent(testGraphId, {
        description: 'Original Collision Event',
        timestamp: '1920-01-01T00:00:00.000Z',
      });
      const exportRes = await engine.exportGraph(testGraphId, 'json');

      // Import back into the same graph using strategy 'rename'
      const importResult = await engine.importGraph(exportRes.content!, {
        strategy: 'rename',
        graphId: testGraphId,
      });

      expect(importResult.conflicts).toBe(1);
      expect(importResult.imported.events).toBe(1);

      // Verify graph now has 2 events (original + renamed)
      const allEvents = await engine.listEvents(testGraphId);
      expect(allEvents.length).toBe(2);
      expect(allEvents.some((e) => e.id === evt.id)).toBe(true);
    });
  });

  describe('End-to-End CLI Runner Execution', () => {
    it('executes validate command via CLI runner and returns VALIDATION_FAILED on invalid graph', async () => {
      // Create initially ordered pair then invert timestamp to introduce paradox
      const e1 = await engine.createEvent(testGraphId, {
        description: 'Initial Event',
        timestamp: '2010-01-01T00:00:00.000Z',
      });
      const e2 = await engine.createEvent(testGraphId, {
        description: 'Subsequent Event',
        timestamp: '2020-01-01T00:00:00.000Z',
      });
      await engine.createCausalLink(testGraphId, { reasoning: 'Test evidence', causeId: e1.id, effectId: e2.id });
      await redateInStore(testGraphId, e1.id, '2030-01-01T00:00:00.000Z');

      const exitCode = await runCLI(['node', 'althistory', 'validate', testGraphId, '--direct', '--json'], noApp);

      expect(exitCode).toBe(ExitCode.VALIDATION_FAILED);
    });

    it('refuses `causal link` without --evidence, and accepts --evidence and the older --reasoning (#31)', async () => {
      const a = await engine.createEvent(testGraphId, {
        description: 'CLI cause',
        timestamp: '1800-01-01T00:00:00.000Z',
      });
      const b = await engine.createEvent(testGraphId, {
        description: 'CLI effect',
        timestamp: '1801-01-01T00:00:00.000Z',
      });
      const base = [
        'node',
        'althistory',
        'causal',
        'link',
        '-g',
        testGraphId,
        '-c',
        a.id,
        '-e',
        b.id,
        '--direct',
        '--json',
      ];

      expect(await runCLI([...base], noApp)).toBe(ExitCode.VALIDATION_FAILED);
      expect(await runCLI([...base, '--evidence', '   '], noApp)).toBe(ExitCode.VALIDATION_FAILED);
      expect(await engine.listCausalLinks(testGraphId)).toEqual([]);

      expect(await runCLI([...base, '--evidence', 'The treaty says so'], noApp)).toBe(ExitCode.SUCCESS);
      expect((await engine.listCausalLinks(testGraphId)).map((l) => l.reasoning)).toEqual(['The treaty says so']);
    });

    /** Run the CLI, returning its exit code and the JSON envelope it printed. */
    async function cli(args: string[]): Promise<{
      code: number;
      body: { success: boolean; meta: { mode: string }; error?: { code: string }; data?: unknown };
    }> {
      let out = '';
      const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
        out += chunk.toString();
        return true;
      });
      try {
        const code = await runCLI(['node', 'althistory', ...args], noApp);
        return { code, body: JSON.parse(out) };
      } finally {
        spy.mockRestore();
      }
    }

    it("exits 2 for a service's own validation refusal in direct mode, as remote mode does (#92)", async () => {
      const a = await engine.createEvent(testGraphId, { description: 'Cause', timestamp: '1800-01-01T00:00:00.000Z' });
      const b = await engine.createEvent(testGraphId, { description: 'Effect', timestamp: '1801-01-01T00:00:00.000Z' });
      const link = await cli([
        'causal',
        'link',
        '-g',
        testGraphId,
        '-c',
        a.id,
        '-e',
        b.id,
        '-w',
        '5',
        '--evidence',
        'Seen',
        '--direct',
        '--json',
      ]);
      expect(link.code).toBe(ExitCode.VALIDATION_FAILED);
      expect(link.body.error?.code).toBe('VALIDATION_FAILED');

      const simulate = await cli(['generate', 'simulate', '-g', testGraphId, '--months', '0', '--direct', '--json']);
      expect(simulate.code).toBe(ExitCode.VALIDATION_FAILED);
    });

    it('refuses --months that is not a whole number of months in either engine, and sends no months by default', async () => {
      for (const months of ['abc', '1.5', '0', '-2']) {
        const direct = await cli(['generate', 'simulate', '-g', testGraphId, '--months', months, '--direct', '--json']);
        expect(direct.code).toBe(ExitCode.VALIDATION_FAILED);
        // Refused before any request: no daemon listens here.
        const remote = await cli([
          'generate',
          'simulate',
          '-g',
          testGraphId,
          '--months',
          months,
          '--url',
          'http://127.0.0.1:9',
          '--json',
        ]);
        expect(remote.code).toBe(ExitCode.VALIDATION_FAILED);
        expect(remote.body.meta.mode).toBe('remote');
      }
      // --steps too: remote mode once sent null for "abc", and the daemon ran three steps.
      // And more than the engine runs: once run as 10, as if 11 had been.
      for (const steps of ['abc', '2.5', '0', '11']) {
        const direct = await cli(['generate', 'simulate', '-g', testGraphId, '--steps', steps, '--direct', '--json']);
        expect(direct.code).toBe(ExitCode.VALIDATION_FAILED);
        const remote = await cli([
          'generate',
          'simulate',
          '-g',
          testGraphId,
          '--steps',
          steps,
          '--url',
          'http://127.0.0.1:9',
          '--json',
        ]);
        expect(remote.code).toBe(ExitCode.VALIDATION_FAILED);
      }
      const simulate = vi.spyOn(DirectEngine.prototype, 'generateSimulate');
      try {
        await engine.createEvent(testGraphId, { description: 'Anchor', timestamp: '1800-01-01T00:00:00.000Z' });
        const run = await cli([
          'generate',
          'simulate',
          '-g',
          testGraphId,
          '--steps',
          '1',
          '--dry-run',
          '--direct',
          '--json',
        ]);
        expect(run.code).toBe(0);
        // A year of the graph's calendar, as the service decides: not 12 months.
        expect(simulate.mock.calls[0]![0].timeAdvanceMonths).toBeUndefined();
      } finally {
        simulate.mockRestore();
      }
    });

    it('refuses to export a graph that does not exist, and writes no file (#92)', async () => {
      const file = path.join(tempDir, 'missing.json');
      const result = await cli(['export', 'no-such-graph', '-o', file, '--direct', '--json']);
      expect(result.code).toBe(ExitCode.NOT_FOUND);
      expect(fs.existsSync(file)).toBe(false);
    });

    it('names the mode a refusal happened in, the remote one too (#92)', async () => {
      // Refused by the CLI before it reaches the daemon (an era label needs an epoch year).
      const remote = await cli([
        'graph',
        'create',
        'World',
        '--era-label',
        'AR',
        '--url',
        'http://127.0.0.1:9',
        '--json',
      ]);
      expect(remote.code).toBe(ExitCode.VALIDATION_FAILED);
      expect(remote.body.meta.mode).toBe('remote');
      const direct = await cli(['graph', 'create', 'World', '--era-label', 'AR', '--direct', '--json']);
      expect(direct.body.meta.mode).toBe('direct');
    });

    it('takes the graph with -g on validate and export, as every other command does (#92)', async () => {
      expect((await cli(['validate', '-g', testGraphId, '--direct', '--json'])).code).toBe(ExitCode.SUCCESS);
      const exported = await cli(['export', '-g', testGraphId, '--format', 'json', '--direct', '--json']);
      expect(exported.code).toBe(ExitCode.SUCCESS);
      expect(JSON.stringify(exported.body.data)).toContain(testGraphId);
      // Two different graphs is a mistake, not a choice.
      expect((await cli(['export', testGraphId, '-g', 'another', '--direct', '--json'])).code).toBe(
        ExitCode.VALIDATION_FAILED
      );
    });

    it('takes an event description as --description on add, as update does, and the older --desc (#92)', async () => {
      const base = [
        'event',
        'add',
        '-g',
        testGraphId,
        '-t',
        '1900-01-01',
        '-a',
        'A',
        '--target',
        'B',
        '--direct',
        '--json',
      ];
      expect((await cli([...base, '--description', 'Spelled out'])).code).toBe(ExitCode.SUCCESS);
      expect((await cli([...base, '-d', 'Short flag'])).code).toBe(ExitCode.SUCCESS);
      expect((await cli([...base, '--desc', 'Older spelling'])).code).toBe(ExitCode.SUCCESS);
      expect((await engine.listEvents(testGraphId)).map((event) => event.description).sort()).toEqual([
        'Older spelling',
        'Short flag',
        'Spelled out',
      ]);
    });

    it('executes export command via CLI runner to stdout', async () => {
      const exitCode = await runCLI(
        ['node', 'althistory', 'export', testGraphId, '--format', 'json', '--direct', '--json'],
        noApp
      );

      expect(exitCode).toBe(ExitCode.SUCCESS);
    });
  });
});
