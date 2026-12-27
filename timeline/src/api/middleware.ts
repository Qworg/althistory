import { Request, Response, NextFunction, RequestHandler } from 'express';
import {
  DatabaseConnectionError,
  ErrorHandler,
  GraphContextError,
  NotFoundError,
  GraphBeingCopiedError,
  BranchInProgressError,
  CollectionInProgressError,
  GraphBusyError,
} from '@/utils/errors';
import { assertSafeGraphId } from '@/utils/GraphContextStore';
import { getContainer } from '@/container';
import type { RequestContainer } from '@/container';
import { ApiKey, Permission, RateLimitConfig } from '@/models/ApiKey';
import { RequestBudget, isCancellation, runWithBudget } from '@/utils/requestBudget';
import { UNSAFE_METHODS, isUntrustedBrowserRequest, refuseUntrustedOrigin } from '@/api/cors';
import { errorBody, generateRequestId, requestPath, sendError } from '@/api/errorResponse';
import { stampDatedRead } from '@/api/datedReads';
import { calendarChangesBegun } from '@/utils/graphWriteLock';
import { createLogger } from '@/utils/logger';

/** What the server says about requests, held to `LOG_LEVEL`. */
const logger = createLogger('http');

/**
 * The container-injection and request-timing middleware run before every route,
 * so these fields are present on every Request that reaches a handler.
 *
 * Declaring them by augmenting the Express namespace (rather than only as a
 * narrower RequestWithContainer) matters for assignability: Express types a
 * handler's `req` parameter as the base `Request`, and a handler that declares
 * a NARROWER request type is not assignable to it (parameters are checked
 * contravariantly). That mismatch made every `router.get/post(...)` call fail
 * with TS2769 "No overload matches this call" across the route files, because
 * `RequestContainer` is a deep type and TypeScript gave up on the structural
 * comparison. With the augmentation below, handlers can simply use `Request`.
 *
 * `container` is typed as `RequestContainer` rather than `Container`: see the
 * type's declaration for why handlers must not be able to reach an unscoped
 * repository.
 */
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      container: RequestContainer;
      requestId: string;
      startTime: number;
      /**
       * The graph this request is scoped to. Non-optional so a correctly wired
       * handler does not have to null-check it, but the TYPE cannot prove the
       * middleware ran: `resolveGraphContext` is mounted per router (and, for a
       * few groups, per route), so a route that omits it compiles while
       * `req.graphId` is `undefined` at runtime. Handlers that read graph data
       * must therefore go through `requireGraphId`, which throws loudly on a
       * missed mount instead of silently reading an unscoped or global value.
       */
      graphId: string;
      /**
       * The API key `authenticate` resolved for this request. Optional because
       * a route (or a probe) can run without authentication having succeeded.
       */
      apiKey?: ApiKey;
    }
  }
}

/**
 * Extended Request interface with container access.
 *
 * @deprecated Prefer plain `Request` in handlers; the fields are now declared
 * on the base Express Request via the augmentation above. Kept as an alias for
 * existing callers and for documentation.
 */
export type RequestWithContainer = Request;

/**
 * Extended Request interface with authentication
 */
export interface AuthenticatedRequest extends RequestWithContainer {
  apiKey?: ApiKey;
  isAuthenticated: boolean;
  /**
   * Set once `authenticate` has checked the request, whatever it found, so a
   * second mount (the global one, then a router's) does not check it again --
   * in particular does not run bcrypt twice on a key that failed.
   */
  authChecked?: boolean;
}

/**
 * Adapt a middleware declared against `AuthenticatedRequest` to Express's
 * `RequestHandler`.
 *
 * `authenticate`, `rateLimit` and `authorizeGraphAccess` describe their request
 * parameter with the narrower `AuthenticatedRequest`, and `strictFunctionTypes`
 * rejects a handler whose parameter is a subtype of the one Express declares.
 * The extra fields only exist because `authenticate` runs earlier in the chain
 * and sets them, so the narrowing is safe at runtime. Ideally the middleware
 * itself would declare plain `Request` (see the `declare global namespace
 * Express` augmentation above); until then the cast lives here, in one place.
 *
 * Lives next to the middleware rather than in `src/index.ts` so that route
 * modules can adapt a middleware without importing the application entrypoint
 * (which would create an import cycle through `api/routes`). Re-exported from
 * `src/index.ts` for existing callers.
 */
