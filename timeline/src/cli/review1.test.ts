/**
 * @vitest-environment node
 */

/**
 * The first review of the bug-bash fixes: what the CLI and MCP do against a real
 * app (in this process) and in direct mode.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { processorMs } from '@/test/processorMs';
import express from 'express';
import * as http from 'http';
import { AddressInfo } from 'net';
import { spawnSync } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { errorHandler, injectContainer } from '@/api/middleware';
import { noApp } from '@/test/noApp';
import { DirectEngine } from './engine/DirectEngine';
import { RemoteEngine } from './engine/RemoteEngine';
import type { IEngine } from './engine/IEngine';
import { McpServer } from './mcp/McpServer';
import { MCP_TOOLS } from './mcp/toolDefinitions';
import { findPaths } from './utils/causalPaths';
import { ExitCode } from './utils/exitCodes';
import { runCLI } from './index';
import type { Permission } from '@/models/ApiKey';

const TEXT =
  'On 4 July 1776, the Congress adopted the Declaration. On 19 October 1781, Washington defeated Cornwallis.';

async function cli(args: string[]) {
  const out: string[] = [];
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const code = await runCLI(['node', 'althistory', ...args], noApp);
    return { code, body: JSON.parse(out.join('')) };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

async function tool(engine: IEngine, name: string, args: Record<string, unknown>) {
  const raw = await new McpServer(engine).handleMessage(
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  );
  const { result } = JSON.parse(raw!);
  const text = result.content[0].text as string;
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {
    // Plain text.
  }
  return { isError: Boolean(result.isError), text, data };
}

describe('the first review of the CLI fixes', () => {
  let container: Container;
  let server: http.Server;
  let url: string;
  let dataDir: string;
  let direct: DirectEngine;
  let remote: RemoteEngine;
  let adminKey: string;

  const limits = {
    requestsPerMinute: 100000,
    requestsPerHour: 1000000,
    requestsPerDay: 10000000,
    batchSizeLimit: 1000,
  };
  const keyFor = async (permissions: Permission[], allowedGraphs: string[] | '*' = '*') =>
    (await container.authService.createApiKey({ name: 'r1', permissions, allowedGraphs, rateLimit: limits })).key;
  const names = async () => (await direct.listGraphs()).map((g) => g.name);

  beforeAll(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-review1-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = dataDir;
    process.env.LOCAL_GRAPH_FILE = 'cli-review1-graph.json';
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    adminKey = await keyFor(['admin']);
    // Loaded now: `routes.ts` reads its data directory when it loads.
    const { apiRouter } = await import('@/api/routes');
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use(injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);
    server = await new Promise<http.Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    // The tests that spawn a CLI block this process past the default, and the
    // next request would find its kept-alive socket reset.
    server.keepAliveTimeout = 120_000;
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    direct = new DirectEngine();
    remote = new RemoteEngine(url, adminKey);
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await cleanupContainer();
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  describe.each([['direct'], ['remote']])('arc parents, %s (finding 1)', (mode) => {
    const engine = (): IEngine => (mode === 'direct' ? direct : remote);

    it('moves an arc under another and out again, and refuses an unknown parent and a cycle', async () => {
      const graphId = (await direct.createGraph(`Arcs ${mode}`)).id;
      const arc = (name: string, startTime: string, endTime: string) =>
        engine().createArc(graphId, { name, startTime, endTime });
      const outer = await arc('outer', '1900', '1990');
      const inner = await arc('inner', '1910', '1920');

      const moved = await engine().updateArc(graphId, inner.id, { parentArcId: outer.id });
      expect(moved).toMatchObject({ parentArcId: outer.id, level: 1 });
      expect((await engine().getArc(graphId, inner.id)).parentArcId).toBe(outer.id);

      await expect(engine().updateArc(graphId, outer.id, { parentArcId: inner.id })).rejects.toMatchObject({
        exitCode: ExitCode.VALIDATION_FAILED,
      });
      await expect(engine().updateArc(graphId, inner.id, { parentArcId: 'nope' })).rejects.toThrow(/nope|parent/i);
      expect((await engine().getArc(graphId, inner.id)).parentArcId).toBe(outer.id);

      const removed = await tool(engine(), 'althistory_update_arc', { graphId, arcId: inner.id, removeParent: true });
      expect(removed.isError).toBe(false);
      const after = await engine().getArc(graphId, inner.id);
      expect(after.parentArcId).toBeUndefined();
      expect(after.level).toBe(0);
    });
  });

  describe('approving into a new graph (findings 2 and 3)', () => {
    const stage = async (engine: RemoteEngine) =>
      (await engine.ingestText(undefined, TEXT, { mode: 'pattern' })).pendingReview!.jobId;

    it('is done by the app, with nothing left empty', async () => {
      const engine = new RemoteEngine(url, await keyFor(['ingest', 'write:graphs']));
      const result = await engine.approveIngestion(await stage(engine), { graphName: 'Approved' });
      expect(result.imported.events).toBe(2);
      expect(await direct.listEvents(result.graphId)).toHaveLength(2);
    });

    it('is refused for a key limited to certain graphs, which could not open it (#178)', async () => {
      const own = (await direct.createGraph('Own')).id;
      const limited = new RemoteEngine(url, await keyFor(['ingest', 'write:graphs'], [own]));
      const jobId = await stage(limited);
      await expect(limited.approveIngestion(jobId, { graphName: 'Limited approval' })).rejects.toThrow(
        /limited to certain graphs/
      );
      expect(await names()).not.toContain('Limited approval');
      // The review is still there, for a graph the key may open.
      expect((await limited.approveIngestion(jobId, { graphId: own })).imported.events).toBe(2);
    });

    it('takes the permission creating a graph takes, and makes none without it', async () => {
      const engine = new RemoteEngine(url, await keyFor(['ingest']));
      await expect(engine.approveIngestion(await stage(engine), { graphName: 'Not allowed' })).rejects.toThrow(
        /write:graphs/
      );
      expect(await names()).not.toContain('Not allowed');
    });

    it('keeps the graph when the answer is lost', async () => {
      // Passes everything on, and hangs up instead of answering an approval.
      const proxy = http.createServer((req, res) => {
        const forward = http.request(url + req.url, { method: req.method, headers: req.headers }, (answer) => {
          if (req.url!.endsWith('/approve')) {
            answer.resume();
            answer.on('end', () => req.socket.destroy());
            return;
          }
          res.writeHead(answer.statusCode!, answer.headers);
          answer.pipe(res);
        });
        req.pipe(forward);
      });
      await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
      const engine = new RemoteEngine(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, adminKey);
      try {
        await expect(engine.approveIngestion(await stage(engine), { graphName: 'Answer lost' })).rejects.toThrow(
          /may have been written/
        );
        const made = (await direct.listGraphs()).find((g) => g.name === 'Answer lost');
        expect(await direct.listEvents(made!.id)).toHaveLength(2);
      } finally {
        proxy.closeAllConnections();
        proxy.close();
      }
    });

    it('shows which rows are selected (finding 10)', async () => {
      const review = await remote.getIngestionReview(await stage(remote));
      expect(review.events.map((e) => typeof e.selected)).toEqual(['boolean', 'boolean']);
    });
  });

  it('lets a kept event go of a dropped arc, and the branch still re-imports (finding 5)', async () => {
    const graphId = (await direct.createGraph('Branch arcs')).id;
    const late = await direct.createArc(graphId, { name: 'late', startTime: '1950', endTime: '1960' });
    const event = (description: string, timestamp: string) =>
      direct.createEvent(graphId, { description, timestamp, actor: 'A', target: 'B' });
    const stray = await event('stray', '1920');
    await direct.assignEventToArc(graphId, stray.id, late.id).catch(async () => {
      // Refused outside the arc's span: written as older data holds it.
      const scoped = await container.graphScopedRepositories(graphId);
      const updated = await scoped.eventRepository.update(stray.id, { metadata: { arcId: late.id } });
      await container.graphWriteVersioningService.recordEvent(graphId, updated!, 'update');
    });
    const pivot = await event('pivot', '1930');
    const branch = await direct.generateBranch({
      sourceGraphId: graphId,
      divergeAtEventId: pivot.id,
      counterfactualPrompt: 'another way',
      branchName: 'Alt',
    });
    expect((await direct.getEvent(branch.graphId, stray.id)).metadata?.arcId).toBeUndefined();
    expect((await direct.validateGraph(branch.graphId)).valid).toBe(true);
    const exported = (await direct.exportGraph(branch.graphId)).content!;
    const held = JSON.parse(exported).data.events.find((e: { id: string }) => e.id === stray.id);
    expect(held.metadata?.arcId).toBeUndefined();
    const copy = await direct.importGraph(exported);
    // Only what any hand-written graph is told: nothing about a reference that leads nowhere.
    expect((copy as { warnings?: string[] }).warnings?.filter((w) => !/provenance/i.test(w)) ?? []).toEqual([]);
  });

  describe('ids in URLs (finding 7)', () => {
    it('refuses an id that would name another route, and deletes nothing', async () => {
      const graphId = (await direct.createGraph('Ids')).id;
      const kept = await direct.createEvent(graphId, { description: 'kept', timestamp: '1900' });
      for (const call of [
        () => remote.deleteGraph(`../events/${kept.id}`),
        () => remote.rollbackGraph(`../graphs/${graphId}`, '0'),
        () => remote.listVersions('..'),
        () => remote.branchGraph(`${graphId}/..`, 'x'),
        () => remote.deleteEvent(graphId, '..'),
      ]) {
        await expect(call()).rejects.toThrow(/Unsafe/);
      }
      expect(await direct.listEvents(graphId)).toHaveLength(1);
    });

    it.each(['deleteGraph', 'getGraph', 'listVersions'] as const)('refuses it in direct mode too: %s', async (call) => {
      await expect(direct[call]('../graphs/x')).rejects.toThrow(/Unsafe graph id/);
    });
  });

  it('leaves grouping to the engine that runs an MCP ingest (finding 8)', async () => {
    let seen: Record<string, unknown> = {};
    // Says "direct" when asked, as the following engine does before it has found the app.
    const engine = {
      mode: 'direct',
      ingestText: async (_g: unknown, _t: unknown, options: Record<string, unknown>) => {
        seen = options;
        return {};
      },
    } as unknown as IEngine;
    await tool(engine, 'althistory_ingest_text', { text: 't' });
    expect(seen.groupArcs).toBeUndefined();
    expect(seen.inferCauses).toBeUndefined();
    expect(seen.enrichByDefault).toBe(true);
    const sent = await tool(remote, 'althistory_ingest_text', { text: TEXT, mode: 'pattern' });
    expect(sent.isError).toBe(false);
    const grouped = await direct.ingestText(undefined, TEXT, { mode: 'pattern', enrichByDefault: true, dryRun: true });
    expect(grouped.arcsCreated).toBeGreaterThan(0);
    const schema = MCP_TOOLS.find((t) => t.name === 'althistory_ingest_text')!.inputSchema.properties;
    expect([schema.groupArcs.default, schema.inferCauses.default]).toEqual([undefined, undefined]);
  });

  it('refuses a bare fragment through the app rather than failing (finding 9)', async () => {
    await expect(remote.importGraph('{"events":[{"id":"e"}]}')).rejects.toMatchObject({
      exitCode: ExitCode.VALIDATION_FAILED,
    });
  });

  it('takes a rollback version as a JSON number (finding 12)', async () => {
    const graphId = (await direct.createGraph('Numbered')).id;
    await direct.createEvent(graphId, { description: 'one', timestamp: '1900' });
    await direct.createEvent(graphId, { description: 'two', timestamp: '1901' });
    const out = await tool(direct, 'althistory_rollback_graph', { graphId, version: 0 });
    expect(out.isError).toBe(false);
    expect(await direct.listEvents(graphId)).toHaveLength(1);
  });

  it('counts the links it passes over as work (finding 13)', () => {
    // A chain whose every event also has 600 links that lead nowhere.
    const links = [];
    for (let i = 0; i < 900; i++) {
      for (let j = 0; j < 600; j++) links.push({ causeId: `c${i}`, effectId: `dead${j}` });
      links.push({ causeId: `c${i}`, effectId: `c${i + 1}` });
    }
    expect(findPaths(links, 'c0', 'c900', 900)).toMatchObject({ count: 0, truncated: true });
  });

  it("collects one event's many links in linear time (finding 13)", async () => {
    const links = Array.from({ length: 100_000 }, (_, i) => ({ causeId: 's', effectId: `dead${i}` }));
    expect(await processorMs(() => findPaths(links, 's', 't'))).toBeLessThan(5000);
  }, 120_000);

  it('writes all of a long answer into a pipe before exiting (finding 14)', () => {
    // A shell pipe read late, so the writer finds it full: `spawn`'s own stdio does not.
    const run = spawnSync(
      'sh',
      ['-c', 'node_modules/.bin/ts-node -r tsconfig-paths/register src/cli/index.ts schema | { sleep 15; cat; }'],
      { encoding: 'utf8', env: { ...process.env, TS_NODE_TRANSPILE_ONLY: 'true' }, maxBuffer: 10_000_000 }
    );
    expect(run.stdout.length).toBeGreaterThan(65_536);
    expect(() => JSON.parse(run.stdout)).not.toThrow();
  }, 90_000);

  it('describes a calendar in the tool itself, not by a file in the repository (finding 15)', () => {
    expect(JSON.stringify(MCP_TOOLS)).not.toContain('docs/specs');
  });

  describe('the second review', () => {
    it('refuses graphName with mode "create-new", and makes no graph', async () => {
      const job = (await remote.ingestText(undefined, TEXT, { mode: 'pattern' })).pendingReview!.jobId;
      const res = await fetch(`${url}/api/ingest/jobs/${job}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': adminKey },
        body: JSON.stringify({ graphName: 'Twice', mode: 'create-new' }),
      });
      expect(res.status).toBe(400);
      expect(await names()).not.toContain('Twice');
    });

    it('answers a second approval as a refusal, with the reason', async () => {
      const job = (await remote.ingestText(undefined, TEXT, { mode: 'pattern' })).pendingReview!.jobId;
      await remote.approveIngestion(job, { graphName: 'Once' });
      await expect(remote.approveIngestion(job, { graphName: 'Again' })).rejects.toMatchObject({
        exitCode: ExitCode.VALIDATION_FAILED,
        message: expect.stringContaining('not awaiting review'),
      });
    });

    it('says in a direct ingest which years had no era written', async () => {
      const text = 'In 451, Attila invaded Gaul.';
      const without = await direct.ingestText(undefined, text, { mode: 'pattern', dryRun: true });
      expect(without.eventsCreated).toBe(0);
      expect(without.leftOut).toMatchObject({ eraAssumed: 1 });

      const asked = { mode: 'pattern' as const, dryRun: true, includeAssumedEra: true };
      const result = await direct.ingestText(undefined, text, asked);
      expect(result.entities.events[0]!.metadata).toMatchObject({ eraAssumed: 'AD' });
      expect(result.leftOut).toBeUndefined();
      await expect(remote.ingestText(undefined, text, asked)).rejects.toThrow(/includeAssumedEra/);
    });

    it('never starts a generated history at a year whose era was assumed', async () => {
      const draft = await direct.generateTimeline({
        premise: 'Another vote',
        divergencePoint: 'Gore wins Florida by 537 in 2000',
        dryRun: true,
      });
      expect(JSON.stringify(draft)).toContain('"2000-01-01');
      expect(JSON.stringify(draft)).not.toContain('"0537-');
      await expect(
        direct.generateTimeline({ premise: 'A', divergencePoint: 'In 451, Attila dies', dryRun: true })
      ).rejects.toThrow(/BC or AD.*start date/s);
    });

    it('takes a fragment through the app as it does directly', async () => {
      const event = (id: string, year: number) => ({
        id,
        description: id,
        actor: 'A',
        target: 'B',
        timestamp: `${year}-01-01T00:00:00.000Z`,
      });
      const link = { cause_event_id: 'f1', effect_event_id: 'f2', weight: 1, evidence: 'why' };
      const fragment = JSON.stringify({
        data: {
          events: [event('f1', 1900), event('f2', 1901)],
          causalRelationships: [{ ...link, relationship_type: 'direct', confidence: 1, reasoning: 'why' }],
        },
      });
      for (const engine of [direct, remote] as IEngine[]) {
        const made = await engine.importGraph(fragment);
        expect(made.imported).toMatchObject({ events: 2, relationships: 1 });
        // Again into the same graph: the link without an id is the one it holds.
        await engine.importGraph(fragment, { graphId: made.graphId, strategy: 'overwrite' });
        expect(await direct.listCausalLinks(made.graphId)).toHaveLength(1);
      }
    });

    it('says nothing when the reader of its output has gone', () => {
      const run = spawnSync(
        'sh',
        ['-c', 'node_modules/.bin/ts-node -r tsconfig-paths/register src/cli/index.ts schema | head -c 10'],
        { encoding: 'utf8', env: { ...process.env, TS_NODE_TRANSPILE_ONLY: 'true' } }
      );
      expect(run.stdout).toHaveLength(10);
      expect(run.stderr).not.toContain('EPIPE');
    }, 60_000);
  });

  // Last: a CLI run shuts down the container the in-process app shares.
  it('takes an arc out of its parent with --no-parent', async () => {
    const graphId = (await direct.createGraph('No parent')).id;
    const outer = await direct.createArc(graphId, { name: 'o', startTime: '1900', endTime: '1990' });
    const inner = await direct.createArc(graphId, {
      name: 'i',
      startTime: '1910',
      endTime: '1920',
      parentArcId: outer.id,
    });
    const out = await cli(['arc', 'update', inner.id, '-g', graphId, '--no-parent', '--direct']);
    expect(out.code).toBe(ExitCode.SUCCESS);
    expect((await direct.getArc(graphId, inner.id)).parentArcId).toBeUndefined();
  });

  it('reads an integer flag as the number it checked (finding 11)', async () => {
    const out = await cli(['generate', 'timeline', '--world', 'w', '-n', '1e1', '--dry-run', '--direct']);
    expect(out.body.data.eventCount).toBe(10);
    const graphId = (await direct.createGraph('Limits')).id;
    expect((await cli(['graph', 'versions', graphId, '--limit', '1e300', '--direct'])).code).toBe(2);
    expect((await cli(['ingest', 'wikidata', '--limit', '1e300', '--direct'])).code).toBe(2);
  });

  it('takes a whole number of versions only', async () => {
    const graphId = (await direct.createGraph('Whole')).id;
    expect((await cli(['graph', 'versions', graphId, '--limit', '2.5', '--direct'])).code).toBe(2);
  });
});

describe('reviews after the ingest changes', () => {
  /** A stand-in for the app: records what an approval sends, and refuses it as after a restart. */
  async function app(answer: (path: string) => [number, unknown]) {
    const bodies: unknown[] = [];
    const server = await new Promise<http.Server>((resolve) => {
      const listening = http
        .createServer((req, res) => {
          let text = '';
          req.on('data', (chunk) => (text += chunk));
          req.on('end', () => {
            if (req.method === 'POST') bodies.push(JSON.parse(text));
            const [status, body] = answer(req.url!);
            res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
          });
        })
        .listen(0, '127.0.0.1', () => resolve(listening));
    });
    const engine = new RemoteEngine(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'ak_x');
    const close = () => {
      server.closeAllConnections();
      server.close();
    };
    return { engine, bodies, close };
  }

  it('confirms a repeat import only when asked, and says how', async () => {
    const message = 'may already have been imported: approve again with "confirmReimport": true.';
    const { engine, bodies, close } = await app(() => [409, { error: { code: 'INGESTION_JOB_STATE', message } }]);
    try {
      await expect(engine.approveIngestion('job-1', { graphId: 'g' })).rejects.toThrow(/--confirm-reimport/);
      await tool(engine, 'althistory_approve_ingestion', { jobId: 'job-1', graphId: 'g', confirmReimport: true });
      expect(bodies).toEqual([{}, { confirmReimport: true }]);
    } finally {
      close();
    }
  });

  it('shows in the review which years had no era written', async () => {
    const row = {
      tempId: 'e1',
      description: 'd',
      timestamp: '0451-01-01T00:00:00Z',
      eraAssumed: 'AD',
      selected: false,
    };
    const { engine, close } = await app((path) => [
      200,
      path.endsWith('/preview') ? { jobId: 'j', extraction: { events: [row] } } : { status: 'review' },
    ]);
    try {
      const review = await engine.getIngestionReview('j');
      expect(review.events[0]).toMatchObject({ selected: false, metadata: { eraAssumed: 'AD' } });
    } finally {
      close();
    }
  });
});
