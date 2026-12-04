/*
 * App-shell service worker for offline loading (Req 14.2).
 *
 * Scope: this file lives in `public/`, so Vite serves it at `/sw.js` with root
 * scope. It caches the app shell -- the HTML document and the same-origin build
 * assets (the hashed JS/CSS that the document references) -- and serves them
 * when the network is unavailable, so the app can boot offline.
 *
 * The build assets come from `/precache-manifest.json`, which the build writes
 * (the `precache-manifest` plugin in vite.config.ts) listing every script,
 * stylesheet and font it made. Every one is cached at install, not only those
 * the document references: each view and dialog is a chunk of its own (#103),
 * fetched when first opened, and the first view's chunk is fetched before this
 * worker controls the page, so without the list a view or dialog not yet
 * opened -- or even the first view -- could not load offline. The assets the
 * fetched `/index.html` references are cached too. Static assets are also
 * cached on first fetch (cache-first below).
 *
 * A server that answers a missing file with the page (an SPA fallback) gives a
 * tab open across a deploy HTML, status 200, for a chunk the deploy removed.
 * That HTML is never cached as a script or stylesheet: cached, it would be
 * served for that chunk from then on.
 *
 * It intentionally does NOT cache or intercept API calls: writes that happen
 * offline are handled by the JavaScript mutation queue, not here (a service
 * worker has no access to localStorage, and this worker uses no IndexedDB).
 *
 * Limits: this is a cache of the shell, not offline data sync. It does not do
 * background sync and does not resolve data conflicts. A deploy reaches the
 * cache when the browser next checks for a new worker (on a navigation, at
 * most a day apart): until then an offline tab has the build it last cached.
 * An install that cannot fetch the shell's document (`/`, `/index.html`) or
 * the manifest fails, and the browser keeps the worker it has, with its
 * cache: a worker without them could not answer an offline reload. The failed
 * install deletes only a cache it created; the build stamps the cache's name
 * with an id of the build's files and of this file, so a new worker shares a
 * name with the one it would replace in practice never (it is a 32-bit hash),
 * and if it does, its failed install leaves that cache alone. A single
 * chunk that could not be fetched (the connection dropped) is not cached, the
 * rest of the install goes on, and the activation copies it from an older
 * cache that has it.
 */

// Stamped by the build with an id of its files and of this file's source
// (src/offline/serviceWorkerBuild.ts), so every deploy changes this file and
// the cache's name: the browser installs the new worker, which
// caches the new build's files, and its activation deletes the old cache.
const BUILD_ID = 'unbuilt'
const CACHE_PREFIX = 'althistory-shell-'
const CACHE_NAME = `${CACHE_PREFIX}v3-${BUILD_ID}`
// The shell's document is required under both its addresses, `/` and
// `/index.html` (precacheDocument): without them an offline reload has no
// page, so an install that cannot fetch them fails (below).
const SHELL_EXTRAS = ['/favicon.svg']

/** Same-origin asset URLs referenced by the document, e.g. `/assets/index-abc.js`. */
function extractAssetUrls(html) {
  const urls = new Set()
  const pattern = /(?:src|href)\s*=\s*["']([^"']+)["']/gi
  let match = pattern.exec(html)
  while (match !== null) {
    const value = match[1]
    // Only same-origin absolute paths are cacheable here; `data:`, `http(s):`
    // and relative URLs are skipped (getAssetUrl upstream already emits `/...`).
    if (value.startsWith('/') && !value.startsWith('/api')) {
      urls.add(value)
    }
    match = pattern.exec(html)
  }
  return [...urls]
}

/** A script, stylesheet or font answered with a page is not that file (see above). */
function isCacheable(url, response) {
  if (!response.ok) return false
  const type = response.headers.get('content-type') || ''
  const path = new URL(url, self.location.origin).pathname
  return !(/\.(?:m?js|css|woff2?)$/.test(path) && type.includes('text/html'))
}

/** Fetch a URL into the cache; throws when it cannot (network error, error status, a page for a file). */
async function addRequired(cache, url) {
  const response = await fetch(url, { cache: 'reload' })
  if (!isCacheable(url, response)) throw new Error(`${url} responded ${response.status} ${response.headers.get('content-type') || ''}`)
  await cache.put(url, response.clone())
  return response
}

/** Add a URL to the cache, tolerating a single missing asset. */
async function addIgnoringFailure(cache, url) {
  try {
    await addRequired(cache, url)
  } catch (error) {
    // A missing chunk is worth reporting, but must not fail the whole install:
    // the activation copies it from an older cache that has it (carryOver).
    console.error('Service worker could not precache', url, error)
  }
}

/**
 * The build's own list of its assets, as absolute paths, kept in the cache
 * for the activation to read (carryOver). Throws when it cannot be had: a
 * worker that does not know its build must not replace one that does.
 */