export function asRequestHandler(
  middleware: (req: AuthenticatedRequest, res: Response, next: NextFunction) => void
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => middleware(req as AuthenticatedRequest, res, next);
}

/**
 * Container injection middleware
 */
export function injectContainer(req: RequestWithContainer, res: Response, next: NextFunction): void {
  try {
    req.container = getContainer();
    req.requestId = generateRequestId();
    req.startTime = Date.now();
    next();
  } catch (error) {
    next(new DatabaseConnectionError('Service container not available'));
  }
}

/**
 * The slice of `GraphRepository` that graph-context resolution needs.
 *
 * Declared structurally rather than as the concrete class so the resolver can
 * be exercised in isolation with a small fake, and so a future backing store
 * only has to satisfy these two lookups.
 *
 * `status` is optional and load-bearing. `GraphRepository.findById` returns
 * soft-deleted graphs (only its `getActiveGraph` filters non-active ones), so a
 * `X-Graph-Id` header naming a deleted graph used to scope the request to a
 * graph the caller had deleted. It now resolves as 404 instead. That is a
 * behaviour change made alongside the checked accessor above and it is covered
 * by the "soft-deleted" cases in `graph-context.test.ts`; the equivalent check
 * on the active-graph branch keeps a lookup that does not filter from
 * reintroducing the same scope.
 */
export interface GraphLookup {
  findById(id: string): Promise<{ id: string; status?: string; calendar?: unknown } | null>;
  getActiveGraph(): Promise<{ id: string; status?: string; calendar?: unknown } | null>;
}

/** Resolves the graph lookup for a request. Injectable for tests and wiring. */
export type GraphLookupResolver = (req: Request) => GraphLookup;

/** Request header that explicitly scopes a request to one graph. */
export const GRAPH_ID_HEADER = 'X-Graph-Id';

/**
 * Resolve exactly one graph for every request and attach it as `req.graphId`.
 *
 * Resolution order:
 *   1. A valid `X-Graph-Id` header, verified to name an existing graph.
 *   2. Otherwise the repository's active graph.
 *   3. Otherwise fail with 404 — never fall back to unscoped/global data.
 *
 * A header that is present but malformed is a 400, and a header that names a
 * missing graph is a 404; neither case consults the active graph, because
 * silently re-scoping a request to a graph the caller did not name is the same
 * class of bug as the unscoped fallback. Errors are thrown and rendered by the
 * shared `errorHandler`, so all responses keep the established
 * `{ error: { message, ... } }` shape.
 */
export function resolveGraphContext(
  resolveGraphLookup?: GraphLookupResolver,
  /**
   * Before the request goes on, bring the graph's live data back if its last
   * rebuild failed (503 while it still fails). Defaults to the container's
   * `liveStoreSyncService.ensureLive` with the default lookup, and to nothing
   * with an injected one.
   */
  ensureLive?: (graphId: string) => Promise<void>
): RequestHandler {
  const lookupOf: GraphLookupResolver = resolveGraphLookup ?? (() => getContainer().graphRepository);
  const ensure =
    ensureLive ??
    (resolveGraphLookup ? undefined : (graphId: string) => getContainer().liveStoreSyncService.ensureLive(graphId));
  return (req: Request, res: Response, next: NextFunction): void => {
    void (async () => {
      try {
        const lookup = lookupOf(req);
        const headerValue = req.get(GRAPH_ID_HEADER);

        const begun = calendarChangesBegun();
        let scope: { id: string; calendar?: unknown };
        if (headerValue !== undefined) {
          // Present-but-invalid is a client error. Validate before any lookup so
          // a malformed scope can never reach the active-graph fallback.
          assertSafeGraphId(headerValue);

          const graph = await lookup.findById(headerValue);
          if (!graph || graph.status === 'deleted') {
            // The resolved value has already passed `assertSafeGraphId`, which
            // confines it to `[A-Za-z0-9._-]`, so echoing it here cannot inject
            // into the JSON response. It is echoed deliberately, for
            // diagnostics; that a caller can distinguish "malformed" (400) from
            // "well-formed but absent or deleted" (404) is acceptable because
            // the route is authenticated and graph access is authorised below.
            throw new NotFoundError(`Graph '${headerValue}' not found`, 'graph', headerValue);
          }
          if (graph.status === 'copying') {
            // Incomplete until its copy ends; a failed or cancelled copy is removed (#47).
            throw new GraphBeingCopiedError(graph.id);
          }
          scope = graph;
        } else {
          const activeGraph = await lookup.getActiveGraph();
          if (!activeGraph || activeGraph.status === 'deleted') {
            throw new NotFoundError(
              'No graph context available: send an X-Graph-Id header or activate a graph',
              'graph'
            );
          }
          if (activeGraph.status === 'copying') {
            // Never made active while it fills; kept out all the same (#47).
            throw new GraphBeingCopiedError(activeGraph.id);
          }
          scope = activeGraph;
        }
        const graphId = scope.id;

        // Half-cleared live data is never served as the graph (#87). Not for
        // a key that may not use the graph: the access check after this
        // middleware refuses it, and it must not start a rebuild, or learn
        // of one, first. (Authentication runs before this middleware.)
        const key = (req as Partial<AuthenticatedRequest>).apiKey;
        if (ensure && (!key || key.canAccessGraph(graphId))) await ensure(graphId);
        await stampDatedRead(req, res, scope, begun, () => lookup.findById(graphId));
        req.graphId = graphId;
        next();
      } catch (error) {
        next(error);
      }
    })();
  };
}

