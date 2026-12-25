import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { RequestHandler } from 'express';
import request from 'supertest';
import { requestLogger, requestTimeout, validateJsonRequest } from './middleware';

/** The request log is held to `LOG_LEVEL` (#187: it was printed at any level). */
describe('request logging', () => {
  const before = process.env.LOG_LEVEL;
  let lines: string[];

  beforeEach(() => {
    lines = [];
    for (const method of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(args.join(' ')));
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (before === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = before;
  });

  const app = (): express.Express => {
    const server = express();
    server.use(requestLogger as RequestHandler);
    server.use(requestTimeout(50) as RequestHandler);
    server.use(validateJsonRequest as RequestHandler);
    server.get('/ok', (_req, res) => void res.json({}));
    server.get('/slow', () => undefined);
    return server;
  };

  it('logs each request at info, once as it starts and once as it ends', async () => {
    process.env.LOG_LEVEL = 'info';
    await request(app()).get('/ok').expect(200);
    expect(lines.filter((line) => line.includes('Request start'))).toHaveLength(1);
    const [complete] = lines.filter((line) => line.includes('Request complete'));
    expect(complete).toContain('"statusCode":200');
    expect(complete).toContain('"path":"/ok"');
  });

  it('at warn, logs only the requests that were refused or failed', async () => {
    process.env.LOG_LEVEL = 'warn';
    await request(app()).get('/ok').expect(200);
    expect(lines).toEqual([]);
    await request(app()).get('/nowhere').expect(404);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Request complete');
  });

  it('at error, logs none of them, a timeout and a refused body included', async () => {
    process.env.LOG_LEVEL = 'error';
    await request(app()).get('/ok').expect(200);
    await request(app()).get('/slow').expect(408);
    await request(app()).post('/ok').type('text/plain').send('x').expect(400);
    expect(lines).toEqual([]);
  });
});