async function manifestAssetUrls(cache) {
  const files = await (await addRequired(cache, MANIFEST_URL)).json()
  if (!Array.isArray(files)) throw new Error(`${MANIFEST_URL} is not a list of files`)
  return assetUrlsOf(files)
}

const MANIFEST_URL = '/precache-manifest.json'

/** The manifest's file names as absolute paths. */
function assetUrlsOf(files) {
  return Array.isArray(files) ? files.filter((file) => typeof file === 'string').map((file) => `/${file.replace(/^\/+/, '')}`) : []
}

/**
 * Before the old caches go: a file of this build that the install could not
 * fetch (the connection dropped) but an older build's cache holds under the
 * same name is copied across. A built file's name changes with its content,
 * so the same name is the same file.
 */
async function carryOver(oldNames) {
  const current = await caches.open(CACHE_NAME)
  const manifest = await current.match(MANIFEST_URL)
  // Not reached after a successful install, which keeps the manifest.
  if (!manifest) return
  let urls
  try {
    urls = assetUrlsOf(await manifest.clone().json())
  } catch {
    return
  }
  const olds = await Promise.all(oldNames.map((name) => caches.open(name)))
  for (const url of urls) {
    // As the fetch handler matches a built file: ignoring Vary.
    if (await current.match(url, { ignoreVary: true })) continue
    for (const old of olds) {
      const kept = await old.match(url, { ignoreVary: true })
      if (kept) {
        await current.put(url, kept)
        break
      }
    }
  }
}

/**
 * Cache the shell, then every asset of the build and those the shell's
 * document references. The shell's document and the build's manifest are
 * required: without either the install fails (throws), so the browser keeps
 * the worker it has, with its whole build, rather than activate one that
 * cannot answer an offline reload. A single chunk that fails is tolerated.
 */
async function precacheShell(cache) {
  const [assetUrls] = await Promise.all([
    Promise.all([manifestAssetUrls(cache), precacheDocument(cache)]),
    addRequired(cache, '/'),
    Promise.all(SHELL_EXTRAS.map((url) => addIgnoringFailure(cache, url))),
  ])
  const assets = new Set(assetUrls.flat())
  await Promise.all([...assets].map((url) => addIgnoringFailure(cache, url)))
}

/** Cache `/index.html` and return the asset URLs it references; throws when it cannot. */
async function precacheDocument(cache) {
  // Fetched once, and stored as parsed, so the cached shell and the cached
  // asset list belong to the same deploy.
  const response = await addRequired(cache, '/index.html')
  return extractAssetUrls(await response.text())
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      // A cache of this name already there belongs to a worker that may be
      // serving pages: a failed install must not take it away.
      const existed = await caches.has(CACHE_NAME)
      try {
        await precacheShell(await caches.open(CACHE_NAME))
      } catch (error) {
        // Drop the partial cache this install made, and reject, so the
        // browser discards this worker and keeps the one it has.
        console.error('Service worker install failed; keeping the current one:', error)
        if (!existed) await caches.delete(CACHE_NAME)
        throw error
      }
      await self.skipWaiting()
    })(),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then(async (keys) => {
        const old = keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
        await carryOver(old)
        await Promise.all(old.map((key) => caches.delete(key)))
      })
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request

  // Only GET navigations and static assets are cached. Non-GET writes pass
  // straight through to the network (and are queued by the app when offline).
  if (request.method !== 'GET') return

  let url
  try {
    url = new URL(request.url)
  } catch {
    // A malformed request URL cannot be matched to a cache entry; let the
    // browser handle it directly.
    return
  }
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api')) return

  // Navigations: network-first so a fresh deploy is picked up, falling back to
  // the cached shell when offline.
  if (request.mode === 'navigate') {
    event.respondWith(
      // Network first, falling back to the shell the install cached. The
      // response is never written back: online, the server may already be on
      // a newer deploy whose document names chunks this worker's cache lacks,
      // and that document cached here would be served offline with none of
      // them (and kept, should the newer worker fail to install). The install
      // caches the document with its own build's files.
      fetch(request).catch(() => caches.match('/index.html').then((cached) => cached || Response.error())),
    )
    return
  }

  // Static assets: cache-first, with a network fetch populating the cache. Only
  // successful responses are stored, so a 404 for a removed asset does not
  // poison the cache with an error page -- nor a page served in a removed
  // chunk's place.
  // A built file (under /assets/) is matched ignoring `Vary`: a server that
  // sends `Vary: Origin` (as `vite preview` does) would otherwise miss every
  // one cached at install, which was fetched without the Origin header a
  // module script is requested with. Its name changes with its content, so no
  // variant of it can be stale. Any other file is matched as usual.
  const ignoreVary = url.pathname.startsWith('/assets/')
  event.respondWith(
    caches.match(request, { ignoreVary }).then((cached) => {
      if (cached) return cached
      return fetch(request).then((response) => {
        if (isCacheable(request.url, response)) {
          const copy = response.clone()
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy))
        }
        return response
      })
    }),
  )
})