/**
 * Return the graph id resolved for this request, or throw a
 * `GraphContextError` if none was set.
 *
 * `req.graphId` is declared non-optional so a correctly wired handler does not
 * have to null-check it, but that declaration cannot prove `resolveGraphContext`
 * actually ran: it is mounted per router, so a route someone forgets to cover
 * would otherwise read `undefined` and silently fall through to unscoped or
 * global data. Graph-reading handlers must use this accessor so a missing mount
 * fails visibly as a 500 instead.
 */
export function requireGraphId(req: Request): string {
  // `req.graphId` is typed `string`, but the augmentation is a compile-time
  // promise, not a runtime guarantee, so re-check the value the middleware
  // actually wrote.
  const graphId: unknown = req.graphId;
  if (typeof graphId !== 'string' || graphId.length === 0) {
    throw new GraphContextError(`${req.method} ${req.originalUrl || req.path}`);
  }
  return graphId;
}

/**
 * Enhanced error handling middleware with structured logging
 */
export function errorHandler(
  error: Error,
  req: RequestWithContainer,
  res: Response,
  // Express identifies an error handler by its arity, so `next` must stay in the
  // signature even though this handler responds directly instead of delegating.
  _next: NextFunction
): void {
  // An error before the request was given its id (the body parser runs first)
  // gets one here, so the answer and the log line below can still be tied
  // together (#86: those answered `requestId: "unknown"`).
  const requestId = req.requestId || generateRequestId();
  const duration = req.startTime ? Date.now() - req.startTime : 0;

  // The work of a request that timed out stopped, as it was meant to: the 408
  // is the answer and was already logged by the timeout. Not an error.
  // Wrapped by a layer that rethrows (a repository's own error type) it is
  // still the cancellation. So is the error of writing to a response that has
  // gone. Any other error is logged, even on a request that got its 408.
  if (res.headersSent && (isCancellation(error) || (error as { code?: unknown }).code === 'ERR_HTTP_HEADERS_SENT')) {
    return;
  }

  // Structured error logging
  const errorLog = {
    requestId,
    timestamp: new Date().toISOString(),
    error: {
      name: error.name,
      message: error.message,
      stack: error.stack,
    },
    request: {
      method: req.method,
      url: req.url,
      path: req.path,
      userAgent: req.get('User-Agent'),
      ip: req.ip,
      duration,
    },
    level: 'error',
  };

  console.error('Request error:', JSON.stringify(errorLog, null, 2));

  // A response already went out (the request timed out, or a handler failed
  // after it had answered); sending another throws "Cannot set headers after
  // they are sent". The error is logged above; there is nothing left to tell
  // this client.
  if (res.headersSent) {
    return;
  }

  const errorResponse = ErrorHandler.formatErrorResponse(error);

  // body-parser (behind express.json / express.urlencoded) reports a malformed
  // body or an oversized payload as an error carrying a `type` discriminator.
  // Without this mapping those fall through to the generic branch and surface
  // as 500, telling the client the server broke when in fact its request was
  // malformed. Map them to the status codes they actually warrant, and say
  // what was wrong (#86: they answered "Internal server error").
  const bodyError = bodyParserError(error);
  const statusCode = bodyError?.status ?? errorResponse.statusCode;
  if (
    error instanceof GraphBusyError ||
    error instanceof BranchInProgressError ||
    error instanceof CollectionInProgressError
  )
    res.set('Retry-After', String(error.retryAfterSeconds));

  res
    .status(statusCode)
    .json(
      errorBody(
        { path: requestPath(req), requestId },
        bodyError?.code ?? errorResponse.code,
        bodyError?.message ?? errorResponse.message,
        { details: errorResponse.details }
      )
    );
}

