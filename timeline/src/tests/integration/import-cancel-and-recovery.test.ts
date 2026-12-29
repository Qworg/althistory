/**
 * An import job against a cancel at every point (#157) and against a server
 * that dies under it (#173), with the live store it writes, in local mode.
 *
 * A "kill" is a second container started on the data directory of one that is
 * abandoned, its import stuck for good at the point under test: nothing of it
 * runs again, as after `kill -9`.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { ImportService, type ImportMode, type ImportServiceConfig } from '@/services/ImportService';
import type { AlthistoryExport } from '@/services/ExportService';
import type { VersionRepository } from '@/repositories/VersionRepository';
import { forgetGraphWrites } from '@/utils/graphWriteLock';

const MODES: ImportMode[] = ['create-new', 'merge', 'replace'];

describe('an import job that is cancelled, or whose server dies', () => {
  let container: Container;
  let dataDir: string;
  let service: ImportService;
  const services: ImportService[] = [];
  const saved: Record<string, string | undefined> = {};

  const boot = async (): Promise<void> => {
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
  };
  const makeService = async (config: Partial<ImportServiceConfig> = {}): Promise<ImportService> => {
    const made = new ImportService({
      dataDir,
      onHeadReplaced: async (graphId, reason, control) => {
        await container.liveStoreSyncService.materialize(graphId, reason, control);
      },
      clearLiveStore: (graphId) => container.removeLiveStore(graphId),
      ...config,
    });
    await made.initialize();
    services.push(made);
    return made;
  };
  /** Abandon the running container, and start another on its files. */
  const restart = async (): Promise<void> => {
    container.jobService.stop();
    container.jobRepository.stop();
    container.rateLimitService.stop();
    forgetGraphWrites();
    await boot();
    service = await makeService();
  };

  beforeAll(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'import-cancel-'));
    const env = {
      LOCAL_EXECUTION_ENABLED: 'true',
      LOCAL_DATA_DIR: dataDir,
      LOCAL_GRAPH_FILE: 'import-cancel.json',
      LOCAL_BACKUP_ENABLED: 'false',
    };
    for (const [name, value] of Object.entries(env)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
    await boot();
    service = await makeService();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    for (const made of services) clearInterval(made['cleanupInterval'] as never);
    await cleanupContainer();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  const documentOf = (count: number, prefix: string): AlthistoryExport =>
    ({
      version: '1.0',
      metadata: {
        graphId: 'elsewhere',
        graphName: `Imported ${prefix}`,
        exportedAt: '2024-01-01T00:00:00.000Z',
        sourceVersion: '1.0.0',
        graphVersion: 0,
      },
      data: {
        events: Array.from({ length: count }, (_, i) => ({
          id: `${prefix}-${i}`,
          description: `Event ${i}`,
          actor: 'Actor',
          target: 'Target',
          timestamp: '1900-01-01T00:00:00.000Z',
        })),
        arcs: [],
        causalRelationships: [],
        inferredPressures: [],
      },
    }) as unknown as AlthistoryExport;

  const target = async (): Promise<string> => {
    const made = await service.executeImport(documentOf(3, 'old'), { mode: 'create-new', conflictResolution: 'skip' });
    expect(made.success).toBe(true);
    return made.graphId;
  };
  const liveIds = async (graphId: string): Promise<string[]> => {
    const { eventRepository } = await container.graphScopedRepositories(graphId);
    return (await eventRepository.findAll()).map((event) => event.id).sort();
  };
  /** Everything an import could change: the graphs there are, hidden ones too, and what each holds. */
  const everything = async (): Promise<unknown> => {
    const [listed, hidden] = await Promise.all([
      container.graphRepository.findAll({ limit: 1000 }),
      container.graphRepository.findAll({ limit: 1000, status: 'copying' }),
    ]);
    const graphs = [];
    for (const graph of listed.graphs) {
      graphs.push({
        id: graph.id,
        metadata: graph.metadata,
        versions: (await container.graphRepository.getVersionHistory(graph.id)).total,
        head: (await container.graphRepository.getHeadIds(graph.id, 'event')).sort(),
        live: await liveIds(graph.id),
      });
    }
    return {
      graphs: graphs.sort((a, b) => a.id.localeCompare(b.id)),
      hidden: hidden.graphs.map((graph) => graph.id),
      active: (await container.graphRepository.getActiveGraph())?.id,
    };
  };
  const versionsOf = (made: ImportService): VersionRepository => made['graphRepository']['versionRepository'];

  describe.each(MODES)('mode %s', (mode) => {
    it('cancelled while it writes, it ends cancelled and changes nothing', async () => {
      const graphId = await target();
      const before = await everything();

      const store = vi.spyOn(versionsOf(service), 'storeObject');
      const { jobId, done } = await service.executeImportAsync(documentOf(150, 'new'), {
        ...(mode === 'create-new' ? {} : { graphId }),
        mode,
        conflictResolution: 'skip',
      });
      await vi.waitFor(() => expect(store.mock.calls.length).toBeGreaterThan(20), { interval: 1 });
      expect((await service.getImportJob(jobId))?.cancellable).toBe(true);
      expect(service.cancelImport(jobId)).toBe('cancelling');
      expect(await service.getImportJob(jobId)).toMatchObject({ cancellable: false, cancelling: true });
      await done;

      const job = await service.getImportJob(jobId);
      expect(job).toMatchObject({ status: 'cancelled', cancellable: false });
      expect(job?.result).toBeUndefined();
      expect(store.mock.calls.length).toBeLessThan(150);
      expect(await everything()).toEqual(before);
    });

    it('once it records its result, a cancel is too late and it ends completed', async () => {
      const graphId = await target();
      const answers: string[] = [];
      let jobId = '';
      if (mode === 'create-new') {
        const repository = service['graphRepository'];
        const activate = repository.activate.bind(repository);
        vi.spyOn(repository, 'activate').mockImplementation(async (id) => {
          answers.push(service.cancelImport(jobId));
          return activate(id);
        });
      } else {
        const versions = versionsOf(service);
        const storeRef = versions['storeVersionRef'].bind(versions);
        const storing = versions as unknown as { storeVersionRef(...args: never[]): Promise<void> };
        vi.spyOn(storing, 'storeVersionRef').mockImplementation(async (...args) => {
          answers.push(service.cancelImport(jobId));
          return (storeRef as (...a: never[]) => Promise<void>)(...args);
        });
      }
      const started = await service.executeImportAsync(documentOf(20, 'new'), {
        ...(mode === 'create-new' ? {} : { graphId }),
        mode,
        conflictResolution: 'skip',
      });
      jobId = started.jobId;
      await started.done;

      expect(answers).toEqual(['too-late']);
      const job = await service.getImportJob(jobId);
      expect(job).toMatchObject({ status: 'completed', result: { success: true, imported: { events: 20 } } });
      const written = job!.result!.graphId;
      expect(await liveIds(written)).toHaveLength(mode === 'merge' ? 23 : 20);
      expect((await container.graphRepository.findById(written))?.status).toBe('active');
      expect(service.cancelImport(jobId)).toBe('not-running');
    });

    it('a server that dies before it records its result leaves nothing, and the job says so at the next start', async () => {
      const graphId = await target();
      const before = await everything();
      const versions = versionsOf(service);
      const stuck = new Promise<void>(() => undefined);
      if (mode === 'create-new') service['graphRepository'].activate = () => stuck as never;
      else versions['storeVersionRef'] = () => stuck;
      const { jobId } = await service.executeImportAsync(documentOf(20, 'new'), {
        ...(mode === 'create-new' ? {} : { graphId }),
        mode,
        conflictResolution: 'skip',
      });
      await vi.waitFor(async () => {
        const file = await fs.readFile(path.join(dataDir, 'jobs', `${jobId}.json`), 'utf8');
        expect(file).toContain('can no longer be cancelled');
      });

      await restart();
      expect(await service.getImportJob(jobId)).toMatchObject({
        status: 'failed',
        error: expect.stringContaining('nothing was imported'),
        cancellable: false,
      });
      expect(await everything()).toEqual(before);
    });

    it('a server that dies after it does so has imported it, and the job and the counts say so', async () => {
      const graphId = await target();
      const stuck = new Promise<never>(() => undefined);
      const repository = service['graphRepository'];
      let reached = false;
      if (mode === 'create-new') {
        const activate = repository.activate.bind(repository);
        repository.activate = async (id) => {
          await activate(id);
          reached = true;
          return stuck;
        };
      } else {
        repository['refreshMetadata'] = () => {
          reached = true;
          return stuck;
        };
      }
      const { jobId } = await service.executeImportAsync(documentOf(20, 'new'), {
        ...(mode === 'create-new' ? {} : { graphId }),
        mode,
        conflictResolution: 'skip',
      });
      await vi.waitFor(() => expect(reached).toBe(true));

      await restart();
      const job = await service.getImportJob(jobId);
      expect(job).toMatchObject({ status: 'completed', result: { success: true, imported: { events: 20 } } });
      const written = job!.result!.graphId;
      const count = mode === 'merge' ? 23 : 20;
      expect(await liveIds(written)).toHaveLength(count);
      expect((await container.graphRepository.findById(written))?.metadata.eventCount).toBe(count);
    });
  });

  it('cancelled before it has begun, it imports nothing', async () => {
    const before = await everything();
    const { jobId, done } = await service.executeImportAsync(documentOf(5, 'new'), {
      mode: 'create-new',
      conflictResolution: 'skip',
    });
    expect(service.cancelImport(jobId)).toBe('cancelling');
    await done;
    expect((await service.getImportJob(jobId))?.status).toBe('cancelled');
    expect(await everything()).toEqual(before);
  });

  it('answers other work while it builds a new graph, and can be cancelled there', async () => {
    const before = await everything();
    const liveFiles = async (): Promise<string[]> =>
      (await fs.readdir(path.join(dataDir, 'graphs-live')).catch(() => [])).sort();
    const files = await liveFiles();
    let building: () => void = () => undefined;
    const begun = new Promise<void>((resolve) => (building = resolve));
    const slow = await makeService({
      onHeadReplaced: async (graphId, reason, control) => {
        building();
        await container.liveStoreSyncService.materialize(graphId, reason, control);
      },
    });
    const { jobId, done } = await slow.executeImportAsync(documentOf(2000, 'big'), {
      mode: 'create-new',
      conflictResolution: 'skip',
    });
    await begun;
    // A timer is served only if the build gives way: it used to hold the process until it was done.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(slow.cancelImport(jobId)).toBe('cancelling');
    await done;
    expect((await slow.getImportJob(jobId))?.status).toBe('cancelled');
    expect(await everything()).toEqual(before);
    expect(await liveFiles()).toEqual(files);
  });

  it('one that runs too long is stopped, and is not marked failed while it still writes', async () => {
    const before = await everything();
    const impatient = await makeService({ staleJobThresholdMs: -1 });
    const store = vi.spyOn(versionsOf(impatient), 'storeObject');
    const { jobId, done } = await impatient.executeImportAsync(documentOf(150, 'new'), {
      mode: 'create-new',
      conflictResolution: 'skip',
    });
    await vi.waitFor(() => expect(store.mock.calls.length).toBeGreaterThan(10), { interval: 1 });
    await impatient['cleanupStaleJobs']();
    expect((await impatient.getImportJob(jobId))?.status).toBe('processing');
    await done;
    expect(await impatient.getImportJob(jobId)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('Nothing was imported'),
    });
    expect(await everything()).toEqual(before);
  });

  it('one a shutdown stops ends failed, with nothing imported', async () => {
    const before = await everything();
    const closing = await makeService();
    const { jobId } = await closing.executeImportAsync(documentOf(150, 'new'), {
      mode: 'create-new',
      conflictResolution: 'skip',
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await closing.destroy();
    expect(await closing.getImportJob(jobId)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('The server stopped'),
    });
    expect(await everything()).toEqual(before);
  });

  it('one that was saved but whose graph could not be rebuilt is completed, and says so', async () => {
    const graphId = await target();
    const broken = await makeService({ onHeadReplaced: () => Promise.reject(new Error('the store is down')) });
    const { jobId, done } = await broken.executeImportAsync(documentOf(5, 'new'), {
      graphId,
      mode: 'merge',
      conflictResolution: 'skip',
    });
    await done;
    const job = await broken.getImportJob(jobId);
    expect(job?.status).toBe('completed');
    expect(job?.result?.warnings).toContainEqual(
      expect.objectContaining({
        code: 'LIVE_STORE_NOT_REBUILT',
        message: expect.stringContaining('saved as version 1'),
      })
    );
    expect(await container.graphRepository.getHeadIds(graphId, 'event')).toHaveLength(8);
  });

  it('the first graph of an empty installation is the active one when it is imported', async () => {
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'import-first-'));
    const first = await makeService({ dataDir: empty, onHeadReplaced: undefined, clearLiveStore: undefined });
    const made = await first.executeImport(documentOf(2, 'new'), { mode: 'create-new', conflictResolution: 'skip' });
    expect((await first['graphRepository'].getActiveGraph())?.id).toBe(made.graphId);
    await fs.rm(empty, { recursive: true, force: true });
  });

  it('a command on the data directory of a running server leaves its jobs and hidden graphs alone', async () => {
    const stuck = new Promise<void>(() => undefined);
    const busy = await makeService({ onHeadReplaced: () => stuck });
    const { jobId } = await busy.executeImportAsync(documentOf(5, 'new'), {
      mode: 'create-new',
      conflictResolution: 'skip',
    });
    const hiddenGraphs = async () =>
      (await container.graphRepository.findAll({ status: 'copying', limit: 10 })).graphs.map((graph) => graph.id);
    await vi.waitFor(async () => expect(await hiddenGraphs()).toHaveLength(1));
    const [hidden] = await hiddenGraphs();

    const config = loadConfig();
    const command = new Container(initializeDatabaseManager(config.database), config);
    await command.initialize({ whenRepairLocked: 'fail' });
    command.jobService.stop();
    command.jobRepository.stop();
    command.rateLimitService.stop();
    expect(await hiddenGraphs()).toEqual([hidden]);
    const file = JSON.parse(await fs.readFile(path.join(dataDir, 'jobs', `${jobId}.json`), 'utf8'));
    expect(['pending', 'processing']).toContain(file.status);

    // A server's start does settle them.
    await restart();
    expect(await hiddenGraphs()).toEqual([]);
    expect((await service.getImportJob(jobId))?.status).toBe('failed');
  });
});
