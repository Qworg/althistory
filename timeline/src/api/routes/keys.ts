/**
 * API key management routes
 */

import { Router, Response, NextFunction, RequestHandler } from 'express';
import { AuthenticatedRequest, authenticate, requireAuth, authorize, rateLimit, asyncHandler } from '../middleware';
import { ApiKey, CreateApiKeyRequest, UpdateApiKeyRequest, apiKeyRequestError, readKeyExpiry } from '@/models/ApiKey';
import { createLogger } from '@/utils/logger';
import { KeyRevokedError, LastAdminKeyError } from '@/repositories/ApiKeyRepository';
import { currentUsageWindow } from '@/services/RateLimitService';
import { sendError } from '@/api/errorResponse';

const logger = createLogger('KeyRoutes');

export const keyRoutes = Router();

// Pagination defaults
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

/**
 * A key as an answer shows it: never its hash (toJSON leaves it out), and
 * whether it is the server's own (`ADMIN_API_KEY`), which is not a stored fact.
 */
function shownKey(key: ApiKey): Record<string, unknown> {
  return { ...key.toJSON(), rateLimitExempt: key.rateLimitExempt };
}

/**
 * The ids in `allowedGraphs` that name no graph and that the key does not name
 * already: a mistyped one made a key that could open nothing (#178). A graph
 * deleted later stays named, and an edit that keeps it is not refused for it.
 */
async function unknownGraphs(
  req: AuthenticatedRequest,
  allowedGraphs: string[] | '*' | undefined,
  already: unknown = []
): Promise<string[]> {
  if (!Array.isArray(allowedGraphs)) return [];
  const kept: unknown[] = Array.isArray(already) ? already : [];
  const added = allowedGraphs.filter((id) => !kept.includes(id));
  const found = await Promise.all(added.map((id) => req.container.graphRepository.findById(id)));
  return added.filter((_id, index) => !found[index]);
}

const noSuchGraphs = (ids: string[]): string =>
  `allowedGraphs names ${ids.length === 1 ? 'a graph that does' : 'graphs that do'} not exist: ${ids.join(', ')}`;

/**
 * Whether the calling key may open every graph in `allowedGraphs`: a key
 * limited to certain graphs, even an admin one, manages only the keys that
 * reach no further than it does. It could otherwise lift its own limit, or
 * make a key without one.
 */
function withinCallersGraphs(req: AuthenticatedRequest, allowedGraphs: unknown): boolean {
  const caller = req.apiKey;
  if (!caller) return false;
  if (caller.allowedGraphs === '*') return true;
  return Array.isArray(allowedGraphs) && allowedGraphs.every((id) => caller.canAccessGraph(id));
}

/** 403: `allowedGraphs` in a request goes beyond the calling key's own. */
const refuseWiderGraphs = (req: AuthenticatedRequest, res: Response) =>
  sendError(
    req,
    res,
    403,
    'KEY_SCOPE_EXCEEDED',
    'Your API key is limited to certain graphs. Give this key allowedGraphs, naming only graphs your key may open.'
  );

/**
 * Hold a key limited to certain graphs to the keys within them, on every route
 * about one key: a key that reaches further is neither shown nor changed. A
 * key that does not exist is a 404.
 */
const authorizeKeyInScope: RequestHandler = asyncHandler(
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (req.apiKey?.allowedGraphs === '*') return next();
    const { id } = req.params;
    const target = await req.container.authService.getApiKey(id);
    if (!target) return sendError(req, res, 404, 'KEY_NOT_FOUND', `API key not found: ${id}`);
    if (!withinCallersGraphs(req, target.allowedGraphs)) {
      return sendError(
        req,
        res,
        403,
        'KEY_SCOPE_EXCEEDED',
        'That API key may open graphs yours may not, so yours cannot see or change it'
      );
    }
    next();
  }
);

/**
 * List all API keys with pagination
 * GET /api/keys
 * Query params:
 *   - activeOnly: boolean - only the keys that work: neither revoked nor expired
 *   - page: number - page number (1-based, default 1)
 *   - pageSize: number - items per page (default 20, max 100)
 * Requires: admin permission
 */