/** Whether text parses as JSON at all (a `null` body does; `{bad` does not). */
function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * What body-parser's own errors mean to the client: a status, a code and a
 * message that says what to fix. `undefined` for any other error.
 */
function bodyParserError(error: unknown): { status: number; code: string; message: string } | undefined {
  if (typeof error !== 'object' || error === null || !('type' in error) || typeof error.type !== 'string')
    return undefined;
  const limit = 'limit' in error && typeof error.limit === 'number' ? error.limit : undefined;
  switch (error.type) {
    case 'entity.parse.failed': {
      // Strict JSON: only an object or an array is a body (`null`, `3` and `"x"` are not).
      // body-parser keeps the raw text: if that parses, it was JSON of the wrong kind.
      const detail = 'message' in error && typeof error.message === 'string' ? error.message : '';
      const notAnObject = 'body' in error && typeof error.body === 'string' && isJson(error.body);
      return {
        status: 400,
        code: 'INVALID_JSON',
        message: notAnObject
          ? 'The request body must be a JSON object or array'
          : `The request body is not valid JSON${detail ? ` (${detail})` : ''}`,
      };
    }
    case 'entity.too.large':
      return {
        status: 413,
        code: 'PAYLOAD_TOO_LARGE',
        message: `The request body is larger than the server accepts${limit !== undefined ? ` (${limit} bytes)` : ''}`,
      };
    case 'charset.unsupported':
    case 'encoding.unsupported':
      return {
        status: 415,
        code: 'UNSUPPORTED_ENCODING',
        message: "The request body's character set or encoding is not supported; send UTF-8",
      };
    default:
      return undefined;
  }
}

/**
 * 404 handler for unknown routes
 */
export function notFoundHandler(req: Request, res: Response): void {
  sendError(req, res, 404, 'ROUTE_NOT_FOUND', `Route ${req.method} ${req.path} not found`);
}

/**
 * Enhanced request logging middleware with structured logging
 */
export function requestLogger(req: RequestWithContainer, res: Response, next: NextFunction): void {
  const requestId = req.requestId || generateRequestId();
  const startTime = Date.now();
  // Read now: once a router has taken the request, `req.path` is what is left under its mount.
  const path = req.path;

  logger.info('Request start', {
    requestId,
    type: 'request_start',
    request: {
      method: req.method,
      url: req.url,
      path,
      userAgent: req.get('User-Agent'),
      ip: req.ip,
      contentType: req.get('Content-Type'),
      contentLength: req.get('Content-Length'),
    },
  });

  res.on('finish', () => {
    // A refused or failed request is a warning, so `LOG_LEVEL=warn` still shows it.
    const level = res.statusCode >= 400 ? 'warn' : 'info';
    logger[level]('Request complete', {
      requestId,
      type: 'request_complete',
      request: {
        method: req.method,
        path,
      },
      response: {
        statusCode: res.statusCode,
        contentLength: res.get('Content-Length'),
        duration: Date.now() - startTime,
      },
    });
  });

  next();
}

/**
 * Request timeout middleware with enhanced logging.
 *
 * `overrides` maps a path prefix to its own budget, `*` in it standing for any
 * one segment. The default budget is sized for queries (2 s); a Wikipedia crawl
 * takes tens of seconds, and under the default it was answered 408 while the
 * crawl went on in the background.
 */
