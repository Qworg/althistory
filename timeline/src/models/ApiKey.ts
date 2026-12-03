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
  /**
   * What the stored record held that this version does not know -- fields,
   * permissions, `rateLimit` fields a newer version wrote -- written back with
   * the key so that running this version does not erase them.
   */
  public storedExtras?: StoredKeyExtras;
  /**
   * The record as stored, for a key loaded with {@link loadError}: written
   * back as it was (with only `isActive` taken from the key), so that reading
   * a record this version cannot use does not rewrite it more loosely. An
   * update clears it, and the key is then written as it is shown.
   */
  public storedRaw?: Record<string, unknown>;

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
    if (ApiKey.validate(this.knownFields()).isValid) this.loadError = undefined;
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

  /** The fields this version knows, as stored. */
  private knownFields(): IApiKey {
    const { loadError: _derived, ...stored } = this.toJSON() as Omit<IApiKey, 'keyHash'> & { loadError?: string };
    return {
      ...stored,
      keyHash: this.keyHash,
    } as IApiKey;
  }

  /**
   * Convert to full object (for storage): the known fields, with whatever a
   * newer version stored beside them ({@link storedExtras}) kept.
   */
  toStorage(): IApiKey {
    if (this.loadError !== undefined && this.storedRaw) {
      return { ...this.storedRaw, isActive: this.isActive } as unknown as IApiKey;
    }
    const known = this.knownFields();
    const extras = this.storedExtras;
    if (!extras) return known;
    return {
      ...extras.fields,
      ...known,
      permissions: [...known.permissions, ...(extras.permissions as Permission[])],
      rateLimit: { ...extras.rateLimit, ...known.rateLimit },
    } as IApiKey;
  }

  /**
   * Create from storage object
   */
  static fromStorage(data: IApiKey): ApiKey {
    const { fields: normalized, extras, problems } = normalizeStoredKey(data);
    const validation = ApiKey.validate(normalized);
    if (validation.isValid && problems.length === 0) {
      const key = new ApiKey(normalized);
      if (hasExtras(extras)) key.storedExtras = extras;
      return key;
    }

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
      loadError: [...problems, ...validation.errors].join('; '),
      storedRaw: { ...(data as unknown as Record<string, unknown>) },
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
  permissions: unknown[];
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
  'metadata',
]);

/** The limits on requests per window, which earlier versions compared as `count >= limit`. */
const REQUEST_WINDOW_FIELDS: ReadonlySet<string> = new Set(['requestsPerMinute', 'requestsPerHour', 'requestsPerDay']);

function hasExtras(extras: StoredKeyExtras): boolean {
  return (
    Object.keys(extras.fields).length > 0 || extras.permissions.length > 0 || Object.keys(extras.rateLimit).length > 0
  );
}

/** A stored number, or a stored numeric string read as one; undefined otherwise. */
function storedNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && /^\s*[-+]?\d+(\.\d+)?\s*$/.test(value)) return Number(value);
  return undefined;
}

/**
 * Read a stored key record as the fields a key is made of, repairing what an
 * earlier version let through (#76) the way that version read it, or more
 * strictly -- never more loosely:
 *
 * - a string `allowedGraphs` (then matched by substring) becomes that one
 *   graph; a missing, null or empty one is every graph (`|| '*'`, as before);
 * - a request-window limit (`requestsPer*`) is read as a number, numeric
 *   strings included, and rounded up (`count >= 10.5` let 11 through). One
 *   that refused every request -- 0, a negative number, null -- is reported in
 *   `problems`, and the key is loaded with `loadError`: it still serves
 *   nothing. Anything else that is not a number takes the default;
 * - `concurrentStreams` below 1 is 1 (the stream limit always clamped so);
 *   `batchSizeLimit` below 1 or not a number takes the default (it was not
 *   enforced);
 * - a string permission becomes a list.
 *
 * Fields, permissions and `rateLimit` fields this version does not know (a
 * newer version's) are returned in `extras`, to be written back.
 */
export function normalizeStoredKey(data: IApiKey): {
  fields: CreateApiKeyData;
  extras: StoredKeyExtras;
  problems: string[];
} {
  const raw = data as unknown as Record<string, unknown>;
  const extras: StoredKeyExtras = { fields: {}, permissions: [], rateLimit: {} };
  const problems: string[] = [];

  for (const [field, value] of Object.entries(raw)) {
    if (!STORED_KEY_FIELDS.has(field) && field !== 'loadError') extras.fields[field] = value;
  }

  const name = typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name : '(unnamed key)';

  const storedPermissions = typeof raw.permissions === 'string' ? [raw.permissions] : raw.permissions;
  const permissions: Permission[] = [];
  if (Array.isArray(storedPermissions)) {
    for (const permission of storedPermissions) {
      if (isPermission(permission)) permissions.push(permission);
      else extras.permissions.push(permission);
    }
  }

  let allowedGraphs: string[] | '*';
  const storedGraphs = raw.allowedGraphs;
  if (storedGraphs === undefined || storedGraphs === null || storedGraphs === '' || storedGraphs === '*') {
    allowedGraphs = '*';
  } else if (typeof storedGraphs === 'string') {
    allowedGraphs = [storedGraphs];
  } else if (Array.isArray(storedGraphs)) {
    allowedGraphs = storedGraphs.filter(
      (id): id is string => typeof id === 'string' && id.trim().length > 0 && id !== '*'
    );
  } else {
    allowedGraphs = [];
  }

  const rateLimit: Partial<RateLimitConfig> = {};
  const storedLimits = raw.rateLimit;
  if (typeof storedLimits === 'object' && storedLimits !== null && !Array.isArray(storedLimits)) {
    for (const [field, value] of Object.entries(storedLimits as Record<string, unknown>)) {
      if (!(RATE_LIMIT_FIELDS as readonly string[]).includes(field)) {
        extras.rateLimit[field] = value;
        continue;
      }
      const limitField = field as keyof RateLimitConfig;
      const number = storedNumber(value);
      if (REQUEST_WINDOW_FIELDS.has(field)) {
        if (value === null || (number !== undefined && number <= 0)) {
          problems.push(`rateLimit.${field} is ${JSON.stringify(value)}, which refused every request`);
        } else if (number !== undefined) {
          rateLimit[limitField] = Math.ceil(number);
        }
      } else if (field === 'concurrentStreams') {
        if (value === null || number !== undefined) rateLimit[limitField] = Math.max(1, Math.floor(number ?? 0));
      } else if (number !== undefined && number >= 1) {
        rateLimit[limitField] = Math.floor(number);
      }
    }
  }

  return {
    fields: {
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
    },
    extras,
    problems,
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
