/**
 * Authentication service for API key validation and permission checking
 */

import { isIPv6 } from 'net';
import { ApiKeyRepository } from '../repositories/ApiKeyRepository';
import { ApiKey, Permission, CreateApiKeyRequest, CreateApiKeyResponse, UpdateApiKeyRequest } from '../models/ApiKey';

export interface AuthServiceConfig {
  dataDir: string;
  bcryptRounds?: number;
  /** How many failed key attempts one client may make per window. */
  maxFailedAttempts?: number;
  /** The window those failed attempts are counted over. */
  failedAttemptWindowMs?: number;
  /** How many key checks one client may have running at once; the rest wait. */
  maxConcurrentChecks?: number;
}

export interface AuthResult {
  authenticated: boolean;
  apiKey?: ApiKey;
  error?: string;
  /**
   * Set when the key was not checked at all because this client has failed
   * too often: answer 429, and the client may retry after this many seconds.
   */
  retryAfterSeconds?: number;
}

/** Who is presenting a key, for throttling failed attempts (the client's address). */
export interface AuthenticateOptions {
  client?: string;
}

/**
 * Failed key attempts allowed per client per window. A client that sends a
 * wrong key this often is turned away (429) before its key reaches bcrypt,
 * which is what each forged attempt used to cost the server (#72). A key the
 * server has verified recently is still accepted from that client: recognising
 * it needs no bcrypt, so a shared address (a NAT, a proxy without
 * `TRUST_PROXY`) does not lock out the clients that hold real keys.
 */
export const DEFAULT_MAX_FAILED_AUTH_ATTEMPTS = 20;
export const DEFAULT_FAILED_AUTH_WINDOW_MS = 60 * 1000;

/**
 * Key checks one client may have running at once. bcrypt holds one of libuv's
 * ~4 threads for ~150 ms, so this bounds what one address can take of them,
 * and bounds how many forged keys can be in bcrypt before the failures that
 * finish trip the limit above. Further checks wait; none is refused for it.
 */
export const DEFAULT_MAX_CONCURRENT_AUTH_CHECKS = 2;

/**
 * The bucket a client address is counted in: an IPv4 address (IPv4-mapped
 * IPv6 included) as itself, an IPv6 address by its /64, which one host or
 * site usually holds whole and can rotate within.
 */
export function clientBucket(address: string): string {
  const bare = address.split('%')[0].trim().toLowerCase();
  if (!isIPv6(bare)) return bare;

  const mapped = /^(?:0{0,4}:){0,4}:?(?:0{0,4}:)?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(bare);
  if (mapped) return mapped[1];

  const [head, tail] = bare.split('::');
  const groupsOf = (part: string | undefined): string[] =>
    part ? part.split(':').flatMap((group) => (group.includes('.') ? ['0', '0'] : [group])) : [];
  const front = groupsOf(head);
  const back = groupsOf(tail);
  const groups =
    tail === undefined
      ? front
      : [...front, ...Array<string>(Math.max(0, 8 - front.length - back.length)).fill('0'), ...back];
  return `${groups
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(':')}::/64`;
}

/** The most clients whose failed attempts are remembered at once. */
const MAX_TRACKED_CLIENTS = 10000;

/** The failed attempts of one client in its current window. */
interface FailureWindow {
  count: number;
  resetAt: number;
}

export interface PermissionCheckResult {
  allowed: boolean;
  missingPermissions?: Permission[];
  error?: string;
}

export interface GraphAccessResult {
  allowed: boolean;
  error?: string;
}

/**
 * Service for handling authentication and authorization
 */
export class AuthService {
  private readonly apiKeyRepository: ApiKeyRepository;
  private initialized = false;
  private readonly maxFailedAttempts: number;
  private readonly failedAttemptWindowMs: number;
  /** Failed key attempts by client; see {@link DEFAULT_MAX_FAILED_AUTH_ATTEMPTS}. */
  private readonly failures: Map<string, FailureWindow> = new Map();
  private readonly maxConcurrentChecks: number;
  /** Key checks running, and waiting to run, per client. */
  private readonly checksInFlight: Map<string, { active: number; waiting: Array<() => void> }> = new Map();

  constructor(config: AuthServiceConfig) {
    this.apiKeyRepository = new ApiKeyRepository({
      dataDir: config.dataDir,
      bcryptRounds: config.bcryptRounds,
    });
    this.maxFailedAttempts = config.maxFailedAttempts ?? DEFAULT_MAX_FAILED_AUTH_ATTEMPTS;
    this.failedAttemptWindowMs = config.failedAttemptWindowMs ?? DEFAULT_FAILED_AUTH_WINDOW_MS;
    this.maxConcurrentChecks = config.maxConcurrentChecks ?? DEFAULT_MAX_CONCURRENT_AUTH_CHECKS;
  }