export function requestTimeout(timeoutMs: number = 30000, overrides: Record<string, number> = {}) {
  const prefixes = Object.entries(overrides).map(([prefix, ms]) => [prefix.split('/'), ms] as const);
  return (req: RequestWithContainer, res: Response, next: NextFunction): void => {
    const requestId = req.requestId || 'unknown';
    const path = req.originalUrl.split('?')[0];
    const segments = path.split('/');
    const budgetMs =
      prefixes.find(([prefix]) =>
        prefix.every((part, i) => part === segments[i] || (part === '*' && !!segments[i]))
      )?.[1] ?? timeoutMs;

    // The budget's signal fires just before the 408 goes out, so the work
    // behind the request stops (a write is refused or rolled back) and a 408
    // means nothing was saved. `res.locals.signal` is the same signal for a
    // route that wants it; the stores read it from the request's async context.
    const budget: RequestBudget = new RequestBudget(
      budgetMs,
      () => {
        if (res.headersSent) return;
        logger.warn('Request timeout', {
          requestId,
          type: 'request_timeout',
          request: {
            method: req.method,
            path: req.path,
            timeout: budget.limitMs,
          },
        });

        sendError(req, res, 408, 'REQUEST_TIMEOUT', 'Request timeout', { timeout: budget.limitMs });
        // Whatever still runs for this request (a rate limiter that was waiting,
        // a route that does not check the signal) must not write to the response
        // that has gone.
        muteResponse(res);
      },
      () => res.headersSent,
      (budgets) => {
        logger.warn(
          `Request still running after ${budgets} budgets of ${budget.limitMs} ms: it had begun to commit, so it is not answered 408`,
          { requestId, method: req.method, path: req.path }
        );
      }
    );
    res.locals.signal = budget.signal;

    res.on('finish', () => budget.dispose());
    res.on('close', () => (res.writableFinished ? budget.dispose() : budget.abandon()));

    // The client left while its body was read: `close` has fired already, and
    // nothing would say so later. There is nobody to answer, so nothing is done.
    if (res.destroyed || req.socket?.destroyed) {
      budget.abandon();
      return;
    }

    budget.start();
    runWithBudget(budget, next);
  };
}

/**
 * Make every later write to `res` a no-op. Used once a reply has gone out (the
 * 408): the rest of the chain is still running and would otherwise throw
 * "Cannot set headers after they are sent" from the rate limiter, a route's
 * `res.json`, or anything else that answers. One shared place instead of a
 * `headersSent` check in every route.
 */
export function muteResponse(res: Response): void {
  const inert = (): Response => res;
  for (const method of [
    'status',
    'set',
    'header',
    'setHeader',
    'append',
    'type',
    'json',
    'jsonp',
    'send',
    'sendStatus',
    'sendFile',
    'redirect',
    'cookie',
    'end',
    'write',
  ]) {
    (res as unknown as Record<string, unknown>)[method] = inert;
  }
}

/**
 * Enhanced validation middleware for JSON requests
 */
export function validateJsonRequest(req: RequestWithContainer, res: Response, next: NextFunction): void {
  const requestId = req.requestId || 'unknown';

  if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
    // Only a request that carries a body has a content type to check. A
    // bodiless POST (`/graphs/:id/activate`, `/graphs/:id/rollback/:v`) is sent
    // with no Content-Type by HTTP clients -- axios drops it when there is no
    // data -- and refusing it made graph switching and rollback fail in the UI.
    const contentLength = Number(req.headers['content-length'] ?? 0);
    const hasBody = req.headers['transfer-encoding'] !== undefined || contentLength > 0;
    if (hasBody && !req.is('application/json')) {
      logger.warn('Validation error', {
        requestId,
        type: 'validation_error',
        error: 'Invalid content type',
        request: {
          method: req.method,
          path: req.path,
          contentType: req.get('Content-Type'),
        },
      });

      sendError(req, res, 400, 'UNSUPPORTED_CONTENT_TYPE', 'Content-Type must be application/json');
      return;
    }
  }
  next();
}

/**
 * `Authorization` schemes that carry something other than an API key (a
 * password, a Kerberos or NTLM token) -- typically added by an authenticating
 * proxy in front of the app, or by the browser itself. A request with one of
 * these, and no `X-API-Key`, presents no key.
 */
const NON_KEY_AUTHORIZATION_SCHEMES = new Set(['basic', 'digest', 'negotiate', 'ntlm']);

/** `Authorization` schemes whose credentials are an API key. */
const KEY_AUTHORIZATION_SCHEMES = new Set(['bearer', 'apikey', 'token']);

