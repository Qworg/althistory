/**
 * Which browser origins may call the API, and with which headers.
 *
 * CORS only matters to a browser: it is what lets a page on one origin read the
 * answers of a server on another. It used to default to `*`, with
 * `credentials: true`, so any web page the developer had open could read and
 * write a local server -- whose entity routes need no key in local execution
 * (#70). The bundled UI does not need CORS at all: in production it is served
 * from the same origin as the API, and in development it reaches the API
 * through the Vite proxy (`/api`).
 *
 * So, unless `CORS_ORIGIN` says otherwise, the server sends no CORS headers
 * and a browser refuses every cross-origin read. In development, the one
 * exception is the Vite dev server's own origin, for a UI that was pointed at
 * `http://localhost:3000/api` directly instead of through the proxy.
 *
 * `CORS_ORIGIN` takes a comma-separated list of origins, or `*` for any. No
 * cookie is ever involved -- keys travel in headers -- so credentials are not
 * allowed, and `*` lets a page send a request but never with the browser's
 * cookies.
 */

import cors from 'cors';
import type { Request, RequestHandler, Response } from 'express';
import { sendError } from '@/api/errorResponse';

/**
 * Every request header a route reads that a cross-origin client may send.
 *
 * `X-Graph-Id` is the one that scopes a request to a graph; leaving it out
 * made the browser refuse every graph-scoped request from an allowed origin.
 */
export const CORS_ALLOWED_HEADERS = [
  'Content-Type',
  'Authorization',
  'X-API-Key',
  'X-Graph-Id',
  'X-Graph-Calendar',
  'Idempotency-Key',
  'X-Request-ID',
  'X-Correlation-Id',
  'X-CSRF-Token',
  'X-Session-Id',
  'X-Althistory-Client',
  'X-Client-Id',
];

/** The response headers a cross-origin client may read. */
export const CORS_EXPOSED_HEADERS = [
  'X-RateLimit-Limit',
  'X-RateLimit-Window',
  'X-RateLimit-Remaining',
  'X-RateLimit-Reset',
  'Retry-After',
  'X-Graph-Calendar',
];

/** The Vite dev server's origins, allowed in development when `CORS_ORIGIN` is unset. */
export const DEVELOPMENT_CORS_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

/**
 * The origins the server answers CORS for: `'*'` for any, or a list (empty
 * means none, and then no CORS header is sent).
 */
export function corsOrigins(corsOrigin: string | undefined, nodeEnv: string | undefined): '*' | string[] {
  const configured = (corsOrigin ?? '')
    .split(',')
    .map((origin) => origin.trim())
    // `null` is the origin of sandboxed frames, `data:` and `file:` pages --
    // any page can be one -- so listing it would trust every page.
    .filter((origin) => origin.length > 0 && origin.toLowerCase() !== 'null');

  if (configured.includes('*')) return '*';
  if (configured.length > 0) return configured;
  return nodeEnv === 'development' ? [...DEVELOPMENT_CORS_ORIGINS] : [];
}

/** The CORS middleware for the given setting; a no-op when no origin is allowed. */
export function createCorsMiddleware(
  corsOrigin: string | undefined = process.env.CORS_ORIGIN,
  nodeEnv: string | undefined = process.env.NODE_ENV || 'development'
): RequestHandler {
  const origins = corsOrigins(corsOrigin, nodeEnv);
  if (origins !== '*' && origins.length === 0) {
    // No CORS headers at all: a browser on another origin cannot read an answer
    // or send a preflighted request (any JSON body, any custom header).
    return (_req, _res, next) => next();
  }

  return cors({
    origin: origins === '*' ? '*' : origins,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: CORS_ALLOWED_HEADERS,
    exposedHeaders: CORS_EXPOSED_HEADERS,
    credentials: false,
  });
}

