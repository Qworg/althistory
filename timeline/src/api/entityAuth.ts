/**
 * The access rule for the entity API groups.
 *
 * `/api/events`, `/api/arcs`, `/api/causal`, `/api/temporal` and
 * `/api/inference` read and write graph data. They used to be mounted with no
 * authentication at all: only `resolveGraphContext` ran, so anyone who could
 * reach the port could read a timeline, rewrite it and run inference. The
 * permission model in `models/ApiKey.ts` existed and the docs described it, but
 * none of it was applied to these five groups.
 *
 * This module is the one place that decides:
 *
 *  - whether those groups require a key (`API_AUTH_REQUIRED`, see
 *    `utils/config.ts` for the default and why local execution is the one
 *    exception);
 *  - what each route is allowed to do (a read needs `read:*`, a write needs
 *    `write:*`). There is no `read:temporal` or `read:inference` permission,
 *    so those groups ask for the permissions of the data they touch.
 *
 * The decision is memoised on purpose. Two things read it -- the routers decide
 * what to mount, and the OpenAPI table decides what to document -- and they must
 * not be able to disagree, not even if something mutates the environment
 * between them. One decision per process, made when the first of the two asks.
 *
 * This is not a second auth implementation: it only composes the existing
 * `authenticate`, `requireAuth`, `authorize` and `rateLimit` middleware, in the
 * same order the already-authenticated groups use.
 */