/**
 * Extract an API key from either the X-API-Key header or an Authorization header.
 *
 * The scheme is matched case-insensitively and separated by any whitespace
 * (RFC 9110): `bearer`, `BEARER`, `ApiKey`, `Token` and a tab all work. A known
 * non-key scheme (Basic, Digest, Negotiate, NTLM) is no key, and so is a known
 * scheme with no credentials after it (`Bearer` alone). Anything else that is
 * not empty -- a bare token, or an unknown scheme -- is returned as presented,
 * so it is checked and refused if it is not a key, rather than read as "no key"
 * (#71: a spelling the parser did not know used to make a request anonymous).
 */
export function extractApiKeyFromRequest(req: Request): string | undefined {
  const apiKeyHeader = req.get('X-API-Key');
  if (apiKeyHeader && apiKeyHeader.trim().length > 0) {
    return apiKeyHeader.trim();
  }

  const authorization = req.get('Authorization')?.trim();
  if (!authorization) return undefined;

  const match = /^(\S+)\s+([\s\S]*)$/.exec(authorization);
  if (!match) {
    // One word: a scheme with nothing after it carries no key; anything else
    // is a bare token.
    const word = authorization.toLowerCase();
    if (NON_KEY_AUTHORIZATION_SCHEMES.has(word) || KEY_AUTHORIZATION_SCHEMES.has(word)) return undefined;
    return authorization;
  }

  const scheme = match[1].toLowerCase();
  const credentials = match[2].trim();
  if (NON_KEY_AUTHORIZATION_SCHEMES.has(scheme)) return undefined;
  if (KEY_AUTHORIZATION_SCHEMES.has(scheme)) return credentials.length > 0 ? credentials : undefined;
  // An unknown scheme: presented, and refused as a key it cannot be.
  return authorization;
}

/**
 * Authentication middleware - validates API key from X-API-Key or Authorization header
 */
export function authenticate(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  // The application mounts this globally (`index.ts`) and a router-level guard
  // may mount it again (`api/entityAuth.ts`). Verifying twice would hash the
  // presented key twice for no benefit, so a request that has already been
  // checked is left alone -- one that failed as much as one that passed: at
  // this point in the chain, the only reason `authenticate` runs again is a
  // nested mount, and re-checking cannot produce a different answer.
  if (req.authChecked || (req.isAuthenticated && req.apiKey)) {
    next();
    return;
  }

  // Initialize authentication state
  req.isAuthenticated = false;
  req.apiKey = undefined;

  // Get auth service from container
  let authService;
  try {
    authService = req.container?.authService;
  } catch {
    // Container not initialized yet
  }

  // If auth service not available, skip authentication
  if (!authService) {
    logger.warn(`[Auth] Auth service not available, skipping authentication for ${req.path}`);
    next();
    return;
  }

  let apiKey = extractApiKeyFromRequest(req);

  // In local development mode with auth bypass enabled, fall back to admin API key if configured.
  // Never for a request that may come from a page on an untrusted origin: the
  // bypass would let any page the developer has open act as admin on this
  // server (#70) -- CORS hides the answer from it, but does not stop a
  // bodiless POST being sent.
  const isTest = process.env.NODE_ENV === 'test';
  if (!apiKey && !isTest && process.env.LOCAL_DEV_AUTH_BYPASS === 'true' && !isUntrustedBrowserRequest(req)) {
    const adminKey = process.env.ADMIN_API_KEY;
    if (adminKey && adminKey.trim().length > 0) {
      apiKey = adminKey.trim();
    }
  }

  req.authChecked = true;

  if (!apiKey) {
    // No API key provided - continue without authentication
    // Protected routes should use requireAuth middleware
    next();
    return;
  }

  // Validate the API key. Failed attempts are counted per client address, and
  // a client that fails too often is answered 429 before its key is checked.
  authService
    .authenticate(apiKey, { client: clientAddressOf(req) })
    .then((result) => {
      if (result.authenticated && result.apiKey) {
        req.isAuthenticated = true;
        req.apiKey = result.apiKey;

        // Log successful authentication
        logger.info(`[Auth] Key ${result.apiKey.keyPrefix}... authenticated for ${req.method} ${req.path}`);
      } else if (result.retryAfterSeconds !== undefined) {
        logger.warn(
          `[Auth] Too many failed API key attempts from ${clientAddressOf(req)} for ${req.method} ${req.path}`
        );
        res.setHeader('Retry-After', String(result.retryAfterSeconds));
        sendError(req, res, 429, 'TOO_MANY_KEY_ATTEMPTS', 'Too many failed API key attempts', {
          retryAfter: result.retryAfterSeconds,
        });
        return;
      } else {
        logger.warn(`[Auth] Invalid API key attempted for ${req.method} ${req.path}: ${result.error}`);
      }
      next();
    })
    .catch((error) => {
      console.error(`[Auth] Authentication error for ${req.method} ${req.path}:`, error);
      sendError(req, res, 500, 'INTERNAL_ERROR', 'Authentication service error');
    });
}

