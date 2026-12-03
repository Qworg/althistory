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
import type { RequestHandler } from 'express';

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
  'Idempotency-Key',
  'X-Request-ID',
  'X-Correlation-Id',
  'X-CSRF-Token',
  'X-Session-Id',
  'X-Althistory-Client',
  'X-Client-Id',
];

/** The response headers a cross-origin client may read. */
export const CORS_EXPOSED_HEADERS = ['X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset', 'Retry-After'];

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
    .filter((origin) => origin.length > 0);

  if (configured.includes('*')) return '*';
  if (configured.length > 0) return configured;
  return nodeEnv === 'development' ? [...DEVELOPMENT_CORS_ORIGINS] : [];
}

/** The CORS middleware for the given setting; a no-op when no origin is allowed. */
export function createCorsMiddleware(
  corsOrigin: string | undefined = process.env.CORS_ORIGIN,
  nodeEnv: string | undefined = process.env.NODE_ENV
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
