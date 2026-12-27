# Configuration

Every environment variable the code reads, in one table: its default, what
reads it, and what it does. `timeline/src/tests/configuration-doc.test.ts`
scans the sources, scripts, compose files, Dockerfiles and the CI workflows'
`env:` keys for the variables they read or set, and fails if one is missing
here, or if this table lists one that nothing reads.

> [!WARNING]
> **`LOCAL_DEV_AUTH_BYPASS=true` makes every request without an API key act
> as the admin key.** Anyone who can reach the API can then read, write and
> delete every graph and manage the keys. It is for a developer's own machine:
> the server refuses to start with it unless `LOCAL_EXECUTION_ENABLED=true`
> and `NODE_ENV` is not `production`, and `start-local.sh --tailscale` turns
> it off. Never set it on a machine others can reach.

## Where the values come from

- **The API and the CLI** (`timeline/`) read the process environment, then
  `timeline/.env.local`, then `timeline/.env`, strongest first, from the
  directory they run in (`timeline/`). `.env.local` beats `.env`, but not the
  real environment, so a checked-out `.env.local` cannot force local mode in a
  container that asked for cloud mode. A boolean takes `true`/`false`,
  `1`/`0` or `yes`/`no`; anything else stops the server. A number is written in
  digits only (quotes around it are dropped). Of anything else the digits it
  starts with are used (`5000ms` is 5000), or the default if there are none, and
  a warning at startup says so; but `PORT` and `REDIS_PORT` with no digits, and
  any other value in `GENERATION_MAX_*` and `LOCAL_EXPORT_*`, stop the server. So
  does a number out of its range (one in quotes takes the default instead). A
  `FEEDBACK_*` value that cannot be used is logged, or takes the default. The
  message a server stops with names the setting.
- **The frontend** (`frontend/`): Vite inlines the `VITE_*` variables into the
  JavaScript **at build time**, from the environment and `frontend/.env`,
  `.env.local`, `.env.[mode]` and `.env.[mode].local`. Changing one means
  rebuilding, and everything inlined is public to anyone who loads the page.
  The dev server's own settings (`vite.config.ts`) come from the environment
  only.
