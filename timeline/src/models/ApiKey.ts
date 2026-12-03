/**
 * API Key model for external system authentication
 */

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
  metadata?: Record<string, unknown>;
}

/** Every permission a key may hold. */
export const ALL_PERMISSIONS: readonly Permission[] = [
  'read:events', 'write:events',
  'read:arcs', 'write:arcs',
  'read:relationships', 'write:relationships',
  'read:graphs', 'write:graphs',
  'export', 'import', 'ingest', 'generate', 'admin',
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

  // `null` is taken as "no expiry", as an omitted field is.
  if (mode === 'create' && has('expiresAt') && input.expiresAt !== null && typeof input.expiresAt !== 'string') {
    return 'expiresAt must be an ISO 8601 date-time string';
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
  readOnly: [
    'read:events',
    'read:arcs',
    'read:relationships',
    'read:graphs',
    'export',
  ] as Permission[],
  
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
   * Set when the stored record could not be read as a key even after
   * {@link normalizeStoredKey}: the key is listed (with this reason) and can be
   * updated or deleted, but authenticates nothing until an update makes it
   * well formed. Derived at load, never stored.
   */
  public loadError?: string;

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
    return this.permissions.includes(permission) || this.permissions.includes('admin');
  }

  /**
   * Check if key has any of the specified permissions
   */
  hasAnyPermission(permissions: Permission[]): boolean {
    return permissions.some(p => this.hasPermission(p));
  }

  /**
   * Check if key has all specified permissions
   */
  hasAllPermissions(permissions: Permission[]): boolean {
    return permissions.every(p => this.hasPermission(p));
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
    return this.loadError === undefined && this.isActive && !this.isExpired();
  }

  /**
   * Clear {@link loadError} once the key's fields are well formed again (after
   * an update). Returns whether the key is now usable as stored.
   */
  recheckLoadError(): boolean {
    if (this.loadError === undefined) return true;
    if (ApiKey.validate(this.toStorage()).isValid) this.loadError = undefined;
    return this.loadError === undefined;
  }

  /**
   * Update last used timestamp
   */
  touch(): void {
    this.lastUsedAt = new Date().toISOString();
  }

  /**
   * Revoke the key
   */
  revoke(): void {
    this.isActive = false;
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
      metadata: this.metadata,
      ...(this.loadError !== undefined ? { loadError: this.loadError } : {}),
    };
  }

  /**
   * Convert to full object (for storage)
   */
  toStorage(): IApiKey {
    const { loadError: _derived, ...stored } = this.toJSON() as Omit<IApiKey, 'keyHash'> & { loadError?: string };
    return {
      ...stored,
      keyHash: this.keyHash,
    } as IApiKey;
  }

  /**
   * Create from storage object
   */
  static fromStorage(data: IApiKey): ApiKey {
    const normalized = normalizeStoredKey(data);
    const validation = ApiKey.validate(normalized);
    if (validation.isValid) return new ApiKey(normalized);

    // Still not a well-formed key. Without an id, hash and prefix it is not a
    // key at all, and the repository keeps the record untouched in the file.
    if (typeof normalized.id !== 'string' || !normalized.keyHash || !normalized.keyPrefix) {
      throw new Error(`ApiKey validation failed: ${validation.errors.join(', ')}`);
    }

    // Otherwise it is kept, listed and deletable, but usable by nobody.
    const key = Object.create(ApiKey.prototype) as ApiKey;
    Object.assign(key, {
      ...normalized,
      name: normalized.name,
      rateLimit: { ...DEFAULT_RATE_LIMITS, ...normalized.rateLimit },
      allowedGraphs: allowedGraphsError(normalized.allowedGraphs) === null ? normalized.allowedGraphs : [],
      createdAt: normalized.createdAt ?? new Date(0).toISOString(),
      isActive: normalized.isActive ?? true,
      rateLimitExempt: false,
      loadError: validation.errors.join('; '),
    });
    return key;
  }

  private generateId(): string {
    // Use crypto.randomUUID for cryptographically secure ID generation
    const uuid = crypto.randomUUID();
    return `key_${uuid}`;
  }
}

/**
 * Read a stored key record as the fields a key is made of, repairing what an
 * earlier version let through (#76) the way that version read it, or more
 * strictly: a string `allowedGraphs` (then matched by substring) becomes that
 * one graph; a missing, null or empty one is every graph (`|| '*'`); a
 * `rateLimit` field that is not a positive integer takes its default, or 1 for
 * a number below 1 (the stream limit already treated 0 as 1); unknown
 * `rateLimit` fields and unknown permissions are dropped; a string permission
 * becomes a list. What still does not validate is loaded with `loadError`.
 */
export function normalizeStoredKey(data: IApiKey): CreateApiKeyData {
  const raw = data as unknown as Record<string, unknown>;

  const name = typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name : '(unnamed key)';

  const storedPermissions = typeof raw.permissions === 'string' ? [raw.permissions] : raw.permissions;
  const permissions = Array.isArray(storedPermissions) ? storedPermissions.filter(isPermission) : [];

  let allowedGraphs: string[] | '*';
  const storedGraphs = raw.allowedGraphs;
  if (storedGraphs === undefined || storedGraphs === null || storedGraphs === '' || storedGraphs === '*') {
    allowedGraphs = '*';
  } else if (typeof storedGraphs === 'string') {
    allowedGraphs = [storedGraphs];
  } else if (Array.isArray(storedGraphs)) {
    allowedGraphs = storedGraphs.filter((id): id is string => typeof id === 'string' && id.trim().length > 0 && id !== '*');
  } else {
    allowedGraphs = [];
  }

  const rateLimit: Partial<RateLimitConfig> = {};
  const storedLimits = raw.rateLimit;
  if (typeof storedLimits === 'object' && storedLimits !== null && !Array.isArray(storedLimits)) {
    for (const field of RATE_LIMIT_FIELDS) {
      const value = (storedLimits as Record<string, unknown>)[field];
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      rateLimit[field] = Math.max(1, Math.floor(value));
    }
  }

  return {
    id: typeof raw.id === 'string' ? raw.id : undefined,
    name,
    keyHash: data.keyHash,
    keyPrefix: data.keyPrefix,
    permissions,
    rateLimit,
    allowedGraphs,
    createdAt: data.createdAt,
    lastUsedAt: data.lastUsedAt,
    expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : undefined,
    isActive: typeof data.isActive === 'boolean' ? data.isActive : undefined,
    metadata: data.metadata,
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
  key: string;  // Full key, shown only once
  keyPrefix: string;
  name: string;
  permissions: Permission[];
  rateLimit: RateLimitConfig;
  createdAt: string;
}

export interface UpdateApiKeyRequest {
  name?: string;
  permissions?: Permission[];
  rateLimit?: Partial<RateLimitConfig>;
  allowedGraphs?: string[] | '*';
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
