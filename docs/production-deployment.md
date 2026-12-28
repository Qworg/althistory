# Production Deployment & Cloud Stack

Althistory ships as a two-image Docker stack: a Node API and a Caddy web
container that serves the compiled SPA and reverse-proxies the API on the same
origin. Neo4j (with APOC) and Redis run alongside as managed services.

```text
                    ┌──────────────────────────────┐
   :8080 ──►  web   │ Caddy: /srv SPA, /api→api     │
                    └───────────────┬──────────────┘
                                    │
                            ┌───────▼────────┐
                            │      api       │  Express + CLI
                            └───┬────────┬───┘
                                │        │
                    ┌───────────▼──┐  ┌──▼────────┐
                    │ neo4j (APOC) │  │   redis   │
                    └──────────────┘  └───────────┘
```

---

## 1. Quick start

```bash
cp .env.production.example .env   # then set NEO4J_PASSWORD
docker compose up -d --build

# 1. Take the seeded admin key (server-side only -- never ship it to a browser).
docker compose exec -T api cat /data/keys/admin-key.txt

# 2. With it, create a narrow key for the UI: read the entity API, nothing more.
#    (The API publishes no port; it is reached through Caddy on WEB_PORT.)
curl -s -X POST http://localhost:8080/api/keys \
  -H "X-API-Key: <the admin key>" -H 'Content-Type: application/json' \
  -d '{"name":"browser","permissions":["read:events","read:arcs","read:relationships","read:graphs"]}'

# 3. Bake *that* key into the SPA and rebuild only the web image.
#    Set VITE_API_KEY in .env (replace the placeholder line, do not append).
docker compose build web && docker compose up -d web
open http://localhost:8080
```

The entity routes require a key. A visitor whose browser has none sees the
SPA's key screen and can paste one (it stays in that browser's storage); the
`VITE_API_KEY` step instead gives every visitor the same key, so the UI works
without asking. That value is baked into the JavaScript at build time and is
**visible to every visitor of the UI**. It is public by construction.

That is why step 2 exists: bake a **read-only** key, not the admin key. The
admin key manages other keys, so shipping it in the bundle would give every
visitor key-management rights over the deployment. The UI only needs to read;
anything that writes should use a key held by the client, not the bundle.

