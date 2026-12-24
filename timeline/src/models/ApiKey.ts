/**
 * API Key model for external system authentication
 */

import { parseIsoInstant } from '@althistory/calendar';

export type Permission =
  | 'read:events'
  | 'write:events'
  | 'read:arcs'
  | 'write:arcs'
  | 'read:relationships'
  | 'write:relationships'
  | 'read:graphs'
  | 'write:graphs'
  | 'export'
  | 'import'
  | 'ingest'
  | 'generate'
  | 'admin';

export interface RateLimitConfig {
  requestsPerMinute: number;
  requestsPerHour: number;
  requestsPerDay: number;
  batchSizeLimit: number;
  concurrentStreams: number;
}

export interface IApiKey {
  id: string;
  name: string;
  keyHash: string;
  keyPrefix: string;
  permissions: Permission[];
  rateLimit: RateLimitConfig;
  allowedGraphs: string[] | '*';
  createdAt: string;
  lastUsedAt?: string;
  expiresAt?: string;
  isActive: boolean;
  /** When the key was revoked, which is final. Absent on keys revoked by an earlier version. */
  revokedAt?: string;
  /** The id of the key that created this one, when it was made through the API. */
  createdBy?: string;
  metadata?: Record<string, unknown>;
}

/** Every permission a key may hold. */
export const ALL_PERMISSIONS: readonly Permission[] = [
  'read:events',
  'write:events',
  'read:arcs',
  'write:arcs',
  'read:relationships',
  'write:relationships',
  'read:graphs',
  'write:graphs',
  'export',
  'import',
  'ingest',
  'generate',
  'admin',
];

/** The fields of a key's `rateLimit`. */
export const RATE_LIMIT_FIELDS: readonly (keyof RateLimitConfig)[] = [
  'requestsPerMinute',
  'requestsPerHour',
  'requestsPerDay',
  'batchSizeLimit',
  'concurrentStreams',
];

function isPermission(value: unknown): value is Permission {
  return typeof value === 'string' && (ALL_PERMISSIONS as readonly string[]).includes(value);
}

/**
 * Why a value cannot be a key's `allowedGraphs`, or null if it can: `'*'`, or
 * a non-empty array of graph ids. Anything else used to be stored as given --
 * a number made every request with the key a 500, a string matched graph ids
 * by substring, and `""` became `'*'` (#76).
 */
export function allowedGraphsError(value: unknown): string | null {
  if (value === '*') return null;
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return 'allowedGraphs cannot be an empty array (would deny all graph access). Use "*" for all graphs or specify graph IDs.';
    }
    if (value.every((id) => typeof id === 'string' && id.trim().length > 0 && id !== '*')) return null;
  }
  return 'allowedGraphs must be "*" or a non-empty array of graph ids';
}

/**
 * Why a value cannot be (part of) a key's `rateLimit`, or null if it can: an
 * object whose fields are among {@link RATE_LIMIT_FIELDS}, each a positive
 * integer. A non-number used to be stored and then compared as such, which let
 * every request through (#76).
 */
export function rateLimitError(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'rateLimit must be an object';
  }
  for (const [field, limit] of Object.entries(value)) {
    if (!(RATE_LIMIT_FIELDS as readonly string[]).includes(field)) {
      return `Unknown rateLimit field: ${field}`;
    }
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0) {
      return `rateLimit.${field} must be a positive integer`;
    }
  }
  return null;
}

/** An ISO 8601 time that says its zone: `Z` (or UTC, GMT), or an offset. */
const NAMES_ITS_ZONE = /(?:z|utc|gmt|[+-]\d{2}(?::?\d{2})?)$/i;

/** The last moment a Date holds. */
const MAX_DATE_MS = 8.64e15;

/**
 * A key's expiry as sent, as the one spelling that is stored, or why it cannot
 * be one: a day that exists, in ISO 8601, and a time only with its zone.
 * `new Date(text)` read "2999-02-31" as 3 March, and prose and zone-less times
 * in the server's zone (#178). A date alone is the start of that day in UTC.
 */
