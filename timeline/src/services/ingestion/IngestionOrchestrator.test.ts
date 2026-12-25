/**
 * Tests for the ingestion orchestrator: extraction dispatch, review storage,
 * validation gating, selection/edits, and conversion into the import path.
 */

import { describe, it, expect, vi } from 'vitest';
import { type WorldCalendarSet, formatInWorld } from '@althistory/calendar';
import {
  ImportExecutor,
  IngestionJobNotFoundError,
  IngestionJobStateError,
  IngestionOrchestrator,
  IngestionValidationError,
  selectForImport,
  toAlthistoryExport,
  validateExtraction,
} from './IngestionOrchestrator';
import { TextExtractor } from './TextExtractor';
import { TEXT_LIMITS } from '../../utils/inputLimits';
import {
  ExtractedArc,
  ExtractedEvent,
  ExtractedRelationship,
  ExtractionResult,
  Extractor,
  TextExtractionInput,
  WikidataExtractionInput,
  WikipediaExtractionInput,
} from './types';
import { ImportOptions, ImportResult, ImportService } from '../ImportService';
import { AlthistoryExport, ExportMetadata } from '../ExportService';

function makeEvent(overrides: Partial<ExtractedEvent> = {}): ExtractedEvent {
  return {
    tempId: 'event-1',
    description: 'Event one',
    actor: 'Actor',
    target: 'Target',
    timestamp: '1066-10-14T00:00:00Z',
    confidence: 0.9,
    source: { type: 'text', extractedAt: '2020-01-01T00:00:00Z' },
    selected: true,
    edited: false,
    ...overrides,
  };
}

function makeArc(overrides: Partial<ExtractedArc> = {}): ExtractedArc {
  return {
    tempId: 'arc-1',
    name: 'Arc',
    description: 'An arc',
    start_time: '1066-01-01T00:00:00Z',
    end_time: '1067-01-01T00:00:00Z',
    level: 0,
    confidence: 0.8,
    source: { type: 'text', extractedAt: '2020-01-01T00:00:00Z' },
    selected: true,
    edited: false,
    ...overrides,
  };
}

function makeRelationship(overrides: Partial<ExtractedRelationship> = {}): ExtractedRelationship {
  return {
    tempId: 'rel-1',
    causeEventTempId: 'event-1',
    effectEventTempId: 'event-2',
    weight: 0.5,
    confidence: 0.7,
    reasoning: 'because',
    source: { type: 'text', extractedAt: '2020-01-01T00:00:00Z' },
    selected: true,
    ...overrides,
  };
}

function makeExtraction(overrides: Partial<ExtractionResult> = {}): ExtractionResult {
  return {
    events: [
      makeEvent(),
      makeEvent({ tempId: 'event-2', description: 'Event two', timestamp: '1066-12-25T00:00:00Z' }),
    ],
    arcs: [makeArc()],
    relationships: [makeRelationship()],
    sources: [
      {
        id: 'text-source',
        type: 'text-extraction',
        accessedAt: '2020-01-01T00:00:00Z',
        confidence: 0.9,
        entityIds: ['event-1', 'event-2'],
      },
    ],
    overallConfidence: 0.9,
    ...overrides,
  };
}

function makeImportExecutor(): ImportExecutor & { calls: Array<{ data: AlthistoryExport; options: ImportOptions }> } {
  const calls: Array<{ data: AlthistoryExport; options: ImportOptions }> = [];
  return {
    calls,
    initialize: vi.fn().mockResolvedValue(undefined),
    executeImport: vi.fn(async (data: AlthistoryExport, options: ImportOptions) => {
      calls.push({ data, options });
      return {
        success: true,
        graphId: options.graphId ?? 'created',
        graphVersion: 1,
        imported: {
          events: data.data.events.length,
          arcs: data.data.arcs.length,
          relationships: data.data.causalRelationships.length,
          pressures: 0,
        },
        created: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
        updated: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
        skipped: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
        deleted: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
        errors: [],
        warnings: [],
      } satisfies ImportResult;
    }),
  };
}