- **Docker Compose** reads the repository root's `.env` (copied from
  `.env.production.example`) and passes the API only the variables its
  `api.environment` lists; see
  [production-deployment.md §3](production-deployment.md#3-configuration).
- **The images** contain no `.env*` file: `.dockerignore` keeps every one of
  them out of the build context.

"Both modes" means local execution (`LOCAL_EXECUTION_ENABLED=true`, JSON files)
and cloud mode (Neo4j and Redis).

## The table

| Variable | Default | Read by | What it does |
| --- | --- | --- | --- |
| **Server** | | | |
| `LOCAL_EXECUTION_ENABLED` | `false` | API, both modes | `true` runs on JSON files under `LOCAL_DATA_DIR` with no Neo4j or Redis (local mode); `false` is cloud mode. Also changes the defaults of `HOST` and `API_AUTH_REQUIRED`. |
| `NODE_ENV` | `development` | API, CLI | `development`: the API answers CORS for the Vite dev server's origins when `CORS_ORIGIN` is blank. `production`: JSON logs, an auto-generated admin key is masked in the log and written to a file instead, and `LOCAL_DEV_AUTH_BYPASS` is refused. `test` (the test setup sets it): cloud settings fall back to defaults instead of being required, and the bypass is ignored. |
| `PORT` | `3000` | API | HTTP port. The CLI ignores it: it looks for the app on port 3000, or at `--url`. |
| `HOST` | `127.0.0.1` in local mode, `0.0.0.0` in cloud mode | API | Interface the server listens on. |
| `API_ALLOWED_HOSTS` | blank | API, local mode | Host names, comma-separated, a local server answers besides `localhost` and IP addresses (`*` for any). A request whose `Host` names anything else is refused with `421`, so a page whose DNS name is rebound to this machine cannot use its keyless routes. Ports are ignored; names match exactly (`*.ts.net` or `.ts.net` is not a pattern, and is warned about at startup). List the names the server is reached by directly, such as a reverse proxy's site address that keeps `Host`; the Vite dev proxy, including under `start-local.sh --tailscale`, needs none. |
| `TRUST_PROXY` | `false` | API | Express `trust proxy`: `true`, a hop count such as `1`, or a list of trusted addresses or subnets. Set it only when every request arrives through that proxy, or a client can choose its own address with `X-Forwarded-For`. Compose sets `1`; `start-local.sh --tailscale` sets `loopback`. |
| `CORS_ORIGIN` | blank: under `NODE_ENV=development` (the default), the Vite dev server's `http://localhost:5173` and `http://127.0.0.1:5173`; otherwise none, so no CORS headers | API | Browser origins, comma-separated (`*` for any), that may call the API from another origin. A listed origin may also send requests without a key where keys are optional. See [api-integration.md](api-integration.md#authenticating). |
| `LOG_LEVEL` | `info` | API, CLI | The least severe message logged: `debug`, `info`, `warn` or `error`, in any case; anything else counts as `info`. At `info` each request is logged as it starts and as it ends, at `warn` only the refused and failed ones, at `error` only the errors a request ended in. What the server prints as it starts and stops, and its warnings about stored data it could not read or write, are printed at every level. The CLI shows its services' messages only with `--verbose`. |
| `QUERY_TIMEOUT_MS` | `2000` | API | Time budget of a request (every route but `/api/ingest`, `/api/feedback`, `/merge` of `/api/graphs/:id` (`MERGE_TIMEOUT_MS`), and its `/data`, `/branch`, `/rollback` and `/restore`, which read a whole graph and have at least 60 s) and of a database query; a request over it is answered 408. At least 100. |
| `GRAPH_WRITE_WAIT_MS` | `5000` | API, stream | How long a write waits for another write to the same graph (an import, a merge, a long batch) before it is answered 503 `GRAPH_BUSY` with a `Retry-After`. The wait does not use up `QUERY_TIMEOUT_MS`. The app gives a request up after 10 seconds, so keep the two together below that. At least 100. |
| `CALENDAR_TIMEOUT_MS` | `60000` | API | Time budget of a change of a graph's calendar, of its dry run and of a rollback, which read every date of the graph and may move them all. One over it is answered 408 and has saved nothing. At least 100; one shorter than `QUERY_TIMEOUT_MS` changes nothing. |
| `INGEST_TIMEOUT_MS` | `300000` | API | Time budget of an `/api/ingest` request. |
| `MERGE_TIMEOUT_MS` | `60000` | API | Time budget of a merge and of its preview (`POST /api/graphs/:id/merge`), which read two whole graphs. A merge over it is answered 408 and has saved nothing. At least 100; one shorter than `QUERY_TIMEOUT_MS` is raised to it. |
| `MAX_QUERY_RESULTS` | `10000` | API | Most rows an answer of `/api/temporal/timeline` (events and arcs each), `/overlaps` or `/gaps` holds, whatever `limit` asks for. Those routes take no `limit` above 1000 (100 for `/gaps`), so only a smaller value has an effect; `pagination.limit` in the answer is what was used. At least 1; a value that is not a whole number (`10k`) counts as the default, with a warning. |
| `CACHE_EXPIRATION_MS` | `300000` | API | Lifetime of a cached query result, in Redis or the local cache. A list of causal cycles is kept for one minute whatever this says. At least 1000. |
| `TS_NODE_PROJECT` | `tsconfig.runtime.json`, set by `npm start` and the API image | API start (`tsconfig-paths`) | The tsconfig whose `paths` resolve the compiled backend's `@/` imports against `dist/`. Not for setting by hand. |
| **API keys and access** | | | |
| `API_AUTH_REQUIRED` | `true`; `false` under local execution | API | Whether `/api/events`, `/api/arcs`, `/api/causal`, `/api/temporal` and `/api/inference` require an API key. Set but empty stops the server. |
| `ADMIN_API_KEY` | blank: one is generated | API, CLI, the image's `althistory` | A key the API trusts as `admin`. Blank: the API generates one and prints it (under `NODE_ENV=production`, masked, with the whole key in `<LOCAL_DATA_DIR>/keys/admin-key.txt`). The CLI sends it to a running app when it has no other key. A `CHANGE_ME` placeholder stops the server. |
| `LOCAL_DEV_AUTH_BYPASS` | `false` | API, local mode only | **Dangerous; see the warning above.** `true`: a request with no key acts as `ADMIN_API_KEY`. Only the exact value `true` turns it on (not `1` or `yes`, unlike the other switches), and it does nothing while `ADMIN_API_KEY` is blank. Refused outside local execution and under `NODE_ENV=production`; ignored for a request a browser sends from an origin it does not trust. |
| **Cloud mode: Neo4j and Redis** | | | |
| `NEO4J_URI` | required in cloud mode; `bolt://localhost:7687` otherwise | API | Neo4j's Bolt address. Compose sets `bolt://neo4j:7687`. |
| `NEO4J_USERNAME` | required in cloud mode; `neo4j` otherwise | API | Neo4j user. |
| `NEO4J_PASSWORD` | required in cloud mode (compose refuses to start without it); `password` otherwise | API, compose | Neo4j password. A `CHANGE_ME` placeholder stops the server. |
| `NEO4J_DATABASE` | `neo4j` (`test` under `NODE_ENV=test`) | API, compose | Neo4j database name. |
| `REDIS_HOST` | `localhost` | API | Redis host. Compose sets `redis`. |
| `REDIS_PORT` | `6379` | API, cloud mode | Redis port. A Kubernetes service or container link named `redis` sets this to an address (`tcp://...`), which stops the server: set the number yourself. |
| `REDIS_PASSWORD` | blank: no password | API, compose | Redis password; blank is for a private network only. |
| `CLOUD_SINGLE_REPLICA_STATE` | `false` | API, cloud mode | Must be `true` in cloud mode, or the server refuses to start: graph metadata, jobs, versions and keys are files and rate limits are per process, so the deployment must be one replica with a persistent volume. The flag asserts that; it cannot check it. See [production-deployment.md §4](production-deployment.md#single-replica-persistent-volume--enforced). |
| **Files and the local store** | | | |
| `LOCAL_DATA_DIR` | `./data` (under `timeline/`) | API, CLI, both modes; the image's `althistory` | Where the data lives: the graphs in local mode, and in both modes graph metadata, jobs, versions, exports and API keys. Compose sets `/data`. No `..`. |
| `LOCAL_GRAPH_FILE` | `graph.json` | API, CLI, local mode | File name, under `LOCAL_DATA_DIR`, of the one store that versions before separate graphs kept. If it is there and no graph has taken it over yet, the server copies it into a graph as it starts. Each graph's own data is in `graphs-live/<graphId>.json`, which this does not change. A `.json` name, no path separators. |
| `LOCAL_CACHE_SIZE` | `1000` | API, local mode | Most entries the local query cache holds; the least recently used go first. 1 to 100,000. |
| `LOCAL_MAX_MEMORY_MB` | `512` | API, local mode | Memory bound of the local query cache, in MB; the least recently used entries go first. 64 to 8192. |
| `LOCAL_PERSISTENCE_INTERVAL` | `30000` | API, local mode | How often the local query cache is written to disk, in ms. 1000 to 3,600,000. |
| `LOCAL_BACKUP_ENABLED` | `true` | API, local mode | Periodic backups of the local graph store. |
| `LOCAL_BACKUP_INTERVAL` | `300000` | API, local mode | Time between those backups, in ms. 60,000 to 86,400,000. |
| `LOCAL_EXPORT_ASYNC_ENTITY_THRESHOLD` | `10000` | API, both modes | Entity count above which an export runs as a job instead of in the request. |
| `LOCAL_EXPORT_MAX_IN_MEMORY_BYTES` | `52428800` (50 MB) | API, both modes | Largest export the in-memory export path builds; the streaming paths are not limited by it. |
| `STORAGE_FSYNC` | on | API, CLI, both modes | `false` skips flushing writes to disk. A rename is still atomic against a killed process, but a power loss can lose the last writes. The test setup turns it off. |
| **Ingestion and generation** | | | |
| `OPENAI_API_KEY` | blank | API, CLI | Turns on model extraction and generation with OpenAI. With both keys set, OpenAI is the default. See [ingestion.md](ingestion.md). |
| `ANTHROPIC_API_KEY` | blank | API, CLI | The same with Anthropic. Without either key, extraction is pattern-based. |
| `WIKIMEDIA_CONTACT` | blank | API, CLI | Your email or `User:Name`, added to the User-Agent sent to Wikipedia and Wikidata. |
| `GENERATION_MAX_RUNNING_PER_KEY` | `2` | API | Generation jobs one key may run at once. Digits only. |
| `GENERATION_MAX_RUNNING_TOTAL` | `4` | API | Generation jobs running at once in all. |
| `GENERATION_MAX_PER_KEY_PER_HOUR` | `30` | API | Generation jobs one key may start in an hour. |
| **In-app feedback** ([feedback.md](feedback.md)) | | | |
| `FEEDBACK_ENABLED` | `true` | API | `false` turns the feedback button off for this install, without a rebuild. |
| `FEEDBACK_GITHUB_REPO` | blank | API | `owner/name` that reports are filed in. |
| `FEEDBACK_GITHUB_TOKEN` | blank | API | Token the API files issues with. Without it the app opens GitHub's prefilled form instead. |
| `FEEDBACK_SCREENSHOT_BRANCH` | `feedback-screenshots` | API | Branch screenshots are committed to. |
| `FEEDBACK_LABELS` | `feedback` | API | Labels for each issue, comma-separated; blank gives none. |
| `FEEDBACK_RATE_PER_CLIENT` | `5` | API | Reports accepted per client per 15 minutes. |
| `FEEDBACK_RATE_GLOBAL` | `30` | API | Reports accepted per hour from everyone. |
| `FEEDBACK_GITHUB_API` | `https://api.github.com` | API | GitHub API base, for GitHub Enterprise. |
| **CLI** ([timeline/src/cli/README.md](../timeline/src/cli/README.md)) | | | |
| `ALTHISTORY_API_KEY` | blank | CLI | Key the CLI sends to a running app when `--api-key` is not given (before `ADMIN_API_KEY`). |
| `ALTHISTORY_ALLOW_DIRECT` | unset | CLI | `1` lets `--direct` run while an app is running (when that app keeps its data elsewhere). |
| `ALTHISTORY_GENERATION_TIMEOUT_MS` | `1800000` (30 minutes) | CLI | How long the CLI waits for a generation job on a running app before cancelling it. |
| `ALTHISTORY_CWD` | set by `bin/althistory` | CLI | The directory the caller ran the CLI in; relative paths are read against it. |
| `TS_NODE_TRANSPILE_ONLY` | `true` (set by `bin/althistory`) | CLI | `false` makes ts-node type-check the CLI as it runs (slower). |
| **Frontend build** (inlined by Vite; public) | | | |
| `VITE_API_BASE_URL` | `/api`, on the page's own origin (the dev server proxies it to `BACKEND_PROXY_URL`) | frontend | Base URL of the API. Set it only when the API is on another origin. |
| `VITE_API_URL` | unset | frontend | Host for the live-feed WebSocket, when it is not `VITE_API_BASE_URL`'s (or the page's). |
| `VITE_API_KEY` | blank: the UI asks each browser for a key | frontend, image build argument | The key the bundled UI sends. **Public** to anyone who loads the page: give it a narrow key, never the admin key. See [api-integration.md](api-integration.md#getting-a-key-into-the-bundled-ui). |
| `VITE_FEEDBACK_ENABLED` | `true` | frontend, image build argument | `false` leaves feedback out of the build. |
| `VITE_FEEDBACK_REPO` | `Qworg/althistory` | frontend | Repository the feedback form points at when the API names none. |
| `VITE_DEMO_MODE` | unset (`true` in `.env.demo`) | frontend | Builds the in-browser demo, whose API runs in the page ([frontend/src/demo/README.md](../frontend/src/demo/README.md)). |
| **Frontend dev server** (`vite.config.ts`) | | | |
| `VITE_HOST` | Vite's default (`localhost`) | frontend dev server | Interface the dev server listens on. `start-local.sh --tailscale` sets the Tailscale address. |
| `BACKEND_PROXY_URL` | `http://localhost:3000` | frontend dev server | Where `/api` and `/health` are proxied. |
| `ALTHISTORY_DEV_ALLOWED_HOSTS` | blank | frontend dev server | Extra `Host` names, comma-separated, the dev server answers (it refuses unknown ones). `start-local.sh --tailscale` sets the MagicDNS names. |
| **`start-local.sh`** | | | |
| `TAILSCALE` | unset | `start-local.sh` | `true` or `1` does what `--tailscale` does. |
| `CUSTOM_TAILSCALE_IP` | unset | `start-local.sh` | The address to serve the UI on when `tailscale ip -4` gives none. |
| **Docker Compose** (`docker-compose.yml`, root `.env`) | | | |
| `NEO4J_HEAP_MAX` | `1G` | compose | Neo4j's maximum heap. |
| `NEO4J_PAGECACHE` | `512M` | compose | Neo4j's page cache. |
| `CADDY_SITE_ADDRESS` | `:80` | compose, Caddy | `:80` for plain HTTP (also behind another TLS proxy), or a hostname for Caddy to get a certificate for. See [production-deployment.md §3](production-deployment.md#3-configuration). |
| `WEB_PORT` | `8080` | compose | Host port for Caddy's 80. |
| `WEB_TLS_PORT` | `8443` | compose | Host port for Caddy's 443, used only with a hostname. |
| **Tests and tooling** | | | |
| `NEO4J_TEST_URI` | `NEO4J_URI`, then `bolt://localhost:7687` | cloud test suites | Neo4j the cloud suites use. **They delete data**: point them only at a throwaway database ([production-deployment.md §6](production-deployment.md#6-cloud-integration-tests)). |
| `NEO4J_TEST_USERNAME` | `NEO4J_USERNAME`, then `neo4j` | cloud test suites | Its user. |
| `NEO4J_TEST_PASSWORD` | `NEO4J_PASSWORD`, then `password` | cloud test suites | Its password. |
| `NEO4J_TEST_DATABASE` | `NEO4J_DATABASE`, then `test` | cloud test suites | Its database. |
| `REDIS_TEST_HOST` | `REDIS_HOST`, then `localhost` | cloud test suites | Redis the cloud suites use. |
| `REDIS_TEST_PORT` | `REDIS_PORT`, then `6379` | cloud test suites | Its port. |
| `REDIS_TEST_PASSWORD` | `REDIS_PASSWORD` | cloud test suites | Its password. |
| `LINK_MIGRATION_SINGLES` | `300000` | cloud test suites | Size of the link-migration scale test: id-less edges. |
| `LINK_MIGRATION_PAIRS` | `10000` | cloud test suites | The same: two-link pairs. |
| `ALTHISTORY_TEST_PROJECT` | the one kept test stack | `scripts/run-cloud-tests-fast.sh` | Which kept test stack to run against, when there are several. |
| `TAIL_LINES` | `80` | `scripts/run-cloud-tests-fast.sh` | How many lines of the suites' output to show. |
| `CLOUD_TESTS_IMAGE` | set by `scripts/run-cloud-tests.sh` | `docker-compose.test.yml` | Name of the image the cloud suites run in. |
| `FC_SCALE` | `1` | calendar tests | Runs every test project this many times, each with fresh inputs (`FC_SCALE=20 npm test` is the soak). A whole number from 1 to 100; anything else stops the run. |
| `FC_SEED` | random | calendar tests | Replays the property tests with the seed a failure printed. Under `FC_SCALE`, repetition *n* (from 0) runs with `FC_SEED + n`. |
| `FC_REPEAT` | set per project by `vitest.config.ts` | calendar tests | Which repetition of `FC_SCALE` a project is, for its seed. Not for setting by hand. |
| `TZ` | set per project | calendar tests | The time zone each of the five test projects runs in. |
| `E2E_PORT` | `4173` (app), `4174` (demo), `4176` (site) | e2e | Port of the preview server a Playwright suite starts. |
| `CI` | unset | e2e | Set (as CI does): no `.only`, one retry, one worker, GitHub annotations. |