export function readKeyExpiry(value: unknown, now: number = Date.now()): { iso: string } | { error: string } {
  const text = typeof value === 'string' ? value.trim() : '';
  const parsed = text ? parseIsoInstant(text) : null;
  if (!parsed || parsed.precision === 'year' || parsed.precision === 'month') {
    return {
      error: 'expiresAt must be an ISO 8601 date-time string that names a real day, such as 2030-06-01T12:00:00Z',
    };
  }
  if (parsed.precision === 'time' && !NAMES_ITS_ZONE.test(text)) {
    return { error: 'expiresAt must name its time zone: end it with Z, or an offset such as +02:00' };
  }
  // An expiry is compared as a Date, which ends in the year 275760.
  const instant = Number(parsed.time);
  if (instant > MAX_DATE_MS) return { error: 'expiresAt is too far in the future' };
  if (instant <= now) return { error: 'expiresAt must be in the future; to stop a key now, revoke it' };
  return { iso: new Date(instant).toISOString() };
}

/** What a body may hold when a key is created, and when one is changed. */
const CREATE_FIELDS = ['name', 'permissions', 'rateLimit', 'allowedGraphs', 'expiresAt'] as const;
const UPDATE_FIELDS = [...CREATE_FIELDS, 'isActive'] as const;

/**
 * Why the body of `POST /api/keys` (`create`) or `PUT /api/keys/:id`
 * (`update`, where every field is optional) cannot be applied, or null if it
 * can. Checked before anything is stored, so a malformed field is a 400 rather
 * than a key that fails or is unlimited on every later request.
 */
export function apiKeyRequestError(body: unknown, mode: 'create' | 'update'): string | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return 'Request body must be a JSON object';
  }
  const input = body as Record<string, unknown>;
  const has = (field: string): boolean => input[field] !== undefined;

  // A field that is not one of a key's was dropped and answered 200, so a
  // mistyped `expiresAt` read as an expiry that was set (#178).
  const known: readonly string[] = mode === 'create' ? CREATE_FIELDS : UPDATE_FIELDS;
  const unknown = Object.keys(input).filter((field) => !known.includes(field));
  if (unknown.length > 0) {
    return `Unknown field: ${unknown.join(', ')}. ${mode === 'create' ? 'A key is made of' : 'What can be changed is'} ${known.join(', ')}`;
  }
  if (mode === 'update' && !known.some(has)) {
    return `Nothing to change: give at least one of ${known.join(', ')}`;
  }

  if (mode === 'create' || has('name')) {
    if (typeof input.name !== 'string' || input.name.trim().length === 0) {
      return mode === 'create' ? 'Name is required' : 'name must be a non-empty string';
    }
  }

  if (mode === 'create' || has('permissions')) {
    if (!Array.isArray(input.permissions) || input.permissions.length === 0) {
      return mode === 'create'
        ? 'At least one permission is required'
        : 'permissions must be a non-empty array of permissions';
    }
    const invalid = input.permissions.filter((permission) => !isPermission(permission));
    if (invalid.length > 0) {
      return `Invalid permissions: ${invalid.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(', ')}`;
    }
  }

  if (has('allowedGraphs')) {
    const error = allowedGraphsError(input.allowedGraphs);
    if (error) return error;
  }

  if (has('rateLimit')) {
    const error = rateLimitError(input.rateLimit);
    if (error) return error;
  }

  // `null` is "no expiry": as an omitted field on create, and taking the
  // expiry away on update.
  if (has('expiresAt') && input.expiresAt !== null) {
    const expiry = readKeyExpiry(input.expiresAt);
    if ('error' in expiry) return expiry.error;
  }

  if (mode === 'update' && has('isActive') && typeof input.isActive !== 'boolean') {
    return 'isActive must be true or false';
  }

  return null;
}

/**
 * Default rate limits for new API keys
 */
export const DEFAULT_RATE_LIMITS: RateLimitConfig = {
  requestsPerMinute: 60,
  requestsPerHour: 1000,
  requestsPerDay: 10000,
  batchSizeLimit: 1000,
  concurrentStreams: 5,
};

/**
 * Permission groups for convenience
 */
export const PERMISSION_GROUPS = {
  readOnly: ['read:events', 'read:arcs', 'read:relationships', 'read:graphs', 'export'] as Permission[],

  readWrite: [
    'read:events',
    'write:events',
    'read:arcs',
    'write:arcs',
    'read:relationships',
    'write:relationships',
    'read:graphs',
    'write:graphs',
    'export',
    'import',
  ] as Permission[],

  full: [
    'read:events',
    'write:events',
    'read:arcs',
    'write:arcs',
    'read:relationships',
    'write:relationships',
    'read:graphs',
    'write:graphs',
    'export',
    'import',
    'ingest',
    'generate',
  ] as Permission[],

  admin: [
    'read:events',
    'write:events',
    'read:arcs',
    'write:arcs',
    'read:relationships',
    'write:relationships',
    'read:graphs',
    'write:graphs',
    'export',
    'import',
    'ingest',
    'generate',
    'admin',
  ] as Permission[],
};

