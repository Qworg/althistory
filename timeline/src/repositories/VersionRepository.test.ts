/**
 * VersionRepository Unit Tests
 *
 * Tests for Git-like content-addressable storage and delta-based versioning
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { VersionRepository, EntityChanges } from './VersionRepository';
import { ContentObject, TreeObject, VersionRef, PackFile } from '../models/Graph';
import { NotFoundError } from '../utils/errors';

// Mock the fs module
vi.mock('fs', () => {
  const promises = {
    mkdir: vi.fn().mockResolvedValue(undefined),
    access: vi.fn(),
    readFile: vi.fn(),
    writeFile: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    rm: vi.fn().mockResolvedValue(undefined),
    readdir: vi.fn(),
    stat: vi.fn(),
  };
  return {
    promises,
    // Objects are read with the callback form: the same files, as `promises.readFile` is told to answer.
    readFile: (file: string, encoding: string, done: (error: unknown, content?: unknown) => void) =>
      void Promise.resolve(promises.readFile(file, encoding)).then((content) => done(null, content), done),
  };
});

/** The name the store gives an object or a tree: what a file holds is checked against it. */
const sha = (value: unknown) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const EMPTY_HASH = sha({ events: {}, arcs: {}, relationships: {}, pressures: {} });

describe('VersionRepository Unit Tests', () => {
  let repository: VersionRepository;
  const testDataDir = '/test/data';

  beforeEach(() => {
    vi.clearAllMocks();
    // `resetAllMocks` (afterEach) drops these. A file is written to a
    // temporary name and renamed into place.
    vi.mocked(fs.promises.writeFile).mockResolvedValue(undefined);
    vi.mocked(fs.promises.rename).mockResolvedValue(undefined);
    vi.mocked(fs.promises.unlink).mockResolvedValue(undefined);
    vi.mocked(fs.promises.mkdir).mockResolvedValue(undefined);
    repository = new VersionRepository({ dataDir: testDataDir });
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('Class Structure', () => {
    it('should have all required methods', () => {
      expect(VersionRepository.prototype.initializeGraph).toBeDefined();
      expect(VersionRepository.prototype.commit).toBeDefined();
      expect(VersionRepository.prototype.checkout).toBeDefined();
      expect(VersionRepository.prototype.getLatestVersion).toBeDefined();
      expect(VersionRepository.prototype.getVersionHistory).toBeDefined();
      expect(VersionRepository.prototype.getVersionRef).toBeDefined();
      expect(VersionRepository.prototype.rollback).toBeDefined();
      expect(VersionRepository.prototype.storeObject).toBeDefined();
      expect(VersionRepository.prototype.getObject).toBeDefined();
      expect(VersionRepository.prototype.storeTree).toBeDefined();
      expect(VersionRepository.prototype.getTree).toBeDefined();
      expect(VersionRepository.prototype.resolveTree).toBeDefined();
      expect(VersionRepository.prototype.packVersions).toBeDefined();
      expect(VersionRepository.prototype.gc).toBeDefined();
      expect(VersionRepository.prototype.deleteGraph).toBeDefined();
    });
  });

  describe('initializeGraph()', () => {
    it('should create required directories for a graph', async () => {
      vi.mocked(fs.promises.access).mockRejectedValue(new Error('ENOENT'));
      vi.mocked(fs.promises.writeFile).mockResolvedValue(undefined);

      await repository.initializeGraph('graph-1');

      expect(fs.promises.mkdir).toHaveBeenCalledWith(path.join(testDataDir, 'graphs', 'graph-1'), { recursive: true });
      expect(fs.promises.mkdir).toHaveBeenCalledWith(path.join(testDataDir, 'graphs', 'graph-1', 'objects'), {
        recursive: true,
      });
      expect(fs.promises.mkdir).toHaveBeenCalledWith(path.join(testDataDir, 'graphs', 'graph-1', 'versions'), {
        recursive: true,
      });
      expect(fs.promises.mkdir).toHaveBeenCalledWith(path.join(testDataDir, 'graphs', 'graph-1', 'packs'), {
        recursive: true,
      });
    });

    it('should create empty initial tree', async () => {
      vi.mocked(fs.promises.access).mockRejectedValue(new Error('ENOENT'));

      await repository.initializeGraph('graph-1');

      // Should write empty tree object
      const writeCalls = vi.mocked(fs.promises.writeFile).mock.calls;
      const treeCall = writeCalls.find((call) => {
        try {
          const content = JSON.parse(call[1] as string);
          return content.events !== undefined && content.arcs !== undefined;
        } catch {
          return false;
        }
      });
      expect(treeCall).toBeDefined();
    });

    it('should store current tree pointer', async () => {
      vi.mocked(fs.promises.access).mockRejectedValue(new Error('ENOENT'));

      await repository.initializeGraph('graph-1');

      const writeCalls = vi.mocked(fs.promises.writeFile).mock.calls;
      const currentCall = writeCalls.find((call) => (call[0] as string).includes('current.json'));
      expect(currentCall).toBeDefined();
    });
  });

  describe('commit()', () => {
    it('should create a new version with added entities', async () => {
      // Setup: no existing versions
      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('current.json')) {
          return JSON.stringify({ treeHash: EMPTY_HASH });
        }
        if (pathStr.includes('objects')) {
          return JSON.stringify({ events: {}, arcs: {}, relationships: {}, pressures: {} });
        }
        throw new Error('ENOENT');
      });
      vi.mocked(fs.promises.readdir).mockResolvedValue([]);
      vi.mocked(fs.promises.access).mockRejectedValue(new Error('ENOENT'));

      const changes: EntityChanges = {
        added: [{ type: 'event', id: 'event-1', data: { description: 'Test event' } }],
        modified: [],
        deleted: [],
      };

      const result = await repository.commit('graph-1', changes, 'create', 'Added first event');

      expect(result.version).toBe(0);
      expect(result.operation).toBe('create');
      expect(result.description).toBe('Added first event');
      expect(result.changes.added).toHaveLength(1);
      expect(result.changes.added[0].type).toBe('event');
      expect(result.changes.added[0].id).toBe('event-1');
    });

    it('should increment version number', async () => {
      // Mock readFile to return different values based on the file path
      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('current.json')) {
          return JSON.stringify({ treeHash: EMPTY_HASH });
        }
        if (pathStr.includes(EMPTY_HASH) || pathStr.includes('objects')) {
          return JSON.stringify({ events: {}, arcs: {}, relationships: {}, pressures: {} });
        }
        if (pathStr.includes('versions/1.json')) {
          return JSON.stringify({
            graphId: 'graph-1',
            version: 1,
            timestamp: new Date().toISOString(),
            parentVersion: 0,
            operation: 'create',
            changes: { added: [], modified: [], deleted: [] },
            treeHash: EMPTY_HASH,
          });
        }
        throw new Error('ENOENT');
      });
      vi.mocked(fs.promises.readdir).mockResolvedValue(['0.json', '1.json'] as any);
      vi.mocked(fs.promises.access).mockRejectedValue(new Error('ENOENT'));

      const changes: EntityChanges = {
        added: [{ type: 'event', id: 'event-2', data: { description: 'Another event' } }],
        modified: [],
        deleted: [],
      };

      const result = await repository.commit('graph-1', changes, 'create', 'Added another event');

      expect(result.version).toBe(2);
      expect(result.parentVersion).toBe(1);
    });

    it('should handle modified entities', async () => {
      const head = { events: { 'event-1': 'old-hash' }, arcs: {}, relationships: {}, pressures: {} };
      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('current.json')) {
          return JSON.stringify({ treeHash: sha(head) });
        }
        // The listed version is the head: its tree is the parent of the commit.
        if (pathStr.includes('versions/0.json')) {
          return JSON.stringify({
            version: 0,
            parentVersion: null,
            treeHash: sha(head),
            changes: { added: [], modified: [], deleted: [] },
          });
        }
        if (pathStr.includes('objects')) {
          return JSON.stringify(head);
        }
        throw new Error('ENOENT');
      });
      vi.mocked(fs.promises.readdir).mockResolvedValue(['0.json'] as any);
      vi.mocked(fs.promises.access).mockRejectedValue(new Error('ENOENT'));

      const changes: EntityChanges = {
        added: [],
        modified: [{ type: 'event', id: 'event-1', data: { description: 'Updated event' } }],
        deleted: [],
      };

      const result = await repository.commit('graph-1', changes, 'update', 'Updated event');

      expect(result.changes.modified).toHaveLength(1);
      expect(result.changes.modified[0].id).toBe('event-1');
      expect(result.changes.modified[0].prevHash).toBe('old-hash');
    });

    it('should handle deleted entities', async () => {
      const head = { events: { 'event-1': 'existing-hash' }, arcs: {}, relationships: {}, pressures: {} };
      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('current.json')) {
          return JSON.stringify({ treeHash: sha(head) });
        }
        // The listed version is the head: its tree is the parent of the commit.
        if (pathStr.includes('versions/0.json')) {
          return JSON.stringify({
            version: 0,
            parentVersion: null,
            treeHash: sha(head),
            changes: { added: [], modified: [], deleted: [] },
          });
        }
        if (pathStr.includes('objects')) {
          return JSON.stringify(head);
        }
        throw new Error('ENOENT');
      });
      vi.mocked(fs.promises.readdir).mockResolvedValue(['0.json'] as any);
      vi.mocked(fs.promises.access).mockRejectedValue(new Error('ENOENT'));

      const changes: EntityChanges = {
        added: [],
        modified: [],
        deleted: [{ type: 'event', id: 'event-1' }],
      };

      const result = await repository.commit('graph-1', changes, 'delete', 'Deleted event');

      expect(result.changes.deleted).toHaveLength(1);
      expect(result.changes.deleted[0].id).toBe('event-1');
      expect(result.changes.deleted[0].prevHash).toBe('existing-hash');
    });

    it('should store version ref', async () => {
      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('current.json')) {
          return JSON.stringify({ treeHash: EMPTY_HASH });
        }
        if (pathStr.includes('objects')) {
          return JSON.stringify({ events: {}, arcs: {}, relationships: {}, pressures: {} });
        }
        throw new Error('ENOENT');
      });
      vi.mocked(fs.promises.readdir).mockResolvedValue([]);
      vi.mocked(fs.promises.access).mockRejectedValue(new Error('ENOENT'));

      const changes: EntityChanges = {
        added: [],
        modified: [],
        deleted: [],
      };

      await repository.commit('graph-1', changes, 'create', 'Empty commit');

      const writeCalls = vi.mocked(fs.promises.writeFile).mock.calls;
      const versionCall = writeCalls.find((call) => (call[0] as string).includes('versions/0.json'));
      expect(versionCall).toBeDefined();
    });

    it('should include userId if provided', async () => {
      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('current.json')) {
          return JSON.stringify({ treeHash: EMPTY_HASH });
        }
        if (pathStr.includes('objects')) {
          return JSON.stringify({ events: {}, arcs: {}, relationships: {}, pressures: {} });
        }
        throw new Error('ENOENT');
      });
      vi.mocked(fs.promises.readdir).mockResolvedValue([]);
      vi.mocked(fs.promises.access).mockRejectedValue(new Error('ENOENT'));

      const changes: EntityChanges = { added: [], modified: [], deleted: [] };
      const result = await repository.commit('graph-1', changes, 'create', 'Test', 'user-123');

      expect(result.userId).toBe('user-123');
    });

    it('should handle all entity types', async () => {
      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('current.json')) {
          return JSON.stringify({ treeHash: EMPTY_HASH });
        }
        if (pathStr.includes('objects')) {
          return JSON.stringify({ events: {}, arcs: {}, relationships: {}, pressures: {} });
        }
        throw new Error('ENOENT');
      });
      vi.mocked(fs.promises.readdir).mockResolvedValue([]);
      vi.mocked(fs.promises.access).mockRejectedValue(new Error('ENOENT'));

      const changes: EntityChanges = {
        added: [
          { type: 'event', id: 'e1', data: { description: 'Event' } },
          { type: 'arc', id: 'a1', data: { name: 'Arc' } },
          { type: 'relationship', id: 'r1', data: { weight: 1 } },
          { type: 'pressure', id: 'p1', data: { magnitude: 0.5 } },
        ],
        modified: [],
        deleted: [],
      };

      const result = await repository.commit('graph-1', changes, 'import', 'Import data');

      expect(result.changes.added).toHaveLength(4);
    });
  });

  describe('getHeadEntities()', () => {
    // An edit that is versioned over the head's data must not mistake a lost
    // object for an entity the head never had (issue 26, second review).
    it('leaves out an entity whose object cannot be read, and throws instead when strict', async () => {
      const spied = repository as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      vi.spyOn(spied, 'getCurrentTree').mockResolvedValue('tree-hash');
      vi.spyOn(spied, 'getTree').mockResolvedValue({
        events: {},
        arcs: { a1: 'hash-a1', a2: 'hash-a2' },
        relationships: {},
        pressures: {},
      });
      vi.spyOn(spied, 'getObject').mockImplementation(async (_graphId: unknown, hash: unknown) =>
        hash === 'hash-a1' ? { type: 'arc', data: { id: 'a1', level: 0 } } : null
      );

      expect(await repository.getHeadEntities('graph-1', 'arc', ['a1', 'a2', 'a3'])).toEqual({
        a1: { id: 'a1', level: 0 },
      });
      await expect(repository.getHeadEntities('graph-1', 'arc', ['a1', 'a2'], { strict: true })).rejects.toThrow(
        'arc a2'
      );
      // An id the tree does not name is simply absent, strict or not.
      expect(await repository.getHeadEntities('graph-1', 'arc', ['a1', 'a3'], { strict: true })).toEqual({
        a1: { id: 'a1', level: 0 },
      });
    });

    it('resolves a tree leniently by default, and throws for an unreadable entry when strict (a batch reads its head so)', async () => {
      const spied = repository as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      vi.spyOn(spied, 'getObjects').mockResolvedValue(new Map([['hash-a1', { type: 'arc', data: { id: 'a1' } }]]));
      const tree = { events: {}, arcs: { a1: 'hash-a1', a2: 'hash-a2' }, relationships: {}, pressures: {} };

      expect((await repository.resolveTree('graph-1', tree)).arcs).toEqual({ a1: { id: 'a1' } });
      await expect(repository.resolveTree('graph-1', tree, { strict: true })).rejects.toThrow('arc a2');
    });

    it('throws only for the entries a strict predicate names, and reports the rest it left out', async () => {
      const spied = repository as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      vi.spyOn(spied, 'getObjects').mockResolvedValue(new Map([['hash-a1', { type: 'arc', data: { id: 'a1' } }]]));
      const tree = {
        events: { e1: 'hash-e1' },
        arcs: { a1: 'hash-a1', a2: 'hash-a2' },
        relationships: {},
        pressures: {},
      };

      const unreadable: NonNullable<Parameters<VersionRepository['resolveTree']>[2]>['unreadable'] = [];
      const resolved = await repository.resolveTree('graph-1', tree, {
        strict: (type, id) => type === 'arc' && id === 'a1',
        unreadable,
      });
      expect(resolved.arcs).toEqual({ a1: { id: 'a1' } });
      expect(unreadable).toEqual([
        { type: 'event', id: 'e1' },
        { type: 'arc', id: 'a2' },
      ]);
      await expect(repository.resolveTree('graph-1', tree, { strict: (type) => type === 'event' })).rejects.toThrow(
        'event e1'
      );
    });
  });

  describe('checkout()', () => {
    it('should retrieve data at a specific version', async () => {
      const eventObject: ContentObject = {
        type: 'event',
        data: { id: 'e1', description: 'Test event' },
      };

      const treeObject: TreeObject = {
        events: { e1: sha(eventObject) },
        arcs: {},
        relationships: {},
        pressures: {},
      };

      const versionRef: VersionRef = {
        graphId: 'graph-1',
        version: 1,
        timestamp: new Date().toISOString(),
        parentVersion: 0,
        operation: 'create',
        changes: { added: [], modified: [], deleted: [] },
        treeHash: sha(treeObject),
      };

      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('versions/1.json')) {
          return JSON.stringify(versionRef);
        }
        if (pathStr.includes(sha(treeObject))) {
          return JSON.stringify(treeObject);
        }
        if (pathStr.includes(sha(eventObject))) {
          return JSON.stringify(eventObject);
        }
        throw new Error('ENOENT');
      });
      vi.mocked(fs.promises.readdir).mockResolvedValue([]);

      const result = await repository.checkout('graph-1', 1);

      expect(result.events).toHaveProperty('e1');
      expect(result.events['e1'].description).toBe('Test event');
    });

    it('should throw a not-found error for non-existent version', async () => {
      vi.mocked(fs.promises.readFile).mockRejectedValue(new Error('ENOENT'));
      vi.mocked(fs.promises.readdir).mockResolvedValue([]);

      // A NotFoundError, so a route answers 404, not 500.
      await expect(repository.checkout('graph-1', 999)).rejects.toThrow(NotFoundError);
      await expect(repository.checkout('graph-1', 999)).rejects.toThrow('Version 999 not found');
      await expect(repository.checkoutSelected('graph-1', 999, { events: 'all' })).rejects.toThrow(NotFoundError);
    });

    it('should resolve all entity types in tree', async () => {
      const event = { type: 'event', data: { id: 'e1' } };
      const arc = { type: 'arc', data: { id: 'a1' } };
      const relationship = { type: 'relationship', data: { id: 'r1' } };
      const pressure = { type: 'pressure', data: { id: 'p1' } };
      const treeObject: TreeObject = {
        events: { e1: sha(event) },
        arcs: { a1: sha(arc) },
        relationships: { r1: sha(relationship) },
        pressures: { p1: sha(pressure) },
      };

      const versionRef: VersionRef = {
        graphId: 'graph-1',
        version: 1,
        timestamp: new Date().toISOString(),
        parentVersion: 0,
        operation: 'import',
        changes: { added: [], modified: [], deleted: [] },
        treeHash: sha(treeObject),
      };

      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('versions/1.json')) return JSON.stringify(versionRef);
        if (pathStr.includes(sha(treeObject))) return JSON.stringify(treeObject);
        if (pathStr.includes(sha(event))) return JSON.stringify(event);
        if (pathStr.includes(sha(arc))) return JSON.stringify(arc);
        if (pathStr.includes(sha(relationship))) return JSON.stringify(relationship);
        if (pathStr.includes(sha(pressure))) return JSON.stringify(pressure);
        throw new Error('ENOENT');
      });
      vi.mocked(fs.promises.readdir).mockResolvedValue([]);

      const result = await repository.checkout('graph-1', 1);

      expect(Object.keys(result.events)).toContain('e1');
      expect(Object.keys(result.arcs)).toContain('a1');
      expect(Object.keys(result.relationships)).toContain('r1');
      expect(Object.keys(result.pressures)).toContain('p1');
    });
  });

  describe('getVersionHistory() and getLatestVersion()', () => {
    it('should return version history sorted by version descending', async () => {
      vi.mocked(fs.promises.readdir).mockResolvedValue(['0.json', '1.json', '2.json'] as any);

      const versions = [0, 1, 2].map((v) => ({
        graphId: 'graph-1',
        version: v,
        timestamp: new Date().toISOString(),
        parentVersion: v > 0 ? v - 1 : null,
        operation: 'create',
        changes: { added: [], modified: [], deleted: [] },
        treeHash: `hash-${v}`,
      }));

      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        const match = pathStr.match(/versions\/(\d+)\.json/);
        if (match) {
          const v = parseInt(match[1]);
          return JSON.stringify(versions[v]);
        }
        throw new Error('ENOENT');
      });

      const result = await repository.getVersionHistory('graph-1');

      expect(result.total).toBe(3);
      expect(result.versions[0].version).toBe(2); // Descending order
      expect(result.versions[1].version).toBe(1);
      expect(result.versions[2].version).toBe(0);
    });

    it('should paginate version history', async () => {
      vi.mocked(fs.promises.readdir).mockResolvedValue(['0.json', '1.json', '2.json', '3.json', '4.json'] as any);

      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        const match = pathStr.match(/versions\/(\d+)\.json/);
        if (match) {
          const v = parseInt(match[1]);
          return JSON.stringify({
            graphId: 'graph-1',
            version: v,
            timestamp: new Date().toISOString(),
            parentVersion: v > 0 ? v - 1 : null,
            operation: 'create',
            changes: { added: [], modified: [], deleted: [] },
            treeHash: `hash-${v}`,
          });
        }
        throw new Error('ENOENT');
      });

      const result = await repository.getVersionHistory('graph-1', 2, 1);

      expect(result.total).toBe(5);
      expect(result.versions).toHaveLength(2);
      expect(result.versions[0].version).toBe(3);
      expect(result.versions[1].version).toBe(2);
    });

    it('should return empty history for graph with no versions', async () => {
      vi.mocked(fs.promises.readdir).mockResolvedValue([]);

      const result = await repository.getVersionHistory('graph-1');

      expect(result.total).toBe(0);
      expect(result.versions).toHaveLength(0);
    });

    it('should get latest version', async () => {
      vi.mocked(fs.promises.readdir).mockResolvedValue(['0.json', '1.json', '5.json'] as any);

      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('versions/5.json')) {
          return JSON.stringify({
            graphId: 'graph-1',
            version: 5,
            timestamp: new Date().toISOString(),
            parentVersion: 1,
            operation: 'update',
            changes: { added: [], modified: [], deleted: [] },
            treeHash: 'latest-hash',
          });
        }
        throw new Error('ENOENT');
      });

      const result = await repository.getLatestVersion('graph-1');

      expect(result?.version).toBe(5);
    });

    it('should return null for latest version when no versions exist', async () => {
      vi.mocked(fs.promises.readdir).mockResolvedValue([]);

      const result = await repository.getLatestVersion('graph-1');

      expect(result).toBeNull();
    });
  });

  describe('rollback()', () => {
    it('should create a new version with rollback operation', async () => {
      const e1 = { type: 'event', data: { id: 'e1' } };
      const e2 = { type: 'event', data: { id: 'e2' } };
      const headTree = { events: { e1: sha(e1), e2: sha(e2) }, arcs: {}, relationships: {}, pressures: {} };
      const targetTree: TreeObject = {
        events: { e1: sha(e1) },
        arcs: {},
        relationships: {},
        pressures: {},
      };

      const targetVersion: VersionRef = {
        graphId: 'graph-1',
        version: 1,
        timestamp: new Date().toISOString(),
        parentVersion: 0,
        operation: 'create',
        changes: { added: [], modified: [], deleted: [] },
        treeHash: sha(targetTree),
      };

      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('versions/1.json')) return JSON.stringify(targetVersion);
        // The head (version 2) holds the tree `current.json` names.
        if (pathStr.includes('versions/2.json'))
          return JSON.stringify({ ...targetVersion, version: 2, parentVersion: 1, treeHash: sha(headTree) });
        if (pathStr.includes('current.json')) return JSON.stringify({ treeHash: sha(headTree) });
        if (pathStr.includes(sha(targetTree))) return JSON.stringify(targetTree);
        if (pathStr.includes(sha(headTree))) return JSON.stringify(headTree);
        if (pathStr.includes(sha(e1))) return JSON.stringify(e1);
        if (pathStr.includes(sha(e2))) return JSON.stringify(e2);
        throw new Error('ENOENT');
      });
      vi.mocked(fs.promises.readdir).mockResolvedValue(['0.json', '1.json', '2.json'] as any);
      vi.mocked(fs.promises.access).mockRejectedValue(new Error('ENOENT'));

      const result = await repository.rollback('graph-1', 1, 'user-123');

      expect(result.operation).toBe('rollback');
      expect(result.description).toBe('Restored version 1');
      expect(result.userId).toBe('user-123');
    });

    it('should throw error for non-existent target version', async () => {
      vi.mocked(fs.promises.readFile).mockRejectedValue(new Error('ENOENT'));
      vi.mocked(fs.promises.readdir).mockResolvedValue([]);

      await expect(repository.rollback('graph-1', 999)).rejects.toThrow(NotFoundError);
      await expect(repository.rollback('graph-1', 999)).rejects.toThrow('Version 999 not found');
    });
  });

  describe('storeObject() and getObject()', () => {
    it('should store object and return hash', async () => {
      vi.mocked(fs.promises.access).mockRejectedValue(new Error('ENOENT'));

      const obj: ContentObject = {
        type: 'event',
        data: { id: 'e1', description: 'Test' },
      };

      const hash = await repository.storeObject('graph-1', obj);

      expect(hash).toBeDefined();
      expect(hash).toHaveLength(64); // SHA-256 hex length
      expect(fs.promises.writeFile).toHaveBeenCalled();
    });

    it('should deduplicate identical objects', async () => {
      const obj: ContentObject = {
        type: 'event',
        data: { id: 'e1', description: 'Test' },
      };
      // The object's file is there and holds exactly this object.
      vi.mocked(fs.promises.readFile).mockResolvedValueOnce(JSON.stringify(obj));

      await repository.storeObject('graph-1', obj);

      // writeFile should not be called since object exists
      expect(fs.promises.writeFile).not.toHaveBeenCalled();
    });

    it('writes an object again whose file is there but torn (#57)', async () => {
      const obj: ContentObject = {
        type: 'event',
        data: { id: 'e1', description: 'Test' },
      };
      // A crash mid-write left the first bytes only: existing is not enough.
      vi.mocked(fs.promises.readFile).mockResolvedValueOnce(JSON.stringify(obj).slice(0, 10));

      const hash = await repository.storeObject('graph-1', obj);

      expect(fs.promises.writeFile).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`${hash}\\.json\\..*\\.tmp$`)),
        JSON.stringify(obj),
        expect.objectContaining({ encoding: 'utf-8' })
      );
      expect(fs.promises.rename).toHaveBeenCalledWith(
        expect.stringMatching(/\.tmp$/),
        expect.stringMatching(new RegExp(`${hash}\\.json$`))
      );
    });

    it('should retrieve stored object', async () => {
      const storedObj: ContentObject = {
        type: 'event',
        data: { id: 'e1', description: 'Test' },
      };

      vi.mocked(fs.promises.readFile).mockResolvedValueOnce(JSON.stringify(storedObj));

      const result = await repository.getObject('graph-1', sha(storedObj));

      expect(result?.type).toBe('event');
      expect(result?.data.id).toBe('e1');
    });

    it('should return null for non-existent object', async () => {
      vi.mocked(fs.promises.readFile).mockRejectedValue(new Error('ENOENT'));
      vi.mocked(fs.promises.readdir).mockResolvedValue([]);

      const result = await repository.getObject('graph-1', 'non-existent-hash');

      expect(result).toBeNull();
    });

    it('should check pack files for missing objects', async () => {
      const packed: ContentObject = { type: 'event', data: { id: 'e1' } };
      const packFile: PackFile = {
        id: 'pack-1',
        createdAt: new Date().toISOString(),
        versionRange: { start: 0, end: 10 },
        objects: {
          [sha(packed)]: packed,
        },
        trees: {},
        versions: [],
      };

      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('packs/pack-1.json')) {
          return JSON.stringify(packFile);
        }
        throw new Error('ENOENT');
      });
      vi.mocked(fs.promises.readdir).mockResolvedValue(['pack-1.json'] as any);
      vi.mocked(fs.promises.stat).mockResolvedValue({ size: 1, mtimeMs: 1 } as any);

      const result = await repository.getObject('graph-1', sha(packed));

      expect(result?.data.id).toBe('e1');
    });
  });

  describe('storeTree() and getTree()', () => {
    it('should store tree and return hash', async () => {
      vi.mocked(fs.promises.access).mockRejectedValue(new Error('ENOENT'));

      const tree: TreeObject = {
        events: { e1: 'hash1' },
        arcs: {},
        relationships: {},
        pressures: {},
      };

      const hash = await repository.storeTree('graph-1', tree);

      expect(hash).toBeDefined();
      expect(hash).toHaveLength(64);
    });

    it('should retrieve stored tree', async () => {
      const storedTree: TreeObject = {
        events: { e1: 'hash1' },
        arcs: { a1: 'hash2' },
        relationships: {},
        pressures: {},
      };

      vi.mocked(fs.promises.readFile).mockResolvedValueOnce(JSON.stringify(storedTree));

      const result = await repository.getTree('graph-1', sha(storedTree));

      expect(result.events['e1']).toBe('hash1');
      expect(result.arcs['a1']).toBe('hash2');
    });

    it('should throw error for non-existent tree', async () => {
      vi.mocked(fs.promises.readFile).mockRejectedValue(new Error('ENOENT'));
      vi.mocked(fs.promises.readdir).mockResolvedValue([]);

      await expect(repository.getTree('graph-1', 'non-existent')).rejects.toThrow('Tree not found');
    });
  });

  describe('packVersions()', () => {
    it('should create pack file for version range', async () => {
      const versions: VersionRef[] = [0, 1, 2].map((v) => ({
        graphId: 'graph-1',
        version: v,
        timestamp: new Date().toISOString(),
        parentVersion: v > 0 ? v - 1 : null,
        operation: 'create' as const,
        changes: {
          added: [{ type: 'event' as const, id: `e${v}`, hash: `hash-${v}` }],
          modified: [],
          deleted: [],
        },
        treeHash: `tree-${v}`,
      }));

      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        const versionMatch = pathStr.match(/versions\/(\d+)\.json/);
        if (versionMatch) {
          return JSON.stringify(versions[parseInt(versionMatch[1])]);
        }
        // The pack is read back before anything is removed.
        const pack = vi.mocked(fs.promises.writeFile).mock.calls.find((call) => String(call[0]).startsWith(pathStr));
        if (pathStr.includes('packs/') && pack) return pack[1] as string;
        if (pathStr.includes('hash-')) {
          return JSON.stringify({ type: 'event', data: { id: 'e1' } });
        }
        throw new Error('ENOENT');
      });

      vi.mocked(fs.promises.readdir).mockResolvedValue([] as any);

      await repository.packVersions('graph-1', 0, 2);

      const writeCalls = vi.mocked(fs.promises.writeFile).mock.calls;
      const packCall = writeCalls.find((call) => (call[0] as string).includes('packs/'));
      expect(packCall).toBeDefined();
    });

    it('should remove individual version files after packing', async () => {
      const versions: VersionRef[] = [0, 1].map((v) => ({
        graphId: 'graph-1',
        version: v,
        timestamp: new Date().toISOString(),
        parentVersion: v > 0 ? v - 1 : null,
        operation: 'create' as const,
        changes: { added: [], modified: [], deleted: [] },
        treeHash: `tree-${v}`,
      }));

      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        const versionMatch = pathStr.match(/versions\/(\d+)\.json/);
        if (versionMatch) {
          return JSON.stringify(versions[parseInt(versionMatch[1])]);
        }
        // The pack is read back before anything is removed.
        const pack = vi.mocked(fs.promises.writeFile).mock.calls.find((call) => String(call[0]).startsWith(pathStr));
        if (pathStr.includes('packs/') && pack) return pack[1] as string;
        throw new Error('ENOENT');
      });

      vi.mocked(fs.promises.readdir).mockResolvedValue([] as any);

      await repository.packVersions('graph-1', 0, 1);

      expect(fs.promises.unlink).toHaveBeenCalledWith(expect.stringContaining('versions/0.json'));
      expect(fs.promises.unlink).toHaveBeenCalledWith(expect.stringContaining('versions/1.json'));
    });

    it('should do nothing for empty version range', async () => {
      vi.mocked(fs.promises.readFile).mockRejectedValue(new Error('ENOENT'));
      vi.mocked(fs.promises.readdir).mockResolvedValue([]);

      await repository.packVersions('graph-1', 0, 0);

      const writeCalls = vi.mocked(fs.promises.writeFile).mock.calls;
      const packCall = writeCalls.find((call) => (call[0] as string).includes('packs/'));
      expect(packCall).toBeUndefined();
    });
  });

  describe('gc()', () => {
    it('should remove unreferenced objects', async () => {
      const tree = { events: { e1: 'ref-hash' }, arcs: {}, relationships: {}, pressures: {} };
      vi.mocked(fs.promises.readdir).mockImplementation(async (dirPath) => {
        const pathStr = dirPath.toString();
        if (pathStr.includes('versions')) {
          return ['0.json'] as any;
        }
        if (pathStr.includes('packs')) {
          return [] as any;
        }
        if (pathStr.includes('objects')) {
          return [`${sha(tree)}.json`, 'ref-hash.json', 'orphan-hash.json'] as any;
        }
        return [] as any;
      });

      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('versions/0.json')) {
          return JSON.stringify({
            graphId: 'graph-1',
            version: 0,
            timestamp: new Date().toISOString(),
            parentVersion: null,
            operation: 'create',
            changes: { added: [{ type: 'event', id: 'e1', hash: 'ref-hash' }], modified: [], deleted: [] },
            treeHash: sha(tree),
          });
        }
        if (pathStr.includes(`objects/${sha(tree)}.json`)) {
          return JSON.stringify(tree);
        }
        throw new Error('ENOENT');
      });

      vi.mocked(fs.promises.stat).mockResolvedValue({ size: 100 } as any);

      const result = await repository.gc('graph-1');

      expect(result.removedObjects).toBe(1);
      expect(result.freedBytes).toBe(100);
      expect(fs.promises.unlink).toHaveBeenCalledWith(expect.stringContaining('orphan-hash.json'));
    });

    it('should not remove referenced objects', async () => {
      const tree = { events: { e1: 'ref-hash' }, arcs: {}, relationships: {}, pressures: {} };
      vi.mocked(fs.promises.readdir).mockImplementation(async (dirPath) => {
        const pathStr = dirPath.toString();
        if (pathStr.includes('versions')) {
          return ['0.json'] as any;
        }
        if (pathStr.includes('packs')) {
          return [] as any;
        }
        if (pathStr.includes('objects')) {
          return [`${sha(tree)}.json`, 'ref-hash.json'] as any;
        }
        return [] as any;
      });

      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('versions/0.json')) {
          return JSON.stringify({
            graphId: 'graph-1',
            version: 0,
            timestamp: new Date().toISOString(),
            parentVersion: null,
            operation: 'create',
            changes: { added: [{ type: 'event', id: 'e1', hash: 'ref-hash' }], modified: [], deleted: [] },
            treeHash: sha(tree),
          });
        }
        if (pathStr.includes(`objects/${sha(tree)}.json`)) {
          return JSON.stringify(tree);
        }
        throw new Error('ENOENT');
      });

      const result = await repository.gc('graph-1');

      expect(result.removedObjects).toBe(0);
    });

    it('should keep an object a packed version names that no pack holds', async () => {
      const tree = { events: { e1: 'packed-hash' }, arcs: {}, relationships: {}, pressures: {} };
      const packFile: PackFile = {
        id: 'pack-1',
        createdAt: new Date().toISOString(),
        versionRange: { start: 0, end: 0 },
        objects: {},
        trees: { [sha(tree)]: tree },
        versions: [
          {
            graphId: 'graph-1',
            version: 0,
            timestamp: new Date().toISOString(),
            parentVersion: null,
            operation: 'create',
            changes: { added: [{ type: 'event', id: 'e1', hash: 'packed-hash' }], modified: [], deleted: [] },
            treeHash: sha(tree),
          },
        ],
      };
      vi.mocked(fs.promises.stat).mockResolvedValue({ size: 100, mtimeMs: Date.now() } as any);

      vi.mocked(fs.promises.readdir).mockImplementation(async (dirPath) => {
        const pathStr = dirPath.toString();
        if (pathStr.includes('versions')) return [] as any;
        if (pathStr.includes('packs')) return ['pack-1.json'] as any;
        if (pathStr.includes('objects')) return ['packed-hash.json'] as any;
        return [] as any;
      });

      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('packs/pack-1.json')) {
          return JSON.stringify(packFile);
        }
        throw new Error('ENOENT');
      });

      const result = await repository.gc('graph-1');

      expect(result.removedObjects).toBe(0);
    });

    it('removes a loose copy of an object a pack holds, unless the head names it (#80)', async () => {
      const tree = { events: { h: 'head-hash' }, arcs: {}, relationships: {}, pressures: {} };
      const packFile: PackFile = {
        id: 'pack-1',
        createdAt: new Date().toISOString(),
        versionRange: { start: 0, end: 0 },
        objects: { 'packed-hash': { type: 'event', data: {} }, 'head-hash': { type: 'event', data: {} } },
        trees: {},
        versions: [],
      };
      vi.mocked(fs.promises.readdir).mockImplementation(async (dirPath) => {
        const pathStr = dirPath.toString();
        if (pathStr.includes('versions')) return [] as any;
        if (pathStr.includes('packs')) return ['pack-1.json'] as any;
        if (pathStr.includes('objects')) return [`${sha(tree)}.json`, 'head-hash.json', 'packed-hash.json'] as any;
        return [] as any;
      });
      vi.mocked(fs.promises.readFile).mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('packs/pack-1.json')) return JSON.stringify(packFile);
        if (pathStr.endsWith('current.json')) return JSON.stringify({ treeHash: sha(tree) });
        if (pathStr.includes(`objects/${sha(tree)}.json`)) return JSON.stringify(tree);
        throw new Error('ENOENT');
      });
      vi.mocked(fs.promises.stat).mockResolvedValue({ size: 100, mtimeMs: Date.now() } as any);

      const result = await repository.gc('graph-1');

      expect(result.removedObjects).toBe(1);
      expect(fs.promises.unlink).toHaveBeenCalledWith(expect.stringContaining('packed-hash.json'));
      expect(fs.promises.unlink).not.toHaveBeenCalledWith(expect.stringContaining('head-hash.json'));
    });
  });

  describe('deleteGraph()', () => {
    it('should remove entire graph directory', async () => {
      await repository.deleteGraph('graph-1');

      expect(fs.promises.rm).toHaveBeenCalledWith(
        path.join(testDataDir, 'graphs', 'graph-1'),
        expect.objectContaining({ recursive: true, force: true, maxRetries: expect.any(Number) })
      );
    });
  });

  describe('Content Addressable Storage', () => {
    it('should produce consistent hashes for same content', async () => {
      vi.mocked(fs.promises.access).mockRejectedValue(new Error('ENOENT'));

      const obj: ContentObject = {
        type: 'event',
        data: { id: 'e1', description: 'Test' },
      };

      const hash1 = await repository.storeObject('graph-1', obj);
      const hash2 = await repository.storeObject('graph-1', obj);

      expect(hash1).toBe(hash2);
    });

    it('should produce different hashes for different content', async () => {
      vi.mocked(fs.promises.access).mockRejectedValue(new Error('ENOENT'));

      const hash1 = await repository.storeObject('graph-1', {
        type: 'event',
        data: { id: 'e1', description: 'Test 1' },
      });

      const hash2 = await repository.storeObject('graph-1', {
        type: 'event',
        data: { id: 'e2', description: 'Test 2' },
      });

      expect(hash1).not.toBe(hash2);
    });
  });
});
