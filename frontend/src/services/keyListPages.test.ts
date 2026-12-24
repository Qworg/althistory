import { describe, it, expect, afterEach } from 'vitest'
import type { InternalAxiosRequestConfig } from 'axios'
import { apiClient } from './api'

const axiosClient = (apiClient as unknown as { client: { defaults: { adapter: unknown } } }).client
const originalAdapter = axiosClient.defaults.adapter

describe('the key list', () => {
  afterEach(() => {
    axiosClient.defaults.adapter = originalAdapter
  })

  it('reads every page, not only the first', async () => {
    axiosClient.defaults.adapter = (config: InternalAxiosRequestConfig) => {
      const { page } = config.params as { page: number }
      return Promise.resolve({ status: 200, statusText: '', headers: {}, config, data: { keys: [{ id: `k${page}` }], pagination: { hasNextPage: page < 3 } } })
    }
    const { keys, total } = await apiClient.keys.getAll()
    expect(keys.map((key) => key.id)).toEqual(['k1', 'k2', 'k3'])
    expect(total).toBe(3)
  })
})
