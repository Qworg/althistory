/**
 * Repository for managing API keys with bcrypt hashing and local file storage
 */

import { beginCommit } from '@/utils/requestBudget';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as bcrypt from 'bcrypt';
import {
  ApiKey,
  IApiKey,
  CreateApiKeyData,
  CreateApiKeyRequest,
  CreateApiKeyResponse,
  UpdateApiKeyRequest,
  Permission,
  DEFAULT_RATE_LIMITS,
  PERMISSION_GROUPS,
} from '../models/ApiKey';

/**
 * A change that would leave no working admin key: none active, unexpired and
 * holding `admin`. Keys can then no longer be managed, and the server would
 * stay so until a restart generates or restores one. Refused instead
 * (409 `LAST_ADMIN_KEY`).
 */
/**
 * How long another admin key must stay valid to count as one that can take
 * over: a key that expires within this margin would leave the store with no
 * admin key moments later.
 */
export const LASTING_ADMIN_MARGIN_MS = 60 * 60 * 1000;

export class LastAdminKeyError extends Error {
  readonly code = 'LAST_ADMIN_KEY';
  readonly statusCode = 409;

  constructor(action: 'update' | 'revoke' | 'delete') {
    const consequence =
      'and no key could manage every key any more (an admin key that expires within the hour, or is limited to' +
      ' certain graphs, does not count). Give another key admin for every graph, without an expiry that close, first.';
    super(
      action === 'update'
        ? `This change would leave no lasting admin key, ${consequence}`
        : `This would ${action} the last lasting admin key, ${consequence}`
    );
    this.name = 'LastAdminKeyError';
  }
}

/**
 * A revoked key was asked to work again. Revoking is final: a key is revoked
 * because its secret may be known, and that stays so (409 `KEY_REVOKED`).
 */
export class KeyRevokedError extends Error {
  readonly code = 'KEY_REVOKED';
  readonly statusCode = 409;

  constructor() {
    super('This key was revoked, which cannot be undone. Create a new key instead.');
    this.name = 'KeyRevokedError';
  }
}

export interface ApiKeyRepositoryConfig {
  dataDir: string;
  bcryptRounds?: number;
  adminKeyEnvVar?: string;
}

export interface ApiKeyFilter {
  isActive?: boolean;
  /** Only the keys that work now: neither revoked nor expired. */
  usable?: boolean;
  hasPermission?: Permission;
  allowedGraph?: string;
}

const BCRYPT_ROUNDS = 12;
const KEY_PREFIX_LENGTH = 8;
const KEY_RANDOM_BYTES = 32;

/**
 * How long a key that passed bcrypt is recognised without running it again.
 *
 * bcrypt at cost 12 takes ~150 ms of a libuv thread, and every request the UI
 * makes carries its key, so verifying each one capped the whole API at a few
 * authenticated requests a second (#72). A verified key is remembered by a
 * SHA-256 of the raw key: keys are 32 random bytes, so a fast hash is as good
 * as a slow one for recognising a value already proven. Revoking, deleting or
 * changing a key forgets it at once, and every hit re-checks that the key is
 * still active and unexpired. The TTL is renewed on each use; an entry whose
 * TTL has run out is dropped when it is next looked up, or by the sweep each
 * time a key is newly verified. There is at most one entry per key.
 */
export const VERIFIED_KEY_TTL_MS = 5 * 60 * 1000;

/**
 * How often a key's `lastUsedAt` is written to disk. It is updated in memory
 * on every use; the keys file used to be rewritten on every request as well.
 */
export const LAST_USED_WRITE_INTERVAL_MS = 60 * 1000;

/**
 * How fit a key is to answer for its prefix when records share one: a usable
 * key first, then a revoked or expired one. (A record that could not load is
 * never a key here at all.)
 */
function prefixRank(apiKey: ApiKey): number {
  return apiKey.isValid() ? 2 : 1;
}

