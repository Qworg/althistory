import { describe, it, expect, beforeEach, vi } from 'vitest'
// The worker is a plain script in `public/`, copied verbatim into `dist/` by
// Vite. `?raw` imports its text so it can be evaluated in a sandbox below.
import swSource from '../../public/sw.js?raw'
import { buildIdOf, stampServiceWorker } from './serviceWorkerBuild'

/**
 * Behavioural tests for `public/sw.js`, the app-shell service worker.
 *
 * jsdom has no service-worker implementation, so the worker script is evaluated
 * in a sandbox with stand-ins for `self`, `caches` and `fetch`, and its
 * install/fetch handlers are driven directly. That is what makes the two
 * caching guarantees testable here:
 *   - a navigation must not replace the cached shell (else a 404 or 500 page,
 *     or a newer deploy's document, becomes the offline shell), and
 *   - install must precache the hashed build assets referenced by the document,
 *     not just `/`, `/index.html` and `/favicon.svg` (else an offline load has the
 *     document but none of its JavaScript, i.e. a blank page).
 * It does not prove anything about how a real browser schedules the worker.
 */

const ORIGIN = 'https://app.example'
/** The unstamped worker's cache: the build writes its own id in place of `unbuilt`. */
const CACHE_NAME = 'althistory-shell-v3-unbuilt'

/**
 * The subset of `Request` the worker reads. `mode: 'navigate'` requests cannot
 * be constructed with `new Request(...)` (the spec forbids it), so navigations
 * are passed in as plain objects with the same fields.
 */
interface SwRequest {
  method: string
  url: string
  mode: string
}

interface SwEvent {
  waitUntil?: (work: Promise<unknown>) => void
  respondWith?: (work: Promise<Response>) => void
  request?: SwRequest
}

type SwListener = (event: SwEvent) => void

interface FakeCaches {
  open: (name: string) => Promise<FakeCache>
  match: (key: string | Request, options?: { ignoreVary?: boolean }) => Promise<Response | undefined>
  keys: () => Promise<string[]>
  delete: (name: string) => Promise<boolean>
  has: (name: string) => Promise<boolean>
}

interface FakeCache {
  add: (url: string) => Promise<void>
  addAll: (urls: string[]) => Promise<void>
  put: (key: string | Request, response: Response) => Promise<void>
  match: (key: string | Request, options?: { ignoreVary?: boolean }) => Promise<Response | undefined>
}

/** A same-origin URL as its path, as the browser's cache treats `/x` and `${ORIGIN}/x` alike. */
function keyOf(key: string | Request): string {
  const url = typeof key === 'string' ? key : key.url
  return url.startsWith(ORIGIN) ? url.slice(ORIGIN.length) : url
}

interface Sandbox {
  listeners: Map<string, SwListener>
  store: Map<string, Map<string, Response>>
  caches: FakeCaches
  fetchMock: ReturnType<typeof vi.fn<(input: string | Request) => Promise<Response>>>
  /** The options of each `caches.match`, in order. */
  matchOptions: ({ ignoreVary?: boolean } | undefined)[]
  /** Each `cache.match` on one cache: its key and options. */
  cacheMatches: { key: string; options?: { ignoreVary?: boolean } }[]
}

function loadServiceWorker(
  fetchImpl: (input: string | Request) => Promise<Response>,
  // A later deploy's worker shares the browser's caches with the one before.
  { source = swSource, store = new Map<string, Map<string, Response>>() } = {},
): Sandbox {
  const fetchMock = vi.fn(fetchImpl)
  const matchOptions: ({ ignoreVary?: boolean } | undefined)[] = []
  const cacheMatches: { key: string; options?: { ignoreVary?: boolean } }[] = []

  const cacheFor = (name: string): FakeCache => {
    const entries = store.get(name) ?? new Map<string, Response>()
    store.set(name, entries)
    return {
      add: async (url) => {
        const response = await fetchMock(url)
        if (!response.ok) throw new Error(`${url} responded ${response.status}`)
        entries.set(url, response)
      },
      addAll: async (urls) => {
        for (const url of urls) {
          const response = await fetchMock(url)
          if (!response.ok) throw new Error(`${url} responded ${response.status}`)
          entries.set(url, response)
        }
      },
      put: async (key, response) => {
        entries.set(keyOf(key), response)
      },
      match: async (key, options) => {
        cacheMatches.push({ key: keyOf(key), options })
        return entries.get(keyOf(key))
      },
    }
  }

  const caches: FakeCaches = {
    open: async (name) => cacheFor(name),
    match: async (key, options) => {
      matchOptions.push(options)
      for (const entries of store.values()) {
        const hit = entries.get(keyOf(key))
        if (hit) return hit
      }
      return undefined
    },
    keys: async () => [...store.keys()],
    delete: async (name) => store.delete(name),
    has: async (name) => store.has(name),
  }

  const listeners = new Map<string, SwListener>()
  const fakeSelf = {
    location: { origin: ORIGIN },
    skipWaiting: vi.fn(async () => undefined),
    clients: { claim: vi.fn(async () => undefined) },
    addEventListener: (type: string, listener: SwListener) => {
      listeners.set(type, listener)
    },
  }

  const factory = new Function('self', 'caches', 'fetch', 'Response', source)
  factory(fakeSelf, caches, fetchMock, Response)

  return { listeners, store, caches, fetchMock, matchOptions, cacheMatches }
}

