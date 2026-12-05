/**
 * Where the app reaches the API (issue #141): `VITE_API_BASE_URL` when the
 * build set it, otherwise `/api` on the page's own origin.
 *
 * The same origin is right everywhere the app is served: the web image's
 * Caddy routes `/api` to the backend, and the dev server proxies
 * `/api` (and its WebSocket) to `BACKEND_PROXY_URL` (`vite.config.ts`). The old
 * fallback, `http://localhost:3000/api`, sent a build made without the
 * variable to port 3000 on the visitor's own machine.
 *
 * Read by the API client (`services/api.ts`) and by the offline replay
 * (`offline/offlineSync.ts`), so a queued write goes where a live one would.
 */
export const DEFAULT_API_BASE_URL = '/api'

/** The configured base URL, or the same-origin default when it is unset or blank. */
export function resolveApiBaseUrl(configured: string | undefined): string {
  const trimmed = configured?.trim()
  return trimmed ? trimmed : DEFAULT_API_BASE_URL
}

export const API_BASE_URL = resolveApiBaseUrl(import.meta.env.VITE_API_BASE_URL)