/** Methods that change state, and so are what a page on another site would forge. */
export const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** An origin as a URL, or undefined for one that is not a URL (`null`). */
function urlOfOrigin(origin: string): URL | undefined {
  try {
    return new URL(origin);
  } catch {
    return undefined;
  }
}

/**
 * A `Host` value as an origin with `protocol` would spell it: lower case, and
 * without the scheme's default port (`Host: example.com:80` is the host of
 * `http://example.com`).
 */
function hostAs(protocol: string, host: string): string | undefined {
  try {
    return new URL(`${protocol}//${host}`).host;
  } catch {
    return undefined;
  }
}

/**
 * Whether a request may have been made by a page on an origin the server does
 * not trust -- a request a keyless caller must not be served where keys are
 * optional, nor given the admin key by `LOCAL_DEV_AUTH_BYPASS`.
 *
 * CORS alone does not stop it: a page can send a "simple" request (a POST with
 * no body or a `text/plain` one, `mode: 'no-cors'`) without a preflight, and
 * only the answer is hidden from it. `POST /api/inference/simulate` wrote
 * events to a local server that way (#70). So, in order:
 *
 *  1. An `Origin` that `CORS_ORIGIN` allows (in development, also the Vite dev
 *     server) is trusted: the operator has said pages there may call the API.
 *  2. `Sec-Fetch-Site`, when the browser sends it, decides: only `same-origin`
 *     and `none` (typed in the address bar) pass; `same-site` (another port on
 *     localhost, say) and `cross-site` do not. Browsers send it only to
 *     potentially trustworthy origins (https, localhost), so it is often absent
 *     -- for instance on `http://<LAN or tailnet address>`.
 *  3. Without it, a state-changing request whose `Origin` names a host other
 *     than the request's own -- `Host`, or `X-Forwarded-Host` set by a proxy in
 *     front (the Vite dev proxy rewrites `Host` and sends the browser's as
 *     `X-Forwarded-Host`) -- is untrusted, as is `Origin: null`. A page cannot
 *     add `X-Forwarded-Host` to a request without a preflight.
 *  4. Otherwise -- no `Origin`, as from curl, the CLI or an agent -- it is
 *     trusted. Those are not pages acting for someone else.
 *
 * Not covered here: DNS rebinding, where a hostile name resolves to this
 * machine and the page really is same-origin with it. A local server refuses
 * such a request by its `Host` instead (`hostAllowlist.ts`).
 */
export function isUntrustedBrowserRequest(
  req: { method: string; get(name: string): string | undefined },
  corsOrigin: string | undefined = process.env.CORS_ORIGIN,
  nodeEnv: string | undefined = process.env.NODE_ENV || 'development'
): boolean {
  const origin = req.get('Origin')?.trim();
  if (origin) {
    const allowed = corsOrigins(corsOrigin, nodeEnv);
    if (allowed === '*' || allowed.includes(origin)) return false;
  }

  const fetchSite = req.get('Sec-Fetch-Site')?.trim().toLowerCase();
  if (fetchSite) {
    return fetchSite !== 'same-origin' && fetchSite !== 'none';
  }

  if (!origin || !UNSAFE_METHODS.has(req.method.toUpperCase())) return false;

  const originUrl = urlOfOrigin(origin);
  if (originUrl === undefined) return true;
  const ownHosts = [req.get('Host'), ...(req.get('X-Forwarded-Host') ?? '').split(',')]
    .map((host) => host?.trim())
    .filter((host): host is string => Boolean(host))
    .map((host) => hostAs(originUrl.protocol, host));
  return !ownHosts.includes(originUrl.host);
}

/** The 403 for a keyless request from an untrusted page. */
export function refuseUntrustedOrigin(req: Request, res: Response): void {
  sendError(
    req,
    res,
    403,
    'UNTRUSTED_ORIGIN',
    'A request from a page on another origin without a valid API key is refused. Send a valid API key, ' +
      'or list the origin in CORS_ORIGIN.'
  );
}