/** The in-memory name of a raw key: never stored, never logged. */
function fingerprintOf(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

/**
 * Repository for persisting and managing API keys
 */
export class ApiKeyRepository {
  private readonly dataDir: string;
  private readonly keysDir: string;
  private readonly keysFilePath: string;
  private readonly bcryptRounds: number;
  private readonly adminKeyEnvVar: string;
  private keys: Map<string, ApiKey> = new Map();
  private prefixIndex: Map<string, string> = new Map(); // prefix -> id
  private initialized = false;
  /** The last queued write of the keys file; see {@link persistKeys}. */
  private persistQueue: Promise<void> = Promise.resolve();
  /** Keys that passed bcrypt recently: fingerprint of the raw key -> key id and expiry. */
  private verifiedKeys: Map<string, { id: string; expiresAt: number }> = new Map();
  /** bcrypt checks running, by fingerprint of the raw key. */
  private verifying: Map<string, Promise<ApiKey | null>> = new Map();
  /** When each key's `lastUsedAt` was last written to disk. */
  private lastUsedWrittenAt: Map<string, number> = new Map();
  /**
   * Stored records that could not be loaded as keys -- that would not have
   * loaded before #76 either ({@link ApiKey.fromStorage}). They are inert: no
   * lookup sees them (validation, listing, the admin-key check, the prefix
   * index, usage, rate limits); they are only written back, value for value
   * (the file is re-serialised: an integer past 2^53 is not kept exactly), so
   * reading the file never deletes a record from it, and deleted by id.
   */
  private unloadableRecords: unknown[] = [];

  constructor(config: ApiKeyRepositoryConfig) {
    this.dataDir = config.dataDir;
    this.keysDir = path.join(config.dataDir, 'keys');
    this.keysFilePath = path.join(this.keysDir, 'keys.json');
    this.bcryptRounds = config.bcryptRounds || BCRYPT_ROUNDS;
    this.adminKeyEnvVar = config.adminKeyEnvVar || 'ADMIN_API_KEY';
  }

  /**
   * Whether the store can still be used, checked now and cheaply, for a health
   * check: its folder readable and writable (a key is written there, through a
   * temporary file), and its file readable when there is one. `initialize`
   * loads the store once, so on its own it says nothing after start-up.
   */
  async probe(): Promise<boolean> {
    try {
      await fs.promises.access(this.keysDir, fs.constants.R_OK | fs.constants.W_OK);
      await fs.promises.access(this.keysFilePath, fs.constants.R_OK).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Initialize the repository
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    // Ensure keys directory exists
    await fs.promises.mkdir(this.keysDir, { recursive: true });

    // Load existing keys from disk
    await this.loadKeys();

    // Check for admin key in env and create if needed
    await this.ensureAdminKey();
    await this.markConfiguredAdminKey();

    this.initialized = true;
  }

  /**
   * Generate a new API key
   * Returns the full key (only shown once) and the key data for storage
   */
  async generateKey(): Promise<{ rawKey: string; keyHash: string; keyPrefix: string }> {
    const randomBytes = crypto.randomBytes(KEY_RANDOM_BYTES);
    const rawKey = `ak_${randomBytes.toString('base64url')}`;
    const keyPrefix = rawKey.substring(0, KEY_PREFIX_LENGTH + 3); // 'ak_' + 8 chars
    const keyHash = await bcrypt.hash(rawKey, this.bcryptRounds);

    return { rawKey, keyHash, keyPrefix };
  }

  /**
   * Create a new API key; `createdBy` is the id of the key that asked for it.
   */
  async create(request: CreateApiKeyRequest, createdBy?: string): Promise<CreateApiKeyResponse> {
    beginCommit();
    // A prefix names one key. 8 random characters rarely repeat, but when one
    // does the key is drawn again rather than taking the lookup from another.
    let generated = await this.generateKey();
    for (let attempt = 1; this.prefixIndex.has(generated.keyPrefix); attempt++) {
      if (attempt >= 5) throw new Error('Could not generate an API key with an unused prefix');
      generated = await this.generateKey();
    }
    const { rawKey, keyHash, keyPrefix } = generated;

    const keyData: CreateApiKeyData = {
      name: request.name,
      keyHash,
      keyPrefix,
      permissions: request.permissions,
      rateLimit: { ...DEFAULT_RATE_LIMITS, ...request.rateLimit },
      allowedGraphs: request.allowedGraphs ?? '*',
      expiresAt: request.expiresAt,
      createdBy,
    };

    const apiKey = new ApiKey(keyData);

    // Add to memory temporarily for persistence
    this.keys.set(apiKey.id, apiKey);
    this.prefixIndex.set(keyPrefix, apiKey.id);

    try {
      // Persist first - if this fails, rollback the in-memory changes
      await this.persistKeys();
    } catch (error) {
      // Rollback in-memory changes on persist failure
      this.keys.delete(apiKey.id);
      this.unindexPrefix(apiKey);
      throw error;
    }

    return {
      id: apiKey.id,
      key: rawKey,
      keyPrefix,
      name: apiKey.name,
      permissions: apiKey.permissions,
      rateLimit: apiKey.rateLimit,
      allowedGraphs: apiKey.allowedGraphs,
      createdAt: apiKey.createdAt,
      expiresAt: apiKey.expiresAt,
    };
  }

  /**
   * Find a key by ID
   */
  async findById(id: string): Promise<ApiKey | null> {
    return this.keys.get(id) || null;
  }

  /**
   * Index a loaded key by its prefix, unless the prefix already names a key
   * more fit to answer for it ({@link prefixRank}): a key that could not load,
   * or a revoked or expired one, never takes the lookup from a working key
   * with the same prefix. Between equals the later record wins, as it did.
   */
  private indexPrefix(apiKey: ApiKey): void {
    const current = this.keys.get(this.prefixIndex.get(apiKey.keyPrefix) ?? '');
    if (current && current !== apiKey && prefixRank(current) > prefixRank(apiKey)) return;
    this.prefixIndex.set(apiKey.keyPrefix, apiKey.id);
  }

  /**
   * Drop a key from the prefix index -- only if the index names this key --
   * and let another key with the same prefix take its place, a usable one
   * first. Two records can share a prefix: a key the file could not read and
   * the key {@link ensureAdminKey} registered beside it, say.
   */
  private unindexPrefix(apiKey: ApiKey): void {
    if (this.prefixIndex.get(apiKey.keyPrefix) !== apiKey.id) return;
    this.prefixIndex.delete(apiKey.keyPrefix);
    const sharing = Array.from(this.keys.values()).filter(
      (key) => key !== apiKey && key.keyPrefix === apiKey.keyPrefix
    );
    let next: ApiKey | undefined;
    for (const key of sharing) {
      if (!next || prefixRank(key) >= prefixRank(next)) next = key;
    }
    if (next) this.prefixIndex.set(next.keyPrefix, next.id);
  }

  /**
   * Find a key by prefix (for key lookup during validation)
   */
  async findByPrefix(prefix: string): Promise<ApiKey | null> {
    const id = this.prefixIndex.get(prefix);
    if (!id) return null;
    return this.keys.get(id) || null;
  }

  /**
   * The key a raw key was recently verified as, without running bcrypt, or
   * null when it was not (or the key has since been revoked, deleted or has
   * expired). Cheap, so it can answer before any throttling of failed attempts.
   */
  findRecentlyVerified(rawKey: string): ApiKey | null {
    const fingerprint = fingerprintOf(rawKey);
    const entry = this.verifiedKeys.get(fingerprint);
    if (!entry) return null;

    const apiKey = this.keys.get(entry.id);
    const now = Date.now();
    if (entry.expiresAt <= now || !apiKey || !apiKey.isValid()) {
      this.verifiedKeys.delete(fingerprint);
      return null;
    }
    // A key in use stays remembered: every hit re-checks the live key, so a
    // fresh bcrypt adds nothing, and needing one would put a key in use behind
    // the failed-attempt throttle of an address it shares with an attacker.
    entry.expiresAt = now + VERIFIED_KEY_TTL_MS;
    return apiKey;
  }

  /**
   * Validate a raw API key and return the associated ApiKey if valid
   */
  async validateKey(rawKey: string): Promise<ApiKey | null> {
    const recent = this.findRecentlyVerified(rawKey);
    if (recent) {
      await this.recordUse(recent);
      return recent;
    }

    // The same key checked by several requests at once (the first requests
    // after a restart) runs bcrypt once; the others wait for that answer.
    const fingerprint = fingerprintOf(rawKey);
    let verifying = this.verifying.get(fingerprint);
    if (!verifying) {
      verifying = this.verifyWithBcrypt(rawKey, fingerprint).finally(() => this.verifying.delete(fingerprint));
      this.verifying.set(fingerprint, verifying);
    }
    const apiKey = await verifying;

    // Revoked or deleted while it was being checked: not accepted.
    if (!apiKey || this.keys.get(apiKey.id) !== apiKey || !apiKey.isValid()) {
      return null;
    }
    await this.recordUse(apiKey);
    return apiKey;
  }

  /** The bcrypt half of {@link validateKey}: the key a raw key is, or null. */
  private async verifyWithBcrypt(rawKey: string, fingerprint: string): Promise<ApiKey | null> {
    // Extract prefix from raw key
    if (!rawKey.startsWith('ak_') || rawKey.length < KEY_PREFIX_LENGTH + 3) {
      return null;
    }

    const prefix = rawKey.substring(0, KEY_PREFIX_LENGTH + 3);
    const apiKey = await this.findByPrefix(prefix);

    if (!apiKey) {
      return null;
    }

    // Check if key is valid (active and not expired)
    if (!apiKey.isValid()) {
      return null;
    }

    // Verify the key hash
    const isMatch = await bcrypt.compare(rawKey, apiKey.keyHash);
    if (!isMatch) {
      return null;
    }

    // Revoked or deleted while bcrypt ran: not remembered, not accepted.
    if (this.keys.get(apiKey.id) !== apiKey || !apiKey.isValid()) {
      return null;
    }

    const now = Date.now();
    for (const [other, entry] of this.verifiedKeys) {
      if (entry.expiresAt <= now) this.verifiedKeys.delete(other);
    }
    this.verifiedKeys.set(fingerprint, { id: apiKey.id, expiresAt: now + VERIFIED_KEY_TTL_MS });
    return apiKey;
  }

  /**
   * Record that a key was used: `lastUsedAt` in memory every time, on disk at
   * most once per {@link LAST_USED_WRITE_INTERVAL_MS} per key. (Any other write
   * of the file carries the in-memory value too.) A failed write is logged,
   * not raised: the key is valid whether or not its last use could be saved.
   */
  private async recordUse(apiKey: ApiKey): Promise<void> {
    apiKey.touch();

    const now = Date.now();
    const lastWritten = this.lastUsedWrittenAt.get(apiKey.id);
    if (lastWritten !== undefined && now - lastWritten < LAST_USED_WRITE_INTERVAL_MS) {
      return;
    }
    this.lastUsedWrittenAt.set(apiKey.id, now);

    try {
      await this.persistKeys();
    } catch (error) {
      console.warn(`[Auth] Could not record the last use of key ${apiKey.keyPrefix}...:`, error);
    }
  }

  /** Forget that a key was verified, so its next use runs bcrypt and every check again. */
  private forgetVerified(id: string): void {
    for (const [fingerprint, entry] of this.verifiedKeys) {
      if (entry.id === id) this.verifiedKeys.delete(fingerprint);
    }
  }

  /**
   * Find all keys matching filter
   */
  async findAll(filter?: ApiKeyFilter): Promise<ApiKey[]> {
    let keys = Array.from(this.keys.values());

    if (filter) {
      keys = keys.filter((key) => {
        if (filter.isActive !== undefined && key.isActive !== filter.isActive) {
          return false;
        }

        if (filter.usable !== undefined && key.isValid() !== filter.usable) {
          return false;
        }

        if (filter.hasPermission && !key.hasPermission(filter.hasPermission)) {
          return false;
        }

        if (filter.allowedGraph && !key.canAccessGraph(filter.allowedGraph)) {
          return false;
        }

        return true;
      });
    }

    // Sort by createdAt descending (newest first)
    keys.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    return keys;
  }

  /**
   * Update a key
   */
  async update(apiKey: ApiKey): Promise<ApiKey> {
    if (!this.keys.has(apiKey.id)) {
      throw new Error(`API key not found: ${apiKey.id}`);
    }
    this.keys.set(apiKey.id, apiKey);
    await this.persistKeys();
    return apiKey;
  }

  /**
   * Update a key by ID with partial data
   */
  async updateById(id: string, updates: UpdateApiKeyRequest): Promise<ApiKey | null> {
    beginCommit();
    const apiKey = await this.findById(id);
    if (!apiKey) return null;
    if (updates.isActive === true && !apiKey.isActive) throw new KeyRevokedError();
    const permissionsAfter = updates.permissions ?? apiKey.permissions;
    const activeAfter = updates.isActive ?? apiKey.isActive;
    // A new expiry within the hour counts as one that has passed, as it does
    // for the other admin keys (see refuseLosingLastAdmin).
    const lastsAfter =
      updates.expiresAt === undefined
        ? !apiKey.isExpired()
        : updates.expiresAt === null || new Date(updates.expiresAt).getTime() > Date.now() + LASTING_ADMIN_MARGIN_MS;
    const adminAfter =
      Boolean(activeAfter) && lastsAfter && Array.isArray(permissionsAfter) && permissionsAfter.includes('admin');
    const everyGraphAfter = (updates.allowedGraphs ?? apiKey.allowedGraphs) === '*';
    this.refuseLosingLastAdmin(apiKey, adminAfter, 'update', everyGraphAfter);
    this.forgetVerified(id);

    if (updates.name !== undefined) {
      (apiKey as { name: string }).name = updates.name;
    }
    if (updates.permissions !== undefined) {
      apiKey.permissions = updates.permissions;
    }
    if (updates.rateLimit !== undefined) {
      apiKey.rateLimit = { ...apiKey.rateLimit, ...updates.rateLimit };
      // Set explicitly: a newer version's limits are not carried past it.
      if (apiKey.storedExtras) apiKey.storedExtras = { ...apiKey.storedExtras, rateLimit: {} };
    }
    if (updates.allowedGraphs !== undefined) {
      apiKey.allowedGraphs = updates.allowedGraphs;
    }
    if (updates.expiresAt !== undefined) {
      apiKey.expiresAt = updates.expiresAt ?? undefined;
      // An expired key that works again answers for its prefix again.
      this.indexPrefix(apiKey);
    }
    // Only ever to inactive: activating a revoked key was refused above.
    if (updates.isActive === false) apiKey.revoke();

    return this.update(apiKey);
  }

  /**
   * Revoke a key (soft delete - marks as inactive)
   */
  async revoke(id: string): Promise<boolean> {
    beginCommit();
    const apiKey = await this.findById(id);
    if (!apiKey) return false;
    this.refuseLosingLastAdmin(apiKey, false, 'revoke');

    apiKey.revoke();
    this.forgetVerified(id);
    await this.update(apiKey);
    return true;
  }

  /**
   * Delete a key permanently
   */
  async delete(id: string): Promise<boolean> {
    beginCommit();
    const apiKey = this.keys.get(id);
    if (!apiKey) return this.deleteUnloadable(id);
    this.refuseLosingLastAdmin(apiKey, false, 'delete');

    this.keys.delete(id);
    // Whoever still holds the key (an open live feed) sees that it is over.
    apiKey.revoke();
    this.unindexPrefix(apiKey);
    this.forgetVerified(id);
    this.lastUsedWrittenAt.delete(id);
    await this.persistKeys();

    return true;
  }

  /**
   * Delete a stored record that could not be loaded as a key, by its id: the
   * one thing that can be done with one besides editing the file.
   */
  private async deleteUnloadable(id: string): Promise<boolean> {
    // Compared as text: the id in the path is text, a stored one may not be.
    const index = this.unloadableRecords.findIndex((record) => {
      const stored = typeof record === 'object' && record !== null ? (record as { id?: unknown }).id : undefined;
      return stored !== undefined && stored !== null && String(stored) === id;
    });
    if (index === -1) return false;
    this.unloadableRecords.splice(index, 1);
    await this.persistKeys();
    return true;
  }

  /**
   * Get key statistics
   */
  async getStats(): Promise<ApiKeyStats> {
    const keys = Array.from(this.keys.values());

    const stats: ApiKeyStats = {
      total: keys.length,
      active: keys.filter((k) => k.isActive && !k.isExpired()).length,
      inactive: keys.filter((k) => !k.isActive).length,
      expired: keys.filter((k) => k.isExpired()).length,
    };

    return stats;
  }

  /**
   * Throw {@link LastAdminKeyError} if `apiKey` is a working admin key, will
   * not be one after the change, and no other key is one that lasts: valid
   * now and not expiring within {@link LASTING_ADMIN_MARGIN_MS}. (An admin key
   * that expires in a minute would leave the store with none a minute later.
   * A store with no working admin key to begin with is not made worse, so its
   * other edits go through.)
   *
   * An admin key limited to certain graphs cannot manage the keys that reach
   * further, so it does not stand in for one that may open every graph.
   */
  private refuseLosingLastAdmin(
    apiKey: ApiKey,
    adminAfter: boolean,
    action: 'update' | 'revoke' | 'delete',
    everyGraphAfter = apiKey.allowedGraphs === '*'
  ): void {
    const everyGraph = apiKey.allowedGraphs === '*';
    const isWorkingAdmin = (key: ApiKey) =>
      key.isValid() && key.hasPermission('admin') && (!everyGraph || key.allowedGraphs === '*');
    if ((adminAfter && (everyGraphAfter || !everyGraph)) || !isWorkingAdmin(apiKey)) return;
    const lastsUntil = Date.now() + LASTING_ADMIN_MARGIN_MS;
    const lasts = (key: ApiKey) => {
      if (!key.expiresAt) return true;
      const expires = new Date(key.expiresAt).getTime();
      return Number.isFinite(expires) && expires > lastsUntil;
    };
    for (const other of this.keys.values()) {
      if (other.id !== apiKey.id && isWorkingAdmin(other) && lasts(other)) return;
    }
    throw new LastAdminKeyError(action);
  }

  /**
   * Whether an admin key works that may open every graph. One limited to
   * certain graphs does not count: it cannot manage the keys that reach further,
   * so a server left with only such keys has nobody who can.
   */
  async hasAdminKey(): Promise<boolean> {
    return [...this.keys.values()].some((key) => this.isFullAdmin(key));
  }

  /** Whether `key` works now, holds `admin` and may open every graph. */
  private isFullAdmin(key: ApiKey): boolean {
    return key.isValid() && key.hasPermission('admin') && key.allowedGraphs === '*';
  }

  /**
   * Mark the one key that is the configured `ADMIN_API_KEY` as exempt from rate
   * limits, and clear the mark on every other key. The mark is recomputed on
   * every start from the environment (prefix, then a hash comparison), so
   * changing or unsetting the variable withdraws the exemption, and a key
   * minted through `/api/keys` can never carry it. A revoked or expired
   * configured key is not authenticated at all, so the mark is moot for it.
   */
  private async markConfiguredAdminKey(): Promise<void> {
    for (const key of this.keys.values()) key.rateLimitExempt = false;

    const envAdminKey = process.env[this.adminKeyEnvVar]?.trim();
    if (!envAdminKey) return;

    const prefix = envAdminKey.substring(0, KEY_PREFIX_LENGTH + 3).padEnd(KEY_PREFIX_LENGTH + 3, '_');
    const stored = await this.findByPrefix(prefix);
    if (stored && (await bcrypt.compare(envAdminKey, stored.keyHash))) {
      stored.rateLimitExempt = true;
    }
  }

  // Private methods

  /**
   * Ensure an admin key exists (create from env var or auto-generate)
   */
  private async ensureAdminKey(): Promise<void> {
    const envAdminKey = process.env[this.adminKeyEnvVar]?.trim();

    // An env-provided key is registered whenever the store does not know it,
    // even if some other admin key already exists: otherwise a store left
    // over from an earlier run (with its own auto-generated key) silently
    // ignores the key the operator - or start-local.sh - configured, and
    // every client sending it gets 401.
    if (envAdminKey) await this.registerEnvAdminKey(envAdminKey);

    // Whatever happened to the env key, the server is not left without an
    // admin key for every graph: one is generated, as when none is configured.
    // (So too when the env key's own record was narrowed below admin: the
    // narrowing stands.)
    const hasAdmin = await this.hasAdminKey();
    if (hasAdmin) return;

    // Auto-generate admin key
    const response = await this.create({
      name: 'Auto-generated Admin Key',
      permissions: PERMISSION_GROUPS.admin,
    });

    // In production, write key to a secure file instead of console
    // In development, show the key but still warn about security
    const isProd = process.env.NODE_ENV === 'production';

    console.log('');
    console.log('🔑 ═══════════════════════════════════════════════════════════');
    console.log('   AUTO-GENERATED ADMIN API KEY (save this - shown only once!)');
    if (isProd) {
      // In production, mask most of the key for security
      const maskedKey = response.key.substring(0, 12) + '...' + response.key.substring(response.key.length - 4);
      console.log('   ' + maskedKey);
      console.log('   ⚠️  Full key written to: ./data/keys/admin-key.txt');
      // Write full key to secure file
      const keyFilePath = path.join(this.keysDir, 'admin-key.txt');
      fs.writeFileSync(keyFilePath, response.key, { mode: 0o600 });
    } else {
      console.log('   ' + response.key);
    }
    console.log('═══════════════════════════════════════════════════════════════');
    console.log('');
    console.log(`   To set a custom admin key, add ${this.adminKeyEnvVar}=your_key to .env.local`);
    console.log('');
  }

  /**
   * Register `ADMIN_API_KEY` unless the store holds it already (and then
   * {@link restoreEnvAdminKey}). A different stored key with the same prefix
   * is never clobbered while it works, or while an admin key for every graph does; but a
   * revoked, expired one -- an earlier env key with the same first characters,
   * say, after a rotation -- does not keep the configured key out when no admin
   * key works: the env key takes the prefix, and the old record stays in the
   * file.
   */
  private async registerEnvAdminKey(envAdminKey: string): Promise<void> {
    const prefix = envAdminKey.substring(0, KEY_PREFIX_LENGTH + 3).padEnd(KEY_PREFIX_LENGTH + 3, '_');
    const existing = await this.findByPrefix(prefix);
    let takePrefix = false;
    if (existing) {
      if (await bcrypt.compare(envAdminKey, existing.keyHash)) {
        await this.restoreEnvAdminKey(existing);
        return;
      }
      if (existing.isValid() || (await this.hasAdminKey())) {
        console.warn(`⚠️  ${this.adminKeyEnvVar} shares its prefix with a different stored key; not registering it`);
        return;
      }
      takePrefix = true;
    }
    await this.createWithRawKey(
      envAdminKey,
      { name: 'Admin Key (from env)', permissions: PERMISSION_GROUPS.admin },
      { takePrefix }
    );
    console.log(`🔑 Admin API key loaded from ${this.adminKeyEnvVar} environment variable`);
  }

  /**
   * `ADMIN_API_KEY` is stored already. If no admin key for every graph works,
   * make it one again: whether it was revoked, has expired or was limited to
   * certain graphs. While another such key works, whatever was done to this one
   * stands. A key whose `admin` was taken away is not given it back: an admin
   * key is generated beside it. (A record of it that could not load is not a
   * key here: the env key is registered beside it, as it used to be.)
   */
  private async restoreEnvAdminKey(apiKey: ApiKey): Promise<void> {
    if (!apiKey.hasPermission('admin') || (await this.hasAdminKey())) return;
    const was = [
      ...(!apiKey.isActive ? ['revoked'] : apiKey.isExpired() ? ['expired'] : []),
      ...(apiKey.allowedGraphs !== '*' ? ['limited to certain graphs'] : []),
    ];
    apiKey.isActive = true;
    apiKey.revokedAt = undefined;
    apiKey.expiresAt = undefined;
    apiKey.allowedGraphs = '*';
    this.indexPrefix(apiKey);
    await this.persistKeys();
    console.log(
      `🔑 Restored ${this.adminKeyEnvVar} as an admin key for all graphs: it was ${was.join(' and ')}, and no other such key works`
    );
  }

  /**
   * Create an API key with a specific raw key (for env-provided keys)
   */
  private async createWithRawKey(
    rawKey: string,
    request: Omit<CreateApiKeyRequest, 'rateLimit' | 'allowedGraphs' | 'expiresAt'> & {
      rateLimit?: CreateApiKeyRequest['rateLimit'];
      allowedGraphs?: CreateApiKeyRequest['allowedGraphs'];
      expiresAt?: CreateApiKeyRequest['expiresAt'];
    },
    options: { takePrefix?: boolean } = {}
  ): Promise<ApiKey> {
    const keyPrefix = rawKey.substring(0, KEY_PREFIX_LENGTH + 3).padEnd(KEY_PREFIX_LENGTH + 3, '_');
    if (this.prefixIndex.has(keyPrefix) && !options.takePrefix) {
      throw new Error(`A stored key already has the prefix of ${request.name}; not registering it`);
    }
    const keyHash = await bcrypt.hash(rawKey, this.bcryptRounds);

    const keyData: CreateApiKeyData = {
      name: request.name,
      keyHash,
      keyPrefix,
      permissions: request.permissions,
      rateLimit: { ...DEFAULT_RATE_LIMITS, ...request.rateLimit },
      allowedGraphs: request.allowedGraphs ?? '*',
      expiresAt: request.expiresAt,
    };

    const apiKey = new ApiKey(keyData);
    this.keys.set(apiKey.id, apiKey);
    this.prefixIndex.set(keyPrefix, apiKey.id);
    await this.persistKeys();

    return apiKey;
  }

  private async loadKeys(): Promise<void> {
    try {
      const content = await fs.promises.readFile(this.keysFilePath, 'utf8');
      const data = JSON.parse(content) as IApiKey[];

      for (const [position, keyData] of data.entries()) {
        try {
          const apiKey = ApiKey.fromStorage(keyData);
          this.keys.set(apiKey.id, apiKey);
          this.indexPrefix(apiKey);
        } catch (err) {
          const storedId =
            typeof keyData === 'object' && keyData !== null ? (keyData as { id?: unknown }).id : undefined;
          const hasId = storedId !== undefined && storedId !== null && String(storedId).length > 0;
          console.error(
            hasId
              ? `API key ${String(storedId)} could not be loaded (${(err as Error).message}); it is kept in the file ` +
                  `unused. Delete it with DELETE /api/keys/${encodeURIComponent(String(storedId))}, or correct the file.`
              : `The record at position ${position} of ${this.keysFilePath} could not be loaded ` +
                  `(${(err as Error).message}) and has no id; it is kept in the file unused. Remove or correct it by hand.`
          );
          this.unloadableRecords.push(keyData);
        }
      }
    } catch (err) {
      // File may not exist yet
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
  }

  /**
   * Write the keys file.
   *
   * Authenticated requests record `lastUsedAt` (at most once a minute per key,
   * see {@link recordUse}), so this can run often, and concurrently. Writes are queued so two never overlap, and
   * each one goes to a temporary file that is renamed over the keys file, so a
   * crash mid-write leaves the previous file rather than a truncated one that
   * would stop the server from starting. Each write serialises the keys as
   * they are when it runs, so a queued write never puts back older state.
   */
  private persistKeys(): Promise<void> {
    const write = this.persistQueue
      .catch(() => undefined)
      .then(async () => {
        const keysArray = [...Array.from(this.keys.values()).map((k) => k.toStorage()), ...this.unloadableRecords];
        const tempPath = `${this.keysFilePath}.${process.pid}.${Date.now()}.tmp`;
        try {
          await fs.promises.writeFile(tempPath, JSON.stringify(keysArray, null, 2), {
            encoding: 'utf8',
            mode: 0o600,
          });
          await fs.promises.rename(tempPath, this.keysFilePath);
        } catch (error) {
          await fs.promises.rm(tempPath, { force: true }).catch(() => undefined);
          throw error;
        }
      });
    this.persistQueue = write;
    return write;
  }
}

export interface ApiKeyStats {
  total: number;
  active: number;
  inactive: number;
  expired: number;
}
