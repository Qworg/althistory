/**
 * GraphRepository Unit Tests
 *
 * Tests for multi-graph management with Git-like versioning
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { legacyCalendarSet } from '@althistory/calendar';
import * as fs from 'fs';
import * as path from 'path';
import { GraphRepository } from './GraphRepository';
import { EntityChanges } from './VersionRepository';
import { Graph, IGraph, VersionRef } from '../models/Graph';

// Mock the fs module
vi.mock('fs', () => ({
  promises: {
    mkdir: vi.fn().mockResolvedValue(undefined),
    access: vi.fn(),
    readFile: vi.fn(),
    writeFile: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    rm: vi.fn().mockResolvedValue(undefined),
    readdir: vi.fn(),
    stat: vi.fn(),
  },
}));

/** The error `readFile` raises for a file that is not there. */
const enoent = () => Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });

// Create mock functions for version repository
const mockInitializeGraph = vi.fn().mockResolvedValue(undefined);
const mockDeleteGraph = vi.fn().mockResolvedValue(undefined);
const mockGetVersionHistory = vi.fn().mockResolvedValue({ versions: [], total: 0 });
const mockGetVersionRef = vi.fn().mockResolvedValue(null);
const mockGetLatestVersion = vi.fn().mockResolvedValue(null);
const mockRollback = vi.fn();
const mockCommit = vi.fn();
const mockCheckout = vi.fn().mockResolvedValue({
  events: {},
  arcs: {},
  relationships: {},
  pressures: {},
});
const mockGc = vi.fn().mockResolvedValue({ removedObjects: 0, freedBytes: 0 });
// A selected checkout and a version's tree, as the data `mockCheckout` gives describes them.
const mockCheckoutSelected = vi.fn((...args: unknown[]) => mockCheckout(...args));
const mockGetTree = vi.fn(async () => {
  const data = (await mockCheckout()) as Record<
    'events' | 'arcs' | 'relationships' | 'pressures',
    Record<string, unknown>
  >;
  const entries = (entities: Record<string, unknown>) =>
    Object.fromEntries(Object.keys(entities).map((id) => [id, `hash-${id}`]));
  return {
    events: entries(data.events),
    arcs: entries(data.arcs),
    relationships: entries(data.relationships),
    pressures: entries(data.pressures),
  };
});

// Mock VersionRepository
vi.mock('./VersionRepository', () => ({
  VersionRepository: vi.fn().mockImplementation(function () {
    return {
      initializeGraph: mockInitializeGraph,
      deleteGraph: mockDeleteGraph,
      getVersionHistory: mockGetVersionHistory,
      getVersionRef: mockGetVersionRef,
      getLatestVersion: mockGetLatestVersion,
      shareObjects: vi.fn().mockResolvedValue(undefined),
      rollback: mockRollback,
      commit: mockCommit,
      checkout: mockCheckout,
      checkoutSelected: mockCheckoutSelected,
      getTree: mockGetTree,
      getHeadTree: vi.fn().mockResolvedValue(null),
      gc: mockGc,
    };
  }),
}));