/** The address failed key attempts are counted against (`req.ip` follows `trust proxy`). */
function clientAddressOf(req: Request): string {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

/**
 * Refuse a request that changes state, without a key the server accepted, when
 * it may come from a page on an untrusted origin
 * ({@link isUntrustedBrowserRequest}). Mounted for the whole application, after
 * `authenticate`: a request with a verified key is the key's to answer for.
 * Whatever else it carries in `Authorization` -- a proxy's credentials, a
 * header the browser attached, a key that failed -- does not exempt it. Reads
 * are left alone here (a page cannot read the answer without CORS); the entity
 * routes, where keys may be optional, refuse those too.
 */
export function refuseUntrustedKeylessWrites(req: Request, res: Response, next: NextFunction): void {
  if (UNSAFE_METHODS.has(req.method.toUpperCase()) && !req.apiKey && isUntrustedBrowserRequest(req)) {
    refuseUntrustedOrigin(req, res);
    return;
  }
  next();
}

/**
 * The 401 for a request no key has authenticated. One that sent no key is told
 * a key is needed (`noKeyMessage`, which differs between `requireAuth` and
 * `authorize` so a test can tell the guards apart); one that sent a key the
 * server refused -- revoked, expired, made up -- is told so, not that a key
 * is required (#116).
 */
function refuseUnauthenticated(req: Request, res: Response, noKeyMessage: string): void {
  if (extractApiKeyFromRequest(req) !== undefined) {
    sendError(req, res, 401, 'KEY_INVALID', 'Invalid or expired API key');
  } else {
    sendError(req, res, 401, 'API_KEY_REQUIRED', noKeyMessage);
  }
}

/**
 * Require authentication middleware - must be used after authenticate()
 */
export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.isAuthenticated || !req.apiKey) {
    refuseUnauthenticated(req, res, 'API key is required');
    return;
  }

  next();
}

/**
 * Authorization middleware - checks if authenticated user has required permissions
 */
export function authorize(...permissions: Permission[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.isAuthenticated || !req.apiKey) {
      refuseUnauthenticated(req, res, 'Authentication required');
      return;
    }

    // Check if user has all required permissions
    const missingPermissions = permissions.filter((p) => !req.apiKey!.hasPermission(p));

    if (missingPermissions.length > 0) {
      logger.warn(
        `[Auth] Key ${req.apiKey.keyPrefix}... missing permissions: ${missingPermissions.join(', ')} for ${req.method} ${req.path}`
      );

      sendError(req, res, 403, 'PERMISSION_DENIED', `Missing required permissions: ${missingPermissions.join(', ')}`);
      return;
    }

    next();
  };
}

/**
 * Authorize any permission - checks if user has at least one of the specified permissions
 */
export function authorizeAny(...permissions: Permission[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.isAuthenticated || !req.apiKey) {
      refuseUnauthenticated(req, res, 'Authentication required');
      return;
    }

    // Check if user has any of the required permissions
    if (!req.apiKey.hasAnyPermission(permissions)) {
      logger.warn(
        `[Auth] Key ${req.apiKey.keyPrefix}... requires one of: ${permissions.join(', ')} for ${req.method} ${req.path}`
      );

      sendError(req, res, 403, 'PERMISSION_DENIED', `Requires at least one permission: ${permissions.join(', ')}`);
      return;
    }

    next();
  };
}

/**
 * Graph access middleware - checks if authenticated user can access the specified graph
 */
export function authorizeGraphAccess(getGraphId: (req: AuthenticatedRequest) => string | undefined) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.isAuthenticated || !req.apiKey) {
      refuseUnauthenticated(req, res, 'Authentication required');
      return;
    }

    const graphId = getGraphId(req);
    if (!graphId) {
      next();
      return;
    }

    if (!req.apiKey.canAccessGraph(graphId)) {
      logger.warn(
        `[Auth] Key ${req.apiKey.keyPrefix}... denied access to graph ${graphId} for ${req.method} ${req.path}`
      );

      sendError(req, res, 403, 'GRAPH_ACCESS_DENIED', `Access to graph '${graphId}' is not allowed`);
      return;
    }

    next();
  };
}

