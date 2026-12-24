// @vitest-environment node
/** `graph merge`: it previews, and never chooses a side the caller did not (issue 155). */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import * as fs from 'fs/promises';
import * as path from 'path';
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
    // In the tool's own words: it has no flags.
    expect(refused.content[0].text).toContain('strategy "keep-source" or "keep-target"');
    expect(refused.content[0].text).not.toContain('--');

    // A preview with a conflict says that nothing is merged, and why nothing would be.
    const preview = JSON.parse((await call(pair)).content[0].text) as Record<string, unknown>;
    expect(preview).toMatchObject({ success: false, dryRun: true });
    expect(preview.message).toMatch(
      /^This is a preview: nothing was merged, and as it is the merge would be refused: 1 /
    );

    // An empty version is a mistake, not a merge without the guard.
    for (const field of ['expectedTargetVersion', 'expectedSourceVersion']) {
      const empty = await call({ ...pair, apply: true, strategy: 'keep-source', [field]: '' });
      expect(empty.isError).toBe(true);
      expect(empty.content[0].text).toContain(`${field} must be a version`);
    }
    expect(await said(target)).toEqual(['baseline’s', 'new']);

    // What was shown is what is merged, or nothing is.
    const { targetVersion, sourceVersion } = preview;
    expect([targetVersion, sourceVersion]).toEqual([expect.stringMatching(/^v\d+$/), expect.stringMatching(/^v\d+$/)]);
    const shown = { expectedTargetVersion: targetVersion, expectedSourceVersion: sourceVersion };
    const later = await event(branch, 'later');
    const stale = await call({ ...pair, apply: true, strategy: 'keep-source', ...shown });
    expect(stale.isError).toBe(true);
    expect(stale.content[0].text).toMatch(/^Nothing was merged: a graph has changed since the preview/);
    expect(await said(target)).toEqual(['baseline’s', 'new']);
    await direct.deleteEvent(branch, later);
    const now = JSON.parse((await call({ ...pair, strategy: 'keep-source' })).content[0].text) as Record<
      string,
      string
    >;
    expect(now).toMatchObject({ success: true, message: 'This is a preview: nothing was merged yet.' });
    const applied = await call({
      ...pair,
      apply: true,
      strategy: 'keep-source',
      expectedTargetVersion: Number(now.targetVersion.slice(1)),
      expectedSourceVersion: now.sourceVersion,
    });
    expect(applied.isError, applied.content[0].text).toBeFalsy();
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

  it('does not merge over a gap in the history unless told to, and names what each caller gives', async () => {
    for (const [name, engine] of engines) {
      const target = await graph(`Gap ${name}`);
      for (const each of ['one', 'two', 'three']) await event(target, each);
      const branch = await branchOf(target);
      await event(branch, 'four');
      const { dataDir } = getContainer().graphRepository as unknown as { dataDir: string };
      await fs.rm(path.join(dataDir, 'graphs', target, 'versions', '1.json'));

      const refusal = {
        code: 'MERGE_HISTORY_INCOMPLETE',
        message: expect.stringContaining('--allow-incomplete-history'),
      };
      await expect(engine.mergeGraph(branch, target), name).rejects.toMatchObject(refusal);
      await expect(engine.mergeGraph(branch, target, { caller: 'mcp' })).rejects.toMatchObject({
        message: expect.stringContaining('allowIncompleteHistory: true'),
      });
      expect(await engine.mergeGraph(branch, target, { dryRun: true })).toMatchObject({ success: false });
      expect(await said(target)).toEqual(['one', 'three', 'two']);
      expect(await engine.mergeGraph(branch, target, { allowIncompleteHistory: true })).toMatchObject({
        success: true,
      });
      expect(await said(target)).toEqual(['four', 'one', 'three', 'two']);
    }
  });

  it('merges only the versions it is told to expect, and refuses one it cannot read', async () => {
    for (const [name, engine] of engines) {
      const target = await graph(`Expected ${name}`);
      const branch = await branchOf(target);
      await event(branch, 'one');
      const { targetVersion, sourceVersion } = await engine.mergeGraph(branch, target, { dryRun: true });
      expect(targetVersion, name).toBe('none');
      const expected = { expectedTargetVersion: targetVersion, expectedSourceVersion: sourceVersion };
      await event(target, 'two');
      await expect(engine.mergeGraph(branch, target, expected)).rejects.toMatchObject({ code: 'MERGE_STALE' });
      await expect(engine.mergeGraph(branch, target, { expectedSourceVersion: 'latest' })).rejects.toThrow(
        /--expected-source-version must be a version/
      );
      expect(await said(target)).toEqual(['two']);
      expect(await engine.mergeGraph(branch, target, { expectedSourceVersion: sourceVersion })).toMatchObject({
        success: true,
      });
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
