/** Approving a review, and keeping it across a restart (#176). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ImportExecutor,
  FileIngestionJobStore,
  InMemoryIngestionJobStore,
  IngestionJob,
  IngestionJobStore,
  IngestionOrchestrator,
} from './IngestionOrchestrator';
import { TextExtractor } from './TextExtractor';
import { forgetGraphWrites, withGraphWrite } from '../../utils/graphWriteLock';
import type { Extractor, WikidataExtractionInput, WikipediaExtractionInput } from './types';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

const unused = { sourceType: 'wikipedia' as const, extract: vi.fn() };
function setUp(
  file?: string | IngestionJobStore,
  held: Array<{ description: string; timestamp: string }> = [],
  graphKept?: (graphId: string) => Promise<boolean>
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-'));
  dirs.push(dir);
  const jobs = typeof file === 'string' ? file : path.join(dir, 'ingestion-jobs');
  const executeImport = vi.fn(async () => ({ success: true, warnings: [] }) as never);
  const orchestrator = new IngestionOrchestrator({
    extractors: {
      wikipedia: unused as unknown as Extractor<WikipediaExtractionInput>,
      wikidata: unused as unknown as Extractor<WikidataExtractionInput>,
      text: new TextExtractor(),
    },
    importExecutor: { initialize: async () => undefined, executeImport } as ImportExecutor,
    jobStore: typeof file === 'object' ? file : new FileIngestionJobStore(jobs),
    existingEvents: async () => held,
    graphKept,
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

describe('a review is imported once', () => {
  it('refuses a second approval while the first is writing', async () => {
    const { orchestrator, executeImport } = setUp();
    const { jobId } = await orchestrator.ingest(request);
    const [first, second] = await Promise.allSettled([
      orchestrator.approve(jobId, {}),
      orchestrator.approve(jobId, {}),
    ]);
    expect(first.status).toBe('fulfilled');
    expect(second).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('already being') } });
    expect(executeImport).toHaveBeenCalledOnce();
  });

  it('asks for confirmation after a restart cut an import off', async () => {
    const first = setUp();
    const { jobId } = await first.orchestrator.ingest(request);
    // The server "stops" while the import is under way.
    first.executeImport.mockImplementation(() => new Promise(() => undefined));
    void first.orchestrator.approve(jobId, {});
    const second = setUp(first.jobs);
    expect(second.orchestrator.getJob(jobId)).toMatchObject({ status: 'review', interrupted: true });
    await expect(second.orchestrator.approve(jobId, {})).rejects.toThrow(/may already have been imported/);
    expect(second.executeImport).not.toHaveBeenCalled();
    await second.orchestrator.approve(jobId, { confirmReimport: true });
    expect(second.executeImport).toHaveBeenCalledOnce();
    expect(second.orchestrator.getJob(jobId)?.status).toBe('imported');
  });

  it('keeps the review when the import throws', async () => {
    const { orchestrator, executeImport } = setUp();
    const { jobId } = await orchestrator.ingest(request);
    executeImport.mockRejectedValueOnce(new Error('disk full'));
    await expect(orchestrator.approve(jobId, {})).rejects.toThrow('disk full');
    expect(orchestrator.getJob(jobId)?.status).toBe('review');
  });
});

describe('saved reviews are bounded', () => {
  const job = (id: string, updatedAt: string, description = 'x'): IngestionJob => ({
    id,
    source: 'text',
    status: 'review',
    createdAt: updatedAt,
    updatedAt,
    validationIssues: [],
    extraction: {
      events: [],
      arcs: [],
      relationships: [],
      sources: [{ id: description, type: 'text-extraction', accessedAt: updatedAt, confidence: 1, entityIds: [] }],
      overallConfidence: 0,
    },
  });
  const directory = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-'));
    dirs.push(dir);
    return dir;
  };
  const NOW = '2026-01-01T00:00:00.000Z';

  it('drops a week-old job when it is read or another is written, not only at startup', () => {
    const dir = directory();
    let now = new Date(NOW);
    const store = new FileIngestionJobStore(dir, 200, () => now);
    store.set(job('a', NOW));
    store.set(job('b', NOW));
    now = new Date('2026-01-09T00:00:00.000Z');
    expect(store.get('a')).toBeUndefined();
    store.set(job('c', now.toISOString()));
    expect(fs.readdirSync(dir)).toEqual(['c.json']);
  });

  it('writes one file per job, and keeps under its byte cap', () => {
    const dir = directory();
    const store = new FileIngestionJobStore(dir, 200, () => new Date(NOW), 3000);
    store.set(job('a', NOW, 'a'.repeat(1000)));
    const written = fs.statSync(path.join(dir, 'a.json')).mtimeMs;
    store.set(job('b', NOW, 'b'.repeat(1000)));
    expect(fs.statSync(path.join(dir, 'a.json')).mtimeMs).toBe(written);
    store.set(job('c', NOW, 'c'.repeat(1000)));
    expect(fs.readdirSync(dir).sort()).toEqual(['b.json', 'c.json']);
    expect(store.get('a')).toBeUndefined();
  });

  it.each(['[null]', '[{}]', 'null', '{}', '{"id":"bad","status":"review"}', 'not json', ''])(
    'starts whatever a file holds (%j), and sets it aside',
    (contents) => {
      const dir = directory();
      fs.writeFileSync(path.join(dir, 'bad.json'), contents);
      new FileIngestionJobStore(dir, 200, () => new Date(NOW)).set(job('good', NOW));
      expect(new FileIngestionJobStore(dir, 200, () => new Date(NOW)).get('good')).toBeDefined();
      expect(fs.readFileSync(path.join(dir, 'bad.json.bad'), 'utf8')).toBe(contents);
    }
  );

  it('forgets the text once it is imported', async () => {
    const { orchestrator, jobs } = setUp();
    const { jobId } = await orchestrator.ingest(request);
    await orchestrator.approve(jobId, {});
    expect(orchestrator.getJob(jobId)?.extraction.events).toEqual([]);
    expect(fs.readFileSync(path.join(jobs, `${jobId}.json`), 'utf8')).not.toContain('William');
  });
});

describe('an approval into a graph that is being written', () => {
  it('waits its turn, and says what it repeats of what is there by then', async () => {
    const held: Array<{ description: string; timestamp: string }> = [];
    const { orchestrator, executeImport } = setUp(undefined, held);
    const { jobId, extraction } = await orchestrator.ingest(request);
    let release!: () => void;
    const busy = withGraphWrite('there', () => new Promise<void>((resolve) => (release = resolve)));
    const approved = orchestrator.approve(jobId, { targetGraphId: 'there' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(executeImport).not.toHaveBeenCalled();
    const [{ description, timestamp }] = extraction.events;
    held.push({ description, timestamp });
    release();
    await busy;
    expect((await approved).warnings).toMatchObject([{ code: 'ALREADY_IN_GRAPH' }]);
  });
});

describe('an approval into a new graph', () => {
  const newGraph = () => ({
    create: vi.fn(async () => 'made'),
    release: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  });
  const approve = (orchestrator: IngestionOrchestrator, jobId: string, graph: ReturnType<typeof newGraph>) =>
    orchestrator.approve(jobId, {}, undefined, undefined, graph);

  it('shows the graph only once the import has succeeded', async () => {
    const { orchestrator, executeImport } = setUp();
    const { jobId } = await orchestrator.ingest(request);
    const graph = newGraph();
    executeImport.mockImplementation(async () => {
      expect(graph.release).not.toHaveBeenCalled();
      return { success: true, warnings: [] } as never;
    });
    await approve(orchestrator, jobId, graph);
    expect(graph.release).toHaveBeenCalledWith('made');
    expect(graph.remove).not.toHaveBeenCalled();
  });

  it('removes a graph it cannot show, and keeps the review', async () => {
    const { orchestrator } = setUp();
    const { jobId } = await orchestrator.ingest(request);
    const graph = newGraph();
    graph.release.mockRejectedValue(new Error('gone'));
    await expect(approve(orchestrator, jobId, graph)).rejects.toThrow('gone');
    expect(graph.remove).toHaveBeenCalledWith('made');
    expect(orchestrator.getJob(jobId)?.status).toBe('review');
  });

  /** A server that stopped while importing into a new graph, or before it had made one. */
  async function cutOff(at: 'create' | 'import') {
    const first = setUp();
    const { jobId } = await first.orchestrator.ingest(request);
    const graph = newGraph();
    const never = (): Promise<never> => new Promise(() => undefined);
    if (at === 'create') graph.create.mockImplementation(never);
    else first.executeImport.mockImplementation(never);
    void approve(first.orchestrator, jobId, graph);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // What the stopped server held goes with it.
    forgetGraphWrites();
    return { jobs: first.jobs, jobId };
  }

  it('needs no confirmation once the start-up sweep has removed the half-made graph', async () => {
    const { jobs, jobId } = await cutOff('import');
    const second = setUp(jobs, [], async () => false);
    await approve(second.orchestrator, jobId, newGraph());
    expect(second.orchestrator.getJob(jobId)?.status).toBe('imported');
  });

  it('needs confirmation when the graph is there', async () => {
    const { jobs, jobId } = await cutOff('import');
    const second = setUp(jobs, [], async (id) => id === 'made');
    await expect(approve(second.orchestrator, jobId, newGraph())).rejects.toThrow(/may already have been/);
  });

  it('needs none when the server stopped before there was a graph', async () => {
    const { jobs, jobId } = await cutOff('create');
    const second = setUp(jobs, [], async () => true);
    await approve(second.orchestrator, jobId, newGraph());
    expect(second.executeImport).toHaveBeenCalledOnce();
  });
});

