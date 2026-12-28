# althistory

Generating historical-ish timelines and events for real and fictional places:
a versioned, multi-graph timeline backend with a React interface and an
agent-first CLI / MCP server for exploring events, arcs, causal chains, and
branches.

**[qworg.github.io/althistory](https://qworg.github.io/althistory/)**: the project page.

![The timeline view: arcs as nested periods above the events, with a tooltip on one event](docs/images/timeline.png)

**New here?** Watch the [one-minute walkthrough](https://qworg.github.io/althistory/#walkthrough)
([download the video](docs/media/walkthrough.mp4)) or read the [illustrated tour](docs/walkthrough.md).
Every picture on this page is generated from the running app; see
[Screenshots and video](#screenshots-and-video).

## A look around

| | |
| --- | --- |
| ![Causal graph view](docs/images/causal-graph.png) | ![Ingestion review step](docs/images/ingestion-review.png) |
| **Causal graph**: every cause-and-effect link, weighted and typed, in a choice of layouts. | **Ingestion**: extract events from Wikipedia, Wikidata or text, and review them before anything is written. |
| ![Actor perspective view](docs/images/actor-perspective.png) | ![Pressure analysis panel](docs/images/pressure-analysis.png) |
| **Actor perspective**: one actor's events, as actor and as target. | **Inferred pressures**: economic, social and political pressures read from clusters of events. |

## Layout

| Path | What it is |
| --- | --- |
| `timeline/` | Express + TypeScript API and CLI (`bin/althistory`). Versioned graph storage (Git-like trees), export/import, inference, ingestion, WebSocket streaming, MCP server. |
| `calendar/` | `@althistory/calendar`: historical dates and invented-world calendars, shared by the API, the CLI and the UI, and property-tested in five time zones. |
| `frontend/` | React + Vite UI. Timeline, causal graph, actor and pressure views, graph/version/import/export panels. |
| `e2e/` | Playwright end-to-end and visual-regression tests against a production build with the API stubbed. |
| `media/` | The generator for the README screenshots and the walkthrough video (Playwright + [Revideo](https://github.com/midrender/revideo)). |
| `site/` | The project page, agent walkthrough and in-browser demo, published to GitHub Pages. |
| `scripts/` | Local setup helpers and the throwaway-stack cloud test runners. |
| `docs/` | Walkthrough, API integration, export format, ingestion, branch/merge, MCP, configuration, production deployment, feedback, the D3/React architecture decision, and the feature requirements (`docs/specs/`). |
| `docker/`, `docker-compose.yml`, `Dockerfile` | Container images and the production stack. |

## Prerequisites & Installation

- **Node.js** >= 24 (what CI and the Docker images run) and `npm`

Install workspace dependencies from the repository root, then the date and
calendar package's test tools (it is not a workspace; the apps compile it
from source and need nothing installed for it):

```bash
npm install
npm install --prefix calendar
```

## Quick start (no Neo4j or Redis)

```bash
./start-local.sh
```

Then open http://localhost:5173. On first run the script writes
`timeline/.env.local` and `frontend/.env.local` (mode 600) with an admin API
key generated for this install; the frontend sends it with every request. If
you made either file yourself, with a model key in it say, the script adds the
settings that are missing, tells you which, and leaves what is there alone. It
copies the admin key from one file to the other only when it looks like one of
this app's (`ak_...`), because every browser can read the frontend's. If your
`timeline/.env.local` does not say which mode to use and `timeline/.env` sets up
cloud mode, that stays as it is.

Local mode needs no API key for the entity routes by default, so the backend
listens on `127.0.0.1` only. To use the app from your other devices on a
tailnet:

```bash
./start-local.sh --tailscale
```

This serves the UI on this machine's Tailscale IP and nowhere else (the script
refuses to start if Tailscale has no address, rather than falling back to
`0.0.0.0`); the backend stays on `127.0.0.1` and the tailnet reaches the API
through the UI's `/api` proxy. In this mode the admin key is **not** put in the
UI's JavaScript, the entity routes require a key (`API_AUTH_REQUIRED=true`
unless you set it otherwise in the environment) and `LOCAL_DEV_AUTH_BYPASS` is
forced off: each browser asks for a key once. The dev server serves only the
app's own files (never `timeline/data` or the `.env` files), and the API sees
each device's own address, so one device's failed keys do not lock out the
others. Paste the admin key on your own devices; for anyone else, create a
narrower key with it ([`docs/api-integration.md`](docs/api-integration.md)),
since the admin key also manages keys.

This is still Vite's **development** server, so use it on a tailnet whose
devices you trust. It compiles and serves source on request and keeps a
WebSocket open for hot reload; it has had file-read advisories of its own
(this repository pins a Vite release with every known one fixed, so keep it
current with `npm audit`). Its "open in editor" link answers only loopback
clients, and in this mode Vite listens only on the Tailscale address, so every
browser (yours on this machine included) arrives from a non-loopback address:
the link works for no one. To share the app beyond your own
devices, deploy the built bundle behind Caddy instead
([`docs/production-deployment.md`](docs/production-deployment.md); its
Tailscale overlay serves it on the tailnet with HTTPS).

Or run the two packages by hand. Give the backend an admin key and the frontend
the same one. The graph routes need a key in every mode, and so do import,
export, ingestion and key management; `API_AUTH_REQUIRED=false`, the default in
local mode, does not change that (only `LOCAL_DEV_AUTH_BYPASS=true` does):

```bash
# One admin key for both halves: the backend registers it, the frontend sends it.
KEY=ak_$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")
printf 'LOCAL_EXECUTION_ENABLED=true\nADMIN_API_KEY=%s\n' "$KEY" > timeline/.env.local
printf 'VITE_API_KEY=%s\nVITE_API_BASE_URL=/api\n' "$KEY" > frontend/.env.local
chmod 600 timeline/.env.local frontend/.env.local

cd timeline && npm run dev    # port 3000
cd frontend && npm run dev    # port 5173, in a second terminal
```

Local mode stores graphs, versions and jobs as JSON under `LOCAL_DATA_DIR`
(default `./data`). Cloud mode (`LOCAL_EXECUTION_ENABLED=false`) puts the
entities in Neo4j and uses Redis, but graph metadata, jobs, versions and API
keys are still files, and the rate-limit counters are per process — so cloud
mode is **one replica with a persistent volume** and refuses to start without
`CLOUD_SINGLE_REPLICA_STATE=true`. See
[`docs/production-deployment.md`](docs/production-deployment.md#4-state-and-persistence).

## Back up, restore and upgrade

This is for local mode. The container stack has its own steps in
[`docs/production-deployment.md`](docs/production-deployment.md#back-up-restore-and-upgrade).

Everything you make is in `timeline/data`, or the folder `LOCAL_DATA_DIR`
names: graphs, all their versions, calendars, API keys and extractions waiting
for review. The admin key is in the two `.env.local` files.

**Back up.** Stop the app (Ctrl+C) and wait for "All services stopped", since it
still saves while it shuts down. Then, in the repository root:

```bash
(umask 077; tar -czf ~/althistory-$(date +%F).tar.gz timeline/data timeline/.env.local frontend/.env.local)
```

Keep the file private: it holds your admin key, and a model key if
`timeline/.env.local` has one. If `LOCAL_DATA_DIR` is set, archive that folder
instead of `timeline/data`.

Do not copy the folder while the app runs. The copy can miss a file that a
version names, and a graph in that state can no longer be branched, copied or
merged; `tar` does not always warn. If the app cannot stop, export each graph
instead (`./bin/althistory export <graphId> -o <file>`). An export holds the
graph and its calendars, without its versions, the API keys, or which graph a
branch came from.

**Restore.** Install the same release or a newer one, start nothing, and:

```bash
mv timeline/data ~/althistory-data-aside   # only if there is one
tar -xzf ~/althistory-<date>.tar.gz
./start-local.sh
```

Do not unpack over existing data. The app would find the newer versions still
there and carry on from those. Without the two `.env.local` files the start
script makes a new admin key; the keys in the backup go on working, the old
admin key too, so revoke that one if you no longer have it.

**Upgrade.** Back up first, then:

```bash
git pull
npm install
./start-local.sh
```

**Going back to an older release is not supported.** An older release cannot
read the versions a newer one wrote: it answers `500` to edits, and a deletion
takes the record out of the graph with no version of it. The way back is the
backup made before the upgrade: check out the older release, run `npm install`,
and restore. What you did since is not in it. To keep that, export those graphs
with the newer release first and import the files after going back.

Two things to know about copies of the folder:

- A branch shares unchanged files with its original through hard links. `tar`,
  `cp -a` and `rsync -aH` keep them. `cp -r` and `rsync -a` give a copy that
  works as well and is larger (32 MB instead of 27 MB in one install with
  several branches; as a `.tar.gz` it was 2 MB).
- `timeline/data/backups/` is not a backup of the install. The app copies each
  changed graph's current events, arcs and links there every five minutes and
  keeps ten. They hold no versions and no keys, and are on the same disk.

## Agent CLI & MCP Server

`./bin/althistory` is a scriptable CLI, and `./bin/althistory mcp` a stdio
Model Context Protocol (MCP) server, so an agent such as Claude can write a
history with you: bend a real one at a point of divergence, or invent a world
with no real history under it. The agent does the writing through the tools;
althistory keeps the events, ages and causes in a graph, refuses a cause dated
after its effect, validates the whole, and branches it at any event. Both
connect to a running app on `http://127.0.0.1:3000` (so changes appear live in
the web UI) or, when none is running, work on the local files.

Register the server with your client (more in
[`docs/mcp-agent-guide.md`](docs/mcp-agent-guide.md) and [`.mcp/`](.mcp/)):

```bash
npm link   # puts althistory on your PATH
claude mcp add --scope user althistory -- althistory mcp   # Claude Code
```

```json
{ "mcpServers": { "althistory": { "command": "althistory", "args": ["mcp"] } } }
```

The server offers three prompts, one for each way of working (in Claude Code,
`/althistory:worldbuild` and so on; run one, then describe your world or
premise in your next message):

| Prompt | For |
| --- | --- |
| `worldbuild` | An invented world: its calendar, ages, events and causes. |
| `alternate_history` | Real history turned at one moment, grounded in what really happened before it. |
| `grow_history` | Extending a graph you already have, and branching where it forks. |

An invented world keeps its own **calendars**, of any shape: a day of any
length divided its own way, months and festival days of any length, leap
years, eras, a week, and how its dates are written. Vael's Reckoning has
twelve months of thirty days, Midyear's Day, and four Drowned Days at the
year's end (five every sixth year), in a day of thirty Earth hours; its coast
keeps the Tide-count beside it. The app, the API, the CLI and the MCP tools
all take the world's dates ("Thaw 4, 312 AR", "Thaw 312 AR" for a month); the
app, the MCP tools and the exports write them, and the app can show them in
any of the world's calendars. A set whose text could read back as another
date (in its own calendar or another of the world's) is refused, with an
example.
Every date is still one moment on the graph's timeline, so sorting, causal
order and validation are unchanged. The calendars are defined in
[docs/specs/world-calendars.md](docs/specs/world-calendars.md), and Vael's two
are a file to copy, [vael-calendars.json](docs/examples/vael-calendars.json);
a world that
keeps Earth's calendar and only counts its own years can give just the year
that is its year 1 (`epochYear`) and a label (`eraLabel`).

`generate timeline` (and the `generate_timeline` tool, and **Graph ›
Generate…** in the web app) drafts a graph whole-cloth from a premise or a
world description. It uses a model only when
`ANTHROPIC_API_KEY` or `OPENAI_API_KEY` is set where the drafting runs; put it
in `timeline/.env.local`, which the app, the CLI and the MCP server all read
(before or after the first `./start-local.sh`; restart the app to pick it up).
Without one it returns a template skeleton, and the result says
`"source": "template"`. With the app running, the CLI and the MCP server work
through it (authenticating with the app's admin key, also from
`timeline/.env.local`), generation included: the app runs it as a cancellable job, writes the graph as it goes,
and shows the changes in the open window as they are made. Don't add
`--direct` while the app runs; the CLI refuses, because two processes would
write the same files.

```bash
./bin/althistory schema                 # the JSON Schema of every command
./bin/althistory schema --mcp           # the MCP tools

# An invented world, with its calendars from a file: Vael's, to use or to start your own from
./bin/althistory graph create "Vael" --calendar-file docs/examples/vael-calendars.json
./bin/althistory event add "The harbours close" -g <graphId> -a Priests --target Kings -t "Midyear's Day, 141 AR"
./bin/althistory generate timeline --world "A drowned archipelago ruled by salt-kings" --era-label AR
./bin/althistory prompt worldbuild world="A drowned archipelago" --plain   # the brief, for any agent

# Real and alternate history
./bin/althistory ingest url "https://en.wikipedia.org/wiki/Battle_of_Hastings" -g <graphId>
# With the app running that only stages it; write it with:
./bin/althistory ingest approve <jobId> -g <graphId>
./bin/althistory generate timeline --premise "Byzantium wins at Manzikert" --divergence-point "1071-08-26"
./bin/althistory generate simulate -g <graphId> --steps 3 --months 12
./bin/althistory validate <graphId> --auto-repair
./bin/althistory --plain export <graphId> --format markdown
```

The [project page](https://qworg.github.io/althistory/agents.html) walks
through building a world with Claude, and the
[demo](https://qworg.github.io/althistory/demo/?start=world) opens the result.

## Tests

```bash
./run-tests.sh            # calendar + backend + frontend unit/integration suites
```

```bash
cd calendar && npm test   # property tests, once in each of five time zones
cd timeline && npm test
cd frontend && npm test
```

End-to-end, against a real browser and a production build (API stubbed):

```bash
cd e2e
npm ci
npx playwright install chromium
npx playwright test
```

Cloud integration suites run against a throwaway Neo4j and Redis (they delete
data inside their own test stack):

```bash
./scripts/run-cloud-tests.sh
```

CI (`.github/workflows/ci.yml`) gates all three packages on typecheck, ESLint
and their test suites (the two apps with coverage), the backend and frontend
production builds, and the non-visual Playwright specs; it also runs the cloud
suites, Docker image builds and the media typecheck.

## Screenshots and video

The images in this README, [`docs/walkthrough.md`](docs/walkthrough.md) and
the walkthrough video are generated, not hand-made. Rerun the generator
whenever the interface changes and commit what it writes:

```bash
cd media
npm ci
npx playwright install chromium   # once
npm run generate                  # ~2 min: build, seed, capture, render
```

It builds the backend and frontend, starts them privately on free ports with
a throwaway data directory, seeds a curated demo graph through the API, drives
the real app with Playwright, and renders the video with
[Revideo](https://github.com/midrender/revideo). It writes
`docs/images/*.png` (including the poster),
`docs/images/site/walkthrough-poster.webp`, `docs/media/walkthrough.mp4` and
its captions `docs/media/walkthrough.vtt`, and touches nothing else: not your
data, your ports, or `frontend/dist`. The
[project page](https://qworg.github.io/althistory/#walkthrough) serves the
repository copy. See [`media/README.md`](media/README.md) to change the tour or
the narration and for notes on GitHub's separate video upload.

## Configuration

Everything is set with environment variables.
[`docs/configuration.md`](docs/configuration.md) lists every one the code
reads, with its default, what reads it and what it does; a test keeps that
table complete. The ones most installs touch are `LOCAL_EXECUTION_ENABLED`
(local JSON store or Neo4j/Redis), `ADMIN_API_KEY`, `API_AUTH_REQUIRED`,
`LOCAL_DATA_DIR`, the `NEO4J_*` and `REDIS_*` connection settings and
`CLOUD_SINGLE_REPLICA_STATE` in cloud mode, and a model key
(`OPENAI_API_KEY` or `ANTHROPIC_API_KEY`) for model extraction.

**`LOCAL_DEV_AUTH_BYPASS=true` makes every request without a key act as the
admin key.** It is refused outside local execution and under
`NODE_ENV=production`; never set it on a machine others can reach.

## API description

The HTTP API is described by an OpenAPI 3 document, generated from the route
table so it cannot describe a route that is not mounted:

```bash
curl http://localhost:3000/api/openapi.json
```

A route that is added without a description fails the backend test suite
(`src/api/openapi/openapi.test.ts`) — the description of each operation is
hand-written in `timeline/src/api/openapi/operations.ts`, and the document
builder refuses to describe a route that has no entry there.

## Documentation

- [`docs/walkthrough.md`](docs/walkthrough.md) — an illustrated tour of the interface for new users.
- [`AGENTS.md`](AGENTS.md) — code style, architecture rules and build commands.
- [`CLAUDE.md`](CLAUDE.md) — developer and agent quick reference.
- [`docs/api-integration.md`](docs/api-integration.md) — using the API from outside: keys, permissions, graph scoping, rate limits, jobs and webhooks.
- [`docs/export-format.md`](docs/export-format.md) — the export document field by field, and how to verify its checksum.
- [`docs/ingestion.md`](docs/ingestion.md) — getting history in: CLI, API, the review step, and what the LLM modes cost.
- [`docs/branch-merge-resolver.md`](docs/branch-merge-resolver.md) — combining two graphs and the anomalies the merge checks.
- [`docs/mcp-agent-guide.md`](docs/mcp-agent-guide.md) — MCP server tools and agent workflow guide.
- [`docs/autonomous-simulation-engine.md`](docs/autonomous-simulation-engine.md) — autonomous multi-step timeline simulation engine.
- [`docs/configuration.md`](docs/configuration.md) — every environment variable, its default and what reads it.
- [`docs/production-deployment.md`](docs/production-deployment.md) — container, cloud stack, and operational procedures.
- [`docs/feedback.md`](docs/feedback.md) — the in-app feedback button, what it captures, and how it files reports.
- [`docs/adr-001-d3-react-integration.md`](docs/adr-001-d3-react-integration.md) — which timeline components React renders and which D3 owns.
- [`docs/specs/`](docs/specs/) — feature requirements; the `Req N` numbers in code comments refer to these.
- `GET /api/openapi.json` — the authoritative HTTP route list.
- [`e2e/README.md`](e2e/README.md) — end-to-end and visual-regression workflow.
- [`media/README.md`](media/README.md) — the screenshot and walkthrough-video generator.

## License

Released under the [MIT License](LICENSE).
