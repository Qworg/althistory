/**
 * The in-browser demo (`frontend/src/demo/server.ts`) answers the app's
 * requests without a server. A route it answers that the real API does not
 * hides a broken client call: `GET /events/search` and `GET /arcs/hierarchy`
 * worked in the demo while the API sent both to `/:id` and a 404 (#104).
 *
 * This reads the demo's route matchers from its source and checks each one
 * against the routes the API mounts. A literal segment must match a literal
 * segment exactly, so `/events/search` does not pass as `/events/:id`.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import * as path from 'path';
import { apiRouter } from '../routes';
import { uniqueRoutes } from './routeInventory';

const DEMO_SERVER = path.resolve(__dirname, '../../../../frontend/src/demo/server.ts');

interface DemoRoute {
  /** Upper case, or `*` where the demo matches the path whatever the method. */
  method: string;
  /** Under `/api`, with `:param` for a segment the demo reads as a value. */
  path: string;
}

/** `/^\/events\/([^/]+)$/` -> `/events/:param`; null for a pattern this cannot read. */
function pathOfPattern(source: string): string | null {
  const body = source.replace(/^\^/, '').replace(/\$$/, '');
  const path = body.replace(/\(\[\^\/\]\+\)/g, ':param').replace(/\\\//g, '/');
  return /^[a-z0-9/:_-]+$/i.test(path) ? path : null;
}

function demoRoutes(source: string): DemoRoute[] {
  const routes: DemoRoute[] = [];
  // `path === '/events' && method === 'GET'`, or `path === '/causal/link'` alone.
  for (const match of source.matchAll(/path === '([^']+)'(?:\s*&&\s*method === '([A-Z]+)')?/g)) {
    routes.push({ method: match[2] ?? '*', path: match[1] as string });
  }
  // `const match = /^\/events\/([^/]+)$/.exec(path)` (each method is handled under it).
  for (const match of source.matchAll(/\/(\^\\\/[^\n]*?\$)\/\.exec\(path\)/g)) {
    const simple = pathOfPattern(match[1] as string);
    if (simple) routes.push({ method: '*', path: simple });
  }
  // The graph routes: `/^\/graphs\/([^/]+)(\/[a-z]+)?$/` and then `action === '/branches' && method === 'GET'`.
  if (source.includes('/^\\/graphs\\/([^/]+)(\\/[a-z]+)?$/')) {
    for (const match of source.matchAll(/action === '([^']*)'\s*&&\s*method === '([A-Z]+)'/g)) {
      routes.push({ method: match[2] as string, path: `/graphs/:param${match[1]}` });
    }
  }
  return routes.map((route) => ({ ...route, path: `/api${route.path}` }));
}

function samePath(demo: string, api: string): boolean {
  const a = demo.split('/');
  const b = api.split('/');
  if (a.length !== b.length) return false;
  return a.every((segment, index) => {
    const other = b[index] as string;
    if (segment.startsWith(':')) return other.startsWith(':');
    return segment === other;
  });
}

describe('the demo server', () => {
  const api = uniqueRoutes(apiRouter, '/api');
  const demo = demoRoutes(readFileSync(DEMO_SERVER, 'utf8'));

  it('is read: the matchers below were found', () => {
    // A rewrite of the demo that this no longer reads must fail here, not pass with nothing checked.
    expect(demo.length).toBeGreaterThan(10);
    expect(demo).toContainEqual({ method: 'GET', path: '/api/events' });
    expect(demo).toContainEqual({ method: '*', path: '/api/events/:param' });
    expect(demo).toContainEqual({ method: 'GET', path: '/api/graphs/:param/branches' });
  });

  it('answers only routes the API serves', () => {
    const missing = demo.filter(
      (route) =>
        !api.some(
          (served) => (route.method === '*' || served.method === route.method) && samePath(route.path, served.path)
        )
    );
    expect(missing).toEqual([]);
  });

  it('would catch a route the API does not have', () => {
    const drifted = demoRoutes(`if (path === '/events/search' && method === 'GET') {}`);
    expect(
      drifted.filter(
        (route) => !api.some((served) => served.method === route.method && samePath(route.path, served.path))
      )
    ).toEqual(drifted);
  });
});
