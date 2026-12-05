/**
 * Which `Host` names a local server answers: the guard against DNS rebinding.
 *
 * A local server listens on the loopback and, by default, serves its entity
 * routes without a key. A page on `http://attacker.example:3000` can have its
 * DNS name re-pointed at 127.0.0.1 after it loads; the browser then sends the
 * page's next requests to this server, and to the browser they are
 * same-origin, so neither CORS nor `isUntrustedBrowserRequest` (`cors.ts`) can
 * tell them apart from the UI's own. What does give them away is `Host`: it
 * still names the attacker's domain. So, in local mode, a request is answered
 * only when its `Host` is
 *
 *  - `localhost`,
 *  - an IP address (`127.0.0.1`, `[::1]`, a LAN or tailnet address): a name
 *    that needs no DNS cannot be rebound, and a page whose origin is an
 *    address really is on the machine at that address, or
 *  - a name listed in `API_ALLOWED_HOSTS` (comma-separated; `*` turns the check
 *    off), for a server reached by name -- a MagicDNS name, say. A listed name
 *    is matched exactly: `*.ts.net` or `.ts.net` is not a pattern (a suffix
 *    would also take in names other people control), and is warned about,
 *
 * whatever the port, and is otherwise refused with `421 Misdirected Request`.
 * A request with no `Host` at all (HTTP/1.0) is answered: a browser always
 * sends one. `X-Forwarded-Host` is not consulted, since a same-origin page may
 * set it; the Vite dev proxy rewrites `Host` to the API's own
 * (`localhost:3000`), and refuses unknown names itself.
 */

import { isIP } from 'net';
import type { Request, RequestHandler, Response, NextFunction } from 'express';
import { sendError } from '@/api/errorResponse';

/** The names every local server answers, besides any IP address. */
export const DEFAULT_ALLOWED_HOSTS = ['localhost'];

/**
 * `API_ALLOWED_HOSTS` read: `'*'` for any host, or the extra names, lower
 * case, with any port or trailing dot dropped.
 */
export function parseAllowedHosts(value: string | undefined): '*' | string[] {
  const names = (value ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 0);
  if (names.includes('*')) return '*';
  return names.map((name) => hostnameOf(name) ?? name);
}

/**
 * The entries of `API_ALLOWED_HOSTS` written as patterns (`*.example`,
 * `.example`): names are matched exactly, so these never match anything.
 */
export function patternEntries(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '*' && (name.includes('*') || name.startsWith('.')));
}

/**
 * The name in a `Host` value, lower case, without its port, IPv6 brackets or
 * a trailing dot; undefined for a value that is not a host.
 */
export function hostnameOf(host: string): string | undefined {
  const trimmed = host.trim().toLowerCase();
  if (!trimmed) return undefined;
  let name: string;
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end < 0) return undefined;
    name = trimmed.slice(1, end);
    const rest = trimmed.slice(end + 1);
    if (rest !== '' && !/^:\d*$/.test(rest)) return undefined;
  } else {
    const colon = trimmed.lastIndexOf(':');
    if (colon >= 0) {
      if (!/^\d*$/.test(trimmed.slice(colon + 1))) return undefined;
      name = trimmed.slice(0, colon);
    } else {
      name = trimmed;
    }
  }
  if (name.endsWith('.')) name = name.slice(0, -1);
  return name || undefined;
}

/** Whether a request whose `Host` is `host` may be answered. */
export function isAllowedHost(host: string | undefined, allowed: '*' | string[]): boolean {
  if (allowed === '*') return true;
  if (host === undefined || host.trim() === '') return true;
  const name = hostnameOf(host);
  if (name === undefined) return false;
  if (isIP(name) !== 0) return true;
  return DEFAULT_ALLOWED_HOSTS.includes(name) || allowed.includes(name);
}

/** The middleware that refuses requests for any other host, from `API_ALLOWED_HOSTS`. */
export function createHostAllowlist(configured: string | undefined = process.env.API_ALLOWED_HOSTS): RequestHandler {
  const allowed = parseAllowedHosts(configured);
  const patterns = patternEntries(configured);
  if (patterns.length > 0) {
    console.warn(
      `API_ALLOWED_HOSTS lists ${patterns.join(', ')}: names are matched exactly, not as patterns, ` +
        'so list each host name the server is reached by.'
    );
  }
  return (req: Request, res: Response, next: NextFunction) => {
    if (isAllowedHost(req.headers.host, allowed)) {
      next();
      return;
    }
    sendError(
      req,
      res,
      421,
      'UNKNOWN_HOST',
      'This server does not answer for that host name. A local server answers localhost and IP addresses; ' +
        'list other names it is reached by in API_ALLOWED_HOSTS.'
    );
  };
}
