/**
 * A build made without `VITE_API_BASE_URL` calls the API on its own origin,
 * not on port 3000 of the visitor's machine (issue #141), and the live client
 * and the offline replay agree on where that is.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_API_BASE_URL, resolveApiBaseUrl } from './apiBaseUrl'

describe('resolveApiBaseUrl', () => {
  it('falls back to /api on the page origin when the build named no URL', () => {
    expect(DEFAULT_API_BASE_URL).toBe('/api')
    expect(resolveApiBaseUrl(undefined)).toBe('/api')
    expect(resolveApiBaseUrl('')).toBe('/api')
    expect(resolveApiBaseUrl('   ')).toBe('/api')
  })

  it('keeps the URL the build named', () => {
    expect(resolveApiBaseUrl('https://api.example.test/api')).toBe('https://api.example.test/api')
    expect(resolveApiBaseUrl('/custom/api')).toBe('/custom/api')
  })
})

describe('a build without VITE_API_BASE_URL', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  async function loadUnconfigured() {
    vi.stubEnv('VITE_API_BASE_URL', '')
    vi.resetModules()
    const [{ apiClient }, { createHttpMutationSender }] = await Promise.all([
      import('./api'),
      import('@/offline/offlineSync'),
    ])
    return { apiClient, createHttpMutationSender }
  }

  it('sends live requests to the same origin', async () => {
    const { apiClient } = await loadUnconfigured()
    const client = (apiClient as unknown as { client: { defaults: { baseURL?: string } } }).client
    expect(client.defaults.baseURL).toBe('/api')
  })

  it('replays queued writes to the same origin', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 201 }))
    vi.stubGlobal('fetch', fetchMock)
    const { createHttpMutationSender } = await loadUnconfigured()
    await createHttpMutationSender()({ method: 'POST', url: '/events', body: {}, graphId: null } as never)
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/events')
  })
})
