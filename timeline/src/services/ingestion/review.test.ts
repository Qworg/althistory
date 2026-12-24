/** Approving a review, and keeping it across a restart (#176). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ImportExecutor, FileIngestionJobStore, IngestionOrchestrator } from './IngestionOrchestrator';
import { TextExtractor } from './TextExtractor';
import type { Extractor, WikidataExtractionInput, WikipediaExtractionInput } from './types';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

const unused = { sourceType: 'wikipedia' as const, extract: vi.fn() };
function setUp(file?: string, held: Array<{ description: string; timestamp: string }> = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-'));
  dirs.push(dir);
  const jobs = file ?? path.join(dir, 'ingestion-jobs.json');
  const executeImport = vi.fn(async () => ({ success: true, warnings: [] }) as never);
  const orchestrator = new IngestionOrchestrator({
    extractors: {
      wikipedia: unused as unknown as Extractor<WikipediaExtractionInput>,
      wikidata: unused as unknown as Extractor<WikidataExtractionInput>,
      text: new TextExtractor(),
    },
    importExecutor: { initialize: async () => undefined, executeImport } as ImportExecutor,
    jobStore: new FileIngestionJobStore(jobs),
    existingEvents: async () => held,
  });
  return { orchestrator, executeImport, jobs };
}

const TEXT = 'William conquered England on 14 October 1066.';
const request = { source: 'text' as const, text: { text: TEXT } };

describe('approving a review', () => {
  it('imports nothing for an empty list, and keeps the job', async () => {
    const { orchestrator, executeImport } = setUp();
    const { jobId } = await orchestrator.ingest(request);
    await expect(orchestrator.approve(jobId, { approvedEventIds: [] })).rejects.toThrow('Nothing was chosen');
    expect(executeImport).not.toHaveBeenCalled();
    expect(orchestrator.getJob(jobId)?.status).toBe('review');
  });

  it('refuses ids the review does not hold', async () => {
    const { orchestrator } = setUp();
    const { jobId } = await orchestrator.ingest(request);
    await expect(orchestrator.approve(jobId, { approvedEventIds: ['nope'] })).rejects.toThrow(/no entity.*nope/);
    expect(orchestrator.getJob(jobId)?.status).toBe('review');
  });

  it('warns when what was imported is already in the graph', async () => {
    const { orchestrator } = setUp(undefined, [
      { description: 'William conquered England.', timestamp: '1066-10-14T00:00:00.000Z' },
    ]);
    const { jobId, extraction } = await orchestrator.ingest(request);
    extraction.events[0]!.description = 'William conquered England.';
    const result = await orchestrator.approve(jobId, { targetGraphId: 'g' });
    expect(result.warnings.map((warning) => warning.code)).toEqual(['ALREADY_IN_GRAPH']);
  });

  it('keeps a review across a restart, for the key that made it', async () => {
    const first = setUp();
    const { jobId } = await first.orchestrator.ingest(request, undefined, 'key-a');
    const second = setUp(first.jobs);
    expect(second.orchestrator.getJob(jobId, 'key-b')).toBeUndefined();
    await second.orchestrator.approve(jobId, {}, 'key-a');
    expect(second.executeImport).toHaveBeenCalledOnce();
    expect(setUp(first.jobs).orchestrator.getJob(jobId, 'key-a')?.status).toBe('imported');
  });
});