function makeOrchestrator(
  extraction: ExtractionResult = makeExtraction(),
  textExtractorOverride?: Extractor<TextExtractionInput>
) {
  const textExtractor: Extractor<TextExtractionInput> = textExtractorOverride ?? {
    sourceType: 'text',
    extract: vi.fn().mockResolvedValue(extraction),
  };
  const wikipediaExtractor: Extractor<WikipediaExtractionInput> = {
    sourceType: 'wikipedia',
    extract: vi.fn().mockResolvedValue(extraction),
  };
  const wikidataExtractor: Extractor<WikidataExtractionInput> = {
    sourceType: 'wikidata',
    extract: vi.fn().mockResolvedValue(extraction),
  };
  const importExecutor = makeImportExecutor();
  const orchestrator = new IngestionOrchestrator({
    extractors: { wikipedia: wikipediaExtractor, wikidata: wikidataExtractor, text: textExtractor },
    importExecutor,
    now: () => new Date('2021-01-01T00:00:00Z'),
    idFactory: () => 'job-1',
  });
  return { orchestrator, importExecutor, textExtractor };
}

describe('IngestionOrchestrator.ingest', () => {
  it('stores a review job and returns a preview', async () => {
    const { orchestrator, textExtractor } = makeOrchestrator();

    const preview = await orchestrator.ingest({ source: 'text', text: { text: 'anything' } });

    expect(textExtractor.extract).toHaveBeenCalledTimes(1);
    expect(preview.jobId).toBe('job-1');
    expect(preview.status).toBe('review');
    expect(preview.extraction.events).toHaveLength(2);
    expect(preview.validationIssues).toEqual([]);
    expect(orchestrator.getJob('job-1')?.status).toBe('review');
    expect(orchestrator.getJob('job-1')?.progress).toBe(100);
    expect(orchestrator.getPreview('job-1').jobId).toBe('job-1');
    expect(orchestrator.deleteJob('job-1')).toBe(true);
    expect(orchestrator.getJob('job-1')).toBeUndefined();
  });

  it('records a failed job when the extractor throws', async () => {
    const failingExtractor: Extractor<TextExtractionInput> = {
      sourceType: 'text',
      extract: vi.fn().mockRejectedValue(new Error('Extractor failure')),
    };
    const { orchestrator } = makeOrchestrator(makeExtraction(), failingExtractor);

    await expect(orchestrator.ingest({ source: 'text', text: { text: 'anything' } })).rejects.toThrow(
      'Extractor failure'
    );
    expect(orchestrator.getJob('job-1')?.status).toBe('failed');
  });

  it('dispatches to the extractor matching the request source', async () => {
    const { orchestrator } = makeOrchestrator();
    const wikipedia = (orchestrator as unknown as { extractors: { wikipedia: Extractor<WikipediaExtractionInput> } })
      .extractors.wikipedia;
    await orchestrator.ingest({
      source: 'wikipedia',
      wikipedia: { url: 'https://en.wikipedia.org/wiki/X' },
    });
    expect(wikipedia.extract).toHaveBeenCalledTimes(1);
  });
});