describe('GraphRepository Unit Tests', () => {
  let repository: GraphRepository;
  const testDataDir = '/test/data';

  beforeEach(() => {
    // Reset fs mocks
    vi.mocked(fs.promises.mkdir).mockClear().mockResolvedValue(undefined);
    vi.mocked(fs.promises.access).mockClear();
    // A file a test does not give is not there.
    vi.mocked(fs.promises.readFile).mockClear().mockRejectedValue(enoent());
    vi.mocked(fs.promises.writeFile).mockClear().mockResolvedValue(undefined);
    vi.mocked(fs.promises.rename).mockClear().mockResolvedValue(undefined);
    vi.mocked(fs.promises.unlink).mockClear().mockResolvedValue(undefined);
    vi.mocked(fs.promises.rm).mockClear().mockResolvedValue(undefined);
    vi.mocked(fs.promises.readdir).mockClear().mockResolvedValue([]);
    vi.mocked(fs.promises.stat).mockClear();

    // Reset version repository mocks with default implementations
    mockInitializeGraph.mockClear().mockResolvedValue(undefined);
    mockDeleteGraph.mockClear().mockResolvedValue(undefined);
    mockGetVersionHistory.mockClear().mockResolvedValue({ versions: [], total: 0 });
    mockGetVersionRef.mockClear().mockResolvedValue(null);
    mockGetLatestVersion.mockClear().mockResolvedValue(null);
    mockRollback.mockClear();
    mockCommit.mockClear();
    mockCheckout.mockClear().mockResolvedValue({
      events: {},
      arcs: {},
      relationships: {},
      pressures: {},
    });
    mockGc.mockClear().mockResolvedValue({ removedObjects: 0, freedBytes: 0 });

    repository = new GraphRepository({ dataDir: testDataDir });
  });

  describe('Class Structure', () => {
    it('should have all required methods', () => {
      expect(GraphRepository.prototype.initialize).toBeDefined();
      expect(GraphRepository.prototype.create).toBeDefined();
      expect(GraphRepository.prototype.findById).toBeDefined();
      expect(GraphRepository.prototype.findAll).toBeDefined();
      expect(GraphRepository.prototype.update).toBeDefined();
      expect(GraphRepository.prototype.delete).toBeDefined();
      expect(GraphRepository.prototype.hardDelete).toBeDefined();
      expect(GraphRepository.prototype.setActiveGraph).toBeDefined();
      expect(GraphRepository.prototype.getActiveGraph).toBeDefined();
      expect(GraphRepository.prototype.getVersionHistory).toBeDefined();
      expect(GraphRepository.prototype.getVersion).toBeDefined();
      expect(GraphRepository.prototype.rollback).toBeDefined();
      expect(GraphRepository.prototype.commitChanges).toBeDefined();
      expect(GraphRepository.prototype.checkout).toBeDefined();
      expect(GraphRepository.prototype.branch).toBeDefined();
      expect(GraphRepository.prototype.calculateMetadata).toBeDefined();
      expect(GraphRepository.prototype.gc).toBeDefined();
    });
  });

  describe('the index under its lock', () => {
    it('refuses to change an index it cannot parse, rather than replacing the list', async () => {
      vi.mocked(fs.promises.readFile).mockResolvedValue('{ not json');
      await expect(repository.create({ name: 'On a damaged index' })).rejects.toThrow(/cannot be read/);
      // The new graph's own metadata is written; the index is not replaced.
      const renamedOnto = vi.mocked(fs.promises.rename).mock.calls.map(([, target]) => String(target));
      expect(renamedOnto.filter((target) => target.endsWith('index.json'))).toEqual([]);
    });
  });

  describe('initialize()', () => {
    it('should create graphs directory if it does not exist', async () => {
      vi.mocked(fs.promises.access).mockRejectedValueOnce(new Error('ENOENT'));
      vi.mocked(fs.promises.readFile).mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      vi.mocked(fs.promises.writeFile).mockResolvedValue(undefined);

      await repository.initialize();

      expect(fs.promises.mkdir).toHaveBeenCalledWith(path.join(testDataDir, 'graphs'), { recursive: true });
    });

    it('should create index file if it does not exist', async () => {
      vi.mocked(fs.promises.access).mockRejectedValueOnce(new Error('ENOENT'));
      vi.mocked(fs.promises.readFile).mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

      await repository.initialize();

      // Written beside the index and renamed into place, so no reader sees half of it.
      const indexPath = path.join(testDataDir, 'graphs', 'index.json');
      expect(fs.promises.writeFile).toHaveBeenCalledWith(
        expect.stringMatching(/index\.json\..*\.tmp$/),
        JSON.stringify({ graphs: [], activeGraphId: null }, null, 2),
        expect.objectContaining({ encoding: 'utf-8' })
      );
      expect(fs.promises.rename).toHaveBeenCalledWith(expect.stringMatching(/index\.json\..*\.tmp$/), indexPath);
    });

    it('should not overwrite existing index file', async () => {
      vi.mocked(fs.promises.access).mockResolvedValueOnce(undefined);

      await repository.initialize();

      // writeFile should not be called for index
      const writeCalls = vi.mocked(fs.promises.writeFile).mock.calls;
      const indexWriteCall = writeCalls.find((call) => (call[0] as string).includes('index.json'));
      expect(indexWriteCall).toBeUndefined();
    });
  });

  describe('create()', () => {
    it('should create a new graph with valid data', async () => {
      const indexData = { graphs: [], activeGraphId: null };
      vi.mocked(fs.promises.readFile).mockResolvedValue(JSON.stringify(indexData));
      vi.mocked(fs.promises.writeFile).mockResolvedValue(undefined);

      const graph = await repository.create({ name: 'Test Graph' });

      expect(graph).toBeInstanceOf(Graph);
      expect(graph.name).toBe('Test Graph');
      expect(graph.status).toBe('active');
      expect(graph.version).toBe(0);
    });

    it('should initialize version storage for new graph', async () => {
      const indexData = { graphs: [], activeGraphId: null };
      vi.mocked(fs.promises.readFile).mockResolvedValue(JSON.stringify(indexData));

      const graph = await repository.create({ name: 'Test Graph' });

      expect(mockInitializeGraph).toHaveBeenCalledWith(graph.id);
    });

    it('should add graph to index', async () => {
      const indexData = { graphs: [], activeGraphId: null };
      vi.mocked(fs.promises.readFile).mockResolvedValue(JSON.stringify(indexData));

      const graph = await repository.create({ name: 'Test Graph' });

      expect(fs.promises.writeFile).toHaveBeenCalledWith(
        expect.stringMatching(/index\.json\..*\.tmp$/),
        expect.stringContaining(graph.id),
        expect.objectContaining({ encoding: 'utf-8' })
      );
      expect(fs.promises.rename).toHaveBeenCalledWith(
        expect.stringMatching(/index\.json\..*\.tmp$/),
        path.join(testDataDir, 'graphs', 'index.json')
      );
    });

    it('should set first graph as active', async () => {
      const indexData = { graphs: [], activeGraphId: null };
      vi.mocked(fs.promises.readFile).mockResolvedValue(JSON.stringify(indexData));

      const graph = await repository.create({ name: 'First Graph' });

      const writeCalls = vi.mocked(fs.promises.writeFile).mock.calls;
      const indexCall = writeCalls.find((call) => (call[0] as string).includes('index.json'));
      expect(indexCall).toBeDefined();
      const indexContent = JSON.parse(indexCall![1] as string);
      expect(indexContent.activeGraphId).toBe(graph.id);
    });

    it('should not change active graph if one exists', async () => {
      const existingGraphId = 'existing-graph-id';
      const indexData = { graphs: [existingGraphId], activeGraphId: existingGraphId };
      vi.mocked(fs.promises.readFile).mockResolvedValue(JSON.stringify(indexData));

      await repository.create({ name: 'Second Graph' });

      const writeCalls = vi.mocked(fs.promises.writeFile).mock.calls;
      const indexCall = writeCalls.find((call) => (call[0] as string).includes('index.json'));
      const indexContent = JSON.parse(indexCall![1] as string);
      expect(indexContent.activeGraphId).toBe(existingGraphId);
    });

    it('should create graph with description', async () => {
      const indexData = { graphs: [], activeGraphId: null };
      vi.mocked(fs.promises.readFile).mockResolvedValue(JSON.stringify(indexData));

      const graph = await repository.create({
        name: 'Test Graph',
        description: 'A test description',
      });

      expect(graph.description).toBe('A test description');
    });

    it('should throw error for invalid graph data', async () => {
      await expect(repository.create({ name: '' })).rejects.toThrow();
    });
  });

  describe('findById()', () => {
    it('should return graph when found', async () => {
      const graphData: IGraph = {
        id: 'test-id',
        name: 'Test Graph',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        version: 1,
        status: 'active',
        metadata: {
          eventCount: 0,
          arcCount: 0,
          relationshipCount: 0,
          pressureCount: 0,
        },
      };
      vi.mocked(fs.promises.readFile).mockResolvedValueOnce(JSON.stringify(graphData));

      const result = await repository.findById('test-id');

      expect(result).toBeInstanceOf(Graph);
      expect(result?.id).toBe('test-id');
      expect(result?.name).toBe('Test Graph');
    });

    it('reads again once after a read that failed for a moment', async () => {
      const graphData = { id: 'busy-id', name: 'Busy', status: 'active' };
      vi.mocked(fs.promises.readFile)
        .mockRejectedValueOnce(Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }))
        .mockResolvedValueOnce(JSON.stringify(graphData));

      const result = await repository.findById('busy-id');

      expect(result?.name).toBe('Busy');
    });

    it('does not read again for a file that is not there', async () => {
      vi.mocked(fs.promises.readFile).mockClear();
      vi.mocked(fs.promises.readFile).mockRejectedValueOnce(enoent());

      await expect(repository.findById('gone-id')).resolves.toBeNull();
      expect(fs.promises.readFile).toHaveBeenCalledTimes(1);
    });

    it('should return null when graph not found', async () => {
      vi.mocked(fs.promises.readFile).mockRejectedValueOnce(enoent());

      const result = await repository.findById('non-existent');

      expect(result).toBeNull();
    });
  });

  describe('findAll()', () => {
    it('lists a calendar as far as it checks out, as a graph read by id shows it', async () => {
      const rlo = String.fromCodePoint(0x202e);
      const graphData = {
        id: 'graph1',
        name: 'Vael',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-02T00:00:00Z',
        version: 1,
        status: 'active',
        metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
        // Stored before the rule: an open right-to-left override would reverse the graph's card.
        calendar: { epochYear: 1000, eraLabel: `${rlo}AR`, name: 'n'.repeat(500) },
      };
      vi.mocked(fs.promises.readFile)
        .mockResolvedValueOnce(JSON.stringify({ graphs: ['graph1'], activeGraphId: 'graph1' }))
        .mockResolvedValueOnce(JSON.stringify(graphData));

      const result = await repository.findAll();

      expect(result.graphs[0]?.calendar).toEqual(legacyCalendarSet({ epochYear: 1000 }));
    });

    it('should return all graphs', async () => {
      const indexData = { graphs: ['graph1', 'graph2'], activeGraphId: 'graph1' };
      const graph1Data: IGraph = {
        id: 'graph1',
        name: 'Graph 1',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-02T00:00:00Z',
        version: 1,
        status: 'active',
        metadata: { eventCount: 5, arcCount: 2, relationshipCount: 1, pressureCount: 0 },
      };
      const graph2Data: IGraph = {
        id: 'graph2',
        name: 'Graph 2',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        version: 0,
        status: 'active',
        metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
      };

      vi.mocked(fs.promises.readFile)
        .mockResolvedValueOnce(JSON.stringify(indexData))
        .mockResolvedValueOnce(JSON.stringify(graph1Data))
        .mockResolvedValueOnce(JSON.stringify(graph2Data));

      const result = await repository.findAll();

      expect(result.total).toBe(2);
      expect(result.graphs).toHaveLength(2);
      // Should be sorted by updatedAt descending
      expect(result.graphs[0].id).toBe('graph1');
    });

    it('should filter by status', async () => {
      const indexData = { graphs: ['graph1', 'graph2'], activeGraphId: 'graph1' };
      const graph1Data: IGraph = {
        id: 'graph1',
        name: 'Active Graph',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        version: 1,
        status: 'active',
        metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
      };
      const graph2Data: IGraph = {
        id: 'graph2',
        name: 'Archived Graph',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        version: 0,
        status: 'archived',
        metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
      };

      vi.mocked(fs.promises.readFile)
        .mockResolvedValueOnce(JSON.stringify(indexData))
        .mockResolvedValueOnce(JSON.stringify(graph1Data))
        .mockResolvedValueOnce(JSON.stringify(graph2Data));

      const result = await repository.findAll({ status: 'active' });

      expect(result.total).toBe(1);
      expect(result.graphs[0].id).toBe('graph1');
    });

    it('should paginate results', async () => {
      const indexData = { graphs: ['g1', 'g2', 'g3'], activeGraphId: 'g1' };
      const baseGraph = (id: string, updatedAt: string): IGraph => ({
        id,
        name: `Graph ${id}`,
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt,
        version: 0,
        status: 'active',
        metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
      });

      vi.mocked(fs.promises.readFile)
        .mockResolvedValueOnce(JSON.stringify(indexData))
        .mockResolvedValueOnce(JSON.stringify(baseGraph('g1', '2024-01-03T00:00:00Z')))
        .mockResolvedValueOnce(JSON.stringify(baseGraph('g2', '2024-01-02T00:00:00Z')))
        .mockResolvedValueOnce(JSON.stringify(baseGraph('g3', '2024-01-01T00:00:00Z')));

      const result = await repository.findAll({ limit: 2, offset: 1 });

      expect(result.total).toBe(3);
      expect(result.graphs).toHaveLength(2);
      expect(result.graphs[0].id).toBe('g2');
      expect(result.graphs[1].id).toBe('g3');
    });

    it('should skip graphs that fail to load', async () => {
      const indexData = { graphs: ['graph1', 'graph2'], activeGraphId: 'graph1' };
      const graph2Data: IGraph = {
        id: 'graph2',
        name: 'Graph 2',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        version: 0,
        status: 'active',
        metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
      };

      vi.mocked(fs.promises.readFile)
        .mockResolvedValueOnce(JSON.stringify(indexData))
        .mockRejectedValueOnce(enoent())
        .mockResolvedValueOnce(JSON.stringify(graph2Data));

      const result = await repository.findAll();

      expect(result.total).toBe(1);
      expect(result.graphs[0].id).toBe('graph2');
    });
  });

  describe('update()', () => {
    it('should update graph with valid changes', async () => {
      const graphData: IGraph = {
        id: 'test-id',
        name: 'Original Name',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        version: 1,
        status: 'active',
        metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
      };
      vi.mocked(fs.promises.readFile).mockResolvedValueOnce(JSON.stringify(graphData));

      const result = await repository.update('test-id', { name: 'Updated Name' });

      expect(result?.name).toBe('Updated Name');
      expect(result?.version).toBe(2); // Version should increment
    });

    it('never writes graph.json in place: a temporary file is renamed onto it (#45)', async () => {
      const graphData = { id: 'test-id', name: 'Original Name', status: 'active' };
      vi.mocked(fs.promises.readFile).mockResolvedValueOnce(JSON.stringify(graphData));
      vi.mocked(fs.promises.writeFile).mockClear();
      vi.mocked(fs.promises.rename).mockClear();

      await repository.update('test-id', { name: 'Updated Name' });

      const metadataPath = path.join(testDataDir, 'graphs', 'test-id', 'graph.json');
      const written = vi.mocked(fs.promises.writeFile).mock.calls.map(([target]) => String(target));
      expect(written).not.toContain(metadataPath);
      expect(written.some((target) => target.startsWith(`${metadataPath}.`) && target.endsWith('.tmp'))).toBe(true);
      expect(vi.mocked(fs.promises.rename).mock.calls.map(([, target]) => String(target))).toContain(metadataPath);
    });

    it('writes a stored calendar back as it was on a rename, though it shows only what checks out', async () => {
      const calendar = {
        epochYear: 1000,
        eraLabel: 'AR',
        monthNames: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L, M'],
      };
      const graphData = {
        id: 'test-id',
        name: 'Vael',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        version: 1,
        status: 'active',
        metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
        calendar,
      };
      vi.mocked(fs.promises.readFile).mockResolvedValueOnce(JSON.stringify(graphData));

      const result = await repository.update('test-id', { name: 'Vael, renamed' });

      expect(result?.calendar).toEqual(legacyCalendarSet({ epochYear: 1000, eraLabel: 'AR' }));
      const written = vi
        .mocked(fs.promises.writeFile)
        .mock.calls.map(([, body]) => String(body))
        .find((body) => body.includes('Vael, renamed'));
      expect(JSON.parse(written!).calendar).toEqual(calendar);
    });

    it('should return null if graph not found', async () => {
      vi.mocked(fs.promises.readFile).mockRejectedValueOnce(enoent());

      const result = await repository.update('non-existent', { name: 'New Name' });

      expect(result).toBeNull();
    });

    it('should update graph description', async () => {
      const graphData: IGraph = {
        id: 'test-id',
        name: 'Test Graph',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        version: 0,
        status: 'active',
        metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
      };
      vi.mocked(fs.promises.readFile).mockResolvedValueOnce(JSON.stringify(graphData));

      const result = await repository.update('test-id', { description: 'New description' });

      expect(result?.description).toBe('New description');
    });

    it('should update graph status', async () => {
      const graphData: IGraph = {
        id: 'test-id',
        name: 'Test Graph',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        version: 0,
        status: 'active',
        metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
      };
      vi.mocked(fs.promises.readFile).mockResolvedValueOnce(JSON.stringify(graphData));

      const result = await repository.update('test-id', { status: 'archived' });

      expect(result?.status).toBe('archived');
    });
  });

  describe('delete()', () => {
    it('should soft delete a graph', async () => {
      const graphData: IGraph = {
        id: 'test-id',
        name: 'Test Graph',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        version: 0,
        status: 'active',
        metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
      };
      const indexData = { graphs: ['test-id', 'other-id'], activeGraphId: 'other-id' };

      vi.mocked(fs.promises.readFile)
        // The index is read first, so nothing is written over one that cannot be.
        .mockResolvedValueOnce(JSON.stringify(indexData))
        .mockResolvedValueOnce(JSON.stringify(graphData))
        .mockResolvedValueOnce(JSON.stringify(indexData));

      const result = await repository.delete('test-id');

      expect(result).toBe(true);
      // Graph metadata should be updated with 'deleted' status
      expect(fs.promises.writeFile).toHaveBeenCalled();
    });

    it('should return false if graph not found', async () => {
      vi.mocked(fs.promises.readFile)
        .mockResolvedValueOnce(JSON.stringify({ graphs: [], activeGraphId: null }))
        .mockRejectedValueOnce(enoent());

      const result = await repository.delete('non-existent');

      expect(result).toBe(false);
    });

    it('should select new active graph if deleted graph was active', async () => {
      const graphData: IGraph = {
        id: 'test-id',
        name: 'Test Graph',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        version: 0,
        status: 'active',
        metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
      };
      // A small disk: files as last written (atomically: written, then renamed into place).
      const disk = new Map<string, string>();
      const indexPath = (name: string) => name.endsWith('index.json');
      const initialIndex = { graphs: ['test-id', 'copying-id', 'other-id'], activeGraphId: 'test-id' };
      vi.mocked(fs.promises.readFile).mockImplementation(async (file) => {
        const name = String(file);
        if (disk.has(name)) return disk.get(name)!;
        if (indexPath(name)) return JSON.stringify(initialIndex);
        if (name.includes('copying-id')) return JSON.stringify({ ...graphData, id: 'copying-id', status: 'copying' });
        if (name.includes('other-id')) return JSON.stringify({ ...graphData, id: 'other-id' });
        return JSON.stringify(graphData);
      });
      vi.mocked(fs.promises.writeFile).mockImplementation(async (file, content) => {
        disk.set(String(file), String(content));
      });
      vi.mocked(fs.promises.rename).mockImplementation(async (from, to) => {
        disk.set(String(to), disk.get(String(from)) ?? '');
      });
      const activeGraphId = () => JSON.parse([...disk].find(([name]) => indexPath(name))![1]).activeGraphId;

      try {
        await repository.delete('test-id');
        // Not the copy still filling, though it comes first.
        expect(activeGraphId()).toBe('other-id');
      } finally {
        // The by-path answers are this test's alone.
        vi.mocked(fs.promises.readFile).mockReset();
        vi.mocked(fs.promises.writeFile).mockReset().mockResolvedValue(undefined);
        vi.mocked(fs.promises.rename).mockReset().mockResolvedValue(undefined);
      }
    });
  });

  describe('hardDelete()', () => {
    it('should permanently delete graph and version data', async () => {
      const graphData: IGraph = {
        id: 'test-id',
        name: 'Test Graph',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        version: 0,
        status: 'deleted',
        metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
      };
      const indexData = { graphs: ['test-id', 'other-id'], activeGraphId: 'other-id' };

      vi.mocked(fs.promises.readFile)
        // The index is read first, so nothing is written over one that cannot be.
        .mockResolvedValueOnce(JSON.stringify(indexData))
        .mockResolvedValueOnce(JSON.stringify(graphData))
        .mockResolvedValueOnce(JSON.stringify(indexData));

      const result = await repository.hardDelete('test-id');

      expect(result).toBe(true);
      // Moved out of the way first, in one step, and only then removed.
      const removing = path.join(testDataDir, 'graphs-removing', 'test-id');
      expect(fs.promises.rename).toHaveBeenCalledWith(path.join(testDataDir, 'graphs', 'test-id'), removing);
      expect(fs.promises.rm).toHaveBeenCalledWith(removing, expect.objectContaining({ recursive: true }));
    });

    it('should return false if graph not found', async () => {
      vi.mocked(fs.promises.readFile)
        .mockResolvedValueOnce(JSON.stringify({ graphs: [], activeGraphId: null }))
        .mockRejectedValueOnce(enoent());

      const result = await repository.hardDelete('non-existent');

      expect(result).toBe(false);
    });

    it('should remove graph from index', async () => {
      const graphData: IGraph = {
        id: 'test-id',
        name: 'Test Graph',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        version: 0,
        status: 'deleted',
        metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
      };
      const indexData = { graphs: ['test-id', 'other-id'], activeGraphId: 'other-id' };

      vi.mocked(fs.promises.readFile)
        // The index is read first, so nothing is written over one that cannot be.
        .mockResolvedValueOnce(JSON.stringify(indexData))
        .mockResolvedValueOnce(JSON.stringify(graphData))
        .mockResolvedValueOnce(JSON.stringify(indexData));

      await repository.hardDelete('test-id');

      const writeCalls = vi.mocked(fs.promises.writeFile).mock.calls;
      const indexCall = writeCalls.find((call) => (call[0] as string).includes('index.json'));
      const indexContent = JSON.parse(indexCall![1] as string);
      expect(indexContent.graphs).not.toContain('test-id');
    });
  });

  describe('setActiveGraph() / getActiveGraph()', () => {
    it('should set active graph for valid graph', async () => {
      const graphData: IGraph = {
        id: 'test-id',
        name: 'Test Graph',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        version: 0,
        status: 'active',
        metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
      };
      const indexData = { graphs: ['test-id', 'other-id'], activeGraphId: 'other-id' };

      vi.mocked(fs.promises.readFile)
        .mockResolvedValueOnce(JSON.stringify(graphData))
        .mockResolvedValueOnce(JSON.stringify(indexData));

      const result = await repository.setActiveGraph('test-id');

      expect(result).toBe(true);
      const writeCalls = vi.mocked(fs.promises.writeFile).mock.calls;
      const indexCall = writeCalls.find((call) => (call[0] as string).includes('index.json'));
      const indexContent = JSON.parse(indexCall![1] as string);
      expect(indexContent.activeGraphId).toBe('test-id');
    });

    it('should not set active graph for non-existent graph', async () => {
      vi.mocked(fs.promises.readFile).mockRejectedValueOnce(enoent());

      const result = await repository.setActiveGraph('non-existent');

      expect(result).toBe(false);
    });

    it('should not set active graph for non-active status', async () => {
      const graphData: IGraph = {
        id: 'test-id',
        name: 'Test Graph',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        version: 0,
        status: 'archived',
        metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
      };
      vi.mocked(fs.promises.readFile).mockResolvedValueOnce(JSON.stringify(graphData));

      const result = await repository.setActiveGraph('test-id');

      expect(result).toBe(false);
    });

    it('should get active graph', async () => {
      const indexData = { graphs: ['test-id'], activeGraphId: 'test-id' };
      const graphData: IGraph = {
        id: 'test-id',
        name: 'Test Graph',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        version: 0,
        status: 'active',
        metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
      };

      vi.mocked(fs.promises.readFile)
        .mockResolvedValueOnce(JSON.stringify(indexData))
        .mockResolvedValueOnce(JSON.stringify(graphData));

      const result = await repository.getActiveGraph();

      expect(result?.id).toBe('test-id');
    });

    it('should return null when no active graph', async () => {
      const indexData = { graphs: [], activeGraphId: null };
      vi.mocked(fs.promises.readFile).mockResolvedValueOnce(JSON.stringify(indexData));

      const result = await repository.getActiveGraph();

      expect(result).toBeNull();
    });
  });

  describe('branch()', () => {
    it('should create a branch from existing graph', async () => {
      const sourceGraphData: IGraph = {
        id: 'source-id',
        name: 'Source Graph',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        version: 5,
        status: 'active',
        metadata: { eventCount: 10, arcCount: 5, relationshipCount: 2, pressureCount: 1 },
      };
      const indexData = { graphs: ['source-id'], activeGraphId: 'source-id' };

      vi.mocked(fs.promises.readFile)
        // The index is read first, so nothing is written over one that cannot be.
        .mockResolvedValueOnce(JSON.stringify(indexData))
        .mockResolvedValueOnce(JSON.stringify(sourceGraphData))
        .mockResolvedValueOnce(JSON.stringify(indexData))
        // The branch's own metadata, read back to store its counts.
        .mockResolvedValueOnce(JSON.stringify({ ...sourceGraphData, id: 'branch-id', name: 'Branch Name' }));

      // The fork point is the source's real version-repository head, not the
      // metadata `version` counter, so the source head must be mocked directly.
      mockGetLatestVersion.mockResolvedValue({
        graphId: 'source-id',
        version: 5,
        timestamp: '2024-01-01T00:00:00Z',
        parentVersion: 4,
        operation: 'update',
        changes: { added: [], modified: [], deleted: [] },
        treeHash: 'source-tree-hash',
      } as VersionRef);

      mockCommit.mockResolvedValue({
        graphId: 'new-branch-id',
        version: 0,
        timestamp: new Date().toISOString(),
        parentVersion: null,
        operation: 'branch',
        changes: { added: [], modified: [], deleted: [] },
        treeHash: 'abc123',
      } as VersionRef);

      const branch = await repository.branch('source-id', 'Branch Name', 'Branch description');

      expect(branch.name).toBe('Branch Name');
      expect(branch.description).toBe('Branch description');
      expect(branch.parentGraphId).toBe('source-id');
      expect(branch.branchPoint).toBe(5);
    });

    it('should throw error if source graph not found', async () => {
      vi.mocked(fs.promises.readFile)
        .mockResolvedValueOnce(JSON.stringify({ graphs: [], activeGraphId: null }))
        .mockRejectedValueOnce(enoent());

      await expect(repository.branch('non-existent', 'Branch Name')).rejects.toThrow('Source graph not found');
    });

    it('should copy current state from source', async () => {
      const sourceGraphData: IGraph = {
        id: 'source-id',
        name: 'Source Graph',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        version: 1,
        status: 'active',
        metadata: { eventCount: 1, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
      };
      const indexData = { graphs: ['source-id'], activeGraphId: 'source-id' };

      vi.mocked(fs.promises.readFile)
        // The index is read first, so nothing is written over one that cannot be.
        .mockResolvedValueOnce(JSON.stringify(indexData))
        .mockResolvedValueOnce(JSON.stringify(sourceGraphData))
        .mockResolvedValueOnce(JSON.stringify(indexData))
        // The branch's own metadata, read back to store its counts.
        .mockResolvedValueOnce(JSON.stringify({ ...sourceGraphData, id: 'branch-id', name: 'Branch Name' }));

      // Note: branch() calls checkout() on the source which uses getLatestVersion first
      mockGetLatestVersion.mockResolvedValue({
        graphId: 'source-id',
        version: 1,
        timestamp: new Date().toISOString(),
        parentVersion: 0,
        operation: 'create',
        changes: { added: [], modified: [], deleted: [] },
        treeHash: 'source-tree-hash',
      } as VersionRef);

      mockCheckout.mockResolvedValue({
        events: { event1: { id: 'event1', description: 'Test' } },
        arcs: {},
        relationships: {},
        pressures: {},
      });
      mockCommit.mockResolvedValue({
        graphId: 'new-branch-id',
        version: 0,
        timestamp: new Date().toISOString(),
        parentVersion: null,
        operation: 'branch',
        changes: { added: [], modified: [], deleted: [] },
        treeHash: 'abc123',
      } as VersionRef);

      await repository.branch('source-id', 'Branch Name');

      expect(mockCommit).toHaveBeenCalled();
      const commitCall = mockCommit.mock.calls[0];
      expect(commitCall[1].added).toHaveLength(1);
      expect(commitCall[1].added[0].type).toBe('event');
    });
  });

  describe('commitChanges() and checkout()', () => {
    it('should commit changes to a graph', async () => {
      const graphData: IGraph = {
        id: 'test-id',
        name: 'Test Graph',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        version: 0,
        status: 'active',
        metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
      };

      vi.mocked(fs.promises.readFile).mockResolvedValue(JSON.stringify(graphData));

      mockCommit.mockResolvedValue({
        graphId: 'test-id',
        version: 1,
        timestamp: new Date().toISOString(),
        parentVersion: 0,
        operation: 'create',
        changes: { added: [{ type: 'event', id: 'e1', hash: 'hash1' }], modified: [], deleted: [] },
        treeHash: 'tree-hash',
      } as VersionRef);

      const changes: EntityChanges = {
        added: [{ type: 'event', id: 'e1', data: { description: 'Test event' } }],
        modified: [],
        deleted: [],
      };

      const result = await repository.commitChanges('test-id', changes, 'create', 'Added event');

      expect(result.version).toBe(1);
      expect(mockCommit).toHaveBeenCalledWith('test-id', changes, 'create', 'Added event', undefined);
    });

    it('should checkout latest version by default', async () => {
      mockGetLatestVersion.mockResolvedValueOnce({
        graphId: 'test-id',
        version: 2,
        timestamp: new Date().toISOString(),
        parentVersion: 1,
        operation: 'update',
        changes: { added: [], modified: [], deleted: [] },
        treeHash: 'latest-hash',
      } as VersionRef);
      mockCheckout.mockResolvedValueOnce({
        events: { e1: { id: 'e1', description: 'Event 1' } },
        arcs: {},
        relationships: {},
        pressures: {},
      });

      const result = await repository.checkout('test-id');

      expect(mockCheckout).toHaveBeenCalledWith('test-id', 2);
      expect(result.events).toHaveProperty('e1');
    });

    it('should checkout specific version when provided', async () => {
      mockCheckout.mockResolvedValue({
        events: { e1: { id: 'e1' } },
        arcs: {},
        relationships: {},
        pressures: {},
      });

      await repository.checkout('test-id', 5);

      expect(mockCheckout).toHaveBeenCalledWith('test-id', 5);
    });

    it('should return empty data when no versions exist', async () => {
      mockGetLatestVersion.mockResolvedValue(null);

      const result = await repository.checkout('test-id');

      expect(result).toEqual({
        events: {},
        arcs: {},
        relationships: {},
        pressures: {},
      });
    });
  });

  describe('getVersionHistory()', () => {
    it('should delegate to version repository', async () => {
      mockGetVersionHistory.mockResolvedValue({
        versions: [
          {
            graphId: 'test-id',
            version: 1,
            timestamp: new Date().toISOString(),
            parentVersion: 0,
            operation: 'create',
            changes: { added: [], modified: [], deleted: [] },
            treeHash: 'hash1',
          },
        ],
        total: 1,
      });

      const result = await repository.getVersionHistory('test-id', 50, 0);

      expect(mockGetVersionHistory).toHaveBeenCalledWith('test-id', 50, 0);
      expect(result.total).toBe(1);
    });
  });

  describe('rollback()', () => {
    it('should delegate to version repository', async () => {
      const expectedResult: VersionRef = {
        graphId: 'test-id',
        version: 3,
        timestamp: new Date().toISOString(),
        parentVersion: 2,
        operation: 'rollback',
        description: 'Rollback to version 1',
        changes: { added: [], modified: [], deleted: [] },
        treeHash: 'rollback-hash',
      };
      mockRollback.mockResolvedValue(expectedResult);

      const result = await repository.rollback('test-id', 1, 'user-123');

      expect(mockRollback).toHaveBeenCalledWith('test-id', 1, 'user-123');
      expect(result.operation).toBe('rollback');
    });

    it('recomputes metadata for the rolled-back tree', async () => {
      mockRollback.mockResolvedValue({
        graphId: 'test-id',
        version: 4,
        timestamp: new Date().toISOString(),
        parentVersion: 3,
        operation: 'rollback',
        description: 'Rollback to version 1',
        changes: { added: [], modified: [], deleted: [] },
        treeHash: 'rollback-hash',
      } as VersionRef);

      const graph = new Graph({
        id: 'test-id',
        name: 'Rolled Back',
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
        version: 3,
      });
      const metadata = {
        eventCount: 1,
        arcCount: 0,
        relationshipCount: 0,
        pressureCount: 0,
      };

      vi.spyOn(repository, 'findById').mockResolvedValue(graph);
      // A full recount: the rolled-back tree is not the one a kept summary describes.
      const recount = vi
        .spyOn(repository as unknown as { recount: (id: string) => Promise<{ metadata: typeof metadata }> }, 'recount')
        .mockResolvedValue({ metadata });
      const update = vi.spyOn(repository, 'update').mockResolvedValue(graph);

      await repository.rollback('test-id', 1, 'user-123');

      expect(recount).toHaveBeenCalledWith('test-id');
      expect(update).toHaveBeenCalledWith('test-id', { metadata });
    });
  });

  describe('gc()', () => {
    it('should delegate garbage collection to version repository', async () => {
      mockGc.mockResolvedValue({ removedObjects: 10, freedBytes: 5000 });

      const result = await repository.gc('test-id');

      expect(mockGc).toHaveBeenCalledWith('test-id');
      expect(result.removedObjects).toBe(10);
      expect(result.freedBytes).toBe(5000);
    });
  });

  describe('calculateMetadata()', () => {
    it('should calculate metadata from graph data', async () => {
      mockGetLatestVersion.mockResolvedValue({
        graphId: 'test-id',
        version: 1,
        timestamp: new Date().toISOString(),
        parentVersion: 0,
        operation: 'update',
        changes: { added: [], modified: [], deleted: [] },
        treeHash: 'hash',
      } as VersionRef);
      mockCheckout.mockResolvedValue({
        events: {
          e1: { id: 'e1', timestamp: '2024-01-01T00:00:00Z', actor: 'Actor1' },
          e2: { id: 'e2', timestamp: '2024-06-15T00:00:00Z', actor: 'Actor2' },
          e3: { id: 'e3', timestamp: '2024-12-31T00:00:00Z', actor: 'Actor1' },
        },
        arcs: { a1: { id: 'a1' }, a2: { id: 'a2' } },
        relationships: { r1: { id: 'r1' } },
        pressures: {},
      });

      const result = await repository.calculateMetadata('test-id');

      expect(result.eventCount).toBe(3);
      expect(result.arcCount).toBe(2);
      expect(result.relationshipCount).toBe(1);
      expect(result.pressureCount).toBe(0);
      expect(result.temporalRange?.start).toBe('2024-01-01T00:00:00.000Z');
      expect(result.temporalRange?.end).toBe('2024-12-31T00:00:00.000Z');
      expect(result.actors).toContain('Actor1');
      expect(result.actors).toContain('Actor2');
      expect(result.actors).toHaveLength(2);
    });

    it('should handle empty graph', async () => {
      mockGetLatestVersion.mockResolvedValue(null);

      const result = await repository.calculateMetadata('test-id');

      expect(result.eventCount).toBe(0);
      expect(result.arcCount).toBe(0);
      expect(result.temporalRange).toBeUndefined();
      expect(result.actors).toEqual([]);
    });
  });
});
