/**
 * The guard (networkGuard.ts) refuses and records every way out of jsdom, so
 * a test that reaches for a server fails instead of depending on one.
 * Each test takes what it sent, or the setup would fail it.
 */
import { describe, it, expect } from 'vitest'
import axios from 'axios'
import { takeUnmockedRequests } from './networkGuard'

const BASE = 'http://127.0.0.1:9/api'

describe('network guard', () => {
  it('refuses a raw XMLHttpRequest as a network error, and records it', async () => {
    const outcome = await new Promise<string>((resolve) => {
      const xhr = new XMLHttpRequest()
      xhr.open('post', `${BASE}/xhr`)
      xhr.onload = () => resolve(`loaded ${xhr.status}`)
      xhr.onerror = () => resolve(`error ${xhr.status} ${xhr.readyState}`)
      xhr.send('{}')
    })

    expect(outcome).toBe('error 0 4')
    expect(takeUnmockedRequests()).toEqual([`POST ${BASE}/xhr (xhr)`])
  })

  it("refuses axios's xhr adapter, which a fresh axios instance uses", async () => {
    await expect(axios.get(`${BASE}/explicit-xhr`, { adapter: 'xhr' })).rejects.toMatchObject({ code: 'ERR_NETWORK' })
    expect(takeUnmockedRequests()).toEqual([`GET ${BASE}/explicit-xhr (xhr)`])
  })

  it("refuses axios's fetch adapter, fetch and a socket", async () => {
    await expect(axios.get(`${BASE}/explicit-fetch`, { adapter: 'fetch' })).rejects.toBeTruthy()
    await expect(fetch(`${BASE}/fetch`)).rejects.toBeInstanceOf(TypeError)
    const closed = await new Promise<number>((resolve) => {
      const socket = new WebSocket('ws://127.0.0.1:9/stream')
      socket.onclose = (event) => resolve(event.code)
    })

    expect(closed).toBe(1006)
    expect(takeUnmockedRequests()).toEqual([
      `GET ${BASE}/explicit-fetch (fetch)`,
      `GET ${BASE}/fetch (fetch)`,
      'WebSocket ws://127.0.0.1:9/stream',
    ])
  })
})
