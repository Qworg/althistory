/**
 * A key limited to some graphs meets two refusals in normal use: it may not
 * activate a graph (the active graph is server-wide), and it may not read a
 * server's active graph that is not one of its own. The app works around both,
 * so neither is an access problem, nor a failure to log or keep for a feedback
 * report. A 403 without those codes still is.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios'
import { apiClient, apiAccessProblem, storeApiKey } from './api'
import { clearDiagnostics, recentDiagnostics } from '@/components/feedback/diagnostics'
import { isTabOwnChoice, setTabGraphId } from './activeGraph'

type Rejected = (error: AxiosError) => Promise<never>

function responseRejected(): Rejected {
  const instance = (apiClient as unknown as {
    client: { interceptors: { response: { handlers: Array<{ rejected: Rejected } | null> } } }
  }).client
  return instance.interceptors.response.handlers.find((h) => h !== null)!.rejected
}

function refused(status: number, code?: string, url = '/graphs/g1/activate'): AxiosError {
  const config = { url, method: 'post', headers: {} } as unknown as InternalAxiosRequestConfig
  const response = { status, data: { error: { message: 'refused', ...(code ? { code } : {}) } }, config, headers: {} } as AxiosResponse
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, {}, response)
}

describe('refusals a key limited to some graphs meets', () => {
  afterEach(() => {
    clearDiagnostics()
    vi.restoreAllMocks()
  })

  it.each(['ACTIVATION_NEEDS_ALL_GRAPHS', 'ACTIVE_GRAPH_OUTSIDE_KEY_SCOPE'])('%s is neither logged nor kept for a report', async (code) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(responseRejected()(refused(403, code))).rejects.toBeInstanceOf(AxiosError)
    expect(logged).not.toHaveBeenCalled()
    expect(recentDiagnostics()).toHaveLength(0)
  })

  it('a 403 without those codes still is', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(responseRejected()(refused(403))).rejects.toBeInstanceOf(AxiosError)
    expect(logged).toHaveBeenCalled()
    expect(recentDiagnostics()).toHaveLength(1)
  })

  it('reads an active graph outside the key’s scope as no access problem', () => {
    expect(apiAccessProblem(refused(403, 'ACTIVE_GRAPH_OUTSIDE_KEY_SCOPE', '/graphs/active'))).toBeNull()
    expect(apiAccessProblem(refused(403, undefined, '/graphs/active'))).toBe('forbidden')
  })

  it('a new key ends a graph the tab opened for itself', () => {
    setTabGraphId('gB', { ownChoice: true })
    storeApiKey('ak_other')
    expect(isTabOwnChoice()).toBe(false)
    localStorage.removeItem('api_key')
  })
})