  /**
   * Initialize the service
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.apiKeyRepository.initialize();
    this.initialized = true;
  }

  /**
   * Authenticate a request using API key from header.
   *
   * With `options.client`, failed attempts are counted per client, and a
   * client over its limit gets `retryAfterSeconds` instead of a check -- unless
   * the key is one verified recently, which costs nothing to recognise.
   */
  async authenticate(apiKey: string | undefined, options: AuthenticateOptions = {}): Promise<AuthResult> {
    if (!apiKey) {
      return {
        authenticated: false,
        error: 'API key is required',
      };
    }

    const client = options.client === undefined ? undefined : clientBucket(options.client);

    let validatedKey: ApiKey | null;
    if (client === undefined || this.apiKeyRepository.findRecentlyVerified(apiKey) !== null) {
      // No client to count against; or a key recognised from memory, which
      // costs nothing to check and is never throttled, so a key in use keeps
      // working from an address under attack.
      validatedKey = await this.apiKeyRepository.validateKey(apiKey);
    } else {
      const throttled = this.throttledResult(client);
      if (throttled) return throttled;

      // At most a few checks run at once per client; the rest wait their turn
      // rather than being refused, so a burst of good keys (the first requests
      // after a restart) all succeed, while a burst of forged ones is cut off
      // as soon as the failures that finish reach the limit.
      await this.acquireCheck(client);
      try {
        // Another request may have verified this very key while this one
        // waited; then it is recognised from memory and not throttled.
        if (this.apiKeyRepository.findRecentlyVerified(apiKey) === null) {
          const throttledAfterWaiting = this.throttledResult(client);
          if (throttledAfterWaiting) return throttledAfterWaiting;
        }
        validatedKey = await this.apiKeyRepository.validateKey(apiKey);
      } finally {
        this.releaseCheck(client);
      }
      // Only a key that actually failed is a failure: an unknown key costs
      // nothing to refuse, but it is still an attempt at guessing one.
      if (!validatedKey) this.recordFailure(client);
    }

    if (!validatedKey) {
      return {
        authenticated: false,
        error: 'Invalid or expired API key',
      };
    }

    return {
      authenticated: true,
      apiKey: validatedKey,
    };
  }

  /** Seconds until `client` may try a key again, or undefined if it may now. */
  private throttledFor(client: string): number | undefined {
    const window = this.failures.get(client);
    if (!window) return undefined;
    const now = Date.now();
    if (window.resetAt <= now) {
      this.failures.delete(client);
      return undefined;
    }
    if (window.count < this.maxFailedAttempts) return undefined;
    return Math.max(1, Math.ceil((window.resetAt - now) / 1000));
  }

  private recordFailure(client: string): void {
    const now = Date.now();
    const window = this.failures.get(client);
    if (!window || window.resetAt <= now) {
      // Drop the windows that have ended, so a stream of addresses that each
      // fail once does not grow the map without bound.
      // If every window is still running, the oldest is dropped: the map is
      // bounded either way.
      if (this.failures.size >= MAX_TRACKED_CLIENTS) {
        for (const [other, otherWindow] of this.failures) {
          if (otherWindow.resetAt <= now) this.failures.delete(other);
        }
        const oldest = this.failures.keys().next();
        if (this.failures.size >= MAX_TRACKED_CLIENTS && !oldest.done) this.failures.delete(oldest.value);
      }
      this.failures.set(client, { count: 1, resetAt: now + this.failedAttemptWindowMs });
      return;
    }
    window.count += 1;
  }

  /** The 429 answer for a client over its limit, or undefined when it is not. */
  private throttledResult(client: string): AuthResult | undefined {
    const retryAfterSeconds = this.throttledFor(client);
    if (retryAfterSeconds === undefined) return undefined;
    return { authenticated: false, error: 'Too many failed API key attempts', retryAfterSeconds };
  }

  /** Wait for one of the client's check slots. */
  private async acquireCheck(client: string): Promise<void> {
    let slots = this.checksInFlight.get(client);
    if (!slots) {
      slots = { active: 0, waiting: [] };
      this.checksInFlight.set(client, slots);
    }
    if (slots.active < this.maxConcurrentChecks) {
      slots.active += 1;
      return;
    }
    // The slot is handed over by `releaseCheck`, so `active` does not change.
    await new Promise<void>((resolve) => slots.waiting.push(resolve));
  }

