/**
 * Tests for ApiKeyRepository
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as bcrypt from 'bcrypt';
import {
  ApiKeyRepository,
  ApiKeyRepositoryConfig,
  LAST_USED_WRITE_INTERVAL_MS,
  VERIFIED_KEY_TTL_MS,
} from './ApiKeyRepository';
import { DEFAULT_RATE_LIMITS } from '../models/ApiKey';

// bcrypt's exports cannot be spied on directly; a pass-through mock can be counted.
vi.mock('bcrypt', async (importOriginal) => {
  const actual = await importOriginal<typeof import('bcrypt')>();
  return { ...actual, compare: vi.fn(actual.compare) };
});

describe('ApiKeyRepository', () => {
  let repository: ApiKeyRepository;
  let testDir: string;
  let config: ApiKeyRepositoryConfig;

  beforeEach(async () => {
    // Create a unique temp directory for each test
    testDir = path.join(os.tmpdir(), `api-key-test-${Date.now()}-${Math.random().toString(36).substring(7)}`);
    await fs.promises.mkdir(testDir, { recursive: true });

    config = {
      dataDir: testDir,
      bcryptRounds: 4, // Use low rounds for faster tests
      adminKeyEnvVar: 'TEST_ADMIN_API_KEY',
    };

    // Clear environment variable
    delete process.env.TEST_ADMIN_API_KEY;

    repository = new ApiKeyRepository(config);
  });

  afterEach(async () => {
    // Cleanup test directory
    try {
      await fs.promises.rm(testDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe('initialization', () => {
    it('should initialize and create keys directory', async () => {
      await repository.initialize();

      const keysDir = path.join(testDir, 'keys');
      const stat = await fs.promises.stat(keysDir);
      expect(stat.isDirectory()).toBe(true);
    });

    it('should auto-generate admin key on first init', async () => {
      // Capture console output
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await repository.initialize();

      // Should have created admin key
      const hasAdmin = await repository.hasAdminKey();
      expect(hasAdmin).toBe(true);

      // Should have logged the key
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('AUTO-GENERATED ADMIN API KEY')
      );

      consoleSpy.mockRestore();
    });

    it('should use admin key from environment variable', async () => {
      process.env.TEST_ADMIN_API_KEY = 'test_admin_key_12345';

      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await repository.initialize();

      // Should have created admin key from env
      const hasAdmin = await repository.hasAdminKey();
      expect(hasAdmin).toBe(true);

      // Should log that key was loaded from env
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Admin API key loaded from TEST_ADMIN_API_KEY')
      );

      consoleSpy.mockRestore();
    });

    it('registers the env admin key even when another admin key is already stored', async () => {
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      // First run: no env key, so an admin key is auto-generated and stored.
      await repository.initialize();
      expect((await repository.findAll({ hasPermission: 'admin' })).length).toBe(1);

      // Second run against the same store, now with an env key configured.
      const envKey = 'ak_envconfigured_admin_key_abcdef';
      process.env.TEST_ADMIN_API_KEY = envKey;
      const second = new ApiKeyRepository(config);
      await second.initialize();

      const validated = await second.validateKey(envKey);
      expect(validated?.hasPermission('admin')).toBe(true);
      expect((await second.findAll({ hasPermission: 'admin' })).length).toBe(2);

      // Third run: already registered, so nothing new is added.
      const third = new ApiKeyRepository(config);
      await third.initialize();
      expect((await third.findAll({ hasPermission: 'admin' })).length).toBe(2);

      consoleSpy.mockRestore();
    });

    it('does not re-register a revoked env admin key', async () => {
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const envKey = 'ak_revokedenv_admin_key_abcdef';
      process.env.TEST_ADMIN_API_KEY = envKey;
      await repository.initialize();
      // Keep another live admin key so the store still "has admin".
      await repository.create({ name: 'other admin', permissions: ['admin'] });
      const stored = await repository.validateKey(envKey);
      await repository.revoke(stored!.id);

      const next = new ApiKeyRepository(config);
      await next.initialize();
      expect(await next.validateKey(envKey)).toBeNull();

      consoleSpy.mockRestore();
    });

    it.each([
      ['the only admin key', false],
      ['beside another admin key', true],
    ])('repairs a malformed stored record of the env admin key, as %s, rather than adding a second', async (_label, otherAdmin) => {
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const envKey = 'ak_brokenenv_admin_key_abcdef';
      process.env.TEST_ADMIN_API_KEY = envKey;
      await repository.initialize();
      if (otherAdmin) await repository.create({ name: 'other admin', permissions: ['admin'] });

      // Break the env key's stored record the way an old version could.
      const keysFile = path.join(testDir, 'keys', 'keys.json');
      const stored = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<Record<string, unknown>>;
      const envRecord = stored.find((key) => key.name === 'Admin Key (from env)')!;
      envRecord.allowedGraphs = [];
      await fs.promises.writeFile(keysFile, JSON.stringify(stored));

      const next = new ApiKeyRepository(config);
      await next.initialize();

      const validated = await next.validateKey(envKey);
      expect(validated?.id).toBe(envRecord.id);
      expect(validated?.hasPermission('admin')).toBe(true);
      expect((await next.findAll()).filter((key) => key.keyPrefix === envRecord.keyPrefix)).toHaveLength(1);

      consoleSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it('should not re-initialize if already initialized', async () => {
      await repository.initialize();
      const keys1 = await repository.findAll();

      await repository.initialize();
      const keys2 = await repository.findAll();

      // Should have same number of keys (no duplicate admin key)
      expect(keys1.length).toBe(keys2.length);
    });
  });

  describe('generateKey', () => {
    beforeEach(async () => {
      await repository.initialize();
    });

    it('should generate a valid API key', async () => {
      const { rawKey, keyHash, keyPrefix } = await repository.generateKey();

      expect(rawKey).toMatch(/^ak_[A-Za-z0-9_-]+$/);
      expect(rawKey.length).toBeGreaterThan(20);
      expect(keyHash).toBeDefined();
      expect(keyHash.length).toBeGreaterThan(50);
      expect(keyPrefix).toBe(rawKey.substring(0, 11)); // 'ak_' + 8 chars
    });

    it('should generate unique keys', async () => {
      const key1 = await repository.generateKey();
      const key2 = await repository.generateKey();

      expect(key1.rawKey).not.toBe(key2.rawKey);
      expect(key1.keyHash).not.toBe(key2.keyHash);
    });
  });

  describe('create', () => {
    beforeEach(async () => {
      await repository.initialize();
    });

    it('should create a new API key', async () => {
      const response = await repository.create({
        name: 'Test Key',
        permissions: ['read:events', 'write:events'],
      });

      expect(response.id).toBeDefined();
      expect(response.key).toMatch(/^ak_/);
      expect(response.keyPrefix.length).toBe(11);
      expect(response.name).toBe('Test Key');
      expect(response.permissions).toContain('read:events');
      expect(response.permissions).toContain('write:events');
    });

    it('should create key with custom rate limits', async () => {
      const response = await repository.create({
        name: 'Custom Rate Limit Key',
        permissions: ['read:events'],
        rateLimit: {
          requestsPerMinute: 10,
          requestsPerHour: 100,
          requestsPerDay: 500,
        },
      });

      const key = await repository.findById(response.id);
      expect(key?.rateLimit.requestsPerMinute).toBe(10);
      expect(key?.rateLimit.requestsPerHour).toBe(100);
      expect(key?.rateLimit.requestsPerDay).toBe(500);
    });

    it('should create key with allowed graphs', async () => {
      const response = await repository.create({
        name: 'Graph Limited Key',
        permissions: ['read:events'],
        allowedGraphs: ['graph1', 'graph2'],
      });

      const key = await repository.findById(response.id);
      expect(key?.allowedGraphs).toEqual(['graph1', 'graph2']);
    });

    it('should create key with expiration', async () => {
      const expiresAt = new Date(Date.now() + 86400000).toISOString(); // 1 day from now
      const response = await repository.create({
        name: 'Expiring Key',
        permissions: ['read:events'],
        expiresAt,
      });

      const key = await repository.findById(response.id);
      expect(key?.expiresAt).toBe(expiresAt);
    });

    it('should persist key to disk', async () => {
      await repository.create({
        name: 'Persistent Key',
        permissions: ['read:events'],
      });

      // Create new repository instance to verify persistence
      const newRepo = new ApiKeyRepository(config);
      await newRepo.initialize();

      const keys = await newRepo.findAll();
      const persistentKey = keys.find((k) => k.name === 'Persistent Key');
      expect(persistentKey).toBeDefined();
    });
  });

  describe('findById', () => {
    beforeEach(async () => {
      await repository.initialize();
    });

    it('should find key by ID', async () => {
      const response = await repository.create({
        name: 'Findable Key',
        permissions: ['read:events'],
      });

      const key = await repository.findById(response.id);
      expect(key).not.toBeNull();
      expect(key?.name).toBe('Findable Key');
    });

    it('should return null for non-existent key', async () => {
      const key = await repository.findById('non-existent-id');
      expect(key).toBeNull();
    });
  });

  describe('findByPrefix', () => {
    beforeEach(async () => {
      await repository.initialize();
    });

    it('should find key by prefix', async () => {
      const response = await repository.create({
        name: 'Prefix Key',
        permissions: ['read:events'],
      });

      const key = await repository.findByPrefix(response.keyPrefix);
      expect(key).not.toBeNull();
      expect(key?.name).toBe('Prefix Key');
    });

    it('should return null for non-existent prefix', async () => {
      const key = await repository.findByPrefix('ak_nonexist');
      expect(key).toBeNull();
    });
  });

  describe('persistence', () => {
    const keysFile = (): string => path.join(testDir, 'keys', 'keys.json');

    beforeEach(async () => {
      await repository.initialize();
    });

    it('keeps the keys file whole under concurrent authenticated requests', async () => {
      const created = await Promise.all(
        [1, 2, 3].map((n) => repository.create({ name: `Concurrent ${n}`, permissions: ['read:events'] }))
      );

      // Every validation rewrites the file (lastUsedAt); fire them together.
      const results = await Promise.all(
        Array.from({ length: 30 }, (_, i) => repository.validateKey(created[i % 3].key))
      );
      expect(results.every((key) => key !== null)).toBe(true);

      const stored = JSON.parse(await fs.promises.readFile(keysFile(), 'utf8')) as Array<{ name: string }>;
      expect(stored.map((key) => key.name)).toEqual(
        expect.arrayContaining(['Concurrent 1', 'Concurrent 2', 'Concurrent 3'])
      );
      const leftovers = (await fs.promises.readdir(path.dirname(keysFile()))).filter((f) => f.endsWith('.tmp'));
      expect(leftovers).toEqual([]);
    });

    it.skipIf(process.platform === 'win32')('writes the keys file readable by its owner only', async () => {
      await repository.create({ name: 'Mode', permissions: ['read:events'] });

      const mode = (await fs.promises.stat(keysFile())).mode & 0o777;
      expect(mode).toBe(0o600);
    });

    it('leaves the previous file in place when a write fails, and keeps writing afterwards', async () => {
      await repository.create({ name: 'Before', permissions: ['read:events'] });
      const before = await fs.promises.readFile(keysFile(), 'utf8');

      const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('disk full'));
      await expect(repository.create({ name: 'Lost', permissions: ['read:events'] })).rejects.toThrow('disk full');
      rename.mockRestore();

      expect(await fs.promises.readFile(keysFile(), 'utf8')).toBe(before);

      await repository.create({ name: 'After', permissions: ['read:events'] });
      const stored = JSON.parse(await fs.promises.readFile(keysFile(), 'utf8')) as Array<{ name: string }>;
      expect(stored.map((key) => key.name)).toEqual(expect.arrayContaining(['Before', 'After']));
    });
  });

  describe('validateKey', () => {
    beforeEach(async () => {
      await repository.initialize();
    });

    it('should validate a correct key', async () => {
      const response = await repository.create({
        name: 'Validate Key',
        permissions: ['read:events'],
      });

      const key = await repository.validateKey(response.key);
      expect(key).not.toBeNull();
      expect(key?.name).toBe('Validate Key');
    });

    it('should return null for invalid key', async () => {
      const key = await repository.validateKey('ak_invalid_key_12345');
      expect(key).toBeNull();
    });

    it('should return null for malformed key', async () => {
      const key = await repository.validateKey('invalid');
      expect(key).toBeNull();
    });

    it('should return null for revoked key', async () => {
      const response = await repository.create({
        name: 'Revokable Key',
        permissions: ['read:events'],
      });

      await repository.revoke(response.id);

      const key = await repository.validateKey(response.key);
      expect(key).toBeNull();
    });

    it('should return null for expired key', async () => {
      const expiredDate = new Date(Date.now() - 1000).toISOString(); // 1 second ago
      const response = await repository.create({
        name: 'Expired Key',
        permissions: ['read:events'],
        expiresAt: expiredDate,
      });

      const key = await repository.validateKey(response.key);
      expect(key).toBeNull();
    });

    it('should update lastUsedAt on successful validation', async () => {
      const response = await repository.create({
        name: 'Touch Key',
        permissions: ['read:events'],
      });

      const keyBefore = await repository.findById(response.id);
      const lastUsedBefore = keyBefore?.lastUsedAt;

      // Wait a bit to ensure time difference
      await new Promise((resolve) => setTimeout(resolve, 10));

      await repository.validateKey(response.key);

      const keyAfter = await repository.findById(response.id);
      expect(keyAfter?.lastUsedAt).not.toBe(lastUsedBefore);
    });
  });

  describe('malformed key fields (#76)', () => {
    beforeEach(async () => {
      await repository.initialize();
    });

    it('refuses to create a key whose allowedGraphs or rateLimit is malformed', async () => {
      const bad = [
        { allowedGraphs: 42 },
        { allowedGraphs: 'graph_1' },
        { allowedGraphs: '' },
        { rateLimit: { requestsPerMinute: 'lots' } },
      ];
      for (const fields of bad) {
        await expect(
          repository.create({ name: 'Bad', permissions: ['read:events'], ...(fields as object) })
        ).rejects.toThrow(/validation failed/);
      }
      expect((await repository.findAll()).filter((key) => key.name === 'Bad')).toEqual([]);
    });

    /** Write `records` (built on a real stored key) as keys.json and load it afresh. */
    async function reload(records: Array<Record<string, unknown>>): Promise<ApiKeyRepository> {
      const keysFile = path.join(testDir, 'keys', 'keys.json');
      await fs.promises.writeFile(keysFile, JSON.stringify(records));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const reloaded = new ApiKeyRepository(config);
      await reloaded.initialize();
      return reloaded;
    }

    async function storedBase(): Promise<Record<string, unknown>> {
      await repository.create({ name: 'Template', permissions: ['read:events'] });
      const keysFile = path.join(testDir, 'keys', 'keys.json');
      const stored = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<Record<string, unknown>>;
      return stored.find((key) => key.name === 'Template')!;
    }

    it('reads the records earlier versions stored, the way those versions read them or more strictly', async () => {
      const base = await storedBase();
      const record = (id: string, prefix: string, fields: Record<string, unknown>) => ({ ...base, id, name: id, keyPrefix: prefix, ...fields });
      const reloaded = await reload([
        record('stringGraph', 'ak_AAAAAAA1', { allowedGraphs: 'g1' }),
        record('nullGraphs', 'ak_AAAAAAA2', { allowedGraphs: null }),
        record('emptyGraphs', 'ak_AAAAAAA3', { allowedGraphs: '' }),
        record('zeroStreams', 'ak_AAAAAAA4', { rateLimit: { ...DEFAULT_RATE_LIMITS, concurrentStreams: 0 } }),
        record('oddLimits', 'ak_AAAAAAA5', {
          rateLimit: { ...DEFAULT_RATE_LIMITS, requestsPerMinute: 'lots', requestsPerHour: '10', requestsPerDay: 10.5, batchSizeLimit: 0 },
        }),
        record('stringPermission', 'ak_AAAAAAA6', { permissions: 'read:events' }),
      ]);

      const byId = async (id: string) => (await reloaded.findById(id))!;
      expect((await byId('stringGraph')).allowedGraphs).toEqual(['g1']);
      expect((await byId('stringGraph')).canAccessGraph('g17')).toBe(false);
      expect((await byId('nullGraphs')).allowedGraphs).toBe('*');
      expect((await byId('emptyGraphs')).allowedGraphs).toBe('*');
      expect((await byId('zeroStreams')).rateLimit.concurrentStreams).toBe(1);
      // Read as the old `count >= limit` read them: "10" as 10, 10.5 as 11.
      expect((await byId('oddLimits')).rateLimit.requestsPerHour).toBe(10);
      expect((await byId('oddLimits')).rateLimit.requestsPerDay).toBe(11);
      expect((await byId('oddLimits')).rateLimit.requestsPerMinute).toBe(DEFAULT_RATE_LIMITS.requestsPerMinute);
      expect((await byId('oddLimits')).rateLimit.batchSizeLimit).toBe(DEFAULT_RATE_LIMITS.batchSizeLimit);
      expect((await byId('stringPermission')).permissions).toEqual(['read:events']);
      for (const id of ['stringGraph', 'nullGraphs', 'zeroStreams', 'oddLimits', 'stringPermission']) {
        expect((await byId(id)).loadError).toBeUndefined();
      }
      vi.restoreAllMocks();
    });

    it('lists a record it still cannot read as a key, usable by nobody, and lets it be repaired or deleted', async () => {
      const base = await storedBase();
      const reloaded = await reload([
        { ...base, id: 'key_empty_graphs', name: 'Empty graphs', keyPrefix: 'ak_BBBBBBB1', allowedGraphs: [] },
        { ...base, id: 'key_no_permissions', name: 'No permissions', keyPrefix: 'ak_BBBBBBB2', permissions: ['bogus'] },
      ]);

      // (Neither counts as an admin key, so the store also made itself one.)
      const listed = (await reloaded.findAll()).map((key) => key.id);
      expect(listed).toEqual(expect.arrayContaining(['key_empty_graphs', 'key_no_permissions']));
      const broken = (await reloaded.findById('key_empty_graphs'))!;
      expect(broken.loadError).toMatch(/allowedGraphs/);
      expect(broken.isValid()).toBe(false);
      expect(broken.canAccessGraph('anything')).toBe(false);
      expect((broken.toJSON() as { loadError?: string }).loadError).toBeDefined();

      // Repaired by an update: usable again, as it was stored (active).
      const repaired = await reloaded.updateById('key_empty_graphs', { allowedGraphs: ['g1'] });
      expect(repaired?.loadError).toBeUndefined();
      expect(repaired?.isValid()).toBe(true);
      expect((repaired!.toStorage() as unknown as { loadError?: string }).loadError).toBeUndefined();

      // Deleted: gone from the file too.
      expect(await reloaded.delete('key_no_permissions')).toBe(true);
      const keysFile = path.join(testDir, 'keys', 'keys.json');
      const after = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<{ id: string; loadError?: string }>;
      expect(after.map((key) => key.id)).not.toContain('key_no_permissions');
      expect(after.every((key) => key.loadError === undefined)).toBe(true);
      vi.restoreAllMocks();
    });

    it('keeps a key that refused every request unusable, and writes it back as it was (#76)', async () => {
      const base = await storedBase();
      const zero = { ...base, id: 'key_zero', name: 'Zero', keyPrefix: 'ak_DDDDDDD1', rateLimit: { ...DEFAULT_RATE_LIMITS, requestsPerMinute: 0 } };
      const nulled = { ...base, id: 'key_null', name: 'Null', keyPrefix: 'ak_DDDDDDD2', rateLimit: { ...DEFAULT_RATE_LIMITS, requestsPerDay: null } };
      const reloaded = await reload([zero, nulled]);

      for (const id of ['key_zero', 'key_null']) {
        const key = (await reloaded.findById(id))!;
        expect(key.loadError).toMatch(/refused every request/);
        expect(key.isValid()).toBe(false);
      }

      // Another write leaves both records as they were stored.
      await reloaded.create({ name: 'Written after', permissions: ['read:events'] });
      const keysFile = path.join(testDir, 'keys', 'keys.json');
      const after = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<Record<string, unknown>>;
      expect(after.find((key) => key.id === 'key_zero')).toEqual(zero);
      expect(after.find((key) => key.id === 'key_null')).toEqual(nulled);
      vi.restoreAllMocks();
    });

    it('keeps what a newer version stored that this one does not know (#76)', async () => {
      const base = await storedBase();
      const newer = {
        ...base,
        id: 'key_newer',
        name: 'Newer',
        keyPrefix: 'ak_EEEEEEE1',
        permissions: ['read:events', 'read:futures'],
        rateLimit: { ...DEFAULT_RATE_LIMITS, tokensPerDay: 5 },
        owner: 'team-a',
      };
      const reloaded = await reload([newer]);
      const key = (await reloaded.findById('key_newer'))!;
      expect(key.loadError).toBeUndefined();
      expect(key.permissions).toEqual(['read:events']);

      await reloaded.updateById('key_newer', { name: 'Renamed' });
      const keysFile = path.join(testDir, 'keys', 'keys.json');
      const after = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<Record<string, unknown>>;
      const written = after.find((record) => record.id === 'key_newer')!;
      expect(written.name).toBe('Renamed');
      expect(written.owner).toBe('team-a');
      expect(written.permissions).toEqual(['read:events', 'read:futures']);
      expect((written.rateLimit as Record<string, unknown>).tokensPerDay).toBe(5);
      vi.restoreAllMocks();
    });

    it('does not lose a working key from the prefix index when a malformed record with its prefix is deleted', async () => {
      const live = await repository.create({ name: 'Live', permissions: ['read:events'] });
      const keysFile = path.join(testDir, 'keys', 'keys.json');
      const stored = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<Record<string, unknown>>;
      const liveRecord = stored.find((key) => key.id === live.id)!;
      // A malformed record with the same prefix, stored after the working one.
      const stale = { ...liveRecord, id: 'key_stale', name: 'Stale', allowedGraphs: [] };
      const reloaded = await reload([...stored, stale]);

      expect((await reloaded.validateKey(live.key))?.id).toBe(live.id);
      expect(await reloaded.delete('key_stale')).toBe(true);
      // A fresh store, so the answer comes from the prefix index, not memory.
      const fresh = new ApiKeyRepository(config);
      await fresh.initialize();
      expect((await fresh.validateKey(live.key))?.id).toBe(live.id);
      expect((await reloaded.findByPrefix(live.keyPrefix))?.id).toBe(live.id);

      // Deleting the stale record second, in the other order, keeps it too.
      const again = await reload([stale, liveRecord]);
      expect(await again.delete('key_stale')).toBe(true);
      expect((await again.findByPrefix(live.keyPrefix))?.id).toBe(live.id);
      vi.restoreAllMocks();
    });

    it('lets the next key with a prefix take the index when the indexed one is deleted', async () => {
      const live = await repository.create({ name: 'Live', permissions: ['read:events'] });
      const keysFile = path.join(testDir, 'keys', 'keys.json');
      const stored = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<Record<string, unknown>>;
      const liveRecord = stored.find((key) => key.id === live.id)!;
      const twin = { ...liveRecord, id: 'key_twin', name: 'Twin' };
      const reloaded = await reload([liveRecord, twin]);
      const indexed = (await reloaded.findByPrefix(live.keyPrefix))!.id;
      await reloaded.delete(indexed);
      expect((await reloaded.findByPrefix(live.keyPrefix))?.id).toBe(indexed === live.id ? 'key_twin' : live.id);
      vi.restoreAllMocks();
    });

    it('keeps in the file a record that is not a key at all, rather than deleting it on the next write', async () => {
      const base = await storedBase();
      const reloaded = await reload([{ ...base, id: 'key_no_hash', name: 'No hash', keyHash: undefined, keyPrefix: 'ak_CCCCCCC1' }]);
      expect(await reloaded.findById('key_no_hash')).toBeNull();

      await reloaded.create({ name: 'Written after', permissions: ['read:events'] });
      const keysFile = path.join(testDir, 'keys', 'keys.json');
      const after = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<{ id: string }>;
      expect(after.map((key) => key.id)).toContain('key_no_hash');
      vi.restoreAllMocks();
    });

    it('matches allowed graphs by exact id, never by substring', async () => {
      const response = await repository.create({ name: 'Exact', permissions: ['read:events'], allowedGraphs: ['graph_1'] });
      const key = await repository.findById(response.id);

      expect(key?.canAccessGraph('graph_1')).toBe(true);
      expect(key?.canAccessGraph('graph_17')).toBe(false);
      expect(key?.canAccessGraph('graph_')).toBe(false);

      // Should a malformed value ever be assigned, access fails closed rather
      // than throwing or matching by substring.
      (key as unknown as { allowedGraphs: unknown }).allowedGraphs = 'graph_17';
      expect(key?.canAccessGraph('graph_1')).toBe(false);
    });
  });

  describe('verified keys and their last use (#72)', () => {
    beforeEach(async () => {
      await repository.initialize();
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('runs bcrypt once for a key used again and again', async () => {
      const response = await repository.create({ name: 'Cached', permissions: ['read:events'] });
      const compare = vi.mocked(bcrypt.compare);
      compare.mockClear();

      for (let i = 0; i < 5; i++) {
        expect((await repository.validateKey(response.key))?.id).toBe(response.id);
      }

      expect(compare).toHaveBeenCalledTimes(1);
    });

    it('runs bcrypt once for the same key checked by many requests at once', async () => {
      const response = await repository.create({ name: 'Burst', permissions: ['read:events'] });
      const compare = vi.mocked(bcrypt.compare);
      compare.mockClear();

      const results = await Promise.all(Array.from({ length: 25 }, () => repository.validateKey(response.key)));

      expect(results.every((key) => key?.id === response.id)).toBe(true);
      expect(compare).toHaveBeenCalledTimes(1);
    });

    it('does not remember a key that failed, nor accept a near miss of one that passed', async () => {
      const response = await repository.create({ name: 'Near miss', permissions: ['read:events'] });
      await repository.validateKey(response.key);

      const forged = response.key.slice(0, -1) + (response.key.endsWith('A') ? 'B' : 'A');
      expect(await repository.validateKey(forged)).toBeNull();
      expect(repository.findRecentlyVerified(forged)).toBeNull();
    });

    it('forgets a verified key the moment it is revoked', async () => {
      const response = await repository.create({ name: 'Revoked after use', permissions: ['read:events'] });
      expect(await repository.validateKey(response.key)).not.toBeNull();

      await repository.revoke(response.id);

      expect(repository.findRecentlyVerified(response.key)).toBeNull();
      expect(await repository.validateKey(response.key)).toBeNull();
    });

    it('forgets a verified key the moment it is deleted', async () => {
      const response = await repository.create({ name: 'Deleted after use', permissions: ['read:events'] });
      expect(await repository.validateKey(response.key)).not.toBeNull();

      await repository.delete(response.id);

      expect(await repository.validateKey(response.key)).toBeNull();
    });

    it('stops accepting a verified key once it expires', async () => {
      const response = await repository.create({
        name: 'Expires after use',
        permissions: ['read:events'],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      expect(await repository.validateKey(response.key)).not.toBeNull();

      const key = await repository.findById(response.id);
      key!.expiresAt = new Date(Date.now() - 1000).toISOString();

      expect(await repository.validateKey(response.key)).toBeNull();
    });

    it('checks the key again with bcrypt once the memory of it lapses', async () => {
      const response = await repository.create({ name: 'Lapses', permissions: ['read:events'] });
      await repository.validateKey(response.key);
      const compare = vi.mocked(bcrypt.compare);
      compare.mockClear();

      const later = Date.now() + VERIFIED_KEY_TTL_MS + 1;
      vi.spyOn(Date, 'now').mockReturnValue(later);

      expect(await repository.validateKey(response.key)).not.toBeNull();
      expect(compare).toHaveBeenCalledTimes(1);
    });

    it('writes the keys file for a key\'s last use at most once a minute, but keeps it current in memory', async () => {
      const response = await repository.create({ name: 'Busy', permissions: ['read:events'] });
      const rename = vi.spyOn(fs.promises, 'rename');

      for (let i = 0; i < 10; i++) {
        await repository.validateKey(response.key);
      }
      expect(rename).toHaveBeenCalledTimes(1);

      const now = Date.now() + LAST_USED_WRITE_INTERVAL_MS + 1;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      await repository.validateKey(response.key);
      expect(rename).toHaveBeenCalledTimes(2);

      const key = await repository.findById(response.id);
      expect(key?.lastUsedAt).toBeDefined();
    });

    it('accepts the key even when its last use cannot be written', async () => {
      const response = await repository.create({ name: 'Disk full', permissions: ['read:events'] });
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('disk full'));

      expect((await repository.validateKey(response.key))?.id).toBe(response.id);
    });
  });

  describe('findAll', () => {
    beforeEach(async () => {
      await repository.initialize();
    });

    it('should find all keys', async () => {
      await repository.create({ name: 'Key 1', permissions: ['read:events'] });
      await repository.create({ name: 'Key 2', permissions: ['write:events'] });

      const keys = await repository.findAll();
      // +1 for auto-generated admin key
      expect(keys.length).toBeGreaterThanOrEqual(2);
    });

    it('should filter by active status', async () => {
      await repository.create({ name: 'Active Key', permissions: ['read:events'] });
      await repository.create({ name: 'Revoked Key', permissions: ['read:events'] });

      // Revoke the second key
      const keys = await repository.findAll();
      const revokedKey = keys.find((k) => k.name === 'Revoked Key');
      if (revokedKey) {
        await repository.revoke(revokedKey.id);
      }

      const activeKeys = await repository.findAll({ isActive: true });
      expect(activeKeys.every((k) => k.isActive)).toBe(true);
    });

    it('should filter by permission', async () => {
      await repository.create({ name: 'Reader', permissions: ['read:events'] });
      await repository.create({ name: 'Writer', permissions: ['write:events'] });

      const readers = await repository.findAll({ hasPermission: 'read:events' });
      expect(readers.every((k) => k.hasPermission('read:events'))).toBe(true);
    });

    it('should filter by allowed graph', async () => {
      await repository.create({ name: 'Graph1 Key', permissions: ['read:events'], allowedGraphs: ['graph1'] });
      await repository.create({ name: 'All Graphs Key', permissions: ['read:events'], allowedGraphs: '*' });

      const graph1Keys = await repository.findAll({ allowedGraph: 'graph1' });
      expect(graph1Keys.every((k) => k.canAccessGraph('graph1'))).toBe(true);
    });
  });

  describe('updateById', () => {
    beforeEach(async () => {
      await repository.initialize();
    });

    it('should update key name', async () => {
      const response = await repository.create({ name: 'Original Name', permissions: ['read:events'] });

      const updated = await repository.updateById(response.id, { name: 'Updated Name' });
      expect(updated?.name).toBe('Updated Name');
    });

    it('should update key permissions', async () => {
      const response = await repository.create({ name: 'Test Key', permissions: ['read:events'] });

      const updated = await repository.updateById(response.id, {
        permissions: ['read:events', 'write:events'],
      });
      expect(updated?.permissions).toContain('write:events');
    });

    it('should update rate limits', async () => {
      const response = await repository.create({ name: 'Test Key', permissions: ['read:events'] });

      const updated = await repository.updateById(response.id, {
        rateLimit: { requestsPerMinute: 5 },
      });
      expect(updated?.rateLimit.requestsPerMinute).toBe(5);
    });

    it('should return null for non-existent key', async () => {
      const updated = await repository.updateById('non-existent', { name: 'New Name' });
      expect(updated).toBeNull();
    });
  });

  describe('revoke', () => {
    beforeEach(async () => {
      await repository.initialize();
    });

    it('should revoke a key', async () => {
      const response = await repository.create({ name: 'Revokable', permissions: ['read:events'] });

      const success = await repository.revoke(response.id);
      expect(success).toBe(true);

      const key = await repository.findById(response.id);
      expect(key?.isActive).toBe(false);
    });

    it('should return false for non-existent key', async () => {
      const success = await repository.revoke('non-existent');
      expect(success).toBe(false);
    });
  });

  describe('delete', () => {
    beforeEach(async () => {
      await repository.initialize();
    });

    it('should delete a key permanently', async () => {
      const response = await repository.create({ name: 'Deletable', permissions: ['read:events'] });

      const success = await repository.delete(response.id);
      expect(success).toBe(true);

      const key = await repository.findById(response.id);
      expect(key).toBeNull();
    });

    it('should return false for non-existent key', async () => {
      const success = await repository.delete('non-existent');
      expect(success).toBe(false);
    });
  });

  describe('getStats', () => {
    beforeEach(async () => {
      await repository.initialize();
    });

    it('should return correct statistics', async () => {
      await repository.create({ name: 'Active 1', permissions: ['read:events'] });
      await repository.create({ name: 'Active 2', permissions: ['read:events'] });
      const response3 = await repository.create({ name: 'To Revoke', permissions: ['read:events'] });
      await repository.revoke(response3.id);

      const stats = await repository.getStats();
      expect(stats.total).toBeGreaterThanOrEqual(3);
      expect(stats.active).toBeGreaterThanOrEqual(2);
      expect(stats.inactive).toBeGreaterThanOrEqual(1);
    });
  });

  describe('hasAdminKey', () => {
    it('should return true when admin key exists', async () => {
      await repository.initialize();
      const hasAdmin = await repository.hasAdminKey();
      expect(hasAdmin).toBe(true);
    });
  });
});
