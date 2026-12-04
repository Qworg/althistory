import { Request, Response } from 'express';

/**
 * Answer with the one error body every route uses (docs/api-integration.md,
 * "Errors"): `{ error: { code, message, ..., timestamp, path, requestId } }`.
 *
 * For a refusal a middleware or a router writes itself, rather than throwing
 * to `errorHandler`, which writes the same shape. Before this the import
 * router answered `{ error: 'Conflict', message }` and the key routes
 * `{ error: { message } }` with no `requestId` to quote (#116).
 *
 * `extra` goes inside `error` beside the message (`retryAfter`, `details`).
 */
export function sendError(
  req: Request,
  res: Response,
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {}
): void {
  res.status(status).json({
    error: {
      code,
      message,
      ...extra,
      timestamp: new Date().toISOString(),
      path: req.path,
      requestId: req.requestId || 'unknown',
    },
  });
}
