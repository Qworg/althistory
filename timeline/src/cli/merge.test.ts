// @vitest-environment node
/** `graph merge`: it previews, and never chooses a side the caller did not (issue 155). */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import { DirectEngine } from './engine/DirectEngine';
import { RemoteEngine } from './engine/RemoteEngine';
import type { IEngine } from './engine/IEngine';
import { getContainer } from '@/container';
import { McpServer } from './mcp/McpServer';

describe('graph merge', () => {
  let direct: DirectEngine;
  let engines: Array<[string, IEngine]>;
  let stop: () => Promise<unknown>;
  const made: string[] = [];

  beforeEach(async () => {
    direct = new DirectEngine();
    await direct.getHealth();
    // The daemon's merge route, as it answers: 200, or 409 with the report beside the error.
    const app = express();
    app.use(express.json());
    app.post('/api/graphs/:id/merge', (req, res, next) => {
      getContainer()
        .graphService.mergeGraph(req.params.id, req.body)
        .then((result) =>
          result.success
            ? res.json({ ...result, data: result.mergedGraph })
            : res.status(409).json({ ...result, error: { code: 'MERGE_CONFLICTS', message: 'refused' } })
        )
        .catch(next);
    });
    const server = app.listen(0);
    stop = () => new Promise((resolve) => server.close(resolve));
    engines = [
      ['direct', direct],
      ['remote', new RemoteEngine(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)],
    ];
  });

  afterEach(async () => {
    for (const id of made.splice(0)) await direct.deleteGraph(id).catch(() => undefined);
    await stop();
    await direct.shutdown();
  });

  const graph = async (name: string): Promise<string> => {
    const { id } = await direct.createGraph(name);
    made.push(id);
    return id;
  };
  const event = async (graphId: string, description: string): Promise<string> =>
    (await direct.createEvent(graphId, { description, timestamp: '1850-01-01T00:00:00Z', actor: 'A', target: 'B' })).id;
  const said = async (graphId: string): Promise<string[]> =>
    (await direct.listEvents(graphId)).map((each) => each.description).sort();
  const branchOf = async (graphId: string): Promise<string> => {
    const { id } = await direct.branchGraph(graphId, 'Branch');
    made.push(id);
    return id;
  };

  it('only previews for an agent until told to apply it', async () => {
    const server = new McpServer(direct);
    const call = async (args: Record<string, unknown>) => {
      const params = { name: 'althistory_merge_graphs', arguments: args };
      const raw = await server.handleMessage(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }));
      return JSON.parse(raw!).result as { isError?: boolean; content: Array<{ text: string }> };
    };
    const target = await graph('Baseline for an agent');
    const both = await event(target, 'both');
    const branch = await branchOf(target);
    await event(branch, 'new');
    const pair = { sourceGraphId: branch, targetGraphId: target };

    expect((await call(pair)).content[0].text).toContain('new');
    expect(await said(target)).toEqual(['both']);
    expect((await call({ ...pair, apply: true })).isError).toBeFalsy();
    expect(await said(target)).toEqual(['both', 'new']);

    await direct.updateEvent(target, both, { description: 'baseline’s' });
    await direct.updateEvent(branch, both, { description: 'branch’s' });
    const refused = await call({ ...pair, apply: true });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('in conflict');
    expect((await call({ ...pair, apply: true, strategy: 'keep-source' })).isError).toBeFalsy();
    expect(await said(target)).toEqual(['branch’s', 'new']);
  });

  it('keeps an edit only the baseline made, takes a deletion only the branch made, and previews both', async () => {
    for (const [name, engine] of engines) {
      const target = await graph(`Baseline ${name}`);
      const [kept, gone] = [await event(target, 'kept'), await event(target, 'gone')];
      const branch = await branchOf(target);
      await direct.deleteEvent(branch, gone);
      await direct.updateEvent(target, kept, { description: 'kept, edited' });

      const preview = await engine.mergeGraph(branch, target, { dryRun: true });
      expect(preview, name).toMatchObject({ dryRun: true, mode: 'three-way', conflicts: [], warnings: [] });
      expect(preview.changes).toEqual([{ entityType: 'event', entityId: gone, change: 'deleted', label: 'gone' }]);
      expect(await said(target)).toEqual(['gone', 'kept, edited']);

      const merged = await engine.mergeGraph(branch, target);
      expect(merged).toMatchObject({ success: true, version: expect.stringMatching(/^v\d+$/) });
      expect(await said(target)).toEqual(['kept, edited']);
      expect(await engine.mergeGraph(branch, target)).toMatchObject({ success: true, upToDate: true });
    }
  });

  it('refuses a conflict, naming it, until a strategy settles it', async () => {
    for (const [name, engine] of engines) {
      const target = await graph(`Baseline ${name}`);
      const id = await event(target, 'first');
      const branch = await branchOf(target);
      await direct.updateEvent(target, id, { description: 'the baseline’s' });
      await direct.updateEvent(branch, id, { description: 'the branch’s' });

      const refusal: unknown = await engine.mergeGraph(branch, target).catch((error: unknown) => error);
      expect(refusal, name).toMatchObject({
        code: 'MERGE_CONFLICTS',
        exitCode: 1,
        message: expect.stringContaining(`event:${id} “the baseline’s” (changed in both)`),
      });
      expect(await said(target)).toEqual(['the baseline’s']);
      await expect(engine.mergeGraph(branch, target, { strategy: 'mine' })).rejects.toThrow(
        /keep-source or keep-target/
      );
      await engine.mergeGraph(branch, target, { strategy: 'keep-source' });
      expect(await said(target)).toEqual(['the branch’s']);
    }
  });

  it('does not combine unrelated graphs unless told to', async () => {
    for (const [name, engine] of engines) {
      const [target, other] = [await graph(`One ${name}`), await graph(`Other ${name}`)];
      await event(target, 'one');
      await event(other, 'other');
      await expect(engine.mergeGraph(other, target)).rejects.toMatchObject({ code: 'MERGE_UNRELATED' });
      expect(await said(target)).toEqual(['one']);
      expect(await engine.mergeGraph(other, target, { allowUnrelated: true })).toMatchObject({ mode: 'two-way' });
      expect(await said(target)).toEqual(['one', 'other']);
    }
  });
});
