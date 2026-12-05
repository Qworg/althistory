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
 * created with, `fetch`, `XMLHttpRequest` (axios's own adapter under jsdom,
 * so a fresh axios instance is caught too) and `WebSocket`. A request that reaches one is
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

/**
 * A request that never connects: once sent, it ends as a network error does
 * (readyState 4, status 0, then `error` and `loadend`).
 */
class RefusedXMLHttpRequest extends EventTarget {
  static readonly UNSENT = 0
  static readonly OPENED = 1
  static readonly HEADERS_RECEIVED = 2
  static readonly LOADING = 3
  static readonly DONE = 4
  readonly UNSENT = 0
  readonly OPENED = 1
  readonly HEADERS_RECEIVED = 2
  readonly LOADING = 3
  readonly DONE = 4
  readyState = RefusedXMLHttpRequest.UNSENT
  status = 0
  statusText = ''
  response: unknown = null
  responseText = ''
  responseType: XMLHttpRequestResponseType = ''
  responseURL = ''
  responseXML = null
  timeout = 0
  withCredentials = false
  readonly upload = new EventTarget()
  onreadystatechange: ((event: Event) => void) | null = null
  onloadstart: ((event: ProgressEvent) => void) | null = null
  onprogress: ((event: ProgressEvent) => void) | null = null
  onload: ((event: ProgressEvent) => void) | null = null
  onerror: ((event: ProgressEvent) => void) | null = null
  onabort: ((event: ProgressEvent) => void) | null = null
  ontimeout: ((event: ProgressEvent) => void) | null = null
  onloadend: ((event: ProgressEvent) => void) | null = null
  private method = 'GET'
  private url = ''

  open(method: string, url: string | URL): void {
    this.method = method.toUpperCase()
    this.url = String(url)
    this.readyState = RefusedXMLHttpRequest.OPENED
  }

  send(): void {
    record(`${this.method} ${this.url} (xhr)`)
    setTimeout(() => {
      this.readyState = RefusedXMLHttpRequest.DONE
      const change = new Event('readystatechange')
      this.onreadystatechange?.(change)
      this.dispatchEvent(change)
      for (const type of ['error', 'loadend'] as const) {
        const event = new ProgressEvent(type)
        this[`on${type}`]?.(event)
        this.dispatchEvent(event)
      }
    }, 0)
  }

  abort(): void {}
  setRequestHeader(): void {}
  overrideMimeType(): void {}
  getResponseHeader(): string | null {
    return null
  }
  getAllResponseHeaders(): string {
    return ''
  }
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
  globalThis.XMLHttpRequest = RefusedXMLHttpRequest as unknown as typeof XMLHttpRequest
  globalThis.WebSocket = RefusedWebSocket as unknown as typeof WebSocket
}

installNetworkGuard()