/**
 * ApiKey class
 */
export class ApiKey implements IApiKey {
  public readonly id: string;
  public readonly name: string;
  public readonly keyHash: string;
  public readonly keyPrefix: string;
  public permissions: Permission[];
  public rateLimit: RateLimitConfig;
  public allowedGraphs: string[] | '*';
  public readonly createdAt: string;
  public lastUsedAt?: string;
  public expiresAt?: string;
  public isActive: boolean;
  public revokedAt?: string;
  public readonly createdBy?: string;
  public metadata?: Record<string, unknown>;
  /**
   * True only for the key configured as `ADMIN_API_KEY` -- the app's own key.
   * It is never stored and never serialised: the repository sets it at start-up
   * by comparing the stored keys with the configured one, so it follows the
   * environment, not the file, and no request can set it. A minted admin key,
   * whatever its permissions, is not exempt.
   */
  public rateLimitExempt = false;
  /**
   * What the stored record held that this version does not know -- fields and
   * `rateLimit` fields a newer version wrote -- written back with the key so
   * that running this version does not erase them. An update that sets
   * `rateLimit` drops the unknown `rateLimit` fields.
   */
  public storedExtras?: StoredKeyExtras;

  constructor(data: CreateApiKeyData) {
    const validation = ApiKey.validate(data);
    if (!validation.isValid) {
      throw new Error(`ApiKey validation failed: ${validation.errors.join(', ')}`);
    }

    this.id = data.id || this.generateId();
    this.name = data.name.trim();
    this.keyHash = data.keyHash;
    this.keyPrefix = data.keyPrefix;
    this.permissions = data.permissions;
    this.rateLimit = { ...DEFAULT_RATE_LIMITS, ...data.rateLimit };
    this.allowedGraphs = data.allowedGraphs ?? '*';
    this.createdAt = data.createdAt || new Date().toISOString();
    this.lastUsedAt = data.lastUsedAt;
    this.expiresAt = data.expiresAt;
    this.isActive = data.isActive ?? true;
    this.revokedAt = data.revokedAt;
    this.createdBy = data.createdBy;
    this.metadata = data.metadata;
  }

  /**
   * Validates API key data
   */
  static validate(data: Partial<CreateApiKeyData>): ApiKeyValidationResult {
    const errors: string[] = [];

    if (!data.name || typeof data.name !== 'string' || data.name.trim().length === 0) {
      errors.push('Name is required and must be a non-empty string');
    }

    if (!data.keyHash || typeof data.keyHash !== 'string') {
      errors.push('Key hash is required');
    }

    if (!data.keyPrefix || typeof data.keyPrefix !== 'string' || data.keyPrefix.length < 8) {
      errors.push('Key prefix must be at least 8 characters');
    }

    if (!data.permissions || !Array.isArray(data.permissions) || data.permissions.length === 0) {
      errors.push('At least one permission is required');
    }

    if (Array.isArray(data.permissions)) {
      for (const perm of data.permissions) {
        if (!isPermission(perm)) {
          errors.push(`Invalid permission: ${String(perm)}`);
        }
      }
    }

    // `'*'` or a non-empty list of graph ids; an empty list would deny every graph.
    if (data.allowedGraphs !== undefined) {
      const error = allowedGraphsError(data.allowedGraphs);
      if (error) errors.push(error);
    }

    if (data.rateLimit !== undefined) {
      const error = rateLimitError(data.rateLimit);
      if (error) errors.push(error);
    }

    return {
      isValid: errors.length === 0,
      errors,
    };
  }

  /**
   * Check if key has a specific permission
   */
  hasPermission(permission: Permission): boolean {
    // Fails closed on a permission list that is not a list: `includes` on a
    // string would match a substring, and on anything else would throw.
    if (!Array.isArray(this.permissions)) return false;
    return this.permissions.includes(permission) || this.permissions.includes('admin');
  }

  /**
   * Check if key has any of the specified permissions
   */
  hasAnyPermission(permissions: Permission[]): boolean {
    return permissions.some((p) => this.hasPermission(p));
  }

  /**
   * Check if key has all specified permissions
   */
  hasAllPermissions(permissions: Permission[]): boolean {
    return permissions.every((p) => this.hasPermission(p));
  }

