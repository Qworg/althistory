/**
 * The request budget and the error handler's behaviour once a response has
 * already gone out. A Wikipedia crawl outlived the 2 s query budget: the
 * timeout answered 408, the crawl failed later, and the error handler then
 * threw "Cannot set headers after they are sent".
 */

import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import express, { NextFunction, Request, Response } from 'express';
import { errorHandler, rateLimit, requestTimeout } from './middleware';
import { RequestBudget, RequestCancelledError, checkpoint } from '@/utils/requestBudget';

function slowApp(delayMs: number, fail: boolean): express.Application {
  const app = express();
  app.use(requestTimeout(50, { '/api/ingest': 1000, '/api/graphs/*/data': 1000 }));
  const slow = (_req: Request, res: Response, next: NextFunction): void => {
    // A late failure goes to next(), as asyncHandler routes it; a late success
    // checks headersSent itself, as only the error path is under test here.
    setTimeout(() => {
      if (fail) next(new Error('upstream failed late'));
      else if (!res.headersSent) res.json({ ok: true });
    }, delayMs);
  };
  app.post('/api/ingest/url', slow);
  app.post('/api/events', slow);
  app.get('/api/graphs/:id/data', slow);
  app.get('/api/graphs/:id/versions', slow);
  app.use(errorHandler);
  return app;
}

describe('requestTimeout', () => {
  it('gives an overridden prefix its own budget', async () => {
    const response = await request(slowApp(150, false)).post('/api/ingest/url');
    expect(response.status).toBe(200);
  });

  it('takes a * in a prefix for any one segment', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await request(slowApp(150, false)).get('/api/graphs/g1/data?version=3')).status).toBe(200);
    expect((await request(slowApp(150, false)).get('/api/graphs/g1/versions')).status).toBe(408);
    warn.mockRestore();
  });

  it('keeps the default budget everywhere else', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await request(slowApp(150, false)).post('/api/events');
    expect(response.status).toBe(408);
    warn.mockRestore();
  });
});

describe('errorHandler after a response was sent', () => {
  it('logs the late error and does not try to send a second response', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = {
      headersSent: true,
      status: vi.fn(() => {
        throw new Error('Cannot set headers after they are sent to the client');
      }),
      json: vi.fn(),
    } as unknown as Response;
    const req = {
      path: '/api/ingest/url',
      url: '/api/ingest/url',
      method: 'POST',
      get: () => undefined,
    } as unknown as Request;

    expect(() =>
      errorHandler(new Error('upstream failed late'), req, res, vi.fn() as unknown as NextFunction)
    ).not.toThrow();
    expect(res.status).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith('Request error:', expect.stringContaining('upstream failed late'));
    error.mockRestore();
  });
});