import type { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import {
  asRequestHandler,
  authenticate,
  authorize,
  authorizeGraphAccess,
  extractApiKeyFromRequest,
  rateLimit,
  requireAuth,
  requireGraphId,
} from '@/api/middleware';
import { isUntrustedBrowserRequest, refuseUntrustedOrigin } from '@/api/cors';
import type { Permission } from '@/models/ApiKey';
import { loadConfig } from '@/utils/config';

/** The one decision, memoised. `undefined` means "not asked yet". */
let entityAuthRequired: boolean | undefined;

/**
 * Whether the entity groups refuse callers without a key.
 *
 * Read once per process, because the mount and the document must agree.
 */
export function entityRoutesRequireApiKey(): boolean {
  if (entityAuthRequired === undefined) {
    entityAuthRequired = loadConfig().apiAuth.required;
  }
  return entityAuthRequired;
}

/**
 * The `auth` marker the OpenAPI document publishes for an entity operation.
 *
 * Derived from the same decision the routers mount, rather than written by
 * hand, so the two cannot drift apart. The drift test in
 * `entity-auth.test.ts` still checks the VALUE against what the mounted router
 * actually answers, so a bug in this function is visible rather than
 * self-consistent.
 */
export function entityOperationAuth(): 'required' | 'optional' {
  return entityRoutesRequireApiKey() ? 'required' : 'optional';
}

/**
 * Refuse a request that presented a key the server did not accept.
 *
 * Used where keys are optional: a request with NO key is anonymous and goes
 * on, but one that sends a key is held to it. Without this, a revoked key, a
 * made-up one and a read-only one all got the anonymous caller's full access
 * (#71) -- a key narrowed for an agent narrowed nothing.
 */
function refuseUnacceptedKey(req: Request, res: Response, next: NextFunction): void {
  if (extractApiKeyFromRequest(req) !== undefined && !(req as Request & { isAuthenticated?: boolean }).isAuthenticated) {
    res.status(401).json({
      error: {
        message: 'Invalid or expired API key',
        timestamp: new Date().toISOString(),
        path: req.path,
        requestId: req.requestId || 'unknown',
      },
    });
    return;
  }
  next();
}

/**
 * Refuse an anonymous request that may come from a page on an untrusted origin
 * (`isUntrustedBrowserRequest`), read or write. Where keys are optional the
 * entity routes serve keyless requests, and a page on another site must not
 * be able to make them through the developer's browser (#70).
 */
function refuseUntrustedAnonymous(req: Request, res: Response, next: NextFunction): void {
  if (!req.apiKey && isUntrustedBrowserRequest(req)) {
    refuseUntrustedOrigin(req, res);
    return;
  }
  next();
}

/**
 * Run `handler` only for a request that carries a verified key; an anonymous
 * one (allowed only where keys are optional) skips it.
 */
function forKeyedRequests(handler: RequestHandler): RequestHandler {
  return (req, res, next) => {
    if (!req.apiKey) {
      next();
      return;
    }
    handler(req, res, next);
  };
}

/**
 * Mount the authentication half of the guard on an entity router.
 *
 * `authenticate` reads the key (and is the only middleware that inspects it),
 * `requireAuth` refuses a keyless request with 401, and `rateLimit` charges the
 * key's per-key budget -- the same chain `keys.ts`, `batch.ts`, `export.ts` and
 * `stream.ts` mount.
 *
 * Mounted at router level, before `resolveGraphContext`, so a keyless caller is
 * refused without a graph lookup: otherwise a 404-vs-401 difference would tell
 * an anonymous caller whether a given graph exists.
 *
 * Where keys are optional (the local-execution default) a request with no key
 * is still served anonymously, as the OpenAPI document says. A request that
 * PRESENTS a key is another matter: it is authenticated, refused with 401 if
 * the key is unknown, revoked or expired, charged to the key's rate limit, and
 * held to the key's permissions and graphs by {@link entityPermission} and
 * {@link mountEntityGraphAccess}. A key never gets less checking for being
 * sent where it was not required. And a keyless request that a page on an
 * untrusted origin may have made through the developer's browser is refused
 * (403 `UNTRUSTED_ORIGIN`).
 */
export function mountEntityAccessGuard(router: Router): void {
  if (!entityRoutesRequireApiKey()) {
    router.use(
      asRequestHandler(authenticate),
      refuseUnacceptedKey,
      refuseUntrustedAnonymous,
      asRequestHandler(rateLimit())
    );
    return;
  }

  router.use(
    asRequestHandler(authenticate),
    asRequestHandler(requireAuth),
    asRequestHandler(rateLimit())
  );
}

/**
 * The permission a single entity route requires, as route middleware.
 *
 * When the group does not require a key, an anonymous request is let through
 * (the OpenAPI marker says `optional`), but a request with a key is held to
 * the key's permissions exactly as when keys are required.
 *
 * Pass every permission the route needs: `authorize` requires ALL of them. A
 * route that reads two kinds of entity (a timeline reads events *and* arcs)
 * therefore asks for both, rather than letting one read permission stand in for
 * the other.
 */
export function entityPermission(...permissions: Permission[]): RequestHandler[] {
  if (permissions.length === 0) {
    // `authorize()` with no permissions filters nothing, so it admits any
    // authenticated key. A route that reaches here has forgotten to say what
    // it needs; refuse the mount at startup, where a developer sees it,
    // rather than quietly letting a read-only key write.
    throw new Error(
      'entityPermission() needs at least one permission: a route with none would accept any valid key'
    );
  }

  const check = asRequestHandler(authorize(...permissions));
  return [entityRoutesRequireApiKey() ? check : forKeyedRequests(check)];
}

/**
 * The per-key graph restriction, for the entity groups.
 *
 * `ApiKey.allowedGraphs` is what stops a key issued for one timeline from
 * reading another. The already-authenticated groups mount
 * `authorizeGraphAccess` (export, batch); these five did not, so any key could
 * name any graph in `X-Graph-Id` -- a key scoped to graph A could read and
 * write graph B.
 *
 * Mounted *after* `resolveGraphContext`, because it reads the graph that
 * middleware resolved. Where keys are optional it applies to the requests
 * that carry one, matching the rest of the guard.
 */
export function mountEntityGraphAccess(router: Router): void {
  const check = asRequestHandler(authorizeGraphAccess((req) => requireGraphId(req)));
  router.use(entityRoutesRequireApiKey() ? check : forKeyedRequests(check));
}