  /**
   * Check if key can access a specific graph
   */
  canAccessGraph(graphId: string): boolean {
    if (this.allowedGraphs === '*') return true;
    // An array, checked by exact id: `includes` on a string would match a
    // substring. The constructor refuses anything else; this fails closed
    // should a non-array ever be assigned later.
    return Array.isArray(this.allowedGraphs) && this.allowedGraphs.includes(graphId);
  }

  /**
   * Check if key has expired
   */
  isExpired(): boolean {
    if (!this.expiresAt) return false;
    return new Date() > new Date(this.expiresAt);
  }

  /**
   * Check if key is valid for use
   */
  isValid(): boolean {
    return Boolean(this.isActive) && !this.isExpired();
  }

  /**
   * Update last used timestamp
   */
  touch(): void {
    this.lastUsedAt = new Date().toISOString();
  }

  /**
   * Revoke the key. Revoking one already revoked keeps when it first was.
   */
  revoke(): void {
    this.isActive = false;
    this.revokedAt ??= new Date().toISOString();
  }

  /**
   * The most streams the key may hold open at once: unlimited for the app's
   * own key (several browser tabs each hold one), the stored limit otherwise.
   */
  maxConcurrentStreams(): number {
    return this.rateLimitExempt ? Number.POSITIVE_INFINITY : this.rateLimit.concurrentStreams;
  }

  /**
   * Convert to plain object (without hash for API responses)
   */
  toJSON(): Omit<IApiKey, 'keyHash'> {
    return {
      id: this.id,
      name: this.name,
      keyPrefix: this.keyPrefix,
      permissions: this.permissions,
      rateLimit: this.rateLimit,
      allowedGraphs: this.allowedGraphs,
      createdAt: this.createdAt,
      lastUsedAt: this.lastUsedAt,
      expiresAt: this.expiresAt,
      isActive: this.isActive,
      revokedAt: this.revokedAt,
      createdBy: this.createdBy,
      metadata: this.metadata,
    };
  }

  /** The fields this version knows, as stored. */
  private knownFields(): IApiKey {
    return {
      ...this.toJSON(),
      keyHash: this.keyHash,
    } as IApiKey;
  }

  /**
   * Convert to full object (for storage): the known fields, with whatever a
   * newer version stored beside them ({@link storedExtras}) kept.
   */
  toStorage(): IApiKey {
    const known = this.knownFields();
    const extras = this.storedExtras;
    if (!extras) return known;
    return {
      ...extras.fields,
      ...known,
      rateLimit: { ...extras.rateLimit, ...known.rateLimit },
    } as IApiKey;
  }

  /**
   * Create from storage object, with the meaning the record had before #76
   * ({@link readStoredKey}). Not through the constructor: its checks are for
   * keys being created, and a stored record is not refused for what it was
   * allowed to hold. A record that would not have loaded before either -- no
   * key hash or prefix, or one of {@link storedKeyErrors} -- is refused here,
   * and the repository keeps it in the file (value for value) and out of every lookup.
   */
  static fromStorage(data: IApiKey): ApiKey {
    const { fields, extras, errors } = readStoredKey(data);
    if (
      typeof fields.keyHash !== 'string' ||
      !fields.keyHash ||
      typeof fields.keyPrefix !== 'string' ||
      fields.keyPrefix.length < 8
    ) {
      errors.unshift('a stored key needs its key hash and prefix');
    }
    if (errors.length > 0) {
      throw new Error(`ApiKey validation failed: ${errors.join('; ')}`);
    }

    const key = Object.create(ApiKey.prototype) as ApiKey;
    Object.assign(key, {
      ...fields,
      id: fields.id ?? `key_${crypto.randomUUID()}`,
      createdAt: fields.createdAt ?? new Date().toISOString(),
      isActive: fields.isActive ?? true,
      rateLimitExempt: false,
      ...(hasExtras(extras) ? { storedExtras: extras } : {}),
    });
    return key;
  }

  private generateId(): string {
    // Use crypto.randomUUID for cryptographically secure ID generation
    const uuid = crypto.randomUUID();
    return `key_${uuid}`;
  }
}

/** What a stored key record holds that this version does not know. */
export interface StoredKeyExtras {
  fields: Record<string, unknown>;
  rateLimit: Record<string, unknown>;
}

/** The top-level fields of a stored key this version reads. */
const STORED_KEY_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'name',
  'keyHash',
  'keyPrefix',
  'permissions',
  'rateLimit',
  'allowedGraphs',
  'createdAt',
  'lastUsedAt',
  'expiresAt',
  'isActive',
  'revokedAt',
  'createdBy',
  'metadata',
]);