keyRoutes.get(
  '/',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('admin') as RequestHandler,
  rateLimit() as RequestHandler,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authService = req.container.authService;
      const activeOnly = req.query.activeOnly === 'true';

      // Parse pagination params
      const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
      const requestedPageSize = parseInt(req.query.pageSize as string, 10) || DEFAULT_PAGE_SIZE;
      const pageSize = Math.min(Math.max(1, requestedPageSize), MAX_PAGE_SIZE);

      // Get all keys (filtered by activeOnly)
      // Only the keys within the caller's own graphs, for a key limited to some.
      const allKeys = (await authService.listApiKeys({ activeOnly })).filter((key) =>
        withinCallersGraphs(req, key.allowedGraphs)
      );
      const total = allKeys.length;

      // Calculate pagination
      const totalPages = Math.ceil(total / pageSize);
      const startIndex = (page - 1) * pageSize;
      const endIndex = startIndex + pageSize;
      const paginatedKeys = allKeys.slice(startIndex, endIndex);

      // Return keys without the hash (toJSON removes it)
      res.json({
        keys: paginatedKeys.map(shownKey),
        pagination: {
          page,
          pageSize,
          total,
          totalPages,
          hasNextPage: page < totalPages,
          hasPreviousPage: page > 1,
        },
      });
    } catch (error) {
      logger.error('Error listing keys', error);
      sendError(req, res, 500, 'INTERNAL_ERROR', 'Failed to list API keys');
    }
  })
);

/**
 * Get current user's API key info (must come before /:id route)
 * GET /api/keys/me
 * Requires: authentication
 */
keyRoutes.get(
  '/me',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  rateLimit() as RequestHandler,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    if (!req.apiKey) {
      return sendError(req, res, 401, 'API_KEY_REQUIRED', 'Not authenticated');
    }

    // About this key only: which key made it is another key's id.
    const { createdBy: _another, ...own } = shownKey(req.apiKey);
    res.json(own);
  })
);

/**
 * Get the current usage of one API key.
 *
 * GET /api/keys/:id/usage
 *
 * The rate limits are the ones configured on the key; the usage is what the
 * rate limiter has counted against them in the window that is still running.
 * A key that has not been used yet has no window, and its usage reads as zero
 * with no reset time. `history` is the requests in each clock hour of the
 * last day, oldest first (Req 20.4).
 */
keyRoutes.get(
  '/:id/usage',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('admin') as RequestHandler,
  rateLimit() as RequestHandler,
  authorizeKeyInScope,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authService = req.container.authService;
      const { id } = req.params;
      const key = await authService.getApiKey(id);

      if (!key) {
        return sendError(req, res, 404, 'KEY_NOT_FOUND', `API key not found: ${id}`);
      }

      const state = req.container.rateLimitService.getState(id);
      const now = Date.now();

      // A key that has never been used has no window at all, and a window
      // that has already reset is not running either: both read as a count of
      // zero with no reset time.
      const window_ = (
        w: { count: number; resetAt: number | null } | undefined
      ): {
        count: number;
        resetAt: number | null;
      } => (w ? currentUsageWindow(w, now) : { count: 0, resetAt: null });

      // The app's own key (the configured ADMIN_API_KEY) is not counted, so its
      // windows are always empty; say so rather than let a zero look like idleness.
      res.json({
        keyId: key.id,
        rateLimit: key.rateLimit,
        rateLimitExempt: key.rateLimitExempt,
        currentUsage: {
          minute: window_(state?.minute),
          hour: window_(state?.hour),
          day: window_(state?.day),
        },
        history: req.container.rateLimitService.getHistory(id, now),
      });
    } catch (error) {
      logger.error('Error getting key usage', error);
      sendError(req, res, 500, 'INTERNAL_ERROR', 'Failed to get API key usage');
    }
  })
);

/**
 * Get API key statistics
 * GET /api/keys/stats
 * Requires: admin permission
 */
keyRoutes.get(
  '/stats',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('admin') as RequestHandler,
  rateLimit() as RequestHandler,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authService = req.container.authService;
      if (req.apiKey?.allowedGraphs === '*') {
        res.json(await authService.getApiKeyStats());
        return;
      }
      // The same counts, over the keys the caller may see.
      const keys = (await authService.listApiKeys()).filter((key) => withinCallersGraphs(req, key.allowedGraphs));
      res.json({
        total: keys.length,
        active: keys.filter((key) => key.isValid()).length,
        inactive: keys.filter((key) => !key.isActive).length,
        expired: keys.filter((key) => key.isExpired()).length,
      });
    } catch (error) {
      logger.error('Error getting stats', error);
      sendError(req, res, 500, 'INTERNAL_ERROR', 'Failed to get API key statistics');
    }
  })
);