function installWork(sandbox: Sandbox): Promise<unknown>[] {
  const pending: Promise<unknown>[] = []
  const install = sandbox.listeners.get('install')
  expect(install).toBeDefined()
  install?.({ waitUntil: (work) => pending.push(work) })
  return pending
}

function activateWork(sandbox: Sandbox): Promise<unknown>[] {
  const pending: Promise<unknown>[] = []
  sandbox.listeners.get('activate')?.({ waitUntil: (work) => pending.push(work) })
  return pending
}

function runFetch(sandbox: Sandbox, request: SwRequest): Promise<Response | undefined> {
  let responded: Promise<Response> | undefined
  const handler = sandbox.listeners.get('fetch')
  expect(handler).toBeDefined()
  handler?.({ request, respondWith: (work) => (responded = work) })
  return responded ?? Promise.resolve(undefined)
}

const indexHtml = `<!doctype html><html><head>
  <link rel="icon" href="/favicon.svg">
  <script type="module" crossorigin src="/assets/index-abc123.js"></script>
  <link rel="stylesheet" crossorigin href="/assets/index-def456.css">
  <link rel="preconnect" href="https://cdn.example.com">
  </head><body><div id="root"></div></body></html>`

describe('app-shell service worker', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('precaches the hashed build assets the shell document references', async () => {
    const sandbox = loadServiceWorker(async (input) => {
      const url = String(input)
      if (url === '/precache-manifest.json') return Response.json([])
      if (url === '/index.html') return new Response(indexHtml, { status: 200 })
      if (url === '/') return new Response(indexHtml, { status: 200 })
      if (url === '/favicon.svg') return new Response('<svg/>', { status: 200 })
      if (url.startsWith('/assets/')) return new Response('/* built asset */', { status: 200 })
      return new Response('missing', { status: 404 })
    })

    await Promise.all(installWork(sandbox))

    const entries = sandbox.store.get(CACHE_NAME)
    expect(entries).toBeDefined()
    // Without the parse of index.html only /, /index.html and /favicon.svg are
    // cached, and an offline load has no JavaScript to run.
    expect([...(entries?.keys() ?? [])].sort()).toEqual([
      '/',
      '/assets/index-abc123.js',
      '/assets/index-def456.css',
      '/favicon.svg',
      '/index.html',
      '/precache-manifest.json',
    ])
  })

  it('precaches every chunk the build lists, not only those the document references', async () => {
    const manifest = ['assets/index-abc123.js', 'assets/TimelineView-111.js', 'assets/ImportWizard-222.js', 'assets/index-def456.css']
    const sandbox = loadServiceWorker(async (input) => {
      const url = String(input)
      if (url === '/precache-manifest.json') return Response.json(manifest)
      if (url === '/index.html' || url === '/') return new Response(indexHtml, { status: 200 })
      if (url === '/favicon.svg') return new Response('<svg/>', { status: 200 })
      if (url.startsWith('/assets/')) return new Response('/* built asset */', { status: 200, headers: { 'content-type': 'text/javascript' } })
      return new Response('missing', { status: 404 })
    })

    await Promise.all(installWork(sandbox))

    const keys = [...(sandbox.store.get(CACHE_NAME)?.keys() ?? [])]
    // The first view's chunk and a dialog's: neither is in the document.
    expect(keys).toEqual(expect.arrayContaining(['/assets/TimelineView-111.js', '/assets/ImportWizard-222.js', '/assets/index-abc123.js']))
  })

  describe('an install that cannot fetch the shell or the manifest fails, and the current worker stays', () => {
    const deploy1 = ['assets/index-1.js']
    const deploy2 = ['assets/index-2.js']
    const page = () => new Response(indexHtml, { status: 200, headers: { 'content-type': 'text/html' } })
    const serve = (manifest: string[], missing?: { url: string; how: 'network' | '404' }) =>
      async (input: string | Request) => {
        const url = String(input)
        if (missing?.url === url) {
          if (missing.how === 'network') throw new Error('connection dropped')
          return new Response('missing', { status: 404 })
        }
        if (url === '/precache-manifest.json') return Response.json(manifest)
        if (url.startsWith('/assets/')) return new Response(`/* ${url} */`, { status: 200, headers: { 'content-type': 'text/javascript' } })
        return page()
      }

    it.each([
      { url: '/precache-manifest.json', how: 'network' as const },
      { url: '/precache-manifest.json', how: '404' as const },
      { url: '/index.html', how: 'network' as const },
      { url: '/index.html', how: '404' as const },
      { url: '/', how: 'network' as const },
    ])('$url ($how)', async (missing) => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const worker1 = stampServiceWorker(swSource, buildIdOf(deploy1, swSource))
      const first = loadServiceWorker(serve(deploy1), { source: worker1 })
      await Promise.all(installWork(first))
      await Promise.all(activateWork(first))
      const deploy1Cache = `althistory-shell-v3-${buildIdOf(deploy1, swSource)}`

      const worker2 = stampServiceWorker(swSource, buildIdOf(deploy2, swSource))
      const second = loadServiceWorker(serve(deploy2, missing), { source: worker2, store: first.store })
      const installing = installWork(second)
      // The install rejects: the browser discards the worker, never activates it.
      await expect(Promise.all(installing)).rejects.toThrow()

      // Deploy 1's worker and its whole cache stay; nothing of deploy 2 is left.
      expect([...first.store.keys()]).toEqual([deploy1Cache])
      expect(first.store.get(deploy1Cache)?.has('/index.html')).toBe(true)
      expect(first.store.get(deploy1Cache)?.has('/assets/index-1.js')).toBe(true)
    })

    it('but tolerates a chunk that fails (the activation copies it from an older cache)', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const sandbox = loadServiceWorker(serve(['assets/index-2.js', 'assets/Gone-2.js'], { url: '/assets/Gone-2.js', how: 'network' }))
      await expect(Promise.all(installWork(sandbox))).resolves.toBeDefined()
      expect(sandbox.store.get(CACHE_NAME)?.has('/assets/index-2.js')).toBe(true)
    })

    it('never deletes a cache it did not create: one of the same name is the live worker’s', async () => {
      // A worker with the same cache name as the active one (as a deploy that
      // changed only sw.js gave, before the build stamped the worker's own
      // source into the name) fails to install.
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const worker = stampServiceWorker(swSource, buildIdOf(deploy1, swSource))
      const first = loadServiceWorker(serve(deploy1), { source: worker })
      await Promise.all(installWork(first))
      await Promise.all(activateWork(first))
      const live = `althistory-shell-v3-${buildIdOf(deploy1, swSource)}`

      const second = loadServiceWorker(serve(deploy1, { url: '/precache-manifest.json', how: 'network' }), { source: worker, store: first.store })
      await expect(Promise.all(installWork(second))).rejects.toThrow()

      expect([...first.store.keys()]).toEqual([live])
      expect(first.store.get(live)?.has('/index.html')).toBe(true)
      expect(first.store.get(live)?.has('/')).toBe(true)
      expect(first.store.get(live)?.has('/assets/index-1.js')).toBe(true)
    })
  })

  it('fetches the shell document once, so the cached page and the asset list it gave are the same deploy', async () => {
    const sandbox = loadServiceWorker(async (input) => {
      const url = String(input)
      if (url === '/precache-manifest.json') return Response.json([])
      if (url.startsWith('/assets/')) return new Response('/* built asset */', { status: 200 })
      return new Response(indexHtml, { status: 200 })
    })
    await Promise.all(installWork(sandbox))
    expect(sandbox.fetchMock.mock.calls.filter(([input]) => String(input) === '/index.html')).toHaveLength(1)
    expect(sandbox.store.get(CACHE_NAME)?.has('/index.html')).toBe(true)
  })

  it('never caches a page served in place of a script (a chunk a deploy removed)', async () => {
    const sandbox = loadServiceWorker(
      async () => new Response('<!doctype html><title>app</title>', { status: 200, headers: { 'content-type': 'text/html' } }),
    )

    const response = await runFetch(sandbox, { method: 'GET', url: `${ORIGIN}/assets/TimelineView-old.js`, mode: 'cors' })
    expect(response?.status).toBe(200)
    // The worker caches after answering: let it.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(await sandbox.caches.match(`${ORIGIN}/assets/TimelineView-old.js`)).toBeUndefined()

    // Nor at install, from a manifest that lists a file the server lacks.
    const installing = loadServiceWorker(async (input) => {
      const url = String(input)
      if (url === '/precache-manifest.json') return Response.json(['assets/gone.js'])
      return new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await Promise.all(installWork(installing))
    expect(installing.store.get(CACHE_NAME)?.has('/assets/gone.js')).toBe(false)
  })

  it('after a later deploy, caches that deploy’s new chunks and drops the old build’s', async () => {
    const deploy1 = ['assets/index-1.js', 'assets/TimelineView-1.js']
    const deploy2 = ['assets/index-2.js', 'assets/TimelineView-1.js', 'assets/NewDialog-2.js']
    const serve = (manifest: string[]) => async (input: string | Request) => {
      const url = String(input)
      if (url === '/precache-manifest.json') return Response.json(manifest)
      if (url.startsWith('/assets/')) {
        return new Response(`/* ${url} */`, { status: 200, headers: { 'content-type': 'text/javascript' } })
      }
      return new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })
    }
    const worker1 = stampServiceWorker(swSource, buildIdOf(deploy1, swSource))
    const worker2 = stampServiceWorker(swSource, buildIdOf(deploy2, swSource))
    // The bytes differ, so the browser installs deploy 2's worker.
    expect(worker2).not.toBe(worker1)

    // Deploy 1, visited online: its worker installs and caches its build.
    const first = loadServiceWorker(serve(deploy1), { source: worker1 })
    await Promise.all(installWork(first))
    await Promise.all(activateWork(first))

    // Deploy 2: the browser installs its worker over the same caches.
    const second = loadServiceWorker(serve(deploy2), { source: worker2, store: first.store })
    await Promise.all(installWork(second))
    await Promise.all(activateWork(second))

    // One cache, deploy 2's, with the chunk new in deploy 2.
    expect([...first.store.keys()]).toEqual([`althistory-shell-v3-${buildIdOf(deploy2, swSource)}`])
    const entries = [...first.store.values()][0]!
    expect(entries.has('/assets/NewDialog-2.js')).toBe(true)
    expect(entries.has('/assets/index-1.js')).toBe(false)

    // Offline, the new chunk is served from it.
    const offline = loadServiceWorker(
      async () => {
        throw new Error('offline')
      },
      { source: worker2, store: first.store },
    )
    const response = await runFetch(offline, { method: 'GET', url: `${ORIGIN}/assets/NewDialog-2.js`, mode: 'cors' })
    await expect(response?.text()).resolves.toBe('/* /assets/NewDialog-2.js */')
  })

  it('keeps a file this build lists but could not fetch at install, from the old build’s cache', async () => {
    const deploy1 = ['assets/index-1.js', 'assets/TimelineView-1.js']
    const deploy2 = ['assets/index-2.js', 'assets/TimelineView-1.js']
    const worker1 = stampServiceWorker(swSource, buildIdOf(deploy1, swSource))
    const worker2 = stampServiceWorker(swSource, buildIdOf(deploy2, swSource))
    const asset = (url: string) => new Response(`/* ${url} */`, { status: 200, headers: { 'content-type': 'text/javascript' } })

    const first = loadServiceWorker(
      async (input) => (String(input) === '/precache-manifest.json' ? Response.json(deploy1) : asset(String(input))),
      { source: worker1 },
    )
    await Promise.all(installWork(first))
    await Promise.all(activateWork(first))

    // Deploy 2's install loses the connection before TimelineView-1.js,
    // a file it shares with deploy 1.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const second = loadServiceWorker(
      async (input) => {
        const url = String(input)
        if (url === '/precache-manifest.json') return Response.json(deploy2)
        if (url === '/assets/TimelineView-1.js') throw new Error('offline')
        return asset(url)
      },
      { source: worker2, store: first.store },
    )
    await Promise.all(installWork(second))
    await Promise.all(activateWork(second))

    expect([...first.store.keys()]).toEqual([`althistory-shell-v3-${buildIdOf(deploy2, swSource)}`])
    const entries = [...first.store.values()][0]!
    await expect(entries.get('/assets/TimelineView-1.js')?.text()).resolves.toBe('/* /assets/TimelineView-1.js */')
    // Only what this build lists comes across.
    expect(entries.has('/assets/index-1.js')).toBe(false)
    // Matched as the fetch handler matches a built file: ignoring Vary.
    const assetMatches = second.cacheMatches.filter((match) => match.key.startsWith('/assets/'))
    expect(assetMatches.length).toBeGreaterThan(0)
    expect(assetMatches.every((match) => match.options?.ignoreVary === true)).toBe(true)
  })

  it('leaves caches that are not the app shell’s alone on activation', async () => {
    const sandbox = loadServiceWorker(async () => new Response('ok', { status: 200 }))
    await sandbox.caches.open('someone-else')
    await sandbox.caches.open('althistory-shell-v2')
    await Promise.all(activateWork(sandbox))
    expect([...sandbox.store.keys()]).toContain('someone-else')
    expect([...sandbox.store.keys()]).not.toContain('althistory-shell-v2')
  })

  it('ignores Vary only for the built files under /assets/', async () => {
    const sandbox = loadServiceWorker(async () => new Response('ok', { status: 200 }))
    await runFetch(sandbox, { method: 'GET', url: `${ORIGIN}/assets/index-abc.js`, mode: 'cors' })
    await runFetch(sandbox, { method: 'GET', url: `${ORIGIN}/favicon.svg`, mode: 'no-cors' })
    expect(sandbox.matchOptions).toEqual([{ ignoreVary: true }, { ignoreVary: false }])
  })

  it('does not let a failed navigation overwrite the cached shell', async () => {
    const sandbox = loadServiceWorker(async () => new Response('server error page', { status: 500 }))
    const cache = await sandbox.caches.open(CACHE_NAME)
    await cache.put('/index.html', new Response('cached shell', { status: 200 }))

    const response = await runFetch(
      sandbox,
      { method: 'GET', url: `${ORIGIN}/`, mode: 'navigate' },
    )

    expect(response?.status).toBe(500)
    const cached = await sandbox.caches.match('/index.html')
    await expect(cached?.clone().text()).resolves.toBe('cached shell')
  })

  it('never writes a successful navigation into the cache (it may be a newer deploy’s page)', async () => {
    // Online after a deploy, before the new worker has installed: the server
    // answers with the new build's document, which names chunks this worker's
    // cache does not hold. Cached, it would be served offline with none of them.
    const sandbox = loadServiceWorker(async () => new Response('deploy 2 shell', { status: 200 }))
    const cache = await sandbox.caches.open(CACHE_NAME)
    await cache.put('/index.html', new Response('deploy 1 shell', { status: 200 }))

    const response = await runFetch(sandbox, { method: 'GET', url: `${ORIGIN}/timeline`, mode: 'navigate' })
    await expect(response?.text()).resolves.toBe('deploy 2 shell')
    // Let any write the handler started finish.
    await new Promise((resolve) => setTimeout(resolve, 0))

    const cached = await sandbox.caches.match('/index.html')
    await expect(cached?.clone().text()).resolves.toBe('deploy 1 shell')
    expect([...(sandbox.store.get(CACHE_NAME)?.keys() ?? [])]).toEqual(['/index.html'])
  })

  it('falls back to the cached shell when the navigation fails', async () => {
    const sandbox = loadServiceWorker(async () => {
      throw new Error('offline')
    })
    const cache = await sandbox.caches.open(CACHE_NAME)
    await cache.put('/index.html', new Response('cached shell', { status: 200 }))

    const response = await runFetch(
      sandbox,
      { method: 'GET', url: `${ORIGIN}/`, mode: 'navigate' },
    )

    await expect(response?.text()).resolves.toBe('cached shell')
  })

  it('does not cache a failed static asset response', async () => {
    const sandbox = loadServiceWorker(async () => new Response('missing', { status: 404 }))

    await runFetch(sandbox, { method: 'GET', url: `${ORIGIN}/assets/gone.js`, mode: 'cors' })

    expect(await sandbox.caches.match('/assets/gone.js')).toBeUndefined()
  })

  it('leaves writes and API requests to the network', async () => {
    const sandbox = loadServiceWorker(async () => new Response('ok', { status: 200 }))

    const write = await runFetch(
      sandbox,
      { method: 'POST', url: `${ORIGIN}/api/events`, mode: 'cors' },
    )
    const apiRead = await runFetch(sandbox, {
      method: 'GET',
      url: `${ORIGIN}/api/events`,
      mode: 'cors',
    })

    expect(write).toBeUndefined()
    expect(apiRead).toBeUndefined()
    expect(sandbox.fetchMock).not.toHaveBeenCalled()
  })
})
