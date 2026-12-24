/**
 * @vitest-environment node
 */

/**
 * Regressions for #160, #168 and #175: the CLI and the MCP server say what
 * happened, take only what was typed, and agree between their two engines.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import * as http from 'http';
import { AddressInfo } from 'net';
import { runCLI } from './index';
import { noApp } from '@/test/noApp';
import { ExitCode } from './utils/exitCodes';
import { DirectEngine } from './engine/DirectEngine';
import { RemoteEngine } from './engine/RemoteEngine';
import { McpServer } from './mcp/McpServer';
import { MCP_TOOLS } from './mcp/toolDefinitions';
import { MCP_PROMPTS, renderPrompt } from './mcp/prompts';

async function cli(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  try {
    const code = await runCLI(['node', 'althistory', ...args], noApp);
    const stdout = out.join('');
    let body: any;
    try {
      body = JSON.parse(stdout);
    } catch {
      body = undefined;
    }
    return { code, stdout, stderr: err.join(''), body };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

/** A stand-in for the app: answers the routes a test names, and records what was asked. */
async function fakeApp(routes: (app: express.Express) => void) {
  const requests: { method: string; path: string; body: any; graphId?: string }[] = [];
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    requests.push({ method: req.method, path: req.path, body: req.body, graphId: req.get('X-Graph-Id') });
    next();
  });
  routes(app);
  const server: http.Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return {
    requests,
    engine: new RemoteEngine(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('CLI and MCP bug bash regressions', () => {
  let engine: DirectEngine;
  let server: McpServer;
  let graphId: string;

  beforeEach(async () => {
    engine = new DirectEngine();
    graphId = (await engine.createGraph('Bug bash')).id;
    server = new McpServer(engine);
  });

  afterEach(async () => {
    await engine.deleteGraph(graphId).catch(() => undefined);
    await engine.shutdown();
  });

  const event = (description: string, year: number) =>
    engine.createEvent(graphId, { description, timestamp: `${year}-01-01`, actor: 'Rome', target: 'Gaul' });

  async function tool(name: string, args: Record<string, unknown>) {
    const raw = await server.handleMessage(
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

  describe('generate simulate through the app (#160)', () => {
    it('reads the run the daemon answers as JSON, and reports it', async () => {
      const app = await fakeApp((a) => {
        a.post('/api/inference/simulate', (req, res) => {
          res.json({
            success: true,
            data: {
              graphId: 'g1',
              steps: 1,
              dryRun: Boolean(req.body.dryRun),
              events: [{ id: 'e9', description: 'd', actor: 'a', target: 't', timestamp: '1901-01-01T00:00:00.000Z' }],
              relationships: [],
              pressures: [],
            },
          });
        });
      });
      try {
        const result = await app.engine.generateSimulate({ graphId: 'g1', steps: 1, dryRun: true });
        expect(result.events.map((e) => e.timestamp)).toEqual(['1901-01-01T00:00:00.000Z']);
      } finally {
        await app.close();
      }
    });
  });

  describe('graph rollback and versions (#160, #168)', () => {
    it('takes 2 or v2, refuses anything else, and leaves the graph alone when it refuses', async () => {
      await event('one', 100);
      await event('two', 101);
      const { versions } = await engine.listVersions(graphId);
      const before = versions[1].version;
      for (const bad of ['latest', 'abc', '2.9', '3abc', 'v', '']) {
        await expect(engine.rollbackGraph(graphId, bad)).rejects.toMatchObject({ exitCode: 2 });
      }
      expect(await engine.listEvents(graphId)).toHaveLength(2);
      const result = await engine.rollbackGraph(graphId, before);
      expect(result.restoredVersion).toBe(before);
      expect(await engine.listEvents(graphId)).toHaveLength(1);
    });

    it('reports the real current version, and lists versions from the CLI', async () => {
      // Versions count from v0: the third write is v2.
      await event('one', 100);
      await event('two', 101);
      await event('three', 102);
      const info = await cli(['graph', 'info', graphId, '--direct']);
      const listed = await cli(['graph', 'versions', graphId, '--direct']);
      expect(listed.body.data.total).toBeGreaterThanOrEqual(2);
      expect(info.body.data.currentVersion).toBe(listed.body.data.versions[0].version);
      expect(info.body.data.currentVersion).toBe('v2');
    });
  });

  describe('arguments are checked, not replaced (#160)', () => {
    it('reads "false" as false, so validation does not repair', async () => {
      await engine.createArc(graphId, { name: 'R', startTime: '1810', endTime: '1820' });
      const inside = await event('late', 1815);
      const arc = (await engine.listArcs(graphId))[0];
      await engine.assignEventToArc(graphId, inside.id, arc.id);
      await engine.updateEvent(graphId, inside.id, { timestamp: '1500' }).catch(() => undefined);
      const report = await tool('althistory_validate_graph', { graphId, autoRepair: 'false' });
      expect(report.isError).toBe(false);
      expect(report.data.repairsApplied ?? []).toEqual([]);
    });

    it('writes nothing for dryRun "false" read as false', async () => {
      const out = await tool('althistory_ingest_text', {
        graphId,
        text: 'On 4 July 1776 the Congress adopted the Declaration.',
        mode: 'pattern',
        dryRun: 'false',
      });
      expect(out.data.dryRun).toBe(false);
    });

    it.each([
      ['althistory_create_event', { description: 'x', timestamp: '1900', actor: { a: 1 } }, 'actor must be text'],
      ['althistory_generate_timeline', { world: 'w', eventCount: 'many' }, 'eventCount must be a whole number'],
      ['althistory_export_context', { format: 'yaml' }, 'format must be one of'],
      ['althistory_ingest_text', { text: 't', mode: 'banana' }, 'mode must be one of'],
      ['althistory_simulate_timeline', { domain: 'banana' }, 'domain must be one of'],
      ['althistory_validate_graph', { autoRepair: 'yes' }, 'autoRepair must be true or false'],
      ['althistory_validate_graph', { autorepair: true }, 'does not take "autorepair"'],
    ])('%s refuses %j', async (name, args, message) => {
      const out = await tool(name, { graphId: name === 'althistory_generate_timeline' ? undefined : graphId, ...args });
      expect(out.isError).toBe(true);
      expect(out.text).toContain(message);
    });

    it.each([
      [['export', 'GRAPH', '-f', 'yaml']],
      [['export', 'GRAPH', '-f', 'ndjson']],
      [['ingest', 'text', 'x', '--mode', 'banana']],
      [['ingest', 'text', 'x', '--provider', 'banana']],
      [['ingest', 'wikidata', '--preset', 'battles']],
      [['generate', 'timeline', '--world', 'w', '--style', 'banana']],
      [['generate', 'timeline', '--world', 'w', '-n', 'many']],
      [['import', '{}', '--strategy', 'banana']],
      [['graph', 'merge', 'GRAPH', 'GRAPH', '--strategy', 'banana']],
      [['causal', 'link', '-g', 'GRAPH', '-c', 'a', '-e', 'b', '-t', 'banana', '--evidence', 'why']],
    ])('refuses %j with exit 2', async (args) => {
      const out = await cli([...args.map((a) => (a === 'GRAPH' ? graphId : a)), '--direct']);
      expect(out.code).toBe(ExitCode.VALIDATION_FAILED);
      expect(out.body.error.code).toBe('VALIDATION_FAILED');
    });

    it('does not expand an arc that is not there', async () => {
      await event('one', 100);
      const out = await cli(['generate', 'expand', '-g', graphId, '-a', 'no-such-arc', '--direct']);
      expect(out.code).toBe(ExitCode.NOT_FOUND);
      expect(await engine.listEvents(graphId)).toHaveLength(1);
    });
  });

  describe('MCP editing tools (#168)', () => {
    it('corrects, unlinks, deletes and rolls back', async () => {
      const a = await event('a', 100);
      const b = await event('b', 101);
      await engine.createCausalLink(graphId, { causeId: a.id, effectId: b.id, reasoning: 'why' });
      const arc = await engine.createArc(graphId, { name: 'Age', startTime: '90', endTime: '200' });

      const updated = await tool('althistory_update_event', { graphId, eventId: b.id, description: 'b fixed' });
      expect(updated.data.description).toBe('b fixed');
      const renamed = await tool('althistory_update_arc', { graphId, arcId: arc.id, name: 'The Age' });
      expect(renamed.data.name).toBe('The Age');
      expect((await tool('althistory_list_events', { graphId })).data).toHaveLength(2);
      expect((await tool('althistory_list_arcs', { graphId })).data).toHaveLength(1);

      await tool('althistory_unlink_events', { graphId, causeId: a.id, effectId: b.id });
      expect(await engine.listCausalLinks(graphId)).toEqual([]);
      const versions = await tool('althistory_list_versions', { graphId });
      await tool('althistory_delete_event', { graphId, eventId: b.id });
      await tool('althistory_delete_arc', { graphId, arcId: arc.id });
      expect(await engine.listEvents(graphId)).toHaveLength(1);
      await tool('althistory_rollback_graph', { graphId, version: versions.data.versions[0].version });
      expect(await engine.listEvents(graphId)).toHaveLength(2);
      expect((await tool('althistory_delete_graph', { graphId })).isError).toBe(false);
      const record = await (await engine.getContainer()).graphRepository.findById(graphId);
      expect(record?.status ?? 'deleted').toBe('deleted');
    });

    it('marks what removes as destructive, and names only tools that exist in the prompts', () => {
      for (const name of ['delete_event', 'delete_arc', 'delete_graph', 'unlink_events', 'rollback_graph']) {
        const found = MCP_TOOLS.find((t) => t.name === `althistory_${name}`);
        expect(found?.annotations?.destructiveHint).toBe(true);
      }
      const names = MCP_TOOLS.map((t) => t.name);
      for (const prompt of MCP_PROMPTS) {
        for (const named of renderPrompt(prompt.name).text.match(/althistory_[a-z_]+/g) ?? []) {
          expect(names).toContain(named);
        }
      }
    });

    it('answers an unknown method with -32601', async () => {
      const raw = await server.handleMessage(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'no/such' }));
      expect(JSON.parse(raw!).error.code).toBe(-32601);
    });
  });

  describe('reviewing and approving a staged ingestion (#168)', () => {
    const extraction = {
      events: [{ tempId: 't1', description: 'd', actor: 'a', target: 't', timestamp: '1776-07-04T00:00:00.000Z' }],
      arcs: [],
      relationships: [],
    };
    const daemon = (a: express.Express) => {
      a.get('/api/ingest/jobs', (_q, res) => res.json({ jobs: [{ id: 'j1', status: 'review', events: 1 }] }));
      a.get('/api/ingest/jobs/j1', (_q, res) => res.json({ id: 'j1', status: 'review' }));
      a.get('/api/ingest/jobs/j1/preview', (_q, res) => res.json({ jobId: 'j1', extraction, validationIssues: [] }));
      a.post('/api/ingest/jobs/j1/approve', (_q, res) =>
        res.json({ success: true, graphId: 'g-new', imported: { events: 1 }, errors: [] })
      );
      a.post('/api/graphs', (req, res) => res.status(201).json({ success: true, data: { id: 'g-new', ...req.body } }));
    };

    it('lists, reviews and approves into a new graph', async () => {
      const app = await fakeApp(daemon);
      try {
        expect(await app.engine.listIngestionJobs()).toMatchObject([{ jobId: 'j1', events: 1 }]);
        expect((await app.engine.getIngestionReview('j1')).events[0].id).toBe('t1');
        const result = await app.engine.approveIngestion('j1', { graphName: 'Rome', eventIds: ['t1'] });
        expect(result.imported.events).toBe(1);
        const approve = app.requests.find((r) => r.path.endsWith('/approve'))!;
        expect(approve.graphId).toBe('g-new');
        expect(approve.body).toEqual({ approvedEventIds: ['t1'] });
      } finally {
        await app.close();
      }
    });

    it('makes no graph for an event the job does not have', async () => {
      const app = await fakeApp(daemon);
      try {
        await expect(app.engine.approveIngestion('j1', { graphName: 'x', eventIds: ['nope'] })).rejects.toMatchObject({
          exitCode: 2,
        });
        expect(app.requests.some((r) => r.method === 'POST')).toBe(false);
      } finally {
        await app.close();
      }
    });

    it('refuses the options the app would drop', async () => {
      const app = await fakeApp(daemon);
      try {
        await expect(app.engine.ingestText('g1', 'text', { minConfidence: 0.5 })).rejects.toThrow(/minConfidence/);
        expect(app.requests).toEqual([]);
      } finally {
        await app.close();
      }
    });
  });

  describe('causal path depth (#168)', () => {
    it('finds a chain longer than ten events, and says when it stopped early', async () => {
      const chain = [];
      for (let i = 0; i < 13; i++) chain.push(await event(`c${i}`, 100 + i));
      for (let i = 0; i < 12; i++) {
        await engine.createCausalLink(graphId, { causeId: chain[i].id, effectId: chain[i + 1].id, reasoning: 'why' });
      }
      const full = await engine.findCausalPaths(graphId, chain[0].id, chain[12].id);
      expect(full).toMatchObject({ count: 1, truncated: false });
      const cut = await engine.findCausalPaths(graphId, chain[0].id, chain[12].id, 11);
      expect(cut).toMatchObject({ count: 0, truncated: true });
      expect(cut.note).toContain('maxDepth');
    });
  });

  describe('generate branch (#168)', () => {
    it.each([
      [false, 0],
      [true, 2],
    ])('with keepLaterEvents %s the branch holds %i of the later events', async (keepLaterEvents, kept) => {
      await event('before', 1900);
      const pivot = await event('pivot', 1918);
      const later = [await event('after one', 1921), await event('after two', 1925)];
      await engine.createCausalLink(graphId, { causeId: later[0].id, effectId: later[1].id, reasoning: 'why' });
      const branch = await engine.generateBranch({
        sourceGraphId: graphId,
        divergeAtEventId: pivot.id,
        counterfactualPrompt: 'another way',
        branchName: 'Alt',
        keepLaterEvents,
      });
      try {
        const ids = (await engine.listEvents(branch.graphId)).map((e) => e.id);
        expect(later.filter((e) => ids.includes(e.id))).toHaveLength(kept);
        expect(ids).toContain(pivot.id);
        expect(branch.droppedLaterEvents).toBe(2 - kept);
        const exported = JSON.parse((await engine.exportGraph(branch.graphId)).content!);
        expect(exported.data.events.map((e: { id: string }) => e.id).sort()).toEqual([...ids].sort());
        expect((await engine.validateGraph(branch.graphId)).valid).toBe(true);
        expect(await engine.listEvents(graphId)).toHaveLength(4);
      } finally {
        await engine.deleteGraph(branch.graphId);
      }
    });
  });

  describe('help and errors an agent can act on (#175)', () => {
    it('takes the calendar example the tool description gives', async () => {
      const described = JSON.stringify(MCP_TOOLS.find((t) => t.name === 'althistory_set_calendar'));
      const example = described.slice(described.indexOf('Example: ') + 9, described.indexOf(' reads \\"Thaw'));
      const out = await tool('althistory_set_calendar', { graphId, calendar: JSON.parse(JSON.parse(`"${example}"`)) });
      expect(out.isError).toBe(false);
      const added = await tool('althistory_create_event', { graphId, description: 'd', timestamp: 'Thaw 4, 312 AR' });
      expect(added.text).toContain('Thaw 4, 312 AR');
      expect(added.isError).toBe(false);
    });

    it('passes on the details of a refusal, not the whole envelope around them', async () => {
      const app = await fakeApp((a) => {
        a.get('/api/events', (_q, res) =>
          res.status(400).json({ success: false, error: { message: 'no', details: { field: 'x' } } })
        );
      });
      try {
        await expect(app.engine.listEvents('g1')).rejects.toMatchObject({ details: { field: 'x' } });
      } finally {
        await app.close();
      }
    });

    it('logs nothing and makes no admin key in direct mode', async () => {
      const initialize = vi.spyOn((await engine.getContainer()).authService, 'initialize');
      const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        const out = await cli(['graph', 'list', '--direct', '-q']);
        expect(out.stderr).toBe('');
        expect(initialize).not.toHaveBeenCalled();
      } finally {
        info.mockRestore();
        initialize.mockRestore();
      }
    });
  });

  describe('the two engines agree (#168)', () => {
    it('refuses a range that ends before it starts', async () => {
      await expect(engine.listEvents(graphId, { from: '1900', to: '1800' })).rejects.toMatchObject({ exitCode: 2 });
    });

    it.each([
      [['causal', 'paths', '-g', 'GRAPH', '--from', 'nope', '--to', 'nope'], ExitCode.NOT_FOUND],
      [['generate', 'simulate', '-g', 'nope'], ExitCode.NOT_FOUND],
      [['generate', 'branch', '-g', 'nope', '-e', 'x', '-p', 'p', '-b', 'b'], ExitCode.NOT_FOUND],
      [['generate', 'branch', '-g', 'GRAPH', '-e', 'x', '-p', 'p', '-b', 'b'], ExitCode.NOT_FOUND],
      [['ingest', 'url', 'notaurl'], ExitCode.VALIDATION_FAILED],
      [['ingest', 'url', 'http://'], ExitCode.VALIDATION_FAILED],
      [['ingest', 'url', 'localhost'], ExitCode.VALIDATION_FAILED],
      [['import', '{}'], ExitCode.VALIDATION_FAILED],
      [['import', '{"data":{"events":[],"relationships":[]}}'], ExitCode.VALIDATION_FAILED],
    ])('%j exits %i', async (args, code) => {
      const before = (await engine.listGraphs()).length;
      const out = await cli([...args.map((a) => (a === 'GRAPH' ? graphId : a)), '--direct']);
      expect(out.code).toBe(code);
      expect((await engine.listGraphs()).length).toBe(before);
    });
  });

  describe('usage, help and output (#168, #175)', () => {
    it.each([
      [['bogus']],
      [['graph', 'list', '--bogus']],
      [['graph', 'list', 'extra']],
      [['graph', 'create']],
      [['graph']],
      [['graph', 'rollback', 'g', '-1']],
    ])('%j is a JSON usage error with exit 2', async (args) => {
      const out = await cli([...args, '--json']);
      expect(out.code).toBe(ExitCode.VALIDATION_FAILED);
      expect(out.body).toMatchObject({ success: false, error: { code: 'VALIDATION_FAILED' } });
      expect(out.stderr).toBe('');
    });

    it('marks required options and gives examples in --help', async () => {
      const out = await cli(['causal', 'link', '--help']);
      expect(out.code).toBe(ExitCode.SUCCESS);
      expect(out.stdout).toContain('(required)');
      expect(out.stdout).toContain('Examples:');
    });

    it('adds an event without an actor or a target', async () => {
      const out = await cli(['event', 'add', 'Something', '-g', graphId, '-t', '1900', '--direct']);
      expect(out.body.data).toMatchObject({ actor: 'Unknown', target: 'None' });
    });

    it('names both ends of a link in --plain, and shows no "undefined"', async () => {
      const a = await event('a', 100);
      const b = await event('b', 101);
      await engine.createCausalLink(graphId, { causeId: a.id, effectId: b.id, reasoning: 'why' });
      const links = await cli(['--plain', 'causal', 'list', '-g', graphId, '--direct']);
      expect(links.stdout).toContain(`${a.id} -> ${b.id}`);
      const info = await cli(['--plain', 'graph', 'info', graphId, '--direct']);
      expect(info.stdout).not.toContain('undefined');
    });

    it('prints the document for a named format, which imports again', async () => {
      await event('a', 100);
      const out = await cli(['export', graphId, '--format', 'json', '--direct']);
      expect(out.body.data.events).toHaveLength(1);
      expect(out.body.success).toBeUndefined();
      const copy = await engine.importGraph(out.stdout);
      expect(copy.imported.events).toBe(1);
      await engine.deleteGraph(copy.graphId);
    });
  });
});
