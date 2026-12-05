/**
 * No test reaches a real server.
 *
 * Without this, a component that asks the API for something its test did not
 * mock sent a real request to `http://localhost:3000/api`. With nothing
 * listening it was refused, and the test passed; with a server up (a dev
 * server, another checkout's tests) the answer changed what was drawn, and
 * the test failed or passed by what happened to run on the machine.
 *
 * Every way out of jsdom is replaced: the axios adapter the API client is
 * created with, `fetch` and `WebSocket`. A request that reaches one is
 * refused at once, as a network error, and recorded; the setup's `afterEach`
 * fails the test that made it. A test that means to send something mocks the
 * client (`vi.mock('@/services/api')`), stubs `fetch` or supplies a socket.
 */
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios'

const attempts: string[] = []

const record = (what: string) => {
  attempts.push(what)
}

/** The requests made since the last call, and forgets them. */
export function takeUnmockedRequests(): string[] {
  return attempts.splice(0, attempts.length)
}

/** Refused, as a network error: what a request to a closed port gets. */
function refuseAxios(config: InternalAxiosRequestConfig): Promise<never> {
  const url = `${config.baseURL ?? ''}${config.url ?? ''}`
  record(`${(config.method ?? 'get').toUpperCase()} ${url}`)
  return Promise.reject(new AxiosError('Network Error (unmocked request in a test)', AxiosError.ERR_NETWORK, config))
}

function refuseFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  record(`${(init?.method ?? 'GET').toUpperCase()} ${url} (fetch)`)
  return Promise.reject(new TypeError('Failed to fetch (unmocked request in a test)'))
}

/** A socket that never connects: it closes, as one to a closed port does. */
class RefusedWebSocket extends EventTarget {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  readonly CONNECTING = 0
  readonly OPEN = 1
  readonly CLOSING = 2
  readonly CLOSED = 3
  readyState = RefusedWebSocket.CONNECTING
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null

  constructor(readonly url: string | URL) {
    super()
    record(`WebSocket ${String(url)}`)
    setTimeout(() => {
      this.readyState = RefusedWebSocket.CLOSED
      const error = new Event('error')
      this.onerror?.(error)
      this.dispatchEvent(error)
      const close = new CloseEvent('close', { code: 1006, wasClean: false })
      this.onclose?.(close)
      this.dispatchEvent(close)
    }, 0)
  }

  send(): void {}
  close(): void {
    this.readyState = RefusedWebSocket.CLOSED
  }
}

/**
 * Installs the guard. Imported first by the setup file: `services/api.ts`
 * copies `axios.defaults` when it creates its instance, so the adapter must
 * be in place before anything imports it.
 */
export function installNetworkGuard(): void {
  axios.defaults.adapter = refuseAxios
  globalThis.fetch = refuseFetch as typeof fetch
  globalThis.WebSocket = RefusedWebSocket as unknown as typeof WebSocket
}

installNetworkGuard()
