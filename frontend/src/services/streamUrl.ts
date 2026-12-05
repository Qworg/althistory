import { API_BASE_URL } from './apiBaseUrl'

/** Where the page is, as much of `window.location` as the stream URL needs. */
export interface PageLocation {
  protocol: string
  host: string
  href: string
}

/**
 * The WebSocket URL of the stream endpoint (`<API base>/ws/stream?token=…`).
 *
 * Its path is the API base URL's, so a base under a prefix
 * (`VITE_API_BASE_URL=/prefix/api`) keeps the prefix. Its host is the one
 * `VITE_API_URL` names, else the API base URL's when that is absolute, else
 * the page's.
 */
export function streamUrlFor(
  token: string,
  { apiBaseUrl, apiUrl, page }: { apiBaseUrl: string; apiUrl?: string; page: PageLocation }
): string {
  const wsProtocol = page.protocol === 'https:' ? 'wss:' : 'ws:'
  const base = new URL(apiBaseUrl, page.href)
  let host = base.host
  if (apiUrl) {
    try {
      host = new URL(apiUrl).host
    } catch {
      // Not a URL: the API base URL's host.
    }
  }
  const path = base.pathname.replace(/\/+$/, '')
  return `${wsProtocol}//${host}${path}/ws/stream?token=${encodeURIComponent(token)}`
}

export function getWebSocketStreamUrl(token: string): string {
  const page: PageLocation =
    typeof window !== 'undefined'
      ? window.location
      : { protocol: 'http:', host: 'localhost:3000', href: 'http://localhost:3000/' }
  return streamUrlFor(token, { apiBaseUrl: API_BASE_URL, apiUrl: import.meta.env?.VITE_API_URL, page })
}
