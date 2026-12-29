/**
 * Tests for ApiKeyRepository
 */

import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as bcrypt from 'bcrypt';
import {
  ApiKeyRepository,
  ApiKeyRepositoryConfig,
  KeyRevokedError,
  LastAdminKeyError,
  LAST_USED_WRITE_INTERVAL_MS,
  VERIFIED_KEY_TTL_MS,
} from './ApiKeyRepository';
import { ApiKey, DEFAULT_RATE_LIMITS, type RateLimitConfig } from '../models/ApiKey';
import { RateLimitService } from '../services/RateLimitService';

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
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('AUTO-GENERATED ADMIN API KEY'));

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
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Admin API key loaded from TEST_ADMIN_API_KEY'));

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
    ])(
      'registers the env admin key beside a stored record of it that cannot load, as %s',
      async (_label, otherAdmin) => {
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

        // As it used to be: the broken record is not a key, and the env key is
        // registered afresh; the broken record stays in the file, unchanged.
        const validated = await next.validateKey(envKey);
        expect(validated?.hasPermission('admin')).toBe(true);
        expect(validated?.id).not.toBe(envRecord.id);
        expect(await next.findById(envRecord.id as string)).toBeNull();
        const after = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<Record<string, unknown>>;
        expect(after.find((key) => key.id === envRecord.id)).toEqual(envRecord);

        consoleSpy.mockRestore();
        errorSpy.mockRestore();
      }
    );

    it('re-enables a revoked env admin key when no other admin key works, without a second record', async () => {
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const envKey = 'ak_revokedonly_admin_key_abcdef';
      process.env.TEST_ADMIN_API_KEY = envKey;
      await repository.initialize();

      const keysFile = path.join(testDir, 'keys', 'keys.json');
      const stored = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<Record<string, unknown>>;
      const envRecord = stored.find((key) => key.name === 'Admin Key (from env)')!;
      await fs.promises.writeFile(keysFile, JSON.stringify([{ ...envRecord, isActive: false }]));

      const next = new ApiKeyRepository(config);
      await next.initialize();

      expect((await next.validateKey(envKey))?.id).toBe(envRecord.id);
      expect(await next.hasAdminKey()).toBe(true);
      expect(await next.findAll()).toHaveLength(1);

      consoleSpy.mockRestore();
    });

    it('registers a rotated env admin key whose prefix a revoked earlier one still holds, when no admin key works', async () => {
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      process.env.TEST_ADMIN_API_KEY = 'ak_ENVADMINKEY_old_abcdef';
      await repository.initialize();
      const keysFile = path.join(testDir, 'keys', 'keys.json');
      const stored = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<Record<string, unknown>>;
      const oldRecord = stored.find((key) => key.name === 'Admin Key (from env)')!;
      await fs.promises.writeFile(keysFile, JSON.stringify([{ ...oldRecord, isActive: false }]));

      // The same first 11 characters, a different key.
      process.env.TEST_ADMIN_API_KEY = 'ak_ENVADMINKEY_new_abcdef';
      const next = new ApiKeyRepository(config);
      await next.initialize();

      expect((await next.validateKey('ak_ENVADMINKEY_new_abcdef'))?.hasPermission('admin')).toBe(true);
      expect(await next.validateKey('ak_ENVADMINKEY_old_abcdef')).toBeNull();
      const after = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<Record<string, unknown>>;
      expect(after.map((key) => key.id)).toContain(oldRecord.id);

      consoleSpy.mockRestore();
      warnSpy.mockRestore();
    });

    it('generates an admin key when the env key cannot be registered and no admin key works', async () => {
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      // A working key that is not an admin key holds the env key's prefix.
      const holder = await repository.generateKey();
      const envKey = `${holder.keyPrefix}_different_env_key`;
      const keysFile = path.join(testDir, 'keys', 'keys.json');
      await fs.promises.mkdir(path.dirname(keysFile), { recursive: true });
      await fs.promises.writeFile(
        keysFile,
        JSON.stringify([
          {
            id: 'key_holder',
            name: 'Holder',
            keyHash: holder.keyHash,
            keyPrefix: holder.keyPrefix,
            permissions: ['read:events'],
            rateLimit: { ...DEFAULT_RATE_LIMITS },
            allowedGraphs: '*',
            createdAt: new Date().toISOString(),
            isActive: true,
          },
        ])
      );
      process.env.TEST_ADMIN_API_KEY = envKey;

      await repository.initialize();

      expect(await repository.validateKey(envKey)).toBeNull();
      expect((await repository.validateKey(holder.rawKey))?.id).toBe('key_holder');
      expect(await repository.hasAdminKey()).toBe(true);
      expect((await repository.findAll({ hasPermission: 'admin' })).map((key) => key.name)).toEqual([
        'Auto-generated Admin Key',
      ]);

      consoleSpy.mockRestore();
      warnSpy.mockRestore();
    });

    it('keeps an env admin key narrowed below admin narrowed, and generates an admin key beside it', async () => {
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const envKey = 'ak_narrowedenv_admin_key_abcdef';
      process.env.TEST_ADMIN_API_KEY = envKey;
      await repository.initialize();
      const envId = (await repository.validateKey(envKey))!.id;
      // Narrowed in the file (as an earlier version allowed through the API:
      // updateById now refuses to remove the last admin key's admin).
      const envRecord = (await repository.findById(envId))!;
      envRecord.permissions = ['read:events'];
      await repository.update(envRecord);

      const next = new ApiKeyRepository(config);
      await next.initialize();

      expect((await next.validateKey(envKey))?.permissions).toEqual(['read:events']);
      expect((await next.findAll({ hasPermission: 'admin' })).map((key) => key.name)).toEqual([
        'Auto-generated Admin Key',
      ]);

      consoleSpy.mockRestore();
    });

    describe('a start with no working admin key for all graphs (#178)', () => {
      const envKey = 'ak_startrule_admin_key_abcdef';
      const keysFile = () => path.join(testDir, 'keys', 'keys.json');
      const past = '2020-01-01T00:00:00.000Z';
      let log: MockInstance<typeof console.log>;
      beforeEach(() => {
        log = vi.spyOn(console, 'log').mockImplementation(() => {});
      });
      afterEach(() => log.mockRestore());

      /** Change stored records by name, as time or an earlier version did, and start again. */
      const restart = async (changes: Record<string, Record<string, unknown>> = {}) => {
        const stored = JSON.parse(await fs.promises.readFile(keysFile(), 'utf8')) as Array<Record<string, unknown>>;
        await fs.promises.writeFile(
          keysFile(),
          JSON.stringify(stored.map((key) => ({ ...key, ...changes[key.name as string] })))
        );
        const next = new ApiKeyRepository(config);
        await next.initialize();
        return next;
      };
      const fullAdmins = async (from: ApiKeyRepository) =>
        (await from.findAll({ usable: true, hasPermission: 'admin' }))
          .filter((key) => key.allowedGraphs === '*')
          .map((key) => key.name);
      const said = () => log.mock.calls.map(([line]) => String(line)).join('\n');

      it('generates one, as a first start does, when the only one was limited and none is configured', async () => {
        await repository.initialize();
        const next = await restart({ 'Auto-generated Admin Key': { name: 'Old', allowedGraphs: ['g1'] } });
        expect(await fullAdmins(next)).toEqual(['Auto-generated Admin Key']);
        expect((await next.findAll()).find((key) => key.name === 'Old')!.allowedGraphs).toEqual(['g1']);
        expect(said()).toContain('AUTO-GENERATED ADMIN API KEY');
      });

      it('gives ADMIN_API_KEY all graphs again when it was limited and the other one expired', async () => {
        process.env.TEST_ADMIN_API_KEY = envKey;
        await repository.initialize();
        await repository.create({ name: 'Other', permissions: ['admin'] });
        const env = (await repository.validateKey(envKey))!;
        await repository.updateById(env.id, { allowedGraphs: ['g1'] });

        // A normal restart, while the other works: the limit stands.
        let next = await restart();
        expect((await next.validateKey(envKey))!.allowedGraphs).toEqual(['g1']);
        expect(await fullAdmins(next)).toEqual(['Other']);

        next = await restart({ Other: { expiresAt: past } });
        expect(await next.validateKey(envKey)).toMatchObject({ id: env.id, allowedGraphs: '*' });
        expect(await fullAdmins(next)).toEqual(['Admin Key (from env)']);
        expect(said()).toMatch(/Restored TEST_ADMIN_API_KEY .*limited to certain graphs/);
        expect(said()).not.toContain(envKey);
      });

      it('restores a revoked ADMIN_API_KEY when only a limited admin key works, and only then', async () => {
        process.env.TEST_ADMIN_API_KEY = envKey;
        await repository.initialize();
        await repository.create({ name: 'Other', permissions: ['admin'] });
        await repository.create({ name: 'Limited', permissions: ['admin'], allowedGraphs: ['g1'] });
        const env = (await repository.validateKey(envKey))!;
        await repository.revoke(env.id);

        let next = await restart();
        expect(await next.validateKey(envKey)).toBeNull();

        next = await restart({ Other: { expiresAt: past } });
        expect((await next.validateKey(envKey))?.id).toBe(env.id);
        expect(await fullAdmins(next)).toEqual(['Admin Key (from env)']);
        expect(said()).toMatch(/Restored TEST_ADMIN_API_KEY .*revoked/);
        // Kept: the next start finds it as it is.
        expect(await fullAdmins(await restart())).toEqual(['Admin Key (from env)']);
      });

      it('changes and says nothing at a normal restart', async () => {
        process.env.TEST_ADMIN_API_KEY = envKey;
        await repository.initialize();
        const before = await fs.promises.readFile(keysFile(), 'utf8');
        log.mockClear();
        await restart();
        expect(JSON.parse(await fs.promises.readFile(keysFile(), 'utf8'))).toEqual(JSON.parse(before));
        expect(said()).not.toContain('🔑');
      });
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

    /** A real stored key: its record as written and its raw key. */
    async function storedKey(name = 'Template'): Promise<{ record: Record<string, unknown>; raw: string }> {
      const created = await repository.create({ name, permissions: ['read:events'] });
      const keysFile = path.join(testDir, 'keys', 'keys.json');
      const stored = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<Record<string, unknown>>;
      return { record: stored.find((key) => key.id === created.id)!, raw: created.key };
    }

    /** How many requests a key's minute window lets through (up to 100). */
    function requestsAllowed(key: ApiKey): number {
      const limiter = new RateLimitService({ dataDir: testDir });
      let allowed = 0;
      while (allowed < 100 && limiter.recordRequest(key.id, key.rateLimit).allowed) allowed++;
      return allowed;
    }

    const DAY = 24 * 60 * 60 * 1000;
    /**
     * Odd values an earlier version could store (its POST and PUT /api/keys did
     * not check types), and what that version did with each, worked out by
     * hand from its code: the record went to the constructor as stored (which
     * refused no name, a permission list that was not a non-empty list of real
     * permissions, and an empty allowedGraphs list -- such a key did not load);
     * `isValid()` was `isActive && !(new Date() > new Date(expiresAt))` with
     * `isActive ?? true` and a falsy `expiresAt` never expiring; and the rate
     * limiter refused when `count >= limit`, `limit` read as `Number(limit)`.
     */
    const STORED_AS_BEFORE: Array<{
      label: string;
      fields: Record<string, unknown>;
      authenticated: boolean;
      perMinute?: number;
    }> = [
      {
        label: 'requestsPerMinute null (0: refused every request)',
        fields: { rateLimit: { requestsPerMinute: null } },
        authenticated: true,
        perMinute: 0,
      },
      {
        label: 'requestsPerMinute 0',
        fields: { rateLimit: { requestsPerMinute: 0 } },
        authenticated: true,
        perMinute: 0,
      },
      {
        label: 'requestsPerMinute -3',
        fields: { rateLimit: { requestsPerMinute: -3 } },
        authenticated: true,
        perMinute: 0,
      },
      {
        label: 'requestsPerMinute ""',
        fields: { rateLimit: { requestsPerMinute: '' } },
        authenticated: true,
        perMinute: 0,
      },
      {
        label: 'requestsPerMinute " "',
        fields: { rateLimit: { requestsPerMinute: ' ' } },
        authenticated: true,
        perMinute: 0,
      },
      {
        label: 'requestsPerMinute false',
        fields: { rateLimit: { requestsPerMinute: false } },
        authenticated: true,
        perMinute: 0,
      },
      {
        label: 'requestsPerMinute []',
        fields: { rateLimit: { requestsPerMinute: [] } },
        authenticated: true,
        perMinute: 0,
      },
      {
        label: 'requestsPerMinute ".5" (0 >= .5 is false, 1 >= .5 true)',
        fields: { rateLimit: { requestsPerMinute: '.5' } },
        authenticated: true,
        perMinute: 1,
      },
      {
        label: 'requestsPerMinute "1e1"',
        fields: { rateLimit: { requestsPerMinute: '1e1' } },
        authenticated: true,
        perMinute: 10,
      },
      {
        label: 'requestsPerMinute "10"',
        fields: { rateLimit: { requestsPerMinute: '10' } },
        authenticated: true,
        perMinute: 10,
      },
      {
        label: 'requestsPerMinute 2.5',
        fields: { rateLimit: { requestsPerMinute: 2.5 } },
        authenticated: true,
        perMinute: 3,
      },
      { label: 'expiresAt epoch ms, past', fields: { expiresAt: Date.now() - DAY }, authenticated: false },
      { label: 'expiresAt epoch ms, future', fields: { expiresAt: Date.now() + DAY }, authenticated: true },
      {
        label: 'expiresAt ISO, past',
        fields: { expiresAt: new Date(Date.now() - DAY).toISOString() },
        authenticated: false,
      },
      { label: 'expiresAt 0 (falsy: never expires)', fields: { expiresAt: 0 }, authenticated: true },
      { label: 'expiresAt "" (falsy: never expires)', fields: { expiresAt: '' }, authenticated: true },
      { label: 'expiresAt not a date (never compared later)', fields: { expiresAt: 'someday' }, authenticated: true },
      { label: 'isActive 0', fields: { isActive: 0 }, authenticated: false },
      { label: 'isActive ""', fields: { isActive: '' }, authenticated: false },
      { label: 'isActive false', fields: { isActive: false }, authenticated: false },
      { label: 'isActive "false" (a non-empty string)', fields: { isActive: 'false' }, authenticated: true },
      { label: 'isActive null (?? true)', fields: { isActive: null }, authenticated: true },
      { label: 'allowedGraphs null (|| "*")', fields: { allowedGraphs: null }, authenticated: true },
      { label: 'allowedGraphs [] (did not load)', fields: { allowedGraphs: [] }, authenticated: false },
      { label: 'permissions as a string (did not load)', fields: { permissions: 'read:events' }, authenticated: false },
      {
        label: 'a permission that does not exist (did not load)',
        fields: { permissions: ['read:events', 'read:futures'] },
        authenticated: false,
      },
      { label: 'name "" (did not load)', fields: { name: '' }, authenticated: false },
    ];

    it.each(STORED_AS_BEFORE)(
      'reads a stored $label as before, never more loosely (#76)',
      async ({ fields, authenticated, perMinute }) => {
        const { record, raw } = await storedKey();
        const rateLimit = fields.rateLimit
          ? { ...(record.rateLimit as object), ...(fields.rateLimit as object) }
          : record.rateLimit;
        const reloaded = await reload([{ ...record, ...fields, rateLimit }]);

        const key = await reloaded.validateKey(raw);
        expect(key !== null).toBe(authenticated);
        if (perMinute !== undefined) expect(requestsAllowed(key!)).toBe(perMinute);
        vi.restoreAllMocks();
      }
    );

    it('takes the default for a limit that is not a number at all, where it used to limit nothing', async () => {
      const { record, raw } = await storedKey();
      const reloaded = await reload([
        { ...record, rateLimit: { ...(record.rateLimit as object), requestsPerMinute: 'lots', concurrentStreams: 0 } },
      ]);
      const key = (await reloaded.validateKey(raw))!;
      expect(key.rateLimit.requestsPerMinute).toBe(DEFAULT_RATE_LIMITS.requestsPerMinute);
      expect(key.rateLimit.concurrentStreams).toBe(1);
      vi.restoreAllMocks();
    });

    it('reads a string allowedGraphs as that one graph, not as a substring of every id', async () => {
      const { record, raw } = await storedKey();
      const reloaded = await reload([{ ...record, allowedGraphs: 'g1' }]);
      const key = (await reloaded.validateKey(raw))!;
      expect(key.canAccessGraph('g1')).toBe(true);
      expect(key.canAccessGraph('g')).toBe(false);
      vi.restoreAllMocks();
    });

    it('keeps a stored expiry, and a limit that refused every request, through an update that does not set them', async () => {
      const { record, raw } = await storedKey();
      const expiresAt = Date.now() - DAY;
      const reloaded = await reload([
        { ...record, expiresAt, rateLimit: { ...(record.rateLimit as object), requestsPerMinute: 0 } },
      ]);

      await reloaded.updateById(record.id as string, { name: 'Renamed' });
      expect(await reloaded.validateKey(raw)).toBeNull();
      const keysFile = path.join(testDir, 'keys', 'keys.json');
      const written = (JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<Record<string, unknown>>).find(
        (key) => key.id === record.id
      )!;
      expect(written.expiresAt).toBe(expiresAt);
      expect((written.rateLimit as RateLimitConfig).requestsPerMinute).toBe(0);
      expect(
        ((await reloaded.findById(record.id as string))!.toJSON().rateLimit as RateLimitConfig).requestsPerMinute
      ).toBe(0);

      // Setting the limit is what lifts it.
      await reloaded.updateById(record.id as string, { rateLimit: { requestsPerMinute: 5 } });
      expect((await reloaded.findById(record.id as string))!.rateLimit.requestsPerMinute).toBe(5);
      vi.restoreAllMocks();
    });

    it('keeps the fields and limits a newer version stored, until an update sets the limits (#76)', async () => {
      const { record } = await storedKey();
      const reloaded = await reload([
        { ...record, owner: 'team-a', rateLimit: { ...(record.rateLimit as object), tokensPerDay: 5 } },
      ]);
      const keysFile = path.join(testDir, 'keys', 'keys.json');
      const written = async () =>
        (JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<Record<string, unknown>>).find(
          (stored) => stored.id === record.id
        )!;

      await reloaded.updateById(record.id as string, { name: 'Renamed' });
      expect((await written()).owner).toBe('team-a');
      expect(((await written()).rateLimit as Record<string, unknown>).tokensPerDay).toBe(5);

      await reloaded.updateById(record.id as string, { rateLimit: { requestsPerMinute: 5 } });
      expect((await written()).owner).toBe('team-a');
      expect(((await written()).rateLimit as Record<string, unknown>).tokensPerDay).toBeUndefined();
      vi.restoreAllMocks();
    });

    it('draws a new key rather than reuse a prefix a stored key has', async () => {
      const { record } = await storedKey();
      const generate = vi.spyOn(repository, 'generateKey');
      const real = await repository.generateKey();
      generate.mockResolvedValueOnce({ ...real, keyPrefix: record.keyPrefix as string });

      const created = await repository.create({ name: 'Second', permissions: ['read:events'] });
      expect(created.keyPrefix).not.toBe(record.keyPrefix);
      expect((await repository.findByPrefix(record.keyPrefix as string))?.id).toBe(record.id);
      generate.mockRestore();
    });

    const UNLOADABLE: Array<[string, Record<string, unknown>]> = [
      ['permissions missing', { permissions: undefined }],
      ['permissions null', { permissions: null }],
      ['permissions a number', { permissions: 5 }],
      ['permissions an object', { permissions: { admin: true } }],
      ['permissions the string "admin"', { permissions: 'admin' }],
      ['a permission that does not exist', { permissions: ['admin', 'read:futures'] }],
      ['allowedGraphs []', { allowedGraphs: [] }],
      ['name ""', { name: '' }],
    ];

    it.each(UNLOADABLE)(
      'starts with a stored key whose %s, which never authenticates, never counts as admin, and is written back value for value',
      async (_label, fields) => {
        const { record, raw } = await storedKey();
        const broken: Record<string, unknown> = { ...record, permissions: ['admin'], ...fields };
        if ('permissions' in fields && fields.permissions === undefined) delete broken.permissions;
        const keysFile = path.join(testDir, 'keys', 'keys.json');
        await fs.promises.writeFile(keysFile, JSON.stringify([broken]));
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

        // With no env admin key the store makes one (it found none that works).
        const reloaded = new ApiKeyRepository(config);
        await expect(reloaded.initialize()).resolves.toBeUndefined();

        expect(await reloaded.validateKey(raw)).toBeNull();
        expect(await reloaded.findById(record.id as string)).toBeNull();
        expect(await reloaded.findByPrefix(record.keyPrefix as string)).toBeNull();
        expect((await reloaded.findAll()).map((key) => key.id)).not.toContain(record.id);
        expect((await reloaded.findAll({ hasPermission: 'admin' })).map((key) => key.name)).toEqual([
          'Auto-generated Admin Key',
        ]);
        const after = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<Record<string, unknown>>;
        expect(after.find((key) => key.id === record.id)).toEqual(broken);

        // The one thing it can be: deleted, by id.
        expect(await reloaded.delete(record.id as string)).toBe(true);
        const deleted = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<Record<string, unknown>>;
        expect(deleted.map((key) => key.id)).not.toContain(record.id);
        logSpy.mockRestore();
        vi.restoreAllMocks();
      }
    );

    it('starts with such a record when ADMIN_API_KEY is set, and when it is set but revoked', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const envKey = 'ak_envwithbroken_admin_key_abcdef';
      process.env.TEST_ADMIN_API_KEY = envKey;
      await repository.initialize();
      const keysFile = path.join(testDir, 'keys', 'keys.json');
      const stored = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<Record<string, unknown>>;
      const envRecord = stored.find((key) => key.name === 'Admin Key (from env)')!;
      const broken = { ...envRecord, id: 'key_broken', keyPrefix: 'ak_BROKEN01', permissions: null };

      for (const records of [
        [envRecord, broken],
        [{ ...envRecord, isActive: false }, broken],
      ]) {
        await fs.promises.writeFile(keysFile, JSON.stringify(records));
        const next = new ApiKeyRepository(config);
        await expect(next.initialize()).resolves.toBeUndefined();
        expect((await next.validateKey(envKey))?.hasPermission('admin')).toBe(true);
      }
      errorSpy.mockRestore();
      logSpy.mockRestore();
    });

    it('deletes a record that could not load by an id stored as a number, and names one with no id by its position', async () => {
      const { record } = await storedKey();
      const numbered = { ...record, id: 42, permissions: null };
      const nameless = { ...record, id: undefined, keyPrefix: 'ak_NOIDREC1', permissions: null };
      const keysFile = path.join(testDir, 'keys', 'keys.json');
      await fs.promises.writeFile(keysFile, JSON.stringify([numbered, nameless]));
      const errors: string[] = [];
      vi.spyOn(console, 'error').mockImplementation((message: unknown) => {
        errors.push(String(message));
      });
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const reloaded = new ApiKeyRepository(config);
      await reloaded.initialize();

      expect(errors.some((message) => message.includes('DELETE /api/keys/42'))).toBe(true);
      expect(errors.some((message) => /position 1 .*has no id.*by hand/.test(message))).toBe(true);
      expect(errors.some((message) => message.includes('/api/keys/undefined'))).toBe(false);

      expect(await reloaded.delete('42')).toBe(true);
      expect(await reloaded.delete('undefined')).toBe(false);
      const after = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<Record<string, unknown>>;
      expect(after.map((key) => key.id)).not.toContain(42);
      expect(after.some((key) => key.keyPrefix === 'ak_NOIDREC1')).toBe(true);
      vi.restoreAllMocks();
    });

    it('fails closed on a permission list that is not a list', () => {
      const key = Object.assign(Object.create(ApiKey.prototype) as ApiKey, { permissions: 'admin' });
      expect(key.hasPermission('admin')).toBe(false);
      expect(key.hasPermission('read:events')).toBe(false);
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
      const reloaded = await reload([
        { ...base, id: 'key_no_hash', name: 'No hash', keyHash: undefined, keyPrefix: 'ak_CCCCCCC1' },
      ]);
      expect(await reloaded.findById('key_no_hash')).toBeNull();

      await reloaded.create({ name: 'Written after', permissions: ['read:events'] });
      const keysFile = path.join(testDir, 'keys', 'keys.json');
      const after = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<{ id: string }>;
      expect(after.map((key) => key.id)).toContain('key_no_hash');
      vi.restoreAllMocks();
    });

    it('matches allowed graphs by exact id, never by substring', async () => {
      const response = await repository.create({
        name: 'Exact',
        permissions: ['read:events'],
        allowedGraphs: ['graph_1'],
      });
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

    it("writes the keys file for a key's last use at most once a minute, but keeps it current in memory", async () => {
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

    it('leaves an expired key out of the usable ones, and a revoked one (#178)', async () => {
      const past = await repository.create({ name: 'Past', permissions: ['read:events'] });
      (await repository.findById(past.id))!.expiresAt = '2020-01-01T00:00:00.000Z';
      const gone = await repository.create({ name: 'Gone', permissions: ['read:events'] });
      await repository.revoke(gone.id);
      const live = await repository.create({ name: 'Live', permissions: ['read:events'] });

      const ids = (await repository.findAll({ usable: true })).map((key) => key.id);
      expect(ids).toContain(live.id);
      expect(ids).not.toContain(past.id);
      expect(ids).not.toContain(gone.id);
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

  // Editing your own admin key down to "Full Access" (no admin) used to be
  // stored, and then no key could manage keys until a restart.
  describe('revoking, expiry and ownership (#178)', () => {
    beforeEach(async () => {
      await repository.initialize();
    });
    const later = () => new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();

    it('keeps a revoked key revoked, across a restart too', async () => {
      const made = await repository.create({ name: 'Leaked', permissions: ['read:events'] });
      await repository.revoke(made.id);
      await expect(repository.updateById(made.id, { isActive: true })).rejects.toBeInstanceOf(KeyRevokedError);
      expect(await repository.validateKey(made.key)).toBeNull();

      const next = new ApiKeyRepository(config);
      await next.initialize();
      expect((await next.findById(made.id))?.revokedAt).toEqual(expect.any(String));
      await expect(next.updateById(made.id, { isActive: true })).rejects.toMatchObject({ code: 'KEY_REVOKED' });
      // It can still be renamed.
      expect((await next.updateById(made.id, { name: 'Leaked, do not use' }))?.isActive).toBe(false);
    });

    it('reads a stored key with a revokedAt as revoked whatever its isActive says', async () => {
      const made = await repository.create({ name: 'Edited', permissions: ['read:events'] });
      const keysFile = path.join(testDir, 'keys', 'keys.json');
      const stored = JSON.parse(await fs.promises.readFile(keysFile, 'utf8')) as Array<Record<string, unknown>>;
      stored.find((key) => key.id === made.id)!.revokedAt = '2026-01-01T00:00:00.000Z';
      await fs.promises.writeFile(keysFile, JSON.stringify(stored));
      const next = new ApiKeyRepository(config);
      await next.initialize();
      expect(await next.validateKey(made.key)).toBeNull();
    });

    it('records a deactivating update as a revocation', async () => {
      const made = await repository.create({ name: 'Off', permissions: ['read:events'] });
      const updated = await repository.updateById(made.id, { isActive: false });
      expect(updated?.revokedAt).toEqual(expect.any(String));
    });

    it('changes, extends and clears an expiry', async () => {
      const made = await repository.create({ name: 'Expiring', permissions: ['read:events'], expiresAt: later() });
      (await repository.findById(made.id))!.expiresAt = '2020-01-01T00:00:00.000Z';
      expect(await repository.validateKey(made.key)).toBeNull();
      const extended = later();
      await repository.updateById(made.id, { expiresAt: extended });
      expect((await repository.validateKey(made.key))?.expiresAt).toBe(extended);
      await repository.updateById(made.id, { expiresAt: null });
      expect((await repository.validateKey(made.key))?.expiresAt).toBeUndefined();
    });

    it('does not let the last admin key be given an expiry within the hour', async () => {
      const [admin] = await repository.findAll({ hasPermission: 'admin' });
      const soon = new Date(Date.now() + 5 * 60 * 1000).toISOString();
      await expect(repository.updateById(admin!.id, { expiresAt: soon })).rejects.toBeInstanceOf(LastAdminKeyError);
      expect((await repository.updateById(admin!.id, { expiresAt: later() }))?.expiresAt).toBeDefined();
    });

    it('stores which key made a key', async () => {
      const made = await repository.create({ name: 'Child', permissions: ['read:events'] }, 'key_parent');
      const next = new ApiKeyRepository(config);
      await next.initialize();
      expect((await next.findById(made.id))?.createdBy).toBe('key_parent');
    });
  });

  describe('the last working admin key', () => {
    beforeEach(async () => {
      await repository.initialize();
    });

    async function onlyAdmin() {
      const admins = (await repository.findAll({ hasPermission: 'admin' })).filter((k) => k.isValid());
      expect(admins).toHaveLength(1);
      return admins[0]!;
    }

    it('cannot lose admin, or be deactivated, through an update', async () => {
      const admin = await onlyAdmin();
      await expect(
        repository.updateById(admin.id, {
          permissions: ['read:events', 'write:events'],
        })
      ).rejects.toBeInstanceOf(LastAdminKeyError);
      await expect(repository.updateById(admin.id, { isActive: false })).rejects.toMatchObject({
        code: 'LAST_ADMIN_KEY',
        statusCode: 409,
      });
      // Nothing was changed.
      const after = await repository.findById(admin.id);
      expect(after?.permissions).toContain('admin');
      expect(after?.isActive).toBe(true);
    });

    it('can still be renamed or rate-limited', async () => {
      const admin = await onlyAdmin();
      const updated = await repository.updateById(admin.id, {
        name: 'Ops',
        rateLimit: { requestsPerMinute: 5 },
      });
      expect(updated?.name).toBe('Ops');
    });

    it('cannot be limited to certain graphs, nor left to one that is', async () => {
      const admin = await onlyAdmin();
      await expect(repository.updateById(admin.id, { allowedGraphs: ['g1'] })).rejects.toBeInstanceOf(
        LastAdminKeyError
      );
      const limited = await repository.create({ name: 'Limited', permissions: ['admin'], allowedGraphs: ['g1'] });
      await expect(repository.revoke(admin.id)).rejects.toBeInstanceOf(LastAdminKeyError);
      expect((await repository.findById(admin.id))?.allowedGraphs).toBe('*');
      // The limited one is not the last of anything.
      await expect(repository.revoke(limited.id)).resolves.toBe(true);
    });

    it('cannot be revoked or deleted', async () => {
      const admin = await onlyAdmin();
      await expect(repository.revoke(admin.id)).rejects.toBeInstanceOf(LastAdminKeyError);
      await expect(repository.delete(admin.id)).rejects.toBeInstanceOf(LastAdminKeyError);
      expect((await repository.findById(admin.id))?.isActive).toBe(true);
    });

    it('can be changed once another key holds admin', async () => {
      const admin = await onlyAdmin();
      await repository.create({ name: 'Second admin', permissions: ['admin'] });
      const updated = await repository.updateById(admin.id, {
        permissions: ['read:events'],
      });
      expect(updated?.permissions).toEqual(['read:events']);
      // And now the second is the last one.
      const second = await onlyAdmin();
      await expect(repository.revoke(second.id)).rejects.toBeInstanceOf(LastAdminKeyError);
    });

    it('does not count an admin key that expires within the hour (review)', async () => {
      const admin = await onlyAdmin();
      const soon = new Date(Date.now() + 5 * 60 * 1000).toISOString();
      await repository.create({ name: 'Short admin', permissions: ['admin'], expiresAt: soon });
      // Only an admin key that is gone in five minutes would be left.
      await expect(repository.revoke(admin.id)).rejects.toBeInstanceOf(LastAdminKeyError);
      await expect(repository.updateById(admin.id, { permissions: ['read:events'] })).rejects.toMatchObject({
        message: expect.stringMatching(/expires within the hour/),
      });

      // One that lasts past the hour does count.
      const later = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
      await repository.create({ name: 'Longer admin', permissions: ['admin'], expiresAt: later });
      await expect(repository.revoke(admin.id)).resolves.toBe(true);
    });

    it('does not hold up a key that is not a working admin key', async () => {
      const reader = await repository.create({
        name: 'Reader',
        permissions: ['read:events'],
      });
      await expect(repository.revoke(reader.id)).resolves.toBe(true);
      await expect(repository.delete(reader.id)).resolves.toBe(true);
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

    it('counts only working admin keys for all graphs (#178)', async () => {
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await repository.initialize();
      await repository.create({ name: 'Limited', permissions: ['admin'], allowedGraphs: ['g1'] });
      const auto = (await repository.findAll()).find((key) => key.allowedGraphs === '*')!;
      // Straight in the store: the API refuses to give up the last one.
      auto.expiresAt = '2020-01-01T00:00:00.000Z';
      expect(await repository.hasAdminKey()).toBe(false);
      auto.expiresAt = undefined;
      expect(await repository.hasAdminKey()).toBe(true);
      consoleSpy.mockRestore();
    });
  });
});
