/**
 * DNS rebinding against a local server.
 *
 * A page on `http://attacker.example:3000` whose name is re-pointed at
 * 127.0.0.1 is same-origin with the server as far as the browser knows, so it
 * could read and write the keyless entity routes. Only `Host` gives it away;
 * a local server refuses any it does not answer for.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import type express from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Application } from '@/index';
import { cleanupContainer } from '@/container';
import { createHostAllowlist, hostnameOf, isAllowedHost, parseAllowedHosts, patternEntries } from './hostAllowlist';

const ADMIN_KEY = 'ak_host_allowlist_admin_key';

function expressApp(application: Application): express.Application {
  return (application as unknown as { app: express.Application }).app;
}

describe('isAllowedHost', () => {
  const none = parseAllowedHosts(undefined);

  it('answers localhost and IP addresses, whatever the port', () => {
    for (const host of [
      'localhost',
      'localhost:3000',
      'LOCALHOST:5173',
      'localhost.:3000',
      '127.0.0.1',
      '127.0.0.1:3000',
      '[::1]',
      '[::1]:3000',
      '100.101.102.103:5173',
      '192.168.1.20:3000',
    ]) {
      expect(isAllowedHost(host, none), host).toBe(true);
    }
  });

  it('refuses any other name, and a Host that is not one', () => {
    for (const host of [
      'attacker.example',
      'attacker.example:3000',
      '127.0.0.1.nip.io:3000',
      'localhost.attacker.example',
      'sub.localhost:3000',
      'localhost:abc',
      '[::1',
      '[::1]x',
    ]) {
      expect(isAllowedHost(host, none), host).toBe(false);
    }
  });

  it('answers a request with no Host (HTTP/1.0); a browser always sends one', () => {
    expect(isAllowedHost(undefined, none)).toBe(true);
  });

  it('answers the names API_ALLOWED_HOSTS lists, and any for *', () => {
    const listed = parseAllowedHosts(' Box.Tailnet.ts.net , box:5173,');
    expect(listed).toEqual(['box.tailnet.ts.net', 'box']);
    expect(isAllowedHost('box.tailnet.ts.net:5173', listed)).toBe(true);
    expect(isAllowedHost('box', listed)).toBe(true);
    expect(isAllowedHost('attacker.example', listed)).toBe(false);
    expect(isAllowedHost('attacker.example', parseAllowedHosts('box,*'))).toBe(true);
  });

  it('matches listed names exactly: a suffix is not a pattern, and saying one is warned about', () => {
    const listed = parseAllowedHosts('*.ts.net,.tailnet.ts.net,box.tailnet.ts.net');
    expect(isAllowedHost('other.tailnet.ts.net', listed)).toBe(false);
    expect(isAllowedHost('box.tailnet.ts.net', listed)).toBe(true);
    expect(patternEntries('*.ts.net, .tailnet.ts.net ,box,*')).toEqual(['*.ts.net', '.tailnet.ts.net']);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      createHostAllowlist('*.ts.net,box');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('*.ts.net'));
      warn.mockClear();
      createHostAllowlist('box,*');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('reads the name out of a Host value', () => {
    expect(hostnameOf('Example.COM:80')).toBe('example.com');
    expect(hostnameOf('[2001:db8::1]:8080')).toBe('2001:db8::1');
    expect(hostnameOf('')).toBeUndefined();
  });
});

describe('a local server and DNS rebinding', () => {
  let app: Application;
  let testDataDir: string;
  let graphId: string;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    testDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'host-allowlist-'));
    const env: Record<string, string | undefined> = {
      LOCAL_EXECUTION_ENABLED: 'true',
      LOCAL_DATA_DIR: testDataDir,
      LOCAL_GRAPH_FILE: 'host-allowlist-graph.json',
      LOCAL_BACKUP_ENABLED: 'false',
      LOCAL_MAX_MEMORY_MB: '64',
      ADMIN_API_KEY: ADMIN_KEY,
      API_AUTH_REQUIRED: 'false',
      API_ALLOWED_HOSTS: 'box.tailnet.ts.net',
    };
    for (const [name, value] of Object.entries(env)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
    app = new Application();
    await app.initialize();

    const created = await request(expressApp(app))
      .post('/api/graphs')
      .set('X-API-Key', ADMIN_KEY)
      .send({ name: 'victim' })
      .expect(201);
    graphId = created.body.data.id;
  });

  afterAll(async () => {
    await cleanupContainer();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fs.rm(testDataDir, { recursive: true, force: true });
  });

  // What a rebound page sends: its own name in Host, and a browser that
  // believes the request is same-origin.
  const rebound = (req: request.Test) =>
    req
      .set('Host', 'attacker.example:3000')
      .set('Origin', 'http://attacker.example:3000')
      .set('Sec-Fetch-Site', 'same-origin')
      .set('X-Graph-Id', graphId);

  it('refuses a keyless write from a rebound page with 421', async () => {
    const response = await rebound(request(expressApp(app)).post('/api/events')).send({
      description: 'written by a rebound page',
      actor: 'Mallory',
      target: 'Victim',
      timestamp: '1900-01-01T00:00:00Z',
    });
    expect(response.status).toBe(421);
    expect(response.body.error.code).toBe('UNKNOWN_HOST');

    const events = await request(expressApp(app)).get('/api/events').set('X-Graph-Id', graphId).expect(200);
    expect(events.body.data).toEqual([]);
  });

  it('refuses a keyless read from a rebound page, and every other path', async () => {
    expect((await rebound(request(expressApp(app)).get('/api/events'))).status).toBe(421);
    expect((await rebound(request(expressApp(app)).get('/health'))).status).toBe(421);
    expect((await rebound(request(expressApp(app)).get('/'))).status).toBe(421);
  });

  it('still answers localhost (the Vite proxy sends localhost:3000), IPs and the listed names', async () => {
    for (const host of ['localhost:3000', '127.0.0.1:3000', '[::1]:3000', 'box.tailnet.ts.net:3000']) {
      const response = await request(expressApp(app)).get('/api/events').set('Host', host).set('X-Graph-Id', graphId);
      expect(response.status, host).toBe(200);
    }
  });
});
