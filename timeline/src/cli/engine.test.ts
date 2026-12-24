/**
 * @vitest-environment node
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import express from 'express';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { ExecutionContext, ALLOW_DIRECT_ENV } from './engine/ExecutionContext';
import { DirectEngine } from './engine/DirectEngine';
import { RemoteEngine } from './engine/RemoteEngine';
import { ExitCode, ValidationErrorCLI, NotFoundErrorCLI } from './utils/exitCodes';
import { NO_APP_ADDRESS, noApp } from '@/test/noApp';

describe('CLI ExecutionContext and Engine Selection', () => {
  it('instantiates DirectEngine when --direct flag is provided', async () => {
    // Not the default address: an app the developer runs on port 3000 would refuse --direct.
    const ctx = new ExecutionContext({ direct: true }, noApp);
    const engine = await ctx.getEngine();
    expect(engine.mode).toBe('direct');
    expect(engine).toBeInstanceOf(DirectEngine);
  });

  it('instantiates RemoteEngine when explicit --url is provided', async () => {
    const ctx = new ExecutionContext({ url: 'http://custom-host:8080', apiKey: 'test-key' });
    const engine = await ctx.getEngine();
    expect(engine.mode).toBe('remote');
    expect(engine).toBeInstanceOf(RemoteEngine);
  });

  it('DirectEngine can check health and report stats', async () => {
    const engine = new DirectEngine();
    const health = await engine.getHealth();
    expect(health.status).toBe('healthy');
    expect(health.executionMode).toBe('direct');
    expect(typeof health.uptimeSeconds).toBe('number');
  });

  it('DirectEngine lists the other graphs when the newest version of one is damaged', async () => {
    const engine = new DirectEngine();
    const event = { description: 'An event', timestamp: '1800-01-01T00:00:00Z' };
    const sound = await engine.createGraph('Sound');
    await engine.createEvent(sound.id, event);
    const damaged = await engine.createGraph('Damaged');
    await engine.createEvent(damaged.id, event);
    const newest = (await engine.getGraph(damaged.id)).currentVersion.replace(/^v/, '');
    const file = path.join(process.env.LOCAL_DATA_DIR as string, 'graphs', damaged.id, 'versions', `${newest}.json`);
    expect(fs.existsSync(file)).toBe(true);
    fs.writeFileSync(file, '');

    const versions = new Map((await engine.listGraphs()).map((graph) => [graph.id, graph.currentVersion]));
    expect(versions.get(damaged.id)).toBe('unknown');
    expect(versions.get(sound.id)).toMatch(/^v\d+$/);
    expect((await engine.getGraph(damaged.id)).name).toBe('Damaged');
  });

  it('validates exit codes mapping correctly', () => {
    const valErr = new ValidationErrorCLI('Time invalid');
    expect(valErr.exitCode).toBe(ExitCode.VALIDATION_FAILED);

    const notFound = new NotFoundErrorCLI('Graph missing');
    expect(notFound.exitCode).toBe(ExitCode.NOT_FOUND);
  });
});

describe('--direct beside a running app', () => {
  let app: Server | undefined;

  afterEach(async () => {
    delete process.env[ALLOW_DIRECT_ENV];
    if (app) await new Promise<void>((resolve) => app?.close(() => resolve()));
    app = undefined;
  });

  /** An app that answers /health as althistory does. */
  async function runningApp(): Promise<string> {
    const stand = express();
    stand.get('/health', (_req, res) => {
      res.status(503).json({ status: 'degraded', services: { graphService: true } });
    });
    app = stand.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => app?.once('listening', () => resolve()));
    return `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  }

  it('refuses to be a second writer, and says to run without --direct', async () => {
    const address = await runningApp();
    const ctx = new ExecutionContext({ direct: true }, { appAddresses: [address] });
    await expect(ctx.getEngine()).rejects.toMatchObject({
      code: 'APP_RUNNING',
      message: expect.stringContaining(`running at ${address}`),
    });
    await expect(ctx.getEngine()).rejects.toThrow(/without --direct/);
  });

  it('runs in process when no app answers', async () => {
    const ctx = new ExecutionContext({ direct: true }, { appAddresses: [NO_APP_ADDRESS] });
    expect((await ctx.getEngine()).mode).toBe('direct');
  });

  it('is not fooled by another program on the port', async () => {
    const stand = express();
    stand.get('/health', (_req, res) => res.json({ status: 'ok' }));
    app = stand.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => app?.once('listening', () => resolve()));
    const address = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    const ctx = new ExecutionContext({ direct: true }, { appAddresses: [address] });
    expect((await ctx.getEngine()).mode).toBe('direct');
  });

  it('can be allowed, for an app that keeps its data elsewhere', async () => {
    const address = await runningApp();
    process.env[ALLOW_DIRECT_ENV] = '1';
    const ctx = new ExecutionContext({ direct: true }, { appAddresses: [address] });
    expect((await ctx.getEngine()).mode).toBe('direct');
  });

  it('works through the app by default when one answers', async () => {
    const address = await runningApp();
    const ctx = new ExecutionContext({}, { appAddresses: [address] });
    expect((await ctx.getEngine()).mode).toBe('remote');
  });
});

describe('an engine that follows the app (the MCP server)', () => {
  let app: Server | undefined;
  afterEach(async () => {
    delete process.env[ALLOW_DIRECT_ENV];
    if (app) await new Promise<void>((resolve) => app?.close(() => resolve()));
    app = undefined;
  });

  /** Whether the app at the address `freeAddress` gave has started (see `startApp`). */
  let appStarted = false;

  /**
   * Where an app will answer, once started. The port is held from now on, so
   * nothing else can take it before the app starts (releasing it and listening
   * again later raced other test files for it: EADDRINUSE); until `startApp`,
   * every connection is dropped, which a probe reads as no app.
   */
  async function freeAddress(): Promise<{ address: string }> {
    appStarted = false;
    const stand = express();
    stand.get('/health', (_req, res) => {
      res.status(503).json({ status: 'degraded', services: { graphService: true } });
    });
    app = createServer(stand);
    app.on('connection', (socket) => {
      if (!appStarted) socket.destroy();
    });
    app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => app?.once('listening', () => resolve()));
    return { address: `http://127.0.0.1:${(app.address() as AddressInfo).port}` };
  }

  /** The app starts answering at the address `freeAddress` gave. */
  function startApp(): void {
    appStarted = true;
  }

  it('starts on the files and works through the app once one starts later', async () => {
    const { address } = await freeAddress();
    const ctx = new ExecutionContext({}, { appAddresses: [address], reprobeMs: 0 });
    const engine = await ctx.getFollowingEngine();
    expect(engine.mode).toBe('direct');
    startApp();
    // The next call looks again and hands over; the mode follows.
    await engine.getHealth().catch(() => undefined);
    expect(engine.mode).toBe('remote');
    expect((await ctx.getEngine()).mode).toBe('remote');
  });

  it('does not probe on every call while it keeps finding nothing', async () => {
    const { address } = await freeAddress();
    const ctx = new ExecutionContext({}, { appAddresses: [address], reprobeMs: 60_000 });
    const engine = await ctx.getFollowingEngine();
    await engine.getHealth();
    startApp();
    await engine.getHealth();
    expect(engine.mode).toBe('direct');
  });

  it('refuses writes under --direct once an app starts, rather than becoming a second writer', async () => {
    const { address } = await freeAddress();
    const ctx = new ExecutionContext({ direct: true }, { appAddresses: [address], reprobeMs: 0 });
    const engine = await ctx.getFollowingEngine();
    expect((await engine.getHealth()).executionMode).toBe('direct');
    startApp();
    await expect(engine.listGraphs()).rejects.toMatchObject({ code: 'APP_RUNNING' });
  });

  /** The live file the app would load for a graph the first time it touched it. */
  function liveFile(graphId: string): string {
    return path.join(process.env.LOCAL_DATA_DIR as string, 'graphs-live', `${graphId}.json`);
  }
  function eventsOnDisk(graphId: string): string[] {
    const file = liveFile(graphId);
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      nodes: Record<string, { properties?: { description?: string } }>;
    };
    return Object.values(parsed.nodes)
      .map((node) => node.properties?.description)
      .filter((description): description is string => typeof description === 'string');
  }

  it('keeps the files as current as its memory, so an app that starts later reads what the agent wrote', async () => {
    const { address } = await freeAddress();
    const ctx = new ExecutionContext({}, { appAddresses: [address], reprobeMs: 60_000, flushMs: 0 });
    const engine = await ctx.getFollowingEngine();
    const graph = await engine.createGraph('Written before the app');
    await engine.createEvent(graph.id, {
      description: 'Agent event before the app',
      timestamp: '1800-01-01T00:00:00Z',
    });
    // The app starts and loads the graph from the file now: the event is there.
    startApp();
    expect(eventsOnDisk(graph.id)).toContain('Agent event before the app');
    await ctx.shutdown();
  });

  it('keeps a write that lands just before the handover', async () => {
    const { address } = await freeAddress();
    const ctx = new ExecutionContext({}, { appAddresses: [address], reprobeMs: 0, flushMs: 0 });
    const engine = await ctx.getFollowingEngine();
    const graph = await engine.createGraph('Handover keeps writes');
    await engine.createEvent(graph.id, { description: 'Written while direct', timestamp: '1801-01-01T00:00:00Z' });
    startApp();
    // The app has now read the file; the handover runs on the next call.
    const seenByApp = eventsOnDisk(graph.id);
    await engine.getHealth().catch(() => undefined);
    expect(engine.mode).toBe('remote');
    expect(seenByApp).toContain('Written while direct');
    expect(eventsOnDisk(graph.id)).toContain('Written while direct');
  });

  it('waits for a direct call still running before it hands over', async () => {
    const { address } = await freeAddress();
    const ctx = new ExecutionContext({}, { appAddresses: [address], reprobeMs: 0, flushMs: 0 });
    const engine = await ctx.getFollowingEngine();
    const graph = await engine.createGraph('Slow call during handover');

    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const original = DirectEngine.prototype.createEvent;
    let entered: () => void = () => undefined;
    const running = new Promise<void>((resolve) => (entered = resolve));
    vi.spyOn(DirectEngine.prototype, 'createEvent').mockImplementation(async function (this: DirectEngine, ...args) {
      entered();
      await gate;
      return original.apply(this, args);
    });
    const shutdown = vi.spyOn(DirectEngine.prototype, 'shutdown');
    try {
      const slow = engine.createEvent(graph.id, { description: 'Slow event', timestamp: '1802-01-01T00:00:00Z' });
      await running;
      startApp();
      // A second call finds the app and starts the handover; the slow call is still running.
      const next = engine.getHealth().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(shutdown).not.toHaveBeenCalled();
      expect(engine.mode).toBe('direct');
      release();
      await expect(slow).resolves.toMatchObject({ description: 'Slow event' });
      await next;
      expect(engine.mode).toBe('remote');
      expect(shutdown).toHaveBeenCalled();
      expect(eventsOnDisk(graph.id)).toContain('Slow event');
    } finally {
      release();
      vi.restoreAllMocks();
    }
  });

  it('saves the files while a long direct call is still running', async () => {
    const { address } = await freeAddress();
    const ctx = new ExecutionContext({}, { appAddresses: [address], reprobeMs: 60_000, flushMs: 20 });
    const engine = await ctx.getFollowingEngine();
    const graph = await engine.createGraph('Long call');
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const original = DirectEngine.prototype.listEvents;
    vi.spyOn(DirectEngine.prototype, 'listEvents').mockImplementation(async function (this: DirectEngine, ...args) {
      await this.createEvent(graph.id, { description: 'Written mid-call', timestamp: '1803-01-01T00:00:00Z' });
      await gate;
      return original.apply(this, args);
    });
    try {
      const long = engine.listEvents(graph.id);
      await vi.waitFor(() => expect(eventsOnDisk(graph.id)).toContain('Written mid-call'), { timeout: 2000 });
      release();
      await long;
    } finally {
      release();
      vi.restoreAllMocks();
      await ctx.shutdown();
    }
  });

  it('leaves an explicit --url alone', async () => {
    const ctx = new ExecutionContext({ url: 'http://custom-host:8080' }, { reprobeMs: 0 });
    expect((await ctx.getFollowingEngine()).mode).toBe('remote');
  });
});