/** A checked expiry in the one spelling that is stored; null for none, undefined when not given. */
function storedExpiry(value: string | null | undefined): string | null | undefined {
  if (value === undefined || value === null) return value;
  const expiry = readKeyExpiry(value);
  // Checked by apiKeyRequestError already; only the clock has moved since.
  if ('error' in expiry) throw new Error(expiry.error);
  return expiry.iso;
}

/**
 * Create a new API key
 * POST /api/keys
 * Requires: admin permission
 * Body: CreateApiKeyRequest
 * Returns: CreateApiKeyResponse (with full key, shown only once)
 */
keyRoutes.post(
  '/',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('admin') as RequestHandler,
  rateLimit() as RequestHandler,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authService = req.container.authService;
      // Every field's type and value, before anything is stored (#76).
      const invalid = apiKeyRequestError(req.body, 'create');
      if (invalid) {
        return sendError(req, res, 400, 'VALIDATION_ERROR', invalid);
      }
      const body = req.body as CreateApiKeyRequest;
      // Only the fields a key is made of: nothing else in the body is passed on.
      const request: CreateApiKeyRequest = {
        name: body.name,
        permissions: body.permissions,
        rateLimit: body.rateLimit,
        allowedGraphs: body.allowedGraphs,
        expiresAt: storedExpiry(body.expiresAt) ?? undefined,
      };

      // Before looking the graphs up: which others exist is not this key's to learn.
      if (!withinCallersGraphs(req, request.allowedGraphs)) return refuseWiderGraphs(req, res);

      const missing = await unknownGraphs(req, request.allowedGraphs);
      if (missing.length > 0) return sendError(req, res, 400, 'VALIDATION_ERROR', noSuchGraphs(missing));

      const response = await authService.createApiKey(request, req.apiKey?.id);

      logger.info('Created new API key', { keyPrefix: response.keyPrefix, name: response.name });

      // Return 201 Created with full key (shown only once)
      res.status(201).json(response);
    } catch (error) {
      logger.error('Error creating key', error);
      sendError(req, res, 500, 'INTERNAL_ERROR', 'Failed to create API key');
    }
  })
);

/**
 * Get a specific API key
 * GET /api/keys/:id
 * Requires: admin permission
 */
keyRoutes.get(
  '/:id',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('admin') as RequestHandler,
  rateLimit() as RequestHandler,
  authorizeKeyInScope,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authService = req.container.authService;
      const { id } = req.params;
      const key = await authService.getApiKey(id);

      if (!key) {
        return sendError(req, res, 404, 'KEY_NOT_FOUND', `API key not found: ${id}`);
      }

      // Return key without the hash
      res.json(shownKey(key));
    } catch (error) {
      logger.error('Error getting key', error);
      sendError(req, res, 500, 'INTERNAL_ERROR', 'Failed to get API key');
    }
  })
);

/**
 * Update an API key
 * PUT /api/keys/:id
 * Requires: admin permission
 * Body: UpdateApiKeyRequest
 */
