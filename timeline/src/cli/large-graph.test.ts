/**
 * @vitest-environment node
 */

/** What the CLI does when a running app takes long over a large graph (#171). */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AxiosError } from 'axios';
import express, { type Express } from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { RemoteEngine } from './engine/RemoteEngine';

describe('the CLI on a large graph, through a running app', () => {
  let server: Server | undefined;

  const daemon = async (routes: (app: Express) => void): Promise<RemoteEngine> => {
    const app = express();
    app.use(express.json());
    routes(app);
    const listening = await new Promise<Server>((resolve) => {
      const started = app.listen(0, '127.0.0.1', () => resolve(started));
    });
    server = listening;
    return new RemoteEngine(`http://127.0.0.1:${(listening.address() as AddressInfo).port}`, 'ak_test');
  };

  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
  });

  it('says that a merge reached the limit of the app, what the limit is, and that nothing was merged', async () => {
    const engine = await daemon((app) => {
      app.post('/api/graphs/:id/merge', (_req, res) => {
        res.status(408).json({ error: { code: 'REQUEST_TIMEOUT', message: 'Request timeout', timeout: 60000 } });
      });
    });
    await expect(engine.mergeGraph('graph_a', 'graph_b', { dryRun: true })).rejects.toMatchObject({
      code: 'REQUEST_TIMEOUT',
      message: expect.stringMatching(/within its limit of 60 s\. Nothing was saved\..*MERGE_TIMEOUT_MS/) as string,
    });
  });

  it('waits for a branch longer than for any other request, and does not say that it failed when no answer comes', async () => {
    const engine = await daemon((app) => {
      app.post('/api/graphs/:id/branch', (req) => req.socket.destroy());
    });
    const client = (engine as unknown as { client: { post: (...args: unknown[]) => Promise<unknown> } }).client;
    const post = vi.spyOn(client, 'post');
    await expect(engine.branchGraph('graph_a', 'What if')).rejects.toBeDefined();
    expect(post.mock.calls[0][2]).toMatchObject({ timeout: 600_000 });

    post.mockRejectedValueOnce(
      Object.assign(new AxiosError('timeout of 600000ms exceeded', 'ECONNABORTED'), { request: {} })
    );
    await expect(engine.branchGraph('graph_a', 'What if')).rejects.toMatchObject({
      code: 'NO_ANSWER',
      message: expect.stringMatching(/may still be working: check the result/) as string,
    });
  });
});
