// @vitest-environment node
/** `graph delete`, `restore`, `purge` and `branch --from-version`, on the files themselves (#167, #184). */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { runCLI } from './index';
import { noApp } from '@/test/noApp';
import { ExitCode } from './utils/exitCodes';
import { DirectEngine } from './engine/DirectEngine';
import { McpServer } from './mcp/McpServer';
import { JobService } from '@/services/JobService';

/** What a command printed: `data` of its envelope, or `error`. */
async function cli(...args: string[]): Promise<{ code: number; data: any; error?: { code: string; message: string } }> {
  const out: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  try {
    const code = await runCLI(['node', 'althistory', ...args, '--direct', '--json'], noApp);
    return { code, ...JSON.parse(out.join('')) };
  } finally {
    spy.mockRestore();
  }
}

describe('deleting and restoring a graph from the command line', () => {
  let dir: string;
  const before = process.env.LOCAL_DATA_DIR;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-lifecycle-'));
    process.env.LOCAL_DATA_DIR = dir;
  });

  afterEach(async () => {
    if (before === undefined) delete process.env.LOCAL_DATA_DIR;
    else process.env.LOCAL_DATA_DIR = before;
    await fs.rm(dir, { recursive: true, force: true });
  });

  const newGraph = async (name: string): Promise<string> => (await cli('graph', 'create', name)).data.id;
  const addEvent = (graph: string, description: string) =>
    cli('event', 'add', description, '-g', graph, '-t', '1850-01-01');
  const said = async (graph: string): Promise<string[]> =>
    (await cli('event', 'list', '-g', graph)).data.map((event: { description: string }) => event.description).sort();
  const listed = async (...flags: string[]): Promise<string[]> =>
    (await cli('graph', 'list', ...flags)).data.map((graph: { id: string }) => graph.id);

  it('finds a deleted graph with no command until it is restored', async () => {
    const graph = await newGraph('The Engine Age');
    const other = await newGraph('Other');
    await addEvent(graph, 'an event');
    expect((await cli('graph', 'delete', graph)).code).toBe(ExitCode.SUCCESS);

    for (const args of [
      ['graph', 'info', graph],
      ['graph', 'versions', graph],
      ['graph', 'rollback', graph, 'v1'],
      ['graph', 'branch', graph, 'Branch'],
      ['graph', 'diff', other, graph],
      ['graph', 'merge', graph, other],
      ['graph', 'calendar', graph, '--clear'],
      ['graph', 'delete', graph],
      ['event', 'list', '-g', graph],
      ['event', 'add', 'another', '-g', graph, '-t', '1851-01-01'],
      ['arc', 'list', '-g', graph],
      ['validate', graph],
      ['export', graph],
      ['ingest', 'text', 'In 1850 the engine was built.', '-g', graph, '--mode', 'pattern'],
    ]) {
      const { code, error } = await cli(...args);
      expect([args.slice(0, 2).join(' '), code, error?.message]).toEqual([
        args.slice(0, 2).join(' '),
        ExitCode.NOT_FOUND,
        expect.stringMatching(/not found/i),
      ]);
    }

    expect(await listed()).toEqual([other]);
    expect(await listed('--deleted')).toEqual([graph]);
    expect((await cli('graph', 'restore', graph)).data).toMatchObject({ id: graph, currentVersion: 'v0' });
    expect(await listed('--deleted')).toEqual([]);
    expect(await said(graph)).toEqual(['an event']);
  });

  it('removes a graph for good only when it is deleted and its name is given', async () => {
    const graph = await newGraph('A draft');
    const purge = (name: string) => cli('graph', 'purge', graph, '--confirm-name', name);
    expect((await purge('A draft')).error?.code).toBe('GRAPH_NOT_DELETED');
    await cli('graph', 'delete', graph);
    expect((await purge('Another')).code).toBe(ExitCode.VALIDATION_FAILED);
    expect((await cli('graph', 'purge', graph)).code).toBe(ExitCode.VALIDATION_FAILED);
    // Some of its files would not go.
    const jobs = vi.spyOn(JobService.prototype, 'removeExportsOf').mockRejectedValueOnce(new Error('EBUSY'));
    const first = await purge('A draft');
    expect(first.code).toBe(ExitCode.SUCCESS);
    expect(first.data).toMatchObject({ complete: false, message: expect.stringMatching(/Run the same command again/) });
    jobs.mockRestore();
    expect((await purge('A draft')).data).toEqual({ success: true, permanentlyDeleted: graph, complete: true });
    expect((await purge('A draft')).code).toBe(ExitCode.NOT_FOUND);
    expect(await listed('--deleted')).toEqual([]);
    expect((await cli('graph', 'restore', graph)).code).toBe(ExitCode.NOT_FOUND);
  });

  it('branches from an earlier version', async () => {
    const graph = await newGraph('Baseline');
    await addEvent(graph, 'first');
    await addEvent(graph, 'second');
    const { data } = await cli('graph', 'branch', graph, 'From v0', '--from-version', 'v0');
    expect(data.branchPointVersion).toBe('v0');
    expect(await said(data.id)).toEqual(['first']);
    expect((await cli('graph', 'branch', graph, 'B', '--from-version', '9')).code).toBe(ExitCode.NOT_FOUND);
    expect((await cli('graph', 'branch', graph, 'B', '--from-version', 'one')).code).toBe(ExitCode.VALIDATION_FAILED);
  });

  it('lets an agent list the deleted graphs and restore one, and finds them with no other tool', async () => {
    const engine = new DirectEngine();
    try {
      const server = new McpServer(engine);
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
        const { result } = JSON.parse((await server.handleMessage(JSON.stringify(message)))!);
        return result as { isError?: boolean; content: Array<{ text: string }> };
      };
      const { id: graphId } = await engine.createGraph('A draft');
      await call('althistory_delete_graph', { graphId });
      expect((await call('althistory_list_graphs')).content[0].text).not.toContain(graphId);
      expect((await call('althistory_list_graphs', { deleted: true })).content[0].text).toContain(graphId);
      expect((await call('althistory_export_context', { graphId })).isError).toBe(true);
      expect((await call('althistory_list_versions', { graphId })).isError).toBe(true);
      expect((await call('althistory_restore_graph', { graphId })).isError).toBeFalsy();
      expect((await call('althistory_list_graphs')).content[0].text).toContain(graphId);
    } finally {
      await engine.shutdown();
    }
  });
});