  private releaseCheck(client: string): void {
    const slots = this.checksInFlight.get(client);
    if (!slots) return;
    const next = slots.waiting.shift();
    if (next) {
      next();
      return;
    }
    slots.active -= 1;
    if (slots.active <= 0) this.checksInFlight.delete(client);
  }

  /**
   * Check if an API key has a specific permission
   */
  checkPermission(apiKey: ApiKey, permission: Permission): PermissionCheckResult {
    if (apiKey.hasPermission(permission)) {
      return { allowed: true };
    }

    return {
      allowed: false,
      missingPermissions: [permission],
      error: `Missing required permission: ${permission}`,
    };
  }

  /**
   * Check if an API key has all specified permissions
   */
  checkPermissions(apiKey: ApiKey, permissions: Permission[]): PermissionCheckResult {
    const missingPermissions = permissions.filter((p) => !apiKey.hasPermission(p));

    if (missingPermissions.length === 0) {
      return { allowed: true };
    }

    return {
      allowed: false,
      missingPermissions,
      error: `Missing required permissions: ${missingPermissions.join(', ')}`,
    };
  }

  /**
   * Check if an API key has any of the specified permissions
   */
  checkAnyPermission(apiKey: ApiKey, permissions: Permission[]): PermissionCheckResult {
    if (apiKey.hasAnyPermission(permissions)) {
      return { allowed: true };
    }

    return {
      allowed: false,
      missingPermissions: permissions,
      error: `Requires at least one of: ${permissions.join(', ')}`,
    };
  }

  /**
   * Check if an API key can access a specific graph
   */
  checkGraphAccess(apiKey: ApiKey, graphId: string): GraphAccessResult {
    if (apiKey.canAccessGraph(graphId)) {
      return { allowed: true };
    }

    return {
      allowed: false,
      error: `Access to graph '${graphId}' is not allowed`,
    };
  }

  /**
   * Full authorization check for a request
   */
  authorize(
    apiKey: ApiKey,
    options: {
      requiredPermissions?: Permission[];
      anyPermissions?: Permission[];
      graphId?: string;
    }
  ): { authorized: boolean; error?: string } {
    // Check required permissions
    if (options.requiredPermissions && options.requiredPermissions.length > 0) {
      const result = this.checkPermissions(apiKey, options.requiredPermissions);
      if (!result.allowed) {
        return { authorized: false, error: result.error };
      }
    }

    // Check any permissions
    if (options.anyPermissions && options.anyPermissions.length > 0) {
      const result = this.checkAnyPermission(apiKey, options.anyPermissions);
      if (!result.allowed) {
        return { authorized: false, error: result.error };
      }
    }

    // Check graph access
    if (options.graphId) {
      const result = this.checkGraphAccess(apiKey, options.graphId);
      if (!result.allowed) {
        return { authorized: false, error: result.error };
      }
    }

    return { authorized: true };
  }

  // API Key Management Methods (delegated to repository)

  /**
   * Create a new API key; `createdBy` is the id of the key that asked for it.
   */
  async createApiKey(request: CreateApiKeyRequest, createdBy?: string): Promise<CreateApiKeyResponse> {
    return this.apiKeyRepository.create(request, createdBy);
  }

  /**
   * Get an API key by ID
   */
  async getApiKey(id: string): Promise<ApiKey | null> {
    return this.apiKeyRepository.findById(id);
  }

  /**
   * List all API keys; with `activeOnly`, those that work now (an expired
   * key is not active, as the statistics count it).
   */
  async listApiKeys(options?: { activeOnly?: boolean }): Promise<ApiKey[]> {
    return this.apiKeyRepository.findAll({
      usable: options?.activeOnly ? true : undefined,
    });
  }

  /**
   * Update an API key
   */
  async updateApiKey(id: string, updates: UpdateApiKeyRequest): Promise<ApiKey | null> {
    return this.apiKeyRepository.updateById(id, updates);
  }

  /**
   * Revoke an API key
   */
  async revokeApiKey(id: string): Promise<boolean> {
    return this.apiKeyRepository.revoke(id);
  }

  /**
   * Delete an API key permanently
   */
  async deleteApiKey(id: string): Promise<boolean> {
    return this.apiKeyRepository.delete(id);
  }

  /**
   * Get API key statistics
   */
  async getApiKeyStats(): Promise<{
    total: number;
    active: number;
    inactive: number;
    expired: number;
  }> {
    return this.apiKeyRepository.getStats();
  }

  /**
   * Check if there are any admin keys
   */
  async hasAdminKey(): Promise<boolean> {
    return this.apiKeyRepository.hasAdminKey();
  }

  /**
   * Get the underlying repository (for advanced use cases)
   */
  getRepository(): ApiKeyRepository {
    return this.apiKeyRepository;
  }
}