describe('a request that timed out is cancelled, not left running', () => {
  const lateApp = (
    handler: (req: Request, res: Response, next: NextFunction) => void,
    before?: express.RequestHandler
  ): express.Application => {
    const app = express();
    app.use(requestTimeout(50));
    if (before) app.use(before);
    app.post('/api/events', handler);
    app.use(errorHandler);
    return app;
  };
  const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  it('hands a route a signal that fires before the 408, and refuses its write at the checkpoint', async () => {
    const store: string[] = [];
    const logged: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation((...args) => void logged.push(args.join(' ')));
    const seen: boolean[] = [];
    const app = lateApp(async (_req, res, next) => {
      await wait(150);
      seen.push((res.locals.signal as AbortSignal).aborted);
      try {
        checkpoint(); // what every store does before it makes a change durable
        store.push('written');
        res.status(201).json({ ok: true });
      } catch (e) {
        next(e);
      }
    });

    const response = await request(app).post('/api/events');
    await wait(200);

    expect(response.status).toBe(408);
    expect(seen).toEqual([true]);
    expect(store).toEqual([]);
    expect(logged.filter((line) => line.includes('Cannot set headers') || line.includes('Request error'))).toEqual([]);
    warn.mockRestore();
    error.mockRestore();
  });

  it('keeps a route that ignores the signal from writing to the sent response', async () => {
    const logged: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation((...args) => void logged.push(args.join(' ')));
    let threw: unknown;
    const app = lateApp(async (_req, res) => {
      await wait(150);
      try {
        res.status(201).json({ late: true });
      } catch (e) {
        threw = e;
      }
    });

    const response = await request(app).post('/api/events');
    await wait(200);

    expect(response.status).toBe(408);
    expect(threw).toBeUndefined();
    expect(logged.filter((line) => line.includes('Cannot set headers'))).toEqual([]);
    warn.mockRestore();
    error.mockRestore();
  });

  it('does not count a request against its key when the 408 went out before the limiter ran', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const recordRequest = vi.fn(() => ({ allowed: true, limit: '1/minute', remaining: 0, resetAt: Date.now() + 1000 }));
    const getHeaders = vi.fn(() => ({}));
    const app = express();
    app.use(requestTimeout(50));
    app.use((req, _res, next) => {
      Object.assign(req, {
        container: { rateLimitService: { recordRequest, getHeaders } },
        isAuthenticated: true,
        apiKey: {
          id: 'k',
          keyPrefix: 'ak_',
          rateLimit: { requestsPerMinute: 1, requestsPerHour: 1, requestsPerDay: 1 },
        },
      });
      setTimeout(next, 150);
    });
    app.post('/api/events', rateLimit() as unknown as express.RequestHandler, (_req, res) => res.json({ ok: true }));
    app.use(errorHandler);

    const response = await request(app).post('/api/events');
    await wait(200);

    expect(response.status).toBe(408);
    expect(recordRequest).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('does nothing for a client that left before its budget began', async () => {
    let wrote = false;
    const reached = new Promise<void>((resolve) => {
      const app = express();
      // The body, read slowly: the client is gone by the time it is there.
      app.use((req, _res, next) => {
        req.socket.once('close', () => {
          next();
          setTimeout(resolve, 20);
        });
        req.socket.destroy();
      });
      app.use(requestTimeout(5000) as unknown as express.RequestHandler);
      app.post('/api/events', (_req, res) => {
        wrote = true;
        res.json({ ok: true });
      });
      void request(app)
        .post('/api/events')
        .then(undefined, () => undefined);
    });
    await reached;
    expect(wrote).toBe(false);
  });

  it('treats the cancellation that follows a 408 as the answer, not as an error to log', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = { headersSent: true, locals: {}, status: vi.fn(), json: vi.fn() } as unknown as Response;
    const req = { path: '/api/events', url: '/api/events', method: 'POST', get: () => undefined } as unknown as Request;
    errorHandler(new RequestCancelledError(), req, res, vi.fn() as unknown as NextFunction);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});

describe('the budget of a request that has gone past the point of no return', () => {
  it('is never cancelled once a reply is under way (a stream), and no 408 is sent', () => {
    vi.useFakeTimers();
    const expired = vi.fn();
    const budget = new RequestBudget(50, expired, () => true);
    budget.start();
    vi.advanceTimersByTime(500);
    expect(budget.signal.aborted).toBe(false);
    expect(expired).not.toHaveBeenCalled();
    budget.dispose();
    vi.useRealTimers();
  });

  it('is not cancelled after it committed, however long it runs, and says so once', () => {
    vi.useFakeTimers();
    const expired = vi.fn();
    const overran = vi.fn();
    const budget = new RequestBudget(50, expired, () => false, overran);
    budget.start();
    budget.markCommitted();
    vi.advanceTimersByTime(50 * 20);
    expect(budget.signal.aborted).toBe(false);
    expect(expired).not.toHaveBeenCalled();
    expect(overran).toHaveBeenCalledTimes(1);
    budget.dispose();
    vi.useRealTimers();
  });
});

describe('errorHandler on a request that already got its 408', () => {
  const req = { path: '/api/events', url: '/api/events', method: 'POST', get: () => undefined } as unknown as Request;
  const sent = (): Response =>
    ({
      headersSent: true,
      locals: { signal: AbortSignal.abort() },
      status: vi.fn(),
      json: vi.fn(),
    }) as unknown as Response;

  it('still logs an error that is not the cancellation', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    errorHandler(new Error('the database is on fire'), req, sent(), vi.fn() as unknown as NextFunction);
    expect(error).toHaveBeenCalledWith('Request error:', expect.stringContaining('the database is on fire'));
    error.mockRestore();
  });

  it('is quiet about the cancellation, wrapped or not, and about a write to the sent response', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const wrapped = new Error('wrapped');
    Object.assign(wrapped, { cause: new RequestCancelledError() });
    errorHandler(wrapped, req, sent(), vi.fn() as unknown as NextFunction);
    errorHandler(
      Object.assign(new Error('Cannot set headers after they are sent'), { code: 'ERR_HTTP_HEADERS_SENT' }),
      req,
      sent(),
      vi.fn() as unknown as NextFunction
    );
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