/**
 * Refuse a key limited to certain graphs a request that makes a new graph:
 * a new graph is not among the key's graphs and is never added to them, so the
 * key could not open, change or delete what it had made. `makes` says whether
 * this request does (always, when left out).
 */
export function authorizeNewGraph(makes: (req: AuthenticatedRequest) => boolean = () => true): RequestHandler {
  return (req, res, next) => {
    const apiKey = (req as AuthenticatedRequest).apiKey;
    if (!apiKey || apiKey.allowedGraphs === '*' || !makes(req as AuthenticatedRequest)) {
      next();
      return;
    }
    sendError(
      req,
      res,
      403,
      'NEW_GRAPH_OUTSIDE_KEY_SCOPE',
      'This API key is limited to certain graphs, so it could not open a new one. ' +
        'Use a key that may open every graph.'
    );
  };
}

/**
 * Rate limiting middleware - enforces rate limits for authenticated requests
 */
export function rateLimit(customConfig?: Partial<RateLimitConfig>) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    // Get rate limit service from container
    let rateLimitService;
    try {
      rateLimitService = req.container?.rateLimitService;
    } catch {
      // Container not initialized yet
    }

    // Skip rate limiting if service not available
    if (!rateLimitService) {
      next();
      return;
    }

    // Skip rate limiting for unauthenticated requests
    if (!req.isAuthenticated || !req.apiKey) {
      next();
      return;
    }

    // The app's own key (the configured ADMIN_API_KEY) is not limited on any
    // route; every other key, admin permission or not, is.
    if (req.apiKey.rateLimitExempt) {
      next();
      return;
    }

    const config = customConfig ? { ...req.apiKey.rateLimit, ...customConfig } : req.apiKey.rateLimit;

    // A request that has already been answered 408 (it was still waiting to
    // reach this point) is not counted and does not go on: nothing is left to
    // reply to. One that was counted on arrival stays counted.
    if (res.headersSent || (res.locals?.signal as AbortSignal | undefined)?.aborted) {
      return;
    }

    const result = rateLimitService.recordRequest(req.apiKey.id, config);

    // Set rate limit headers
    const headers = rateLimitService.getHeaders(result);
    Object.entries(headers).forEach(([key, value]) => {
      if (value !== undefined) {
        res.setHeader(key, value);
      }
    });

    if (!result.allowed) {
      logger.warn(`[RateLimit] Key ${req.apiKey.keyPrefix}... exceeded ${result.limit} for ${req.method} ${req.path}`);

      sendError(req, res, 429, 'RATE_LIMITED', `Rate limit exceeded: ${result.limit}`, {
        retryAfter: result.retryAfter,
      });
      return;
    }

    next();
  };
}

/**
 * Combined auth middleware - authenticate + requireAuth + rateLimit
 */
export function withAuth(...permissions: Permission[]) {
  return [authenticate, requireAuth, rateLimit(), ...(permissions.length > 0 ? [authorize(...permissions)] : [])];
}

/**
 * Optional auth middleware - authenticate but don't require it
 */
export function withOptionalAuth() {
  return [authenticate, rateLimit()];
}

/**
 * Type-safe async handler wrapper for route handlers
 * Wraps async functions to ensure errors are passed to Express error handler
 */
export function asyncHandler<T extends AuthenticatedRequest = AuthenticatedRequest>(
  fn: (req: T, res: Response, next: NextFunction) => Promise<unknown>
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req as T, res, next)).catch(next);
  };
}

/**
 * Scope a request to the graph its `X-Graph-Id` names, and check the key may
 * read it, but only when it names one: a route that writes nothing (extraction,
 * validation) stays unscoped without the header, as it always was.
 */
export function scopeToGraphWhenNamed(): RequestHandler[] {
  const resolve = resolveGraphContext();
  const authorizeAccess = authorizeGraphAccess((req) => req.graphId);
  const whenNamed =
    (handler: RequestHandler): RequestHandler =>
    (req, res, next: NextFunction) => {
      if (req.get(GRAPH_ID_HEADER) === undefined) {
        next();
        return;
      }
      handler(req, res, next);
    };
  return [whenNamed(resolve), whenNamed(authorizeAccess as RequestHandler)];
}