describe('a saved review after the second review', () => {
  // An import that never ends holds its graph.
  afterEach(() => forgetGraphWrites());

  it('says an imported job is imported, and keeps a running import when the store is full', async () => {
    const jobs = new InMemoryIngestionJobStore(2);
    const { orchestrator, executeImport } = setUp(jobs);
    const first = await orchestrator.ingest(request);
    await orchestrator.approve(first.jobId, {});
    expect(orchestrator.getPreview(first.jobId).status).toBe('imported');

    const second = await orchestrator.ingest(request);
    executeImport.mockImplementation(() => new Promise(() => undefined));
    void orchestrator.approve(second.jobId, {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    for (let i = 0; i < 3; i += 1) await orchestrator.ingest(request);
    expect(orchestrator.getJob(second.jobId)?.status).toBe('importing');
  });

  it('lists no job past its week', async () => {
    let now = new Date();
    const jobs = new InMemoryIngestionJobStore(10, () => now);
    const { orchestrator } = setUp(jobs);
    await orchestrator.ingest(request);
    now = new Date(now.getTime() + 9 * 86_400_000);
    expect(orchestrator.listJobs()).toEqual([]);
  });

  it('keeps the import error when the new graph cannot be removed', async () => {
    const { orchestrator, executeImport } = setUp();
    const { jobId } = await orchestrator.ingest(request);
    executeImport.mockRejectedValue(new Error('disk full'));
    const graph = {
      create: async () => 'made',
      release: async () => undefined,
      remove: async () => {
        throw new Error('cannot remove');
      },
    };
    await expect(orchestrator.approve(jobId, {}, undefined, undefined, graph)).rejects.toThrow('disk full');
    expect(orchestrator.getJob(jobId)?.status).toBe('review');
  });
});

describe('text over the limit', () => {
  it('is refused before the model is asked', async () => {
    const extractEvents = vi.fn();
    const extractor = new TextExtractor({ llmClient: { extractEvents } as never });
    await expect(extractor.extract({ text: 'a'.repeat(600_000) })).rejects.toThrow(/too long.*in parts/);
    expect(extractEvents).not.toHaveBeenCalled();
  });
});