describe('IngestionOrchestrator.approve', () => {
  it('imports the selected entities through the import executor', async () => {
    const { orchestrator, importExecutor } = makeOrchestrator();
    const preview = await orchestrator.ingest({ source: 'text', text: { text: 'x' } });

    const result = await orchestrator.approve(preview.jobId, { targetGraphId: 'graph-1' });

    expect(result.success).toBe(true);
    expect(importExecutor.calls).toHaveLength(1);
    const [call] = importExecutor.calls;
    expect(call.options).toMatchObject({ graphId: 'graph-1', mode: 'merge', conflictResolution: 'skip' });
    expect(call.data.data.events).toHaveLength(2);
    expect(call.data.data.arcs).toHaveLength(1);
    expect(call.data.data.causalRelationships).toHaveLength(1);
    expect(call.data.metadata.graphId).toBe('graph-1');
    expect(call.data.metadata.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(call.data.provenance?.sources[0].type).toBe('text-extraction');
    expect(orchestrator.getJob(preview.jobId)?.status).toBe('imported');
  });

  it('restricts to the approved event ids and drops dangling relationships', async () => {
    const { orchestrator, importExecutor } = makeOrchestrator();
    const preview = await orchestrator.ingest({ source: 'text', text: { text: 'x' } });
    const [first] = preview.extraction.events;

    await orchestrator.approve(preview.jobId, {
      targetGraphId: 'graph-1',
      approvedEventIds: [first.tempId],
      approvedArcIds: [],
      approvedRelationshipIds: ['rel-1'],
    });

    const [call] = importExecutor.calls;
    expect(call.data.data.events.map((event) => event.id)).toEqual([first.tempId]);
    expect(call.data.data.causalRelationships).toHaveLength(0);
    expect(call.data.data.arcs).toHaveLength(0);
  });

  it('removes the graph it made for an approval the import refuses or fails', async () => {
    for (const fails of ['refuses', 'throws'] as const) {
      const { orchestrator, importExecutor } = makeOrchestrator();
      const preview = await orchestrator.ingest({ source: 'text', text: { text: 'x' } });
      vi.spyOn(importExecutor, 'executeImport').mockImplementation(async () => {
        if (fails === 'throws') throw new Error('disk full');
        return { success: false, errors: [] } as never;
      });
      const removed: string[] = [];
      const run = orchestrator.approve(preview.jobId, {}, undefined, undefined, {
        create: async () => 'made',
        release: async () => undefined,
        remove: async (id) => void removed.push(id),
      });
      await run.catch(() => undefined);
      expect(removed).toEqual(['made']);
      expect(orchestrator.getJob(preview.jobId)?.status).toBe('review');
    }
  });

  it('refuses a second approval while the first is being written', async () => {
    const { orchestrator, importExecutor } = makeOrchestrator();
    const preview = await orchestrator.ingest({ source: 'text', text: { text: 'x' } });
    const results = await Promise.allSettled([
      orchestrator.approve(preview.jobId, { targetGraphId: 'graph-1' }),
      orchestrator.approve(preview.jobId, { targetGraphId: 'graph-1' }),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(importExecutor.calls).toHaveLength(1);
  });

  it('applies reviewer edits before import', async () => {
    const { orchestrator, importExecutor } = makeOrchestrator();
    const preview = await orchestrator.ingest({ source: 'text', text: { text: 'x' } });

    await orchestrator.approve(preview.jobId, {
      targetGraphId: 'graph-1',
      edits: { 'event-1': { description: 'Edited description', actor: 'New Actor' } },
    });

    const [call] = importExecutor.calls;
    const event = call.data.data.events.find((entry) => entry.id === 'event-1');
    expect(event?.description).toBe('Edited description');
    expect(event?.actor).toBe('New Actor');
  });

  it("imports a reviewer's typed date as toISOString's spelling, with the precision the text states", async () => {
    for (const [typed, iso, precision] of [
      ['1870-02-14 09:30', '1870-02-14T09:30:00.000Z', undefined],
      ['1066-10-14T09:30+05', '1066-10-14T04:30:00.000Z', undefined],
      ['1066-10-14T09:30:00,5Z', '1066-10-14T09:30:00.500Z', undefined],
      ['1871-03', '1871-03-01T00:00:00.000Z', 'month'],
    ] as const) {
      const { orchestrator, importExecutor } = makeOrchestrator();
      const preview = await orchestrator.ingest({ source: 'text', text: { text: 'x' } });
      await orchestrator.approve(preview.jobId, {
        targetGraphId: 'graph-1',
        edits: { 'event-1': { timestamp: typed } },
      });
      const event = importExecutor.calls[0].data.data.events.find((entry) => entry.id === 'event-1');
      // What the import (and new Date() anywhere after it) reads as one instant on any server.
      expect(event?.timestamp, typed).toBe(iso);
      expect(event?.metadata?.datePrecision, typed).toBe(precision);
    }
  });

  it("refuses a reviewer's date in prose, as the review marks it, rather than read it in the server's zone", async () => {
    const { orchestrator, importExecutor } = makeOrchestrator();
    const preview = await orchestrator.ingest({ source: 'text', text: { text: 'x' } });
    await expect(
      orchestrator.approve(preview.jobId, {
        targetGraphId: 'graph-1',
        edits: { 'event-1': { timestamp: 'Feb 14 1870' } },
      })
    ).rejects.toThrow();
    expect(importExecutor.calls).toHaveLength(0);
  });

  it('rejects approval when the selected subset still has validation errors', async () => {
    const invalid = makeExtraction({
      events: [makeEvent({ actor: '' })],
      relationships: [],
      arcs: [],
    });
    const { orchestrator, importExecutor } = makeOrchestrator(invalid);
    const preview = await orchestrator.ingest({ source: 'text', text: { text: 'x' } });

    await expect(orchestrator.approve(preview.jobId, { targetGraphId: 'g' })).rejects.toBeInstanceOf(
      IngestionValidationError
    );
    expect(importExecutor.calls).toHaveLength(0);
  });

  it('refuses, in review, an edit that leaves an arc no length, and keeps the job for another try (fourth review)', async () => {
    const { orchestrator, importExecutor } = makeOrchestrator();
    const preview = await orchestrator.ingest({ source: 'text', text: { text: 'x' } });
    const [arc] = preview.extraction.arcs;

    await expect(
      orchestrator.approve(preview.jobId, {
        targetGraphId: 'g',
        edits: { [arc!.tempId]: { end_time: arc!.start_time } },
      })
    ).rejects.toBeInstanceOf(IngestionValidationError);
    expect(importExecutor.calls).toHaveLength(0);
    expect(orchestrator.getJob(preview.jobId)?.status).toBe('review');
  });

  it('allows an edit to fix a validation error', async () => {
    const invalid = makeExtraction({ events: [makeEvent({ actor: '' })], relationships: [], arcs: [] });
    const { orchestrator, importExecutor } = makeOrchestrator(invalid);
    const preview = await orchestrator.ingest({ source: 'text', text: { text: 'x' } });

    await orchestrator.approve(preview.jobId, {
      targetGraphId: 'g',
      edits: { 'event-1': { actor: 'Fixed' } },
    });

    expect(importExecutor.calls).toHaveLength(1);
  });

  it('throws for an unknown job', async () => {
    const { orchestrator } = makeOrchestrator();
    await expect(orchestrator.approve('missing', {})).rejects.toBeInstanceOf(IngestionJobNotFoundError);
  });

  it('refuses to approve the same job twice', async () => {
    const { orchestrator, importExecutor } = makeOrchestrator();
    const preview = await orchestrator.ingest({ source: 'text', text: { text: 'x' } });

    await orchestrator.approve(preview.jobId, { targetGraphId: 'graph-1' });

    await expect(orchestrator.approve(preview.jobId, { targetGraphId: 'graph-1' })).rejects.toBeInstanceOf(
      IngestionJobStateError
    );
    expect(importExecutor.calls).toHaveLength(1);
  });

  it('excludes an unselected invalid row from a default approve', async () => {
    // Real TextExtractor: the second sentence has a date but no nameable entity,
    // so the event is emitted unselected. Approving without naming ids must import
    // the first row and not fail the whole job on the second row's empty actor.
    const { orchestrator } = makeOrchestrator(makeExtraction(), new TextExtractor());

    const preview = await orchestrator.ingest({
      source: 'text',
      text: { text: 'William conquered England on 14 October 1066. the town fell on 3 September 1939.' },
    });
    expect(preview.extraction.events).toHaveLength(2);
    expect(preview.extraction.events.map((event) => event.selected)).toEqual([true, false]);
    expect(preview.validationIssues.some((issue) => issue.severity === 'error')).toBe(true);

    const result = await orchestrator.approve(preview.jobId, { targetGraphId: 'graph-1' });

    expect(result.success).toBe(true);
    expect(orchestrator.getJob(preview.jobId)?.status).toBe('imported');
  });
});

describe('IngestionOrchestrator job ownership', () => {
  it('hides a job from every key except the one that created it', async () => {
    const { orchestrator, importExecutor } = makeOrchestrator();
    const preview = await orchestrator.ingest({ source: 'text', text: { text: 'x' } }, undefined, 'key-a');

    expect(orchestrator.getJob(preview.jobId, 'key-a')).toBeDefined();
    expect(orchestrator.getJob(preview.jobId, 'key-b')).toBeUndefined();
    expect(orchestrator.getJob(preview.jobId)).toBeUndefined();
    expect(() => orchestrator.getPreview(preview.jobId, 'key-b')).toThrow(IngestionJobNotFoundError);
    expect(orchestrator.deleteJob(preview.jobId, 'key-b')).toBe(false);
    await expect(orchestrator.approve(preview.jobId, { targetGraphId: 'graph-1' }, 'key-b')).rejects.toBeInstanceOf(
      IngestionJobNotFoundError
    );
    expect(importExecutor.calls).toHaveLength(0);

    // The owner still can.
    expect(orchestrator.getPreview(preview.jobId, 'key-a').jobId).toBe(preview.jobId);
    expect(orchestrator.deleteJob(preview.jobId, 'key-a')).toBe(true);
  });
});

describe('validateExtraction', () => {
  it('flags missing required fields, invalid timestamps and dangling relationships', () => {
    const extraction = makeExtraction({
      events: [makeEvent({ actor: '', timestamp: 'not-a-date' })],
      relationships: [makeRelationship({ effectEventTempId: 'ghost' })],
    });

    const issues = validateExtraction(extraction);
    const errors = issues.filter((issue) => issue.severity === 'error');
    expect(errors.some((issue) => issue.message.includes('actor'))).toBe(true);
    expect(errors.some((issue) => issue.message.includes('timestamp'))).toBe(true);
    expect(errors.some((issue) => issue.message.includes('effect event'))).toBe(true);
  });

  it('flags an arc or an event dated in prose, which the server would otherwise read in its own zone', () => {
    const extraction = makeExtraction({
      events: [makeEvent({ timestamp: 'Feb 14 1870' })],
      relationships: [],
      arcs: [makeArc({ start_time: 'January 1870', end_time: '1871-01-01T00:00:00Z' })],
    });
    const errors = validateExtraction(extraction).filter((issue) => issue.severity === 'error');
    expect(errors.some((issue) => issue.entityType === 'event' && issue.message.includes('timestamp'))).toBe(true);
    expect(errors.some((issue) => issue.entityType === 'arc' && issue.message.includes('valid timestamps'))).toBe(true);
  });

  it('flags an arc that does not last, or whose level is not a whole number, as the importer does (fourth review)', () => {
    const extraction = makeExtraction({
      events: [],
      relationships: [],
      arcs: [
        makeArc({ tempId: 'a-instant', start_time: '1066-01-01T00:00:00Z', end_time: '1066-01-01T00:00:00Z' }),
        makeArc({ tempId: 'a-half', level: 0.5 }),
      ],
    });
    const errors = validateExtraction(extraction).filter((issue) => issue.severity === 'error');
    expect(errors.some((issue) => issue.entityTempId === 'a-instant' && /same instant/.test(issue.message))).toBe(true);
    expect(errors.some((issue) => issue.entityTempId === 'a-half' && /non-negative integer/.test(issue.message))).toBe(
      true
    );
  });

  it('flags an arc whose start is after its end', () => {
    const extraction = makeExtraction({
      events: [],
      relationships: [],
      arcs: [makeArc({ start_time: '1067-01-01T00:00:00Z', end_time: '1066-01-01T00:00:00Z' })],
    });
    const errors = validateExtraction(extraction).filter((issue) => issue.severity === 'error');
    expect(errors.some((issue) => issue.message.includes('after end_time'))).toBe(true);
  });

  it('flags text over the limits every write door applies, so approval cannot store it (#86)', () => {
    const extraction = makeExtraction({
      events: [makeEvent({ description: 'd'.repeat(TEXT_LIMITS.description + 1) })],
      relationships: [makeRelationship({ reasoning: 'r'.repeat(TEXT_LIMITS.evidence + 1) })],
      arcs: [makeArc({ name: 'n'.repeat(TEXT_LIMITS.name + 1) })],
    });
    const errors = validateExtraction(extraction).filter((issue) => issue.severity === 'error');
    const flagged = (type: string, pattern: RegExp) =>
      errors.some((issue) => issue.entityType === type && pattern.test(issue.message));
    expect(flagged('event', /description is \d+ characters long/)).toBe(true);
    expect(flagged('arc', /name is \d+ characters long/)).toBe(true);
    expect(flagged('relationship', /evidence is \d+ characters long/)).toBe(true);
    expect(validateExtraction(makeExtraction()).filter((issue) => issue.severity === 'error')).toEqual([]);
  });
});

describe('toAlthistoryExport', () => {
  it('produces a checksum the import validator accepts', () => {
    const service = new ImportService({ dataDir: '/tmp/unused' });
    const extraction = makeExtraction();
    const exported = toAlthistoryExport(extraction, {
      graphId: 'graph-1',
      graphName: 'Test',
      now: () => new Date('2021-01-01T00:00:00Z'),
    });

    const metadata: ExportMetadata = exported.metadata;
    expect(metadata.checksum).toMatch(/^[0-9a-f]{64}$/);
    const error = service.validateChecksum({ metadata, data: exported.data });
    expect(error).toBeNull();
  });

  it('keeps a partial date partial in the stored metadata, and only then', () => {
    const extraction = makeExtraction();
    const [first] = extraction.events;
    extraction.events = [
      { ...first!, tempId: 'month', datePrecision: 'month' },
      { ...first!, tempId: 'day', datePrecision: 'day' },
    ];
    const exported = toAlthistoryExport(extraction, { graphId: 'g', graphName: 'T', now: () => new Date(0) });
    const [month, day] = exported.data.events;
    expect(month?.metadata).toMatchObject({ datePrecision: 'month' });
    expect(day?.metadata).not.toHaveProperty('datePrecision');
  });
});

describe('review edits in a world', () => {
  const VAEL: WorldCalendarSet = {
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

  it("reads an arc's edited end as the last moment of the month it names, as the API does", () => {
    const extraction = {
      events: [],
      arcs: [
        {
          tempId: 'a1',
          name: 'War',
          description: '',
          start_time: '',
          end_time: '',
          level: 0,
          confidence: 1,
          source: 'llm',
          selected: true,
          edited: false,
        },
      ],
      relationships: [],
      sources: [],
      overallConfidence: 1,
    } as unknown as Parameters<typeof selectForImport>[0];
    const selected = selectForImport(
      extraction,
      { edits: { a1: { start_time: 'Seedtide 312 AR', end_time: 'Seedtide 312 AR' } } } as never,
      VAEL
    );
    const arc = selected.arcs[0]!;
    expect(formatInWorld(VAEL, Date.parse(arc.start_time))).toBe('Seedtide 1, 312 AR');
    expect(formatInWorld(VAEL, Date.parse(arc.end_time))).toBe('Seedtide 30, 312 AR, 23:59');
  });

  it("reads the reviewer's dates with the calendars of the graph the review goes into, not the job's", async () => {
    const edits = { 'event-1': { timestamp: 'Thaw 4, 312 AR' } };
    // Extracted for no world, approved into Vael: the world's notation is read.
    const into = makeOrchestrator();
    const plainJob = await into.orchestrator.ingest({ source: 'text', text: { text: 'x' } });
    await into.orchestrator.approve(plainJob.jobId, { targetGraphId: 'vael', edits }, undefined, { calendar: VAEL });
    const event = into.importExecutor.calls[0]!.data.data.events.find((entry) => entry.id === 'event-1');
    expect(formatInWorld(VAEL, Date.parse(event!.timestamp))).toBe('Thaw 4, 312 AR');

    // Extracted for Vael, approved into a plain graph: the same text is refused.
    const out = makeOrchestrator();
    const worldJob = await out.orchestrator.ingest({ source: 'text', text: { text: 'x' } }, { calendar: VAEL });
    await expect(
      out.orchestrator.approve(worldJob.jobId, { targetGraphId: 'plain', edits }, undefined, { calendar: undefined })
    ).rejects.toThrow();
    expect(out.importExecutor.calls).toHaveLength(0);
  });
});

describe('validating an extraction for a world', () => {
  it('refuses a Gregorian month the reviewer typed, and calls no world date future', () => {
    const extraction = {
      events: [
        {
          tempId: 'e1',
          description: 'A',
          actor: 'A',
          target: 'B',
          timestamp: '1871-03',
          confidence: 1,
          source: { type: 'llm' },
          selected: true,
          edited: true,
        },
        {
          tempId: 'e2',
          description: 'B',
          actor: 'A',
          target: 'B',
          timestamp: '2358-11-19T06:00:00.000Z',
          confidence: 1,
          source: { type: 'llm' },
          selected: true,
          edited: false,
        },
      ],
      arcs: [],
      relationships: [],
      sources: [],
      overallConfidence: 1,
    } as unknown as Parameters<typeof validateExtraction>[0];
    const world: WorldCalendarSet = {
      version: 2,
      dayLength: 86_400,
      primary: 'r',
      calendars: [
        { id: 'r', name: 'R', parts: [{ name: 'Thaw', days: 30 }], epoch: 0, eras: [{ label: 'AR', from: 1 }] },
      ],
    };
    const issues = validateExtraction(extraction, world);
    expect(issues.filter((issue) => issue.severity === 'error').map((issue) => issue.entityTempId)).toEqual(['e1']);
    expect(issues.some((issue) => /future/.test(issue.message))).toBe(false);
    // Without a world, the same month is read (and the far date is future).
    const plain = validateExtraction(extraction);
    expect(plain.filter((issue) => issue.severity === 'error')).toEqual([]);
  });
});
