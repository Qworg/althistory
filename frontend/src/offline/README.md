# Offline subsystem (Req 14.2)

Requirement 14.2: *whilst network connectivity is lost, cache user changes and
sync when the connection is restored.*

## The exact claim this delivers

> While the device is offline, **event and arc create/update/delete made through
> the app's mutation hooks are saved in a durable `localStorage` queue and sent
> when the connection returns.** Every other kind of write (causal links, graph
> management, import/export, API keys) needs a connection: it fails and is
> reported as a failure, and is **not** saved.

That is the whole claim. It is narrower than "the app works offline" and
narrower than "all user changes are cached". What backs it:

- The write paths exist and are wired: `submitMutation` in `offlineSync.ts` is
  called by `@/hooks/useAPI.ts` (`useCreateEvent`, `useUpdateEvent`,
  `useDeleteEvent`, `useCreateArc`, `useUpdateArc`, `useDeleteArc`). These are
  the hooks the timeline UI edits through. `offlineWriteWiring.test.tsx` renders
  the real hooks, takes the device offline as the browser does (the flag and
  the `offline` event), and asserts the write lands in the queue instead of the
  API client.
- The mutations run whatever React Query thinks of the connection
  (`networkMode: 'always'`, on those hooks and in the app client's defaults).
  Under React Query's default, a mutation started after the `offline` event was
  paused before its `mutationFn` ran, so it never reached the queue, and the
  writes that are not queued hung instead of failing.
- The queue is durable: `mutationQueue.ts` writes each mutation under its own
  `localStorage` key and **throws `QueueStorageError` when it cannot persist**.
  A write that was not stored is never reported as queued; the caller surfaces
  the failure.
- Replay is ordered: a write is sent immediately only when the device is online,
  the queue is empty and no replay pass is running. Otherwise it is appended to
  the queue, so a fresh write cannot overtake an earlier queued one.
- Failures are classified: network errors, 5xx, 401, 408 and 429 stay queued and
  are retried; a write to a deleted graph stays queued while the graph can be
  restored; a 403 stays queued until this browser uses another key, or the
  person tries again or discards it; other 4xx are permanent rejections that are
  removed and surfaced, each by the name of the event or arc it was about.

In the GitHub Pages demo (`DEMO_MODE`) none of this runs: the demo's API is
answered in the browser whatever the connection, so `submitMutation` sends every
write to it, whatever is queued, and `main.tsx` does not start the sync (a
replay could only reach GitHub Pages, which would refuse and drop the write).
Instead it drops any queue an earlier version of the demo left
(`discardDemoQueue`), which nothing would ever send.

## Pieces

| File | Purpose |
| --- | --- |
| `connectivity.ts` | Reads `navigator.onLine`; subscribes to `online`/`offline`. Coarse signal only — no reachability probe. |
| `mutationQueue.ts` | Durable FIFO queue in `localStorage`, one key per mutation (`althistory.offline-mutation-queue.v1.<id>`); migrates the older single-array payload. |
| `mutationReplay.ts` | Replay policy: send order, failure classification, dependent skipping. |
| `offlineSync.ts` | Wires connectivity + queue + store; `submitMutation` is the offline-aware write path; owns the retry schedule and the notifications. |
| `DeletedGraphPrompt.tsx` | Asks what to do with writes whose graph was deleted. |
| `queuedChange.ts` | A queued write in words, and whether a key may send it. |
| `waiting.ts` | Whether a write to a graph, or to one event or arc, still waits here. Undo asks it, online too: a move whose earlier writes wait is undone behind them, and anything that cannot be queued waits until they are sent. It also follows one queued write to its end, so the status line says whether it was sent or never saved. |
| `queuedEdits.ts` | The unsent edits of one event or arc, laid over the server's copy, so its form opened again shows them, and the timeline draws them where they were put (`hooks/useWithQueuedEdits.ts`). One that is refused or discarded meanwhile, in any tab, becomes an unsaved change of that form (`wasSent` in `mutationQueue.ts` tells the two apart). |
| `onTheWay.ts` | The edits being sent now, laid over what is drawn like the queued ones, and one that was just saved until the records are read again. Writes to one event or arc are sent in turn, each after the answer to the one before it. Moves made quickly after each other are merged by `hooks/moveRuns.ts` into one change to undo and few writes; what it has not sent when the page closes goes to the queue. |
| `HeldPrompt.tsx` | Asks what to do with writes the key may not send (403). |
| `CalendarHeldPrompt.tsx` | Asks what to do with writes that give a date in calendars the graph no longer has (409 `CALENDAR_CHANGED`). |
| `queuedDates.ts` | A queued write's dates moved to the graph's new calendars, or kept in their place. |
| `OfflineIndicator.tsx` | Renders connectivity and queue depth. Mounted from `main.tsx`. |
| `registerServiceWorker.ts` + `public/sw.js` | App-shell caching (the shell document and the build assets it references). |

## Failure policy on replay

| Failure | What happens |
| --- | --- |
| Network error / abort (no HTTP status) | Stays queued, in order. Retried with capped exponential backoff (2s doubling to 60s) while online. |
| 5xx, 401, 408, 429 | Same as above: keeps the write. 401 is retryable because an expired token is likely after time offline and the same write succeeds once signed in. |
| 404 because the write's graph was deleted, and can be restored | Stays queued, with every later write to that graph, in order. Not retried: `DeletedGraphPrompt.tsx` says so and offers to restore the graph or discard them. Restoring the graph, or deleting it permanently, here or by anyone else (the live feed says so), starts a pass, as does a returning connection or a reload; after a permanent deletion they are reported as lost. Writes to other graphs go on being sent. |
| 403 (the key lacks a permission, or may not open the graph) | Stays queued, with every later write to the same graph, in order. Not retried: `HeldPrompt.tsx` says why and offers another key, another try, or discarding them. Another key (`rememberApiKey`, `forgetApiKey`, in any tab) starts a pass. Writes to other graphs go on being sent. |
| 409 `CALENDAR_CHANGED` (the graph has other world calendars than the write's date was read with) | Stays queued, with every later write to the same graph, in order. Not retried: `CalendarHeldPrompt.tsx` asks whether to send the dates as they were written, the place on the timeline (alone, when the new calendars lack one of the dates), or to discard the writes that give a date; the others are sent. |
| Other 4xx (400, 404, 409, 410, 422, …) | Permanent for that payload: removed from the queue and surfaced through `addError` / NotificationCenter. |
| Sent, but removal from storage failed | Not counted as synced; stays queued (it may be sent again) and the storage error is surfaced. The pass stops. |
| A dependent write after a permanent rejection | Skipped and surfaced, when both carry the same `entityKey`. |

Each queued write records the graph that was open when it was made (`graphId`)
and replay sends it as `X-Graph-Id`, with the same `X-API-Key` the API client
uses, so a write lands in its own graph even if another is open at replay time.
A write that gives a date also records the calendars that date was read with
(`calendar`), and replay sends their stamp as `X-Graph-Calendar`: without it a
change of calendar made meanwhile would silently move the edit to another date.
Replay also sends the API client's `X-Althistory-Client` and `X-Client-Id`, so
the live feed knows a replayed edit as this tab's own, and after a pass that
sent something it refreshes the event, arc, link, inference and graph queries
(`startOfflineSync({ queryClient })`), so the replayed writes show at once.
A write queued before this was recorded has no known graph: it is never sent
(it could land in the wrong graph); it is removed and reported once, and the
change has to be made again. A 401 is announced once and the write stays
queued; a 403 holds the write (see above). Before a key is taken in the key
dialog, `queuedChange.ts` says whether queued writes wait that it may not send.

**A 401 does not mean "lost".** It means the queue stops and keeps the write; the
replay retries at up to one-minute intervals until a valid token is available.
Nothing drains the queue while the device is offline.

## What is NOT handled (do not read as offline sync)

- **Not every write is queued.** Only event and arc writes go through
  `submitMutation`. Causal-link writes need a payload the API client transforms,
  and graph/import/export/API-key writes need a server answer the caller cannot
  reconstruct, so they fail loudly instead of being queued.
- **Causal links and the rest are not saved offline.** The offline notification
  says so explicitly.
- **No offline read.** Queries still hit the network; React Query's cache is in
  memory and is not persisted. Only writes are queued.
- **An offline-created event or arc cannot be edited afterwards.** The create has
  no server id, so the new item does not appear in the UI until it syncs; there
  is no client-id/day-one reconciliation. Queued creates therefore carry no
  `entityKey`.
- **No server conflict resolution.** A queued update can overwrite a newer
  server-side change to the same field (last write wins by replay order). It
  sends only the fields that were edited, and an edit of some metadata keys is
  queued as those keys: replay reads the event and lays them over the metadata
  it has then, so a change made to the other keys meanwhile is kept.
- **No idempotency keys.** If the server applied a write but the response was
  lost, replay can apply it twice.
- **`Retry-After` is a floor, not a schedule.** A 429 is retried on the
  schedule above, but never sooner than the delay the server asked for, and the
  person is told (the same notice the API client shows).
- **No Background Sync API.** Replay runs on the `online` event, at app start if
  already online, and on the retry timer. If the app is closed, nothing replays
  until it is opened again.
- **No cross-tab lock, and no cross-tab replay coordination.** Each mutation is
  its own storage key, so concurrent enqueues or removals in two tabs cannot
  lose each other's entries (an array read-modify-write could), and other tabs'
  changes are picked up through the `storage` event so the queued count stays
  right. Two tabs can still replay the same queue at the same time, so a write
  can be sent twice. There is no lock.

## Service worker status

`public/sw.js` is a static asset; Vite copies `public/` into `dist/`
verbatim. The build also writes `precache-manifest.json` (the
`precache-manifest` plugin in `vite.config.ts`): every script, stylesheet and
font it made. At install the worker caches all of them, with `/`,
`/index.html`, `/favicon.svg` and the assets `index.html` references. The
manifest, `/` and `/index.html` are required: if any of them cannot be fetched
(a network error, or an error status), the install fails, the partial cache
it created is deleted (never a cache that was there before it), and the
browser keeps the worker it has with its whole cache, rather than activate one
that could not answer an offline reload. `/index.html` is fetched once, and
the cached page is the one whose asset list was read. A single chunk that
fails is tolerated (see the copy-across below). The
whole list matters because each view and dialog is a chunk of its own (#103),
fetched only when opened, and the first view's chunk is fetched before the
worker controls the page: from the document alone, an offline reload could
not show the view or open a dialog. Static assets are also cached on first
fetch; the built files under `/assets/` are matched ignoring `Vary` (their
names change with their content). Navigations are network-first, falling
back to the cached `/index.html`, and a navigation's response is never written
to the cache: the shell is the one the install cached with its own build's
files, so a 404/500 page cannot replace it, nor can a newer deploy's document
whose chunks this cache lacks. A page served in place of a script, stylesheet
or font (a server's SPA fallback for a chunk a deploy removed) is never cached
as that file.

The same plugin stamps the copied `sw.js` with an id of the build's files and
of the worker's own source (`serviceWorkerBuild.ts`), which is part of the
cache's name. The source counts so that a deploy changing only `sw.js` still
gets a cache of its own: a new worker installs into the cache the current
one serves from in practice never (the id is a 32-bit hash), and if it did, a
failed install would leave that cache alone. A browser only
installs a new worker when the worker's bytes change, so without the stamp a
deploy would never install one: its new chunks would not be cached for
offline, and the old build's files would stay in the cache for ever. With it,
each deploy's worker caches that deploy's files, and its activation deletes
the previous build's cache (only caches named `althistory-shell-*`). Before it
does, a file the new build lists that its install could not fetch, but the
old cache holds under the same name, is copied across (a built file's name
changes with its content, so the same name is the same file; like the fetch
handler, it matches built files ignoring `Vary`).

A tab open across a deploy may still ask for a removed chunk: Vite's
`vite:preloadError` reloads the page once a minute at most
(`utils/chunkReload.ts`), and past that the part that needed the chunk says it
could not load (`utils/lazyChunk.ts`, `ChunkLoadBoundary`, the view's
`ErrorBoundary`). Its Try again reloads the page: Chromium keeps a failed
dynamic `import()` for the life of the page, so importing the chunk again in
the same page fails at once. Both reloads are made offline too when the
service worker controls the page, since it answers the reload with the build
it has cached: a worker is only activated once its install has the manifest
and the shell, so it holds its build, short of a chunk it could not fetch and
no older cache had. A tab still running the build before a deploy, whose
worker the deploy's worker replaced, gets the new build that way. Offline with
no worker in control, it says this part needs a connection the first time it
opens; offline within a minute of a reload for a chunk (the guard is the
tab's, not one chunk's), Try again makes no other reload and says to try again
when back online. For the
same reason no view is imported ahead of being opened.

Its behaviour is tested by evaluating the script in a sandbox with fake
`caches`/`fetch` (`serviceWorker.test.ts`): install-time precache, the
failed install that keeps the current worker, navigations that never write to
the cache, the offline fallback, and pass-through for non-GET/API requests. That is not a browser test; `e2e/tests/offline-shell.spec.ts` is:
it lets the real worker install, goes offline, reloads, and opens a dialog not
opened before. Registration is production-only (`import.meta.env.PROD`) so
`vite dev` never runs it.

Limits: a deploy reaches an open tab's cache when the browser next checks for
a new worker (on a navigation, and at most a day apart); until then, offline,
the tab has the build it last cached. A tab still on the build before the
deploy, once the new worker controls it, recovers a chunk it cannot load by
reloading into the new build, online or offline. A file of the build that
could not be fetched during the install (the connection dropped), and that no
older cache holds, is not cached; the rest of the install goes on. On the
very first visit the worker does not control the page until it has
installed, so that visit's first view (and anything opened before the
install ends) is fetched from the network as usual, not from the cache. The
cache holds the app, not its data.