The browser key is a minted key, so it is **not** exempt from rate limits (only
the key configured as `ADMIN_API_KEY` is; see
[api-integration.md](api-integration.md#rate-limits)). And it is **one key shared
by every visitor**: the same `VITE_API_KEY` is in everyone's bundle, so its
budgets are shared too. With the defaults (60 requests a minute, 1 000 an hour,
10 000 a day, 5 live streams) about six visitors loading the page at once, at
about 10 requests per load, use up the minute; sustained use by a few people
reaches the hourly cap within minutes. The UI then shows a message saying what
was refused and when to retry. Raise **all three** request limits, and the
streams, when you create it, for the number of visitors you expect, e.g.
`"rateLimit":{"requestsPerMinute":600,"requestsPerHour":20000,"requestsPerDay":200000,"concurrentStreams":20}`.

If no key is baked in, the UI still loads and asks each browser for a key when
the server refuses it.

(Putting a key in the bundle is a stopgap, not authentication of the user: it
tells the server "this is the UI", not who is looking at it. A deployment that
needs per-user access should put an authenticating proxy in front and keep
`VITE_API_KEY` unset.)

The browser talks only to Caddy. Because the SPA is built with
`VITE_API_BASE_URL=/api`, its requests are same-origin and no CORS setup is
needed for the bundled UI.

## 2. Services

| Service | Image | Role |
| :--- | :--- | :--- |
| `web` | `caddy:2-alpine` | Serves `frontend/dist`, proxies `/api/*` and `/health` to `api` |
| `api` | `node:24-bookworm-slim` | Compiled Express backend, WebSocket stream, and the `althistory` CLI |
| `neo4j` | `neo4j:5-community` | Graph database with APOC enabled |
| `redis` | `redis:7-alpine` | Rate-limit snapshot and query cache (the counters themselves are per process) |

Only `web` is published (`WEB_PORT`, default 8080, and `WEB_TLS_PORT`, default
8443, which answers only when Caddy does TLS itself; see `CADDY_SITE_ADDRESS`).
The API is reachable only through the proxy; use `docker compose exec api
althistory …` for direct CLI access. The CLI uses `ADMIN_API_KEY`, or, when that
is blank, the key the server generated in `/data/keys/admin-key.txt`;
`--api-key` or `ALTHISTORY_API_KEY` choose another.

The cloud integration suites do **not** run against this stack: they have a
throwaway one of their own (`docker-compose.test.yml`, see §6).

## 3. Configuration

All configuration is environment-driven. [configuration.md](configuration.md)
lists every variable, with its default and what reads it;
`.env.production.example` holds the ones this stack sets. The values that
matter most:

- `NEO4J_PASSWORD` — required; compose refuses to start without it.
- `REDIS_PASSWORD` — optional; blank means no auth (private networks only).
- `WEB_PORT`, `WEB_TLS_PORT` — host ports for Caddy's 80 and 443.
- `CADDY_SITE_ADDRESS` — one of two settings:
  - **`:80`** (the default): plain HTTP on `WEB_PORT`. This is also the setting
    when TLS terminates in front of the stack (a cloud load balancer,
    `tailscale serve`, another proxy): point the upstream at
    `http://<host>:WEB_PORT`. Do not use `:443` for that — Caddy would listen
    on 443 alone and expect to do TLS itself.
  - **A hostname** (e.g. `althistory.example.com`): Caddy obtains and renews a
    certificate itself, listening on 80 (redirects and the ACME challenge) and
    443. Set `WEB_PORT=80` and `WEB_TLS_PORT=443` so the CA and browsers find
    it on the standard ports. Certificates live in the `caddy-data` volume, so
    they survive `docker compose down`.

    For a Tailscale name (`machine.tailnet.ts.net`), Caddy gets the certificate
    from the host's `tailscaled` instead (enable HTTPS certificates for the
    tailnet first). Mount its socket with the overlay file, by adding to `.env`:

    ```env
    CADDY_SITE_ADDRESS=machine.tailnet.ts.net
    WEB_PORT=80
    WEB_TLS_PORT=443
    COMPOSE_FILE=docker-compose.yml:docker-compose.tailscale.yml
    ```
- `CORS_ORIGIN` — the browser origins, comma-separated, that may call the
  API from another origin (`*` for any). Leave it blank: the bundled UI is
  same-origin through Caddy and needs no CORS, and blank sends no CORS headers,
  so no other site's page can read the API's answers. Non-browser clients
  (agents, the CLI, curl) ignore CORS entirely. A listed origin is also
  trusted to send requests without a key, so `*` lets any page on any site do
  that where keys are optional; `null` is ignored. See
  [the API guide](api-integration.md#authenticating) for which requests from a
  browser are refused, and why a proxy that rewrites `Host` must send
  `X-Forwarded-Host`.
- `API_AUTH_REQUIRED` — whether `/api/events`, `/api/arcs`, `/api/causal`,
  `/api/temporal` and `/api/inference` require an API key. Defaults to `true`;
  the compose file sets it explicitly. Do not turn it off on a reachable host.
- `ADMIN_API_KEY` — a key the API trusts as `admin`, registered on any start
  where the key store does not already hold it. One that was revoked or limited
  to certain graphs stays so while another admin key for all graphs works; when
  none does, it is restored with access to all graphs (the log says so), and a
  revoked or expired earlier key that shares its first characters does not
  keep it out. If there is still no admin key for all graphs (the key's own record was
  narrowed below `admin`, say), the API generates one as below, so the server
  always has an admin key. Leave it
  blank and the API generates one, printing it in the log and writing it to
  `/data/keys/admin-key.txt` (mode 0600) inside the `api` container:
  `docker compose exec api cat /data/keys/admin-key.txt`. Either way, use that
  key to create the narrower keys the app and agents should use.
- `VITE_API_KEY` — the key the bundled SPA sends. It is a **build argument**:
  it is baked into the JavaScript, so it is public to anyone who can load the
  page (see
  [api-integration.md](api-integration.md#getting-a-key-into-the-bundled-ui)).
  Leave it blank and the UI asks each browser to paste a key instead.
- `FEEDBACK_ENABLED` — `false` turns the app's feedback button off for this
  install (no button, no reports, no rebuild). See
  [feedback.md](feedback.md#turning-it-off).
- `FEEDBACK_GITHUB_REPO`, `FEEDBACK_GITHUB_TOKEN` — where the app's feedback
  button sends reports, and the token the API files them with. Without the
  token the app opens GitHub's prefilled form instead. The token is the
  server's, so reports are rate-limited (`FEEDBACK_RATE_PER_CLIENT`,
  `FEEDBACK_RATE_GLOBAL`); screenshots are committed to
  `FEEDBACK_SCREENSHOT_BRANCH` of that repository. See [feedback.md](feedback.md).
- `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` — turn on model extraction and
  generation; without one, ingestion uses the template extractor. With
  `WIKIMEDIA_CONTACT`, `INGEST_TIMEOUT_MS` and the `GENERATION_MAX_*` limits,
  see [ingestion.md](ingestion.md).

Compose passes the API only the variables its `api.environment` names, so a
variable you add to `.env` that is not listed there never reaches the server.
`api.environment` forwards every API setting `.env.production.example` lists,
except the connection settings compose fixes itself (`NEO4J_URI`,
`REDIS_HOST`, …); a new setting goes into both files.

## 4. State and persistence

| State | Where | Shared between replicas? |
| :--- | :--- | :--- |
| Entities (events, arcs, relationships) as they stand now | Neo4j | yes |
| Graph metadata, export/import jobs, graph versions (every past state of the entities, and the pressures a graph keeps) | `LOCAL_DATA_DIR` (`/data`) | **no** — files on the node |
| Rate-limit counters | in-memory, snapshotted to Redis every 30 s | **no** — each process counts separately |
| API keys | `LOCAL_DATA_DIR` (`/data`) | **no** — files on the node |
| Suggestion feedback (rejected and rated causal-link suggestions, `suggestion-feedback/<graphId>.json`) | `LOCAL_DATA_DIR` (`/data`) | **no** — files on the node |
| Ingestion reviews awaiting approval (`ingestion-jobs/`, holds the pasted text) | `LOCAL_DATA_DIR` (`/data`) | **no** — files on the node |
| Streaming tokens (`/api/stream`) | in-memory | **no** — a token issued on one replica is unknown to another |
| Live change feed (the sockets' `change` messages and their catch-up history) | in-memory | **no** — a change made through one replica is never heard by a socket on another |
| Generation jobs (`/api/generate`) | in-memory | **no** — a replica cannot see, or cancel, another's job |

Graph, export and job repositories are file-backed **even in cloud mode** —
there is no Neo4j-backed implementation of them — so the `api` service mounts
`/data` as a named volume. Deleting that volume loses timelines.

Graph metadata, jobs, the version store (head, versions, objects, packs) and
the local live stores are replaced atomically (written to a temporary file,
`fsync`ed, renamed), so a crash or an OOM kill leaves each of those files whole. Keep
`STORAGE_FSYNC` unset (or `true`) in production; `false` trades the flush for
speed and can lose the last writes to a power cut. In local mode the per-graph
live stores are saved before each write is answered and are repaired from the
version head at startup; see the durability notes in
[`timeline/README.md`](../timeline/README.md#durability-in-local-mode).

Every edit records a version, and versions are kept for good, so `/data` grows
with use. Plan for about 7 KB for each edit of a graph of a few thousand
entities (about 12 KB while it is among the last 100 to 200), and about 4 KB
for each entity a graph holds. `GET /api/graphs/:id/storage` says what a graph
takes. Back up before an upgrade: see
[Back up, restore and upgrade](#back-up-restore-and-upgrade). What the history
takes on disk is explained in
[`timeline/README.md`](../timeline/README.md#durability-in-local-mode).

In cloud mode a rollback, merge, import or branch commits its version and then
rebuilds the graph's Neo4j data from it: the graph's `Event`, `Arc` and
`InferredPressure` nodes (every label a graph copy writes) are deleted a label
at a time, through each label's `(graphId, id)` index, in transactions of 1,000
nodes (so a large graph stays inside Neo4j's transaction memory), and the head
is written back. A marker in `/data/live-rebuilds/` is written before the head
is read and removed once it is back, so a rebuild that a crash or a refused
transaction cut short is finished when the server next starts, before it takes
requests. A rebuild fails if the database refuses any of its writes (an
entity the head holds that breaks a rule is skipped and reported instead). One
that fails while the server runs, or fails again at startup, leaves its graph
refused: its requests get a 503 (`LIVE_STORE_REBUILD_PENDING`) at once rather
than its half-cleared data, and a request starts the rebuild again in the
background -- one at a time, at most once every 10 seconds, on no request's
time budget -- until one succeeds. After five failures in a row the server
stops retrying that graph and logs an error that starts `GRAPH UNAVAILABLE`;
its requests still get the 503, whose message (and `details.retrying: false`)
says that rolling the graph back (`POST /api/graphs/:id/rollback/:version`) or
re-importing it (`POST /api/import`, `mode: "replace"`) repairs it. Either
writes a new head and rebuilds from it, and a success starts the count again,
as does a restart. A key that may not use the graph gets its
403 and starts nothing. The one moment no marker
covers is between the version commit and the start of the rebuild, in the same
process: a crash exactly there leaves the graph as it was before the operation,
behind its head, until it is next rebuilt.

**Indexes.** The startup schema (`timeline/src/utils/schema.ts`,
`SCHEMA_INDEXES`) is the only list; each index is there because a query uses
it:

| Index | Serves |
| --- | --- |
| `event_graph_timestamp`, `event_graph_actor`, `event_graph_target` | A graph's events by time range and order, by actor, by target. |
| `arc_graph_level`, `arc_graph_start_time` | A graph's arcs by level, and in order of their start. |
| `causal_graph`, `causal_id` | A graph's links (the cycle and chain walks filter each hop), and a link by its id (delete, undo). |
| `pressure_graph_id` | A graph's pressures, when the graph is cleared or copied. |
| `event_timestamp`, `event_actor`, `event_target`, `arc_timerange`, `arc_level`, `arc_start_time`, `arc_end_time` | The same filters in the whole-database reads (export, import and the CLI's unscoped repositories). |

Event and arc ids are indexed by their `(graphId, id)` uniqueness constraints.
Neo4j uses a composite index only with a predicate on each of its properties,
so a graph-scoped query with nothing else to seek on adds one that every
stored entity meets -- a graph's events in order (`e.timestamp IS NOT NULL`),
its arcs (`a.level IS NOT NULL`), the counts, the clear and a copy's checks
(`n.id IS NOT NULL`) -- and seeks its graph's rows instead of scanning every
graph's. The cloud suite checks those plans.
Indexes an older release made that no query uses -- the three fulltext indexes
(description search is `CONTAINS`), the composite event and arc indexes that
repeated a kept one or each other, and the link-weight and pressure-field ones
-- are dropped at startup (`RETIRED_INDEXES`), since each costs every write.

### Back up, restore and upgrade

A deployment is two halves that must be copied at the same moment: Neo4j holds
each graph as it stands now, and `/data` holds its versions, the kept
pressures, the calendars, the graph list and the API keys. `.env` has the
secrets. Redis needs no backup (a rate-limit snapshot and a cache).

**Back up.** Neo4j Community makes a dump only of a stopped database, and
`/data` copied while the API writes can miss a file that a version names, which
leaves a graph that can no longer be branched, copied or merged. So stop both.
From the directory of `docker-compose.yml`:

```bash
BACKUP=~/althistory-$(date +%F); (umask 077; mkdir -p "$BACKUP")
docker compose stop -t 120 web api neo4j
docker compose run --rm --no-deps -T -e NEO4J_PLUGINS= neo4j \
  neo4j-admin database dump neo4j --to-stdout > "$BACKUP/neo4j.dump"
docker compose run --rm --no-deps -T api tar -czf - -C /data . > "$BACKUP/data.tar.gz"
cp .env "$BACKUP/env"
docker compose up -d
```

- `-t 120` gives Neo4j time to close its files. Docker otherwise kills it after
  10 seconds, and the dump then fails with "please start database and perform
  clean shutdown". If you see that, `docker compose up -d --wait neo4j` and stop
  it again.
- `-e NEO4J_PLUGINS=` is needed. With the plugin setting on, the image prints
  "Installing Plugin 'apoc'" into the dump, and the file cannot be loaded.
- Check that both commands succeeded and neither file is empty. The files hold
  your secrets and your data: keep them private, and off this machine.

**Restore**, on the same release or a newer one, with the backup's `env` as
`.env` (`NEO4J_PASSWORD` may be a new one on a new install):

```bash
docker compose stop -t 120 web api neo4j      # nothing to stop on a new install
docker compose build api
docker compose run --rm --no-deps -T -e NEO4J_PLUGINS= neo4j \
  neo4j-admin database load neo4j --from-stdin --overwrite-destination=true < "$BACKUP/neo4j.dump"
docker compose run --rm --no-deps -T api \
  sh -c 'find /data -mindepth 1 -delete && tar -xzf - -C /data' < "$BACKUP/data.tar.gz"
docker compose up -d --build
```

This **replaces** what the install holds: back that up first if you may want it.
The old files are deleted because unpacking over newer versions leaves them in
place, and the app goes on from those.

**If only `/data` survives**, the content of every graph can be made again from
its versions. Start the stack with an empty Neo4j and roll each graph back to
the version it is at. That records one more version, and writes the graph to
Neo4j:

```bash
docker compose exec api althistory graph list                     # "currentVersion": "v201"
docker compose exec api althistory graph rollback <graphId> 201
```

A deleted graph needs the same once you restore it. This is also the remedy if
a Neo4j dump and a `/data` archive of different days were restored together and
`/data` is the newer. When Neo4j is the newer, do not roll back: what only it
holds is in no version, and a rollback drops it. Restore the `/data` archive of
the same day as the dump instead; without one, there is no remedy.

At startup the server compares how many events, arcs and links Neo4j holds of
each graph with its newest version. Where they differ it logs a warning that
names the graph and the rollback command, and `/health`, which stays healthy,
says so in `liveStore` (`state: "differs"`, how many graphs, the remedy). It
compares counts only, so a difference that leaves them the same goes unnoticed.
It does not look at deleted graphs or at copies still being made, and it changes
nothing. Some warnings name a graph without a rollback command:

- **The data directory has no graph of that id.** Only Neo4j holds it. If you
  deleted the graph for good after the dump was made, this is what is left of it:
  leave `/data` as it is. If `/data` is the older of the two, or lost graphs,
  restore the archive of the same day as the dump, and keep a copy of the present
  `/data` first: it may hold newer versions of other graphs.
- **No newest version can be read.** Do not clear what Neo4j holds: it may be in
  no version. Restore a `/data` archive that has the graph.
- **Its record cannot be read.** The graph is in `/data`, but its `graph.json` is
  damaged, so it counts as `unchecked`. Leave what Neo4j holds and restore the
  record from a backup. This is said only of a graph that Neo4j holds something of.

**Upgrade.** Back up, then `git pull` and `docker compose up -d --build`. The
schema is brought up to date as the API starts. For databases of older releases
see also the two upgrade sections below.

**Going back to an older release is not supported.** It reads the graphs, but
cannot open the versions a newer one wrote, and answers `500` to edits; a
deletion takes the record out of Neo4j with no version of it. The way back is the
backup made before the upgrade: check out the older release and restore as above.
To keep what was done since, export those graphs with the newer release first,
and import the files afterwards. An export holds a graph and its calendars,
without its versions, the API keys, or which graph a branch came from.

`docker compose down` keeps the volumes. `docker compose down -v` deletes them.

### Container hardening

The `api` container runs as the unprivileged `node` user, with a read-only
root filesystem (only `/data` and a `/tmp` tmpfs are writable), every Linux
capability dropped and `no-new-privileges`. `web` (Caddy) keeps only
`NET_BIND_SERVICE`, to bind ports 80 and 443, and sends `nosniff`,
`X-Frame-Options: DENY`, a referrer policy and HSTS (which browsers apply once
the site is served over TLS); it refuses request bodies over 16 MB.

A `/data` volume created by an earlier image, which ran as root, is owned by
root, and the server can no longer write to it. Fix the ownership once. The
service drops every capability, so give the one-off container back the one
`chown` needs:

```bash
docker compose run --rm --no-deps --user root --cap-add CHOWN api chown -R node:node /data
```

### Upgrading a database written before graph scoping

In cloud mode every stored `:Event`, `:Arc` and `:CAUSES` relationship carries
the graph it belongs to, and every query is filtered by it. Rows written before
that was true have no graph id, so they are invisible to a scoped read.

On startup, if **exactly one** graph is registered, the process adopts those
rows into it and says so loudly, with the counts and the way to change the
decision:

```
Attributing pre-graph-identity cloud data to graph "…" (the only registered graph):
before, 1 204 event(s), 86 arc(s), 2 100 causal relationship(s) carried no graph id.
```

With zero or several graphs registered it does not guess: it prints the counts
and leaves the rows unattributed, and the graphs look smaller than they are
until you resolve it. To attribute them explicitly — always to a graph you name —
run the compiled script in the `api` container:

```bash
docker compose exec api althistory-attribute-graph --graph <graphId> --dry-run   # report only
docker compose exec api althistory-attribute-graph --graph <graphId>             # write
```

From a checkout (with dev dependencies and the cloud settings in the
environment), `npm run migrate:attribute-graph -- --graph <graphId>` in
`timeline/` is the same command; the image has neither the TypeScript source nor
`ts-node`, so use the container's command there.

The command refuses a graph id that is not registered (a typo would move the
data somewhere no graph owns, which is indistinguishable from deleting it) and
exits non-zero. A causal relationship whose two endpoints disagree about their
graph is left untouched and reported, rather than moved: that row needs a
person to look at it.

Reverting is not supported — once rows are attributed, they stay. Take a Neo4j
backup before the first start on an upgraded database.

### Event and arc ids are unique within a graph

Until this change `Event.id` and `Arc.id` were unique across the whole Neo4j
database. A branch holds its parent's ids, so in cloud mode every event, arc and
link of a branch was refused ("Node(…) already exists with label `Event`") and the
branch looked empty in the live store. The constraints are now `(graphId, id)`
(`event_graph_id`, `arc_graph_id`), and a query that names an event or arc by id
also names its graph.

The upgrade runs at startup, as part of creating the schema and before any request. It is
`timeline/src/utils/GraphScopedIdConstraintMigration.ts`, and it is the only code
that creates these two constraints, so the checks below always come first:

- **Fresh database:** the composite constraints are created; there is nothing to drop.
- **Database created by an older release** (`event_id` and `arc_id`, unique on `id`):
  the composite constraints are created first, then the old ones are dropped,
  found by what they constrain rather than by name, so a label is never without a
  constraint.
- **Stopped part-way, or already migrated:** each step checks first, so the
  remaining step is done and a repeat does nothing.
- **Nodes with no `graphId`:** a uniqueness constraint ignores them, and no graph
  reads them. The migration does not touch them. The startup that attributes
  pre-graph rows (see above) reports how many there are and the command that
  attributes them (`althistory-attribute-graph` in the container); the migration only warns
  when it is run on its own. Attributing
  such a node to a graph that already holds its id fails on the constraint, and
  names it.
- **The same `(graphId, id)` twice:** impossible under the old constraint, but if
  a database has it the migration stops with the pair named and leaves the old
  constraints in place.

An index you made yourself on `(graphId, id)` of `Event` or `Arc` (for example
`CREATE INDEX … FOR (e:Event) ON (e.graphId, e.id)`) stops the startup with
`IndexAlreadyExists`, because the constraint needs that index for itself. Drop your
index before upgrading; the constraint is the better one.

A graph copy (`POST /api/graphs/copy`) keeps the ids of what it copies. Its first
version is the source's version head (a time-range or filtered copy: the head limited
to the ids copied, and a link only when both its events were and it is as sure as the
filter's `minConfidence` asks), recorded before the live store is written, exactly as a branch records its version. So the copy can be
edited, rolled back, exported, branched and merged by those ids, and it carries every
field the source's history does (`sourceRef`, `parent_arc_id`, a link at weight 0, a
link to another graph's event). Where copies differ:

- A source that has live nodes and no head (data that predates versions) is versioned
  from its selected live nodes, so a later edit and rollback of the copy keep them. A
  live store that has drifted from a head it does have is the source's own
  inconsistency: the copy follows the head, as a branch does.
- A source whose head holds events or arcs its live store does not (the live store was
  never rebuilt, or only in part) is copied by building the copy's live store from the
  copy's version, as a branch's is: whenever the copy wrote fewer events and arcs than
  its version holds (pressures do not count). That rebuild clears the copy first, so
  nothing is written twice. A time-range or filtered copy selects from the source's live
  store, so a source whose live store is empty gives an empty partial copy, whatever its
  head holds; only a full copy follows the head.
- In local mode every graph has a store of its own, which the copy service's own
  queries do not read. A full copy takes the source's whole head as its version; a
  time-range or filtered copy selects from the source's live store and takes the head
  limited to that selection. Either way the copy's live store is then built from its
  version.
- The pressures the source keeps are in its version, in both modes, and go along under
  the same ids: all of them into a full copy; into a time-range or filtered one, those on
  an arc it has, or that name no arc and rest on an event it has, each naming only the
  arcs and events the copy holds. Pressures that are only suggested are stored nowhere,
  and are found again in the copy's events.
- A copy whose live store is built from its version is checked against it, in either
  mode. Entities the rebuild refuses (data the source's history holds that no write
  accepts, which a branch also leaves out) are named in the copy's status as `skipped`,
  each with its type, id and reason; a copy missing anything else fails and is removed,
  rather than being reported complete.
- A partial copy may leave an arc without its parent. Such an arc becomes a top-level
  arc (no parent, level 0, and the arcs copied beneath it follow), in the version and
  in the live copy, so the copy's own export imports. Selection is by label and id
  together, so an event and an arc that share an id are two entities.

A copy runs as a job. `POST /api/graphs/copy` checks the request, makes the target
graph and answers `202` with the copy `in_progress`; its `id` is the target graph's id,
and `GET /api/graphs/copy/:id` reports `in_progress` (with a percentage), `completed`
(with the nodes and relationships copied), `failed` or `cancelled`. A large copy therefore
no longer outlasts the client's timeout or a proxy's. Until it completes, its graph has the
status `copying`: it is not listed and every other request about it is a `409`.
`POST /api/graphs/copy/:id/cancel` stops a running copy at its next batch and removes it,
in local mode too, where the first half of the progress is the version and the second
the live store built from it.
On start, the server also removes any graph still marked `copying` that no copy is
filling (one whose job was lost).

A copy is checked when it ends: a full copy against the whole source, a partial one
against the nodes and relationships it selected. An empty source is a successful empty
copy. A copy that fails the check, or fails, or cannot be versioned, is removed (its
graph and its live nodes) and its status is `failed` with a plain reason (the store's
own message goes to the server log); no empty graph is left. A copy the server was
running when it stopped is removed when it starts again, and its status is `failed`,
saying so: copy the graph again. The app keeps its list of copies in the browser's
storage, so a page reload mid-copy goes on showing its progress.

Rolling back to an older release needs the old constraints again, which fail if
any branch now holds an id its parent holds; take a Neo4j backup before upgrading.

### Single replica, persistent volume — enforced

Because that state is per process, cloud mode is **one replica with a volume
that outlives the container**. Two replicas would each keep their own graph
metadata, job records and graph versions: a job created on one would be
invisible to the other, and a version written on one would be missing from the
other. Rate limiting is per process too: Redis holds a snapshot that each
replica overwrites (the whole map, at most every 30 seconds while it is
changing), not the count each request increments, so two replicas allow roughly
twice the configured rate.

Only the entities are genuinely shared, through Neo4j.

The server refuses to start in cloud mode unless the deployment says it is the
one it must be:

```env
LOCAL_EXECUTION_ENABLED=false
CLOUD_SINGLE_REPLICA_STATE=true
LOCAL_DATA_DIR=/data
```

Without `CLOUD_SINGLE_REPLICA_STATE=true` the process exits with a
`ConfigurationError` that names the variable and the reason. The one exemption
is `NODE_ENV=test`, which is how the cloud test suite runs; do not copy that
environment into a deployment — it also skips the Neo4j credential checks.

**The flag is an assertion, not a detection.** It cannot count replicas or
inspect a volume; it records that the operator confirmed the deployment. Setting
it on a two-replica deployment silences the refusal and changes nothing about
the divergence — which is why the section above lists exactly what is not
shared.

If you need more than one replica, the file-backed stores have to move to
shared storage first — that is [issue
#31](https://github.com/Qworg/althistory/issues/31)'s other half, not a
configuration flag.

There is no Kubernetes manifest in this repository. If you write one, the
Deployment must not set `replicas` above `1`, and its volume must be
`ReadWriteOnce` (or a filesystem volume) — `ReadWriteMany` on a
`Deployment` with `replicas: 2` is exactly the configuration this guard exists
to prevent, and it will pass the startup check if you set the variable.

## 5. Health checks

- Container liveness probes `GET /` and expects `200`.
- `GET /health` reports *readiness*: `200` when the routes can work, `503`
  otherwise. Its `checks` say which part failed: `database` (Neo4j answers, or
  the local store is loaded), `cache` (Redis answers; always true in local
  execution), `dataDirectory` (`LOCAL_DATA_DIR` is writable: graph metadata,
  versions, jobs and keys live there in every mode), `graphIndex` (the list of
  graphs, `graphs/index.json`, can be read: while it is damaged, or missing
  beside the graphs it listed, no graph is listed, created, branched or deleted,
  and the next start rebuilds it from the graphs on disk and keeps a damaged
  file as `index.json.damaged-<time>`) and `apiKeys` (the key
  store loaded at start, its folder can still be read and written, and its
  key file, when there is one, can still be read: it is probed on every check,
  not only once. A key is written through a temporary file in that folder, so
  the folder is what a write needs; the probe writes nothing). A freshly started
  server is ready at once. The body's `mode` says whether the server runs on
  files (`local`) or Neo4j and Redis (`cloud`). If the check itself fails, the
  answer is `503` with `status: "unhealthy"` and the error envelope
  (`HEALTH_CHECK_FAILED`). `liveStore` (cloud mode) reports the startup
  comparison of Neo4j with the version files: `state` is `checking`, `matches`,
  `differs` or `unchecked`, with `graphs` (a count, no ids, since `/health`
  needs no key), `unchecked` when some could not be compared, and the remedy when they differ. `services` lists
  which lazily created singletons exist so far; it is for diagnosis and does
  not affect the status. The compose healthcheck still uses `/` for liveness.

**The first start after upgrading from a version without link ids.** The server
names every causal link that predates link ids (a one-off) before it starts
listening, so neither `/` nor `/health` answers until it has finished, and it
logs `Causal link ids: ...` progress lines (per graph, every 5,000 links) while
it works. It reads the version history of the graphs that have such links and
writes it only where it differs. Allow for it in the start period of the
liveness probe: measured against Neo4j on a 1 GB heap, naming 300,000 links
takes between 1 and 2 minutes (64 s on one machine, 125 s on a loaded one; most of it is reading the version history, so it depends on the machine and on the size of the head) and 10,000 pairs of two links about
9 seconds. Every later start finds nothing to name and costs one read.
If the process is stopped part-way it resumes (the plan is deterministic and the
version history is written before the links are named). Startup does not fail
for a graph whose history cannot be written: that graph is reported and tried
again at the next start.

## 6. Cloud integration tests

> **These suites delete data.** They `DETACH DELETE` every `:Event` and `:Arc`
> node and drop the schema of the database they are pointed at. Never point
> them at a deployment's Neo4j. The script below gives them a throwaway one.

The default test run excludes the suites that need a real Neo4j and Redis, so
the fast gate needs no services. `npm run test:cloud` runs **only** those
suites, against a throwaway stack:

```bash
./scripts/run-cloud-tests.sh          # start the test stack, run the suites, remove it
./scripts/run-cloud-tests.sh --keep   # leave the test Neo4j/Redis running afterwards
./scripts/run-cloud-tests-fast.sh     # rerun against the kept stack, from a stock node image
```

The script starts `neo4j-test` and `redis-test` from `docker-compose.test.yml`
in a compose project of their own, named for the run (`althistory-test-<id>`):
no container, network or volume is shared with the production stack or with
another run, nothing is published to the host, it needs no `.env`, and its
cleanup (`down -v`) removes only that project. It is safe to run on the deploy
host, beside the live stack. `--keep` prints the project's name;
`run-cloud-tests-fast.sh` finds a single kept stack itself, or takes
`ALTHISTORY_TEST_PROJECT`; it mounts the checkout into a stock `node` image and
runs as your own user, so nothing it writes there (`timeline/data`, Vitest's
cache) is left owned by root. (A `timeline/data` that an older version of it
left owned by root makes the local CLI tests fail with `EACCES`; remove it
with `docker run --rm -v "$PWD/timeline:/t" node:24-bookworm rm -rf /t/data`.)
Under rootless Docker, rootless Podman or a daemon with `userns-remap`,
`--user` maps to a subordinate uid that cannot write the checkout; there, use
the full `run-cloud-tests.sh`, which copies the code into its image.
The full script runs
`vitest --run --config vitest.cloud.config.ts` inside the same toolchain image
the production build uses. `vitest.cloud.config.ts` lists the suites and runs
them one file at a time (`fileParallelism: false`) because they share one
database.

As a second line of defence, the suites refuse to start against a database
that holds nodes they did not create
(`timeline/src/test/cloud-database-guard.ts`). It checks every database the
suites can reach, as they work it out (environment, then `timeline/.env.local`
and `.env`, then their defaults), and stops the run if it cannot check one. An
empty database is claimed with a marker node; each run records on the marker
how many nodes it left, and a claimed database holding more than that has been
written to by something else and is refused too. Anything else stops the run
before any test touches it.

### Current status — green regression gate

These suites pass against Neo4j 5 and Redis (run `npm run test:cloud` for the
count rather than trusting one written here):

| Suite | What it checks |
| :--- | :--- |
| `src/utils/database.test.ts` | The driver, the schema and Redis. |
| `src/repositories/EventRepository.test.ts` | Events in Neo4j. |
| `src/repositories/ArcRepository.test.ts` | Arcs in Neo4j. |
| `src/services/GraphCopyService.test.ts` | Copying a graph with APOC. |
| `src/tests/integration/graph-scoped-storage.test.ts` | No graph can read or change another's rows. |
| `src/repositories/DeepTime.neo4j.test.ts` | Moments beyond a `Date` through `datetime({epochMillis})`. |
| `src/tests/integration/cloud-live-feed.test.ts` | The real app in cloud mode: a write (and a batch) announced on the live feed and versioned, stream tokens minted, used once and bound to their graph, and a generation job that completes and whose graph reads back from Neo4j. |
| `src/tests/integration/cloud-link-migration.test.ts` | The startup migration that names id-less causal links, including 300,000 edges on a 1 GB heap (`LINK_MIGRATION_SINGLES` and `LINK_MIGRATION_PAIRS` shrink it). |
| `src/tests/integration/cloud-graph-scoped-ids.test.ts` | An id is unique within a graph, so a branch holds its parent's ids. |
| `src/tests/integration/cloud-graph-id-constraint-migration.test.ts` | The migration that scopes the event and arc id constraints to a graph. |
| `src/tests/integration/cloud-startup-migration.test.ts` | The same migration, run by the real app's startup on a database an older release created; and Neo4j behind, empty or ahead beside a complete version list is said in the log and in `/health`. |
| `src/tests/integration/cloud-request-timeout.test.ts` | A request answered 408 saved nothing: its Neo4j transaction is rolled back. |
| `src/tests/integration/cloud-search-views.test.ts` | Search and the several-actor filters, the actor summary, and the causal neighbourhood and overview, within one graph; and each query's plan starts from an index seek. |
| `src/tests/integration/cloud-restores.test.ts` | A deleted arc or causal link taken back: into Neo4j and the version history alike, once, and in its own graph. |

`timeline/src/tests/configuration-doc.test.ts` fails if a suite
`vitest.cloud.config.ts` runs is missing from this table.

Previously identified failure modes have been resolved:

1. **Object-valued Neo4j properties**: `EventRepository` and `ArcRepository` now serialize object properties (such as `metadata`) via `JSON.stringify` on write and parse them back to objects on read paths.
2. **Missing Cypher field handling**: Added safe property access via `record.has(key)` to prevent driver errors when projected aliases differ.
3. **Session concurrency & count safety**: In `GraphCopyService`, concurrent `session.run` calls were replaced with sequential calls, count conversions safely handle Neo4j Integer objects/BigInts/numbers, and relationship copying handles graphs with 0 relationships without hanging.
4. **Referential integrity**: Relationships between copied nodes are linked using original node identifiers tagged during the copy pass.
5. **Deterministic test cleanup**: Test fixtures perform deterministic cleanup between test runs using clean teardown queries.

`npm run test:cloud` is now a fully functional green regression gate.

## 7. Production-correctness fixes in this stack

Building and running the images surfaced three defects that would have broken a
real deployment; they are fixed here:

- **The compiled backend could not start.** `tsc` emits the `@/…` path aliases
  unchanged, and the old `npm start` resolved them against `src/`, so
  `node dist/index.js` failed with `Cannot find module '@/utils'`.
  `timeline/tsconfig.runtime.json` rebases the aliases on `dist/`, and `start`
  / the container set `TS_NODE_PROJECT` to it.
- **Environment overrides leaked into images.** `config.ts` loaded `.env.local`
  with `override: true`, so a baked-in `timeline/.env.local`
  (`LOCAL_EXECUTION_ENABLED=true`) silently forced local mode inside the
  containers. Two fixes: the process environment now beats `.env.local`,
  which beats `.env` (`loadDotEnvFiles` in `config.ts`), so a container's
  settings win over any file; and `.dockerignore` excludes every `.env*` file
  at any depth, so no file is there to disagree.
- **The cloud schema was invalid and never created.** The constraint list used
  property-range constraints (`REQUIRE x >= 0 AND x <= 1`) that are not valid
  Cypher on Neo4j 5, and nothing called `initializeSchema()` outside tests, so
  cloud mode ran without its constraints or indexes. The list now holds the
  uniqueness constraints Community edition supports (an `InferredPressure` id,
  and the `(graphId, id)` pair of an event and of an arc, see above), and
  `Application.initialize()` creates the schema in cloud mode before accepting
  requests. The 0..1 bounds stay enforced by `ValidationService` on the domain
  objects.

Production builds also no longer ship test files: `npm run build` uses
`timeline/tsconfig.build.json`, which excludes `*.test.ts`, `src/tests/**` and
the test setup from `dist/`.
