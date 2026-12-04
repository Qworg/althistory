import { Request, Response } from 'express';

/** A new request id, for a request that has none yet. */
export function generateRequestId(): string {
  return `req_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
}

/**
 * The path the client asked for, without its query string: `req.path` is
 * relative to the router that answers (`/abc` under `/api/keys`), which says
 * little in a report.
 */
export function requestPath(req: Request): string {
  const url = req.originalUrl || req.url || req.path || '';
  const query = url.indexOf('?');
  return query === -1 ? url : url.slice(0, query);
}

/** The error envelope, `{ error: { code, message, ..., timestamp, path, requestId } }`. */
export interface ErrorBody {
  error: {
    code: string;
    message: string;
    timestamp: string;
    path: string;
    requestId: string;
    [extra: string]: unknown;
  };
}

/**
 * The one error body every route answers with (docs/api-integration.md,
 * "Errors"), for a request that never reached Express as well (a refused
 * WebSocket upgrade passes its own `path` and no request id).
 *
 * `extra` goes inside `error` beside the message (`retryAfter`, `details`).
 */
export function errorBody(
  where: { path: string; requestId?: string },
  code: string,
  message: string,
  extra: Record<string, unknown> = {}
): ErrorBody {
  return {
    error: {
      code,
      message,
      ...extra,
      timestamp: new Date().toISOString(),
      path: where.path,
      requestId: where.requestId || generateRequestId(),
    },
  };
}

/**
 * Answer with {@link errorBody}: for a refusal a middleware or a router writes
 * itself, rather than throwing to `errorHandler`, which writes the same shape.
 * Before this the import router answered `{ error: 'Conflict', message }` and
 * the key routes `{ error: { message } }` with no `requestId` to quote (#116).
 *
 * `top` goes beside `error`, for a route whose envelope has more (`success: false`).
 */
export function sendError(
  req: Request,
  res: Response,
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
  top: Record<string, unknown> = {}
): void {
  res.status(status).json({
    ...top,
    ...errorBody({ path: requestPath(req), requestId: req.requestId }, code, message, extra),
  });
}
