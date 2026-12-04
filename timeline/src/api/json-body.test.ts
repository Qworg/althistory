import { describe, it, expect } from 'vitest';
import request from 'supertest';
import express from 'express';
import { createJsonBodyParser } from '@/index';
import { errorHandler } from '@/api/middleware';

/**
 * The body parser the application really mounts, behind the real error
 * handler. Route tests build their own `express.json()`, so they never saw
 * that the application's parser answered a malformed or empty JSON body with
 * a 500.
 */
function app() {
  const server = express();
  server.use(createJsonBodyParser());
  server.post('/echo', (req, res) => {
    res.status(200).json({ body: req.body });
  });
  server.use(errorHandler);
  return server;
}

describe('the application JSON body parser', () => {
  it('answers a malformed JSON body with 400, not 500', async () => {
    const response = await request(app())
      .post('/echo')
      .set('Content-Type', 'application/json')
      .send('{ not json')
      .expect(400);
    expect(response.body.error).toBeDefined();
  });

  it('says what was wrong with the body, with a request id to quote (#86)', async () => {
    for (const body of ['{ not json', 'null']) {
      const response = await request(app())
        .post('/echo')
        .set('Content-Type', 'application/json')
        .send(body)
        .expect(400);
      expect(response.body.error.code).toBe('INVALID_JSON');
      expect(response.body.error.message).toMatch(/^The request body is not a JSON object or array/);
      expect(response.body.error.requestId).toMatch(/^req_/);
    }

    const tooBig = await request(app())
      .post('/echo')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ text: 'x'.repeat(11 * 1024 * 1024) }))
      .expect(413);
    expect(tooBig.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(tooBig.body.error.message).toMatch(/larger than the server accepts/);
    expect(tooBig.body.error.requestId).toMatch(/^req_/);
  });

  it('accepts a JSON POST with an empty body', async () => {
    const response = await request(app())
      .post('/echo')
      .set('Content-Type', 'application/json')
      .send('')
      .expect(200);
    expect(response.body.body).toEqual({});
  });

  it('parses a well-formed body', async () => {
    const response = await request(app()).post('/echo').send({ a: 1 }).expect(200);
    expect(response.body.body).toEqual({ a: 1 });
  });
});
