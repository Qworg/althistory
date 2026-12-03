/**
 * CORS: no origin is allowed unless one is configured (#70).
 *
 * The default used to be `*` with credentials, so any page open in the
 * developer's browser could read and write a local server. And the allowed
 * headers left out `X-Graph-Id`, so a legitimately allowed origin could not
 * send the header that scopes a request to a graph.
 */
import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { corsOrigins, createCorsMiddleware, CORS_ALLOWED_HEADERS, DEVELOPMENT_CORS_ORIGINS } from './cors';

function appWith(corsOrigin: string | undefined, nodeEnv: string): express.Express {
  const app = express();
  app.use(createCorsMiddleware(corsOrigin, nodeEnv));
  app.get('/api/events', (_req, res) => {
    res.json({ data: [] });
  });
  app.post('/api/events', (_req, res) => {
    res.status(201).json({ ok: true });
  });
  return app;
}

describe('CORS', () => {
  describe('which origins are allowed', () => {
    it('allows none in production when CORS_ORIGIN is unset or blank', () => {
      expect(corsOrigins(undefined, 'production')).toEqual([]);
      expect(corsOrigins('', 'production')).toEqual([]);
      expect(corsOrigins('  ', 'production')).toEqual([]);
    });

    it('allows only the Vite dev server in development when CORS_ORIGIN is unset', () => {
      expect(corsOrigins(undefined, 'development')).toEqual(DEVELOPMENT_CORS_ORIGINS);
      expect(corsOrigins(undefined, 'test')).toEqual([]);
    });

    it('takes a comma-separated list, or * for any', () => {
      expect(corsOrigins('https://a.example, https://b.example', 'production')).toEqual([
        'https://a.example',
        'https://b.example',
      ]);
      expect(corsOrigins('*', 'production')).toBe('*');
    });
  });

  describe('with no CORS_ORIGIN', () => {
    const app = appWith(undefined, 'production');

    it('sends no CORS header to another origin, so its page cannot read the answer', async () => {
      const response = await request(app).get('/api/events').set('Origin', 'https://evil.example').expect(200);
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
      expect(response.headers['access-control-allow-credentials']).toBeUndefined();
    });

    it('does not approve a preflight, so a JSON write from another origin is never sent', async () => {
      const response = await request(app)
        .options('/api/events')
        .set('Origin', 'https://evil.example')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'content-type');
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
      expect(response.headers['access-control-allow-methods']).toBeUndefined();
    });
  });

  describe('in development with no CORS_ORIGIN', () => {
    const app = appWith(undefined, 'development');

    it('allows the Vite dev server', async () => {
      const response = await request(app).get('/api/events').set('Origin', 'http://localhost:5173').expect(200);
      expect(response.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    });

    it('still refuses any other site', async () => {
      const response = await request(app).get('/api/events').set('Origin', 'https://evil.example').expect(200);
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
    });
  });

  describe('with CORS_ORIGIN set', () => {
    const app = appWith('https://agent.example', 'production');

    it('allows that origin to send X-Graph-Id, Idempotency-Key and a key, without credentials', async () => {
      const response = await request(app)
        .options('/api/events')
        .set('Origin', 'https://agent.example')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'content-type,x-graph-id,idempotency-key,x-api-key')
        .expect(204);

      expect(response.headers['access-control-allow-origin']).toBe('https://agent.example');
      const allowed = String(response.headers['access-control-allow-headers']).toLowerCase().split(',');
      for (const header of ['x-graph-id', 'idempotency-key', 'x-api-key', 'content-type']) {
        expect(allowed).toContain(header);
      }
      expect(response.headers['access-control-allow-credentials']).toBeUndefined();
    });

    it('refuses an origin that is not on the list', async () => {
      const response = await request(app).get('/api/events').set('Origin', 'https://evil.example').expect(200);
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
    });
  });

  it('lists every header the routes read from a client', () => {
    expect(CORS_ALLOWED_HEADERS).toEqual(
      expect.arrayContaining(['X-Graph-Id', 'Idempotency-Key', 'X-API-Key', 'Authorization', 'X-Client-Id'])
    );
  });

  it('never allows credentials, even for *', async () => {
    const app = appWith('*', 'production');
    const response = await request(app).get('/api/events').set('Origin', 'https://any.example').expect(200);
    expect(response.headers['access-control-allow-origin']).toBe('*');
    expect(response.headers['access-control-allow-credentials']).toBeUndefined();
  });
});
