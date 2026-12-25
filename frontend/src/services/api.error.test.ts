/**
 * How the API client reports a server error.
 *
 * The backend's error handler answers with `{ error: { message, details, ... } }`.
 * The client used to read only a flat `message`, so every server error reached
 * the user as axios's own "Request failed with status code 400" -- the reason
 * was thrown away. A validation message that names the offending field is the
 * whole point of the server sending one, so this is worth a test.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import axios from 'axios';

/** A response the backend's error handler would produce. */
function serverError(status: number, data: unknown): unknown {
  return {
    isAxiosError: true,
    name: 'AxiosError',
    message: `Request failed with status code ${status}`,
    request: {},
    response: { status, data, headers: {}, config: {} },
  };
}

/** Replace the axios factory so the client uses a transport we control. */
function mockTransport(post: ReturnType<typeof vi.fn>): void {
  vi.spyOn(axios, 'create').mockReturnValue({
    post,
    get: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    patch: vi.fn(),
    interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
    defaults: { headers: { common: {} } },
  } as never);
}

describe('API error reporting', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('surfaces the message the backend nested under `error`', async () => {
    mockTransport(
      vi.fn().mockRejectedValue(
        serverError(400, {
          error: {
            message:
              "The merge was refused: The merged event 'e1' is not usable: timestamp must stay a string",
            details: { field: 'manualResolutions' },
          },
        })
      )
    );

    const { apiClient } = await import('./api');

    await expect(
      apiClient.graphs.mergeDetailed('graph-1', {
        sourceGraphId: 'graph-2',
        conflictResolution: 'manual',
      })
    ).rejects.toThrow(/timestamp must stay a string/);
  });

  it('gives a merge refused with its report back whole, and throws any other 409', async () => {
    const report = { success: false, stale: true, conflicts: [], anomalies: [], changes: [], targetVersion: 7, sourceVersion: 3 }
    const post = vi.fn().mockRejectedValueOnce(serverError(409, report)).mockRejectedValueOnce(serverError(409, { message: 'The graph is being copied' }))
    mockTransport(post)
    const { apiClient } = await import('./api')
    const merge = () => apiClient.graphs.mergeDetailed('graph-1', { sourceGraphId: 'graph-2', conflictResolution: 'manual' })
    await expect(merge()).resolves.toMatchObject({ success: false, stale: true, targetVersion: 7, sourceVersion: 3 })
    await expect(merge()).rejects.toThrow('The graph is being copied')
  })

  it('takes a merge answer without a report as no answer, not as a clean merge', async () => {
    mockTransport(vi.fn().mockResolvedValueOnce({ status: 200, data: '' }).mockResolvedValueOnce({ status: 200, data: null }))
    const { apiClient } = await import('./api')
    const merge = () => apiClient.graphs.mergeDetailed('graph-1', { sourceGraphId: 'graph-2', conflictResolution: 'manual' })
    await expect(merge()).rejects.toMatchObject({ status: 0, code: 'EMPTY_ANSWER' })
    await expect(merge()).rejects.toMatchObject({ status: 0, code: 'EMPTY_ANSWER' })
  })

  it("reports a refused import with the server's reason, and its errors in the details", async () => {
    const errors = [{ path: '$.metadata.checksum', code: 'CHECKSUM_MISMATCH', message: 'Checksum validation failed' }]
    mockTransport(
      vi.fn().mockRejectedValue(
        serverError(400, {
          success: false,
          imported: { events: 0, arcs: 0, relationships: 0 },
          async: false,
          error: { code: 'IMPORT_REFUSED', message: 'The import was refused: Checksum validation failed', details: { errors } },
        })
      )
    );

    const { apiClient } = await import('./api');

    await expect(apiClient.import.execute({} as never, { mode: 'create-new', conflictResolution: 'skip' })).rejects.toMatchObject({
      message: 'The import was refused: Checksum validation failed',
      status: 400,
      code: 'IMPORT_REFUSED',
      details: { errors },
    });
  });

  it('still falls back to a flat message', async () => {
    mockTransport(
      vi.fn().mockRejectedValue(serverError(400, { message: 'flat message' }))
    );

    const { apiClient } = await import('./api');

    await expect(
      apiClient.graphs.mergeDetailed('graph-1', {
        sourceGraphId: 'graph-2',
        conflictResolution: 'manual',
      })
    ).rejects.toThrow(/flat message/);
  });

  it('says what a server error with no reason is, and what to do', async () => {
    mockTransport(vi.fn().mockRejectedValue(serverError(500, {})));

    const { apiClient } = await import('./api');

    await expect(
      apiClient.graphs.mergeDetailed('graph-1', {
        sourceGraphId: 'graph-2',
        conflictResolution: 'manual',
      })
    ).rejects.toThrow(/The server reported an error \(500\)\. Try again/);
  });
});