/** The limits on requests per window, which the rate limiter compares as `count >= limit`. */
const REQUEST_WINDOW_FIELDS: ReadonlySet<string> = new Set(['requestsPerMinute', 'requestsPerHour', 'requestsPerDay']);

function hasExtras(extras: StoredKeyExtras): boolean {
  return Object.keys(extras.fields).length > 0 || Object.keys(extras.rateLimit).length > 0;
}

/**
 * A stored limit as the limit it acted as before #76, when it was used exactly
 * as stored. JavaScript compares `count >= limit` by turning `limit` into a
 * number (`Number(limit)`, which is how `>=` reads null, `""`, `false`, `[]`,
 * `".5"` and `"1e1"`):
 *
 * - a request-window limit at or below 0 (null, `""`, `" "`, `false` and `[]`
 *   are 0) refused every request, and is kept as 0, which still does; a
 *   fraction let through the next whole number of requests, so it is rounded
 *   up (`.5` let one through);
 * - `concurrentStreams` was clamped to at least 1 and floored;
 * - `batchSizeLimit` was not enforced: anything below 1 takes the default.
 *
 * A value that is not a number at all (`"lots"`, `{}`) compared false, so
 * nothing was limited; it takes the default, the one reading here that is
 * stricter than before.
 */
function storedLimit(field: keyof RateLimitConfig, value: unknown): number {
  const number = Number(value);
  if (Number.isNaN(number)) return DEFAULT_RATE_LIMITS[field];
  if (REQUEST_WINDOW_FIELDS.has(field)) return number <= 0 ? 0 : Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(number));
  if (field === 'concurrentStreams') return Math.max(1, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(number)));
  return number >= 1 ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(number)) : DEFAULT_RATE_LIMITS[field];
}

/**
 * Why a stored key would not have loaded before #76 -- what the constructor
 * refused then, and still refuses: no name, no permissions or one that does
 * not exist, an empty `allowedGraphs` list. Such a key served nothing then and
 * serves nothing now: its record is kept in the file as it is, and nothing
 * else ({@link ApiKey.fromStorage}).
 */
export function storedKeyErrors(fields: { name: unknown; permissions: unknown; allowedGraphs: unknown }): string[] {
  const errors: string[] = [];
  if (typeof fields.name !== 'string' || fields.name.trim().length === 0) {
    errors.push('Name is required and must be a non-empty string');
  }
  if (!Array.isArray(fields.permissions) || fields.permissions.length === 0) {
    errors.push('At least one permission is required');
  } else {
    for (const permission of fields.permissions) {
      if (!isPermission(permission)) errors.push(`Invalid permission: ${String(permission)}`);
    }
  }
  if (Array.isArray(fields.allowedGraphs) && fields.allowedGraphs.length === 0) {
    errors.push(
      'allowedGraphs cannot be an empty array (would deny all graph access). Use "*" for all graphs or specify graph IDs.'
    );
  }
  return errors;
}

/**
 * Read a stored key record with the meaning it had before #76, when it was
 * used exactly as stored -- never more loosely. Requests are checked strictly
 * when they create or change a key (`apiKeyRequestError`); a record already
 * stored is not refused for what it was allowed to hold, nor loosened by
 * being tidied:
 *
 * - `isActive` is `isActive ?? true`, read for truth: `0` and `""` are
 *   inactive, as they were (and `"false"`, a non-empty string, active); a
 *   record that says when it was revoked is inactive whatever `isActive` says;
 * - `expiresAt` is kept as stored -- an ISO string, epoch milliseconds -- and
 *   read as `new Date(expiresAt)` was; one that is not a date never expired
 *   and still does not; an empty one never expires;
 * - `allowedGraphs` that is empty (`null`, `""`) is every graph, as before; a
 *   string is a list of that one graph (it used to match graph ids by
 *   substring -- the one deliberate tightening, #76); any other value is kept
 *   and matches only the ids it lists exactly (a number or object: none);
 * - each limit is read by {@link storedLimit}, so one that refused every
 *   request still does;
 * - {@link storedKeyErrors} says whether the key could load at all.
 *
 * Fields and `rateLimit` fields this version does not know (a newer
 * version's) are returned in `extras`, to be written back.
 */
