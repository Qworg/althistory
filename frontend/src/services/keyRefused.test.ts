/**
 * What becomes of the key this browser sends when the server refuses it: it is
 * kept, no other key is sent in its place, and the app says so (#178).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios'
import { APIError, apiClient, apiAccessProblem, forgetStoredApiKey, storeApiKey } from './api'
import { currentApiKey, currentKeySource, isCurrentKeyRefused, onBrowserKeyEvent, type BrowserKeyEvent } from './currentApiKey'
import { keyRefusalText, refusalMessage } from './keyRefusals'

const STORED = 'ak_stored00_the_rest_is_secret'
const BUILT_IN = 'ak_builtin0_the_rest_is_secret'

const axiosClient = (apiClient as unknown as { client: { defaults: { adapter: unknown } } }).client
const originalAdapter = axiosClient.defaults.adapter

/** Keys the server takes; every other is refused. Records what it was sent. */
let accepted: Set<string>
let sent: Array<{ url: string; key: string | undefined }>

function answer(config: InternalAxiosRequestConfig, status: number, data: unknown) {
  const response = { status, statusText: '', headers: {}, config, data }
  return status < 400 ? Promise.resolve(response) : Promise.reject(new AxiosError(`HTTP ${status}`, 'ERR_BAD_REQUEST', config, {}, response))
}
const server: AxiosAdapter = (config) => {
  const key = config.headers['X-API-Key'] as string | undefined
  sent.push({ url: config.url ?? '', key })
  if (!key || !accepted.has(key)) return answer(config, 401, { error: { code: 'KEY_INVALID', message: 'Invalid or expired API key' } })
  if (config.url === '/keys/me') return answer(config, 200, { id: 'k', permissions: ['read:graphs'] })
  return answer(config, 200, { total: 0 })
}

describe('a key the server refuses', () => {
  let events: BrowserKeyEvent[]
  let stop: () => void

  beforeEach(() => {
    vi.stubEnv('VITE_API_KEY', BUILT_IN)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    axiosClient.defaults.adapter = server
    accepted = new Set([BUILT_IN])
    sent = []
    events = []
    stop = onBrowserKeyEvent((event) => events.push(event))
  })
  afterEach(() => {
    stop()
    axiosClient.defaults.adapter = originalAdapter
    localStorage.clear()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('stays stored, and the built-in key is never sent in its place', async () => {
    storeApiKey(STORED)
    const error = await apiClient.keys.getStats().catch((e: unknown) => e)
    expect((error as APIError).message).toMatch(/no longer accepts this browser’s key/)
    expect(localStorage.getItem('api_key')).toBe(STORED)

    await expect(apiClient.keys.getStats()).rejects.toMatchObject({ status: 401 })
    expect(currentKeySource()).toBe('stored')
    expect(sent.map((request) => request.key)).not.toContain(BUILT_IN)
    expect(events).toEqual(['changed', 'refused'])
  })

  it('is not offered again and again, only asked after', async () => {
    storeApiKey(STORED)
    await expect(apiClient.keys.getStats()).rejects.toMatchObject({ status: 401 })
    await expect(apiClient.keys.getStats()).rejects.toMatchObject({ status: 401 })
    expect(sent).toHaveLength(1)

    // Its expiry was extended: the next question finds out, and it is used again.
    accepted.add(STORED)
    await apiClient.keys.getMe()
    expect(isCurrentKeyRefused()).toBe(false)
    expect(events[events.length - 1]).toBe('accepted')
    await expect(apiClient.keys.getStats()).resolves.toBeDefined()
  })

  it('an access problem reads as a refused key, not a missing one', async () => {
    storeApiKey(STORED)
    const first = await apiClient.keys.getStats().catch((e: unknown) => e)
    const second = await apiClient.keys.getStats().catch((e: unknown) => e)
    expect(apiAccessProblem(first)).toBe('rejected')
    expect(apiAccessProblem(second)).toBe('rejected')
  })

  it('gives way to the built-in key only when the person forgets it', async () => {
    storeApiKey(STORED)
    await expect(apiClient.keys.getStats()).rejects.toBeDefined()
    forgetStoredApiKey()
    expect(currentApiKey()).toBe(BUILT_IN)
    expect(isCurrentKeyRefused()).toBe(false)
    await expect(apiClient.keys.getStats()).resolves.toBeDefined()
  })

  it('a late refusal of the key before says nothing about the one in use', async () => {
    storeApiKey(STORED)
    let release: (() => void) | undefined
    axiosClient.defaults.adapter = (config: InternalAxiosRequestConfig) =>
      new Promise((resolve, reject) => {
        release = () => server(config).then(resolve, reject)
      })
    const late = apiClient.keys.getStats().catch((e: unknown) => e)
    await vi.waitFor(() => expect(release).toBeDefined())
    const other = 'ak_another0_the_rest_is_secret'
    storeApiKey(other)
    release!()
    await late
    expect(isCurrentKeyRefused()).toBe(false)
  })

  it('a key being tried out is checked by itself, and its refusal leaves the one in use alone', async () => {
    accepted.add(STORED)
    storeApiKey(STORED)
    await expect(apiClient.keys.check('ak_wrong000_x')).rejects.toMatchObject({ status: 401 })
    expect(sent[sent.length - 1]).toEqual({ url: '/keys/me', key: 'ak_wrong000_x' })
    expect(currentApiKey()).toBe(STORED)
    expect(isCurrentKeyRefused()).toBe(false)
  })

  it('keeps only the first characters of it beside the key', async () => {
    storeApiKey(STORED)
    await expect(apiClient.keys.getStats()).rejects.toBeDefined()
    expect(localStorage.getItem('api_key_refused')).toBe('ak_stored00')
  })

  it('without storage or a build key, nothing is sent and nothing is refused', () => {
    vi.stubEnv('VITE_API_KEY', '')
    expect(currentApiKey()).toBeNull()
    expect(isCurrentKeyRefused()).toBe(false)
  })
})

describe('the words of a refusal', () => {
  it('names what the key lacks', () => {
    expect(keyRefusalText(403, 'PERMISSION_DENIED', 'Missing required permissions: write:events')).toBe(
      'This browser’s key can’t change events (it needs write:events).'
    )
    expect(keyRefusalText(403, 'PERMISSION_DENIED', 'Missing required permissions: write:events, write:relationships')).toBe(
      'This browser’s key can’t change events or change links (it needs write:events and write:relationships).'
    )
  })

  it('says a graph is outside the key', () => {
    expect(keyRefusalText(403, 'GRAPH_ACCESS_DENIED', 'x')).toMatch(/limited to other graphs/)
  })

  it('leaves other answers in the server’s own words', () => {
    expect(keyRefusalText(403, 'ACTIVATION_NEEDS_ALL_GRAPHS', 'x')).toBeNull()
    expect(keyRefusalText(400, 'VALIDATION_ERROR', 'x')).toBeNull()
  })

  it('only a refusal replaces "try again"', () => {
    expect(refusalMessage(new APIError('It needs write:events.', 403))).toBe('It needs write:events.')
    expect(refusalMessage(new APIError('boom', 500))).toBeNull()
    expect(refusalMessage(new Error('boom'))).toBeNull()
  })
})