keyRoutes.put(
  '/:id',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('admin') as RequestHandler,
  rateLimit() as RequestHandler,
  authorizeKeyInScope,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authService = req.container.authService;
      const { id } = req.params;
      // Every field that is given must be well formed (#76): a malformed one
      // used to be stored, or to fail the update with a 500.
      const invalid = apiKeyRequestError(req.body, 'update');
      if (invalid) {
        return sendError(req, res, 400, 'VALIDATION_ERROR', invalid);
      }
      const body = req.body as UpdateApiKeyRequest;
      const updates: UpdateApiKeyRequest = {};
      if (body.name !== undefined) updates.name = body.name;
      if (body.permissions !== undefined) updates.permissions = body.permissions;
      if (body.rateLimit !== undefined) updates.rateLimit = body.rateLimit;
      if (body.allowedGraphs !== undefined) updates.allowedGraphs = body.allowedGraphs;
      if (body.expiresAt !== undefined) updates.expiresAt = storedExpiry(body.expiresAt);
      if (body.isActive !== undefined) updates.isActive = body.isActive;

      // Deactivating is revoking, by another route: the same rules.
      if (updates.isActive === false && req.apiKey?.id === id) {
        return sendError(req, res, 400, 'VALIDATION_ERROR', 'Cannot revoke your own API key');
      }
      if (updates.allowedGraphs !== undefined && !withinCallersGraphs(req, updates.allowedGraphs)) {
        return refuseWiderGraphs(req, res);
      }
      if (Array.isArray(updates.allowedGraphs)) {
        const before = await authService.getApiKey(id);
        const missing = before ? await unknownGraphs(req, updates.allowedGraphs, before.allowedGraphs) : [];
        if (missing.length > 0) return sendError(req, res, 400, 'VALIDATION_ERROR', noSuchGraphs(missing));
      }

      const key = await authService.updateApiKey(id, updates);

      if (!key) {
        return sendError(req, res, 404, 'KEY_NOT_FOUND', `API key not found: ${id}`);
      }

      if (updates.isActive === false) stopJobsOf(req, id);
      logger.info('Updated API key', { keyPrefix: key.keyPrefix, name: key.name });

      // Return updated key without the hash
      res.json(shownKey(key));
    } catch (error) {
      if (error instanceof LastAdminKeyError) return lastAdminRefusal(req, res, error);
      if (error instanceof KeyRevokedError) return sendError(req, res, 409, error.code, error.message);
      logger.error('Error updating key', error);
      sendError(req, res, 500, 'INTERNAL_ERROR', 'Failed to update API key');
    }
  })
);

/** 409: the change would leave no working admin key (see LastAdminKeyError), in the one error envelope (#116). */
function lastAdminRefusal(req: AuthenticatedRequest, res: Response, error: LastAdminKeyError) {
  return sendError(req, res, 409, error.code, error.message);
}

/**
 * A key that is gone must not keep writing through a generation job it started:
 * permissions are checked when a job starts, and the job outlives the request.
 */
function stopJobsOf(req: AuthenticatedRequest, keyId: string): void {
  try {
    const stopped = req.container.generationJobService.cancelOwnedBy(keyId);
    if (stopped > 0) logger.info('Stopped generation jobs of a revoked key', { keyId, stopped });
  } catch (error) {
    logger.warn('Could not stop the generation jobs of a revoked key', { keyId, error });
  }
}

/**
 * Revoke an API key (soft delete)
 * POST /api/keys/:id/revoke
 * Requires: admin permission
 */
keyRoutes.post(
  '/:id/revoke',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('admin') as RequestHandler,
  rateLimit() as RequestHandler,
  authorizeKeyInScope,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authService = req.container.authService;
      const { id } = req.params;

      // Prevent revoking own key
      if (req.apiKey && req.apiKey.id === id) {
        return sendError(req, res, 400, 'VALIDATION_ERROR', 'Cannot revoke your own API key');
      }

      const success = await authService.revokeApiKey(id);

      if (!success) {
        return sendError(req, res, 404, 'KEY_NOT_FOUND', `API key not found: ${id}`);
      }

      stopJobsOf(req, id);
      logger.info('Revoked API key', { keyId: id });

      res.json({ success: true, message: 'API key revoked' });
    } catch (error) {
      if (error instanceof LastAdminKeyError) return lastAdminRefusal(req, res, error);
      logger.error('Error revoking key', error);
      sendError(req, res, 500, 'INTERNAL_ERROR', 'Failed to revoke API key');
    }
  })
);

/**
 * Delete an API key permanently
 * DELETE /api/keys/:id
 * Requires: admin permission
 */
keyRoutes.delete(
  '/:id',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('admin') as RequestHandler,
  rateLimit() as RequestHandler,
  authorizeKeyInScope,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authService = req.container.authService;
      const { id } = req.params;

      // Prevent deleting own key
      if (req.apiKey && req.apiKey.id === id) {
        return sendError(req, res, 400, 'VALIDATION_ERROR', 'Cannot delete your own API key');
      }

      const success = await authService.deleteApiKey(id);

      if (!success) {
        return sendError(req, res, 404, 'KEY_NOT_FOUND', `API key not found: ${id}`);
      }

      stopJobsOf(req, id);
      logger.info('Deleted API key', { keyId: id });

      res.json({ success: true, message: 'API key deleted' });
    } catch (error) {
      if (error instanceof LastAdminKeyError) return lastAdminRefusal(req, res, error);
      logger.error('Error deleting key', error);
      sendError(req, res, 500, 'INTERNAL_ERROR', 'Failed to delete API key');
    }
  })
);