export function readStoredKey(data: IApiKey): {
  fields: CreateApiKeyData;
  extras: StoredKeyExtras;
  errors: string[];
} {
  const raw = data as unknown as Record<string, unknown>;
  const extras: StoredKeyExtras = { fields: {}, rateLimit: {} };

  for (const [field, value] of Object.entries(raw)) {
    if (!STORED_KEY_FIELDS.has(field)) extras.fields[field] = value;
  }

  let allowedGraphs: unknown = raw.allowedGraphs;
  if (!allowedGraphs) allowedGraphs = '*';
  else if (typeof allowedGraphs === 'string' && allowedGraphs !== '*') allowedGraphs = [allowedGraphs];

  const rateLimit: RateLimitConfig = { ...DEFAULT_RATE_LIMITS };
  const storedLimits = raw.rateLimit;
  if (typeof storedLimits === 'object' && storedLimits !== null && !Array.isArray(storedLimits)) {
    for (const [field, value] of Object.entries(storedLimits as Record<string, unknown>)) {
      if ((RATE_LIMIT_FIELDS as readonly string[]).includes(field)) {
        rateLimit[field as keyof RateLimitConfig] = storedLimit(field as keyof RateLimitConfig, value);
      } else {
        extras.rateLimit[field] = value;
      }
    }
  }

  const name = typeof raw.name === 'string' ? raw.name.trim() : raw.name;
  const expiresAt = raw.expiresAt === null ? undefined : raw.expiresAt;
  const revokedAt = typeof raw.revokedAt === 'string' && raw.revokedAt ? raw.revokedAt : undefined;

  return {
    fields: {
      id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : undefined,
      name: name as string,
      keyHash: data.keyHash,
      keyPrefix: data.keyPrefix,
      permissions: raw.permissions as Permission[],
      rateLimit,
      allowedGraphs: allowedGraphs as string[] | '*',
      createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : undefined,
      lastUsedAt: data.lastUsedAt,
      expiresAt: expiresAt as string | undefined,
      isActive: Boolean(raw.isActive ?? true) && revokedAt === undefined,
      revokedAt,
      createdBy: typeof raw.createdBy === 'string' && raw.createdBy ? raw.createdBy : undefined,
      metadata: data.metadata,
    },
    extras,
    errors: storedKeyErrors({ name, permissions: raw.permissions, allowedGraphs }),
  };
}

export interface CreateApiKeyData {
  id?: string;
  name: string;
  keyHash: string;
  keyPrefix: string;
  permissions: Permission[];
  rateLimit?: Partial<RateLimitConfig>;
  allowedGraphs?: string[] | '*';
  createdAt?: string;
  lastUsedAt?: string;
  expiresAt?: string;
  isActive?: boolean;
  revokedAt?: string;
  createdBy?: string;
  metadata?: Record<string, unknown>;
}

export interface ApiKeyValidationResult {
  isValid: boolean;
  errors: string[];
}

/**
 * API request/response types
 */
export interface CreateApiKeyRequest {
  name: string;
  permissions: Permission[];
  rateLimit?: Partial<RateLimitConfig>;
  allowedGraphs?: string[] | '*';
  expiresAt?: string;
}

export interface CreateApiKeyResponse {
  id: string;
  key: string; // Full key, shown only once
  keyPrefix: string;
  name: string;
  permissions: Permission[];
  rateLimit: RateLimitConfig;
  allowedGraphs: string[] | '*';
  createdAt: string;
  expiresAt?: string;
}

export interface UpdateApiKeyRequest {
  name?: string;
  permissions?: Permission[];
  rateLimit?: Partial<RateLimitConfig>;
  allowedGraphs?: string[] | '*';
  /** A new expiry, or null for none. */
  expiresAt?: string | null;
  /** `false` revokes the key; a revoked key cannot be made active again. */
  isActive?: boolean;
}

/**
 * Rate limit tracking state
 */
export interface RateLimitState {
  keyId: string;
  /**
   * A window, and when it resets.
   *
   * The reset time is null when no window is running -- either the key was
   * never used, or the window it used is over.
   */
  minute: { count: number; resetAt: number | null };
  hour: { count: number; resetAt: number | null };
  day: { count: number; resetAt: number | null };
}

/**
 * Stream token for WebSocket authentication
 */
export interface StreamToken {
  token: string;
  apiKeyId: string;
  graphId: string;
  permissions: Permission[];
  /**
   * What the socket is for: `write` (the default) may write entities and needs
   * `write:events`; `feed` is read-only, for the live change feed, and needs
   * `read:events`.
   */
  mode?: 'write' | 'feed';
  createdAt: string;
  expiresAt: string;
}
