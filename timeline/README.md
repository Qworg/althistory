# Hierarchical Temporal Graph System

A sophisticated system for capturing, analyzing, and visualizing historical events across multiple temporal scales using graph database technology. The system supports both cloud-based deployment, where it connects to Neo4j for the legacy global event/arc graph and to Redis for query caching, as well as local execution for offline development. In every mode, Phase 1/3 I/O state (the graph index and per-graph store, version history, export files, async jobs, rate-limit counters and API keys) is file-backed JSON under `LOCAL_DATA_DIR`, per process rather than a shared store; see the Cloud Execution Mode section below for details.

## 🌟 Features

- **Hierarchical Temporal Modeling**: Capture events and arcs (periods) at multiple temporal scales
- **Causal Relationship Analysis**: Model and analyze cause-and-effect relationships between events
- **Graph Visualization**: Interactive timeline and causal graph visualizations
- **Dual Execution Modes**: Run locally for development or deploy to cloud with Neo4j/Redis for the legacy graph and query cache
- **Performance Optimized**: Intelligent caching, query optimization, and connection pooling
- **Real-time Analysis**: Inference engine for detecting patterns and suggesting relationships

## 🏗️ Architecture

### Core Components
- **Events**: Specific historical occurrences with precise temporal information
- **Arcs**: Historical phases or periods that can contain events and other arcs
- **Causal Relationships**: Weighted connections showing influence between events
- **Inferred Pressures**: System-calculated influences between temporal entities

### Technology Stack
- **Backend**: Node.js, Express.js, TypeScript
- **Database**: Neo4j (legacy global event/arc graph) + Redis (query cache) in cloud mode; Phase 1/3 I/O state is file-backed JSON in every mode
- **Frontend**: React, D3.js, Cytoscape.js
- **Testing**: Vitest, React Testing Library

## 🚀 Quick Start

### Prerequisites

#### For Local Development (Recommended for getting started)
- Node.js 24+ and npm
- Git

#### For Cloud Deployment
- Node.js 24+ and npm
- Neo4j 4.4+ database instance (legacy global event/arc graph and graph copy)
- Redis 6+ instance (query cache)
- Git

> **Phase 1/3 I/O state is file-backed JSON in cloud mode too.** The graph index
> and per-graph store, version history, export files, async jobs, rate-limit
> counters and API keys are read from and written to JSON files under
> `LOCAL_DATA_DIR` in every mode, including cloud. That state is per-process:
> two app instances do not share it through Redis or Neo4j. Only the legacy
> global event/arc graph data and `GraphCopyService` use Neo4j, and only the
> legacy query cache uses Redis.

### ⚡ 5-Minute Local Setup

Get running locally in under 5 minutes with zero infrastructure:

```bash
# Clone and setup
git clone <repository-url>
cd hierarchical-temporal-graph
npm install

# Quick local configuration
echo "LOCAL_EXECUTION_ENABLED=true" > .env.local
echo "PORT=3000" >> .env.local

# Start developing immediately
npm run dev
```

Your application will be running at `http://localhost:3000` with:
- ✅ Zero database setup required
- ✅ Automatic file-based storage in `./data/`
- ✅ Hot reload for development
- ✅ Built-in backup system

### Installation

1. **Clone the repository**
   ```bash
   git clone <repository-url>
   cd hierarchical-temporal-graph
   ```

2. **Install dependencies**
   ```bash
   npm install
   ```

3. **Choose your execution mode** (see detailed instructions below)

### 🔄 Switching Between Modes

You can easily switch between local and cloud execution modes:

**Switch to Local Mode**
```bash
# Create or update your environment file
echo "LOCAL_EXECUTION_ENABLED=true" > .env.local
npm run dev
```

**Switch to Cloud Mode**

The server reads the environment, then `timeline/.env.local`, then
`timeline/.env` (strongest first); it reads no `.env.production`. So put the
cloud settings in `.env.local` (replacing the local-mode line, which would
otherwise win) or in the environment:
```bash
cat > .env.local <<'EOF'
LOCAL_EXECUTION_ENABLED=false
NEO4J_URI=bolt://your-neo4j-host:7687
NEO4J_USERNAME=your-username
NEO4J_PASSWORD=your-password
REDIS_HOST=your-redis-host
CLOUD_SINGLE_REPLICA_STATE=true
EOF
chmod 600 .env.local

# Build and start in production mode
npm run build
NODE_ENV=production npm start
```

**Moving a graph between modes**: export it with the CLI in one mode and
import it in the other (`althistory export` and `althistory import`; see
[`src/cli/README.md`](src/cli/README.md)).

## 🏠 Local Execution Mode (Offline Development)

Perfect for development, testing, or when you don't have access to Neo4j/Redis infrastructure.

### Setup

1. **Create local environment file**
   ```bash
   cp .env.example .env.local
   ```

2. **Configure local execution in `.env.local`**
   ```env
   # Enable local execution mode
   LOCAL_EXECUTION_ENABLED=true
   
   # Local storage configuration
   LOCAL_DATA_DIR=./data
   LOCAL_GRAPH_FILE=graph.json
   LOCAL_MAX_MEMORY_MB=512
   LOCAL_CACHE_SIZE=1000
   
   # Optional: Backup settings
   LOCAL_BACKUP_ENABLED=true
   LOCAL_BACKUP_INTERVAL=300000
   
   # Application settings
   PORT=3000
   NODE_ENV=development
   ```

3. **Start the application**
   ```bash
   npm run dev
   ```

### Local Mode Features

- **Zero Infrastructure**: No external databases required
- **File-based Storage**: All data stored in JSON files in `LOCAL_DATA_DIR`
- **Automatic Backups**: Configurable backup creation with retention
- **Memory Management**: LRU eviction when memory limits are reached
- **Persistence**: Every write is on disk before it is answered, so a crash or
  `kill -9` loses nothing that was acknowledged (see below)
- **Offline Capable**: Works completely without internet connection

### Local Data Structure
```
data/
├── graphs/
│   ├── index.json                    # Graph metadata
│   └── <graphId>/                    # A graph's metadata and version store
│       ├── current.json              # The head tree
│       ├── versions/<n>.json         # Recent versions
│       ├── objects/<hash>.json       # Content-addressed entities and small trees
│       ├── objects/<hash>.tree       # Large trees, compressed: whole, or as a difference
│       └── packs/pack_v<a>-<b>_*.json  # Older versions, packed and compressed
├── graphs-removing/                  # Permanently deleted graphs whose files are still going
├── graphs-live/
│   └── <graphId>.json                # A graph's live store
└── backups/                          # Automatic backups, one series per graph
    ├── <graphId>_backup_2024-01-01T10-00-00-000Z.json
    └── ...
```

### Durability in local mode

- **Writes are saved before they are answered.** A graph's live store is
  written to disk after every change (writes that arrive together share one
  save). A command that writes many entities saves once at its end, before it
  answers or reports done: a batch, an import, a generation job, a simulation
  (once per step, before the step is reported), an ingest, a validator's
  auto-repair, an arc move or delete. Saves to one file never overlap, so an
  older snapshot can never land after a newer one. A save that fails (a full
  disk) fails the write with a `500`, but the change stays in memory, where
  reads see it and the next successful save writes it; to drop it, restart
  the app before another write. A batch's save comes after its version is
  recorded, so a batch answered `500` this way is in the version history (see
  `docs/api-integration.md` before sending it again).
- **The live store can be ahead of its head.** A write lands in the live store,
  is saved, and then is versioned: a process killed between the two leaves a
  change the live store holds and no version does. Startup does not undo it
  (the store records the head it held before, which is still the head), so
  the change stays in the graph unversioned until a later edit of that entity
  versions it; a rollback or a branch does not include it.
- **Every file is replaced atomically**: written whole to a temporary file,
  flushed to the disk (`fsync`), then renamed over the old one. A crash
  mid-save leaves the previous complete file, never a torn one. The version
  store's files (`current.json`, version records, objects, trees, packs) are
  written the same way. `STORAGE_FSYNC=false` skips the `fsync` (faster, but a
  power cut may then lose the last writes); the test suite sets it.
- **Startup repair.** Each live-store file records the version-store head it
  holds (the number is in the file; after a commit that needed no save of its
  own it is in a small sidecar, `<graphId>.json.synced`, that names the
  snapshot it is for). At startup a live store that is behind its head (the
  process was killed between a write's two saves, or mid-rebuild after a
  rollback, branch or merge) is first copied to
  `backups/<graphId>_before-repair_<time>.json` (with a `repair` note of what
  was found; the newest three of each graph are kept, and a store already
  marked as rebuilding is not copied again, so a rebuild that keeps failing
  cannot push the first copy out), marked as rebuilding (so a rebuild that
  fails is done again at the next start) and rebuilt from the head.
  A file from an older release, which has no record, is compared with the
  graph's whole history and its head:
  - every event, arc and link in it that **no version of the graph ever
    held** is committed as a new version first (a link whose event is in
    neither the head nor that commit is left out);
  - it is then rebuilt if it **lacks anything the head holds**, holds an
    entity a version deleted (which is not brought back), holds an entity
    **whose content differs from the head's**, holds a link left out, or was
    last saved before the head's latest version (allowing 50 ms for the file
    clock). A rebuild drops what only the file said: an edit an older release
    made to the live store alone is gone from the graph, and its id is listed
    (`differsFromHead`) in the log and in the copy, which keeps the edited
    entity; the copy's note also lists the links left out (`leftOut`).
    Nothing is merged automatically;
  - otherwise it holds exactly the head, and records it.

  Until a repair settles such a file it stays "unknown": a commit never marks
  it current, and a save keeps the time the older release last saved it. A
  graph with no version at all has its live store committed as its first
  version. Rebuilding skips an event or arc whose id the other kind already
  took (the log names it), and reports, rather than drops silently, an object
  the version store cannot read.
- **A graph whose repair failed** (the log says why, under "Could not check or
  rebuild a live store at startup") may hold a stale live store. The process
  serves its reads but refuses writes to its content with a `503`
  (`details.code: GRAPH_REPAIR_FAILED`) until a restart repairs it: an entity
  write, and also a rollback, merge, import or approved ingestion, which is
  refused before it records a version. Version labels, graph metadata and
  deleting the graph are still allowed.
- **One repair at a time.** The app (at startup, before it listens) and the
  CLI's direct engine take `<data>/.live-store-repair.lock` for the repair;
  its holder touches it every five seconds, and one nobody touched for 30
  seconds is taken over, whatever process it names (the pid and host in it
  are for messages). The app waits for it; the direct engine, meeting an app
  that is starting, stops with `REPAIR_IN_PROGRESS` and writes nothing. The
  lock covers the repair only: running the direct engine beside a running
  app stays unsupported (the CLI refuses `--direct` when it finds the app),
  and a CLI that started first goes on writing while the app repairs after
  it. Two limits:
  - A lock's age is the lock file's time against the reading host's clock,
    so a data directory on a volume shared by several hosts needs their
    clocks in step (NTP): with more than 30 seconds between them, one host
    can take a lock another still holds, or wait on one nobody holds.
  - When three or more processes take over one stale lock at once, the
    race can leave behind a lock file that nobody holds; a process starting
    after it waits until that file is 30 seconds old. A start can be delayed
    by up to 30 seconds this way.
- **Backups** are taken from a fresh save of the live store, are named after
  the graph (`<graphId>_backup_<time>.json`), and are not repeated for a graph
  that has not changed; the last 10 of each graph are kept (found by their names
  in `backups/`, so one a crash left unlisted is pruned too). To restore one,
  stop the app and copy it over `data/graphs-live/<graphId>.json`. Startup
  repair then treats it by its record: a backup that records an older version than the head is rebuilt
  from the head, which undoes the restore. To go back in time use a rollback
  instead; a backup is for a live store lost or damaged.
- **What the history takes on disk.** Each version adds its record, the
  entities it changed, and its *tree* (the list of every entity in the graph
  with the hash of its content). A tree under 4 KB of JSON is stored whole. A
  larger one is stored as its difference from an earlier whole tree, and a new
  whole one is written after 64 differences, or once a difference is more than
  an eighth of the tree. Reading any version takes at most two tree files. In
  a graph of 4,000 events and 3,000 links, one edit adds about 12 KB of disk
  while its version is recent (most of it is three small files, a 4 KB block
  each), and about 7 KB once it is packed; 500 edits added 7 MB. Before this,
  one edit added about 600 KB, and packing did not reduce it. What does not
  shrink: each entity of the current graph has its own file (a 4 KB block at
  least, so 7,000 entities take about 28 MB), and packs an older release wrote
  stay as they are. `althistory graph storage <id>` and
  `GET /api/graphs/:id/storage` say what a graph takes.
- **Damage stays where it is.** What is read is checked against the hash it is
  named by. What a damaged or missing file costs depends on the file:
  - **A tree** costs nothing as long as the version records are there. Each
    says what it added, changed and deleted, so the tree is made again from
    them when it is next needed, checked against its hash, written back whole
    and logged. A new tree is stored against a whole one only after that one
    was read back from the disk.
  - **A version record** costs that version. The trees after it are not
    affected; one that is damaged too can be made again only from a readable
    tree between the two. Where that fails, opening the version is an error
    that names the files, never an empty graph.
  - **A pack** costs the versions in it, and the records only it holds. Once a
    garbage collection has removed their own files, later versions can need
    those too, but never the newest: its records keep their own files.
  - **A record** (an event, arc, link or pressure) is left out of each version
    that names it. `GET /api/graphs/:id/data` lists what was left out under
    `unreadable`, and the timeline says so beside a branch it compares with such
    a version. A branch, a copy, a merge, and a rollback to such a version are
    refused. An export leaves it out and names it, in the file
    (`metadata.adjustments`) and where the export is made; the CLI's
    `graph diff` does not compare it, and says so. The live store, which the
    app works on, has its own copy. An edit of the record, even one that
    changes nothing, writes it to the history anew from there, and its deletion
    takes it out: either ends the refusals for the graph as it is now, though
    not for the versions before. A few things of a record are in the history
    only: where it was imported from (`sourceRef`) and, of a link, its
    `metadata` and what it refers to in other graphs (`metadata.crossGraphRefs`,
    `causeGraphId`, `effectGraphId`). The edit takes them from the version of this graph
    whose record of it, with what the live store has, gives the hash of the lost
    file: that is then all there was. When none does, it takes them from the
    newest one that can be read, and the version's text and the `warnings` of
    the answer, which the app and the CLI show, say what may be lost. An arc whose parent neither the
    live store nor such a version says is edited only when the edit names it.
    Any other write that needs the record (a batch, or deleting an arc it is in)
    is refused and says which one it is. When the live store is rebuilt from the
    history (a restore, a merge), it leaves a damaged record out: that one can
    no longer be edited (404), and its deletion still takes it out of the
    history. A link is then named by its `id` (`althistory causal unlink --id`),
    unless an older version tells its events. A file that merely could not be read
    just now (too many open files) is not taken for damaged: the write is refused
    and says to try again. One the system does not let the app read (`EACCES`,
    `EIO`) is not either: the message gives the code and the file, for its
    permissions or the disk to be seen to; a deletion of the record works without it.

  A file put back from a backup of the data directory brings back what it held.
- **Going back to an older release is not supported.** This release reads
  everything older ones wrote, and does not convert it. An older release
  cannot read what this one writes: it says "Tree not found" when it opens
  such a version, and records no new version of the graph. Adding or editing
  anything then answers 500; a deletion answers 500 too, but the live store
  has already lost the record, and no version says so. To go back, either
  restore a copy of `LOCAL_DATA_DIR` made before the upgrade, or export each
  graph with this release (`althistory export <id>`, or **Export** in the app)
  and import the files into an empty data directory under the older one. An
  export holds the graph as it is, or one version of it, not its history.
- **Packing.** Every 100 versions, the versions older than the last 100 that
  are not yet packed are written to one new pack, in the background (the write
  that set it off is not held up, and other writes carry on). The pack is read
  back from the disk and compared before their loose files are removed; one
  that does not read back is discarded and the files stay. A version that cannot be read is left loose and logged,
  and the runs of readable versions on either side of it are packed. A pack is
  never rewritten, and versions a pack already holds are never packed again:
  their own files, left by a crash before they were removed, are removed by
  the next pack (only a file that is the very record the pack holds, and never
  the head's: a version an older release numbered over a packed one is kept,
  and logged). Older releases packed from version 0 every time, each pack
  holding the one before it; when the next pack is written, every such pack
  that another covers is removed, keeping the widest, provided the widest can
  be read and holds everything the other does. The version history
  lists packed versions as well as loose ones. A garbage collection
  (`POST /api/graphs/:id/gc`) removes the loose copies of objects a pack holds
  that the head does not name, records that no version it can open names, and
  temporary files a crash left behind. It keeps what the trees of the versions
  name, so a version record or a pack that is gone takes nothing with it that
  another version needs; while the tree of a version cannot be read, it removes
  nothing and says why. Only the running app does it; the CLI has no command
  for it. A write waits for a step of it (about 50 ms) and never for all of it,
  and the same goes for packing. One collection of a graph runs at a time, to
  its end; asking again while it runs waits for its result, and past a minute
  the answer is a `503` `COLLECTION_IN_PROGRESS`.
- **One lock per data directory.** Every part of the app that writes versions
  (entity writes, rollback, merge, import, GC) takes the same per-graph commit
  lock, so a collection never removes a file between a commit's object writes
  and its version record, and two commits never take one version number. The lock is
  the process's own, so never let two processes work on one data directory: the
  CLI refuses `--direct` while an app answers on the default address, but it
  does not see one on another port, and `ALTHISTORY_ALLOW_DIRECT=1` turns the
  check off.
- **A version that cannot be read** is never taken for "not there", which
  could let a commit number itself over it or a collection delete what it
  names. The error and the log say which file it is and why:
  - **Damaged** (torn by a crash before writes were atomic, or corrupted on
    disk). If it is the newest version, the graph records no new version: a
    write fails, and is undone or, a deletion for one, stays in the live store
    only. Stop the app and put `graphs/<graphId>/versions/<n>.json` back from
    a backup if there is one. If not, move it out of the data directory, and
    the next write records version `n` again. What the damaged version
    changed, and the writes made while versions were not recorded, then stay
    in the live store only and never reach the history (a later edit of each
    such entity versions it). If it is an older one, versions are still
    recorded and packing leaves it loose, but garbage collection refuses to
    run. Put the file back from a backup if there is one. If not, leave it:
    only `n` cannot be opened, and a collection only frees disk space. Moving
    it out lets collections run again, and they then remove for good the
    records that only `n` has. A file that holds the record of another version
    is damaged too.
  - **Not readable** (`EACCES`, `EMFILE`, `EIO`): the file may be intact, so
    do not move it; fix the permissions, the open-file limit or the disk, and
    carry on. A version left loose this way while packing passed it stays
    loose once it is readable again (harmless: it is read from its own file).
  - **Vanished** (listed, then gone): an operation running at the same time
    moved it; retry.
- **Ids are never overwritten.** Creating an event or arc whose id is already
  taken in the graph, by an event or an arc, is refused with a `400`.
- **A failed atomic transaction** (`POST /api/batch/transaction` with
  `atomic: true`) changes nothing: what it created is deleted, and what it
  updated, moved or deleted is put back as it was, a deleted event's links
  included. What could not be put back is listed in `rollbackFailures`, and `rollbackPerformed` is
  then `false`.

## ☁️ Cloud Execution Mode (Production)

For production deployments that connect to Neo4j (the legacy global event/arc graph and graph copy) and Redis (query caching). The Phase 1/3 I/O state is file-backed JSON in this mode as well; see the note under Prerequisites above.

### Prerequisites Setup

#### Neo4j Database
1. **Install Neo4j**
   - [Neo4j Desktop](https://neo4j.com/download/) (easiest for development)
   - [Neo4j Community Server](https://neo4j.com/deployment-center/)
   - Cloud options: [Neo4j Aura](https://neo4j.com/cloud/aura/)

2. **Create database and user**
   ```cypher
   CREATE DATABASE temporalgraph;
   CREATE USER temporaluser SET PASSWORD 'your-secure-password';
   GRANT ROLE admin TO temporaluser;
   ```

#### Redis Cache
1. **Install Redis**
   - macOS: `brew install redis && brew services start redis`
   - Ubuntu: `sudo apt install redis-server`
   - Docker: `docker run -d -p 6379:6379 redis:alpine`
   - Cloud options: Redis Cloud, AWS ElastiCache, etc.

### Configuration

1. **Create the environment file** (the server reads `.env.local` and `.env`
   in `timeline/`, and the environment beats both; there is no
   `.env.production`)
   ```bash
   cp .env.example .env
   ```
   A `.env.local` left from local mode beats `.env`: remove its
   `LOCAL_EXECUTION_ENABLED=true`.

2. **Configure cloud execution in `.env`**
   ```env
   # Disable local execution (use cloud infrastructure)
   LOCAL_EXECUTION_ENABLED=false
   
   # Neo4j Configuration
   NEO4J_URI=bolt://localhost:7687
   NEO4J_USERNAME=temporaluser
   NEO4J_PASSWORD=your-secure-password
   NEO4J_DATABASE=temporalgraph
   
   # Redis Configuration
   REDIS_HOST=localhost
   REDIS_PORT=6379
   REDIS_PASSWORD=your-redis-password
   
   # Required in cloud mode: one replica with a persistent LOCAL_DATA_DIR
   # (docs/production-deployment.md section 4)
   CLOUD_SINGLE_REPLICA_STATE=true
   
   # Application Configuration
   PORT=3000
   NODE_ENV=production
   
   # Performance Tuning (QUERY_TIMEOUT_MS is a request's budget; default 2000)
   QUERY_TIMEOUT_MS=2000
   MAX_QUERY_RESULTS=10000
   CACHE_EXPIRATION_MS=300000
   
   # CORS Configuration
   CORS_ORIGIN=https://yourdomain.com
   ```

3. **Build and start the application**
   ```bash
   npm run build
   npm start
   ```

## 🛠️ Development

### Available Scripts

```bash
# Development with hot reload
npm run dev

# Build for production
npm run build

# Start production server
npm start

# Run tests
npm test

# Run tests in watch mode
npm run test:watch

# Format code
npm run format
```

### Environment Variables Reference

Every variable the code reads, with its default, what reads it and what it
does, is in one table: [`docs/configuration.md`](../docs/configuration.md).
A test (`src/tests/configuration-doc.test.ts`) keeps it complete.

## 📚 API Documentation

### Health Check
```bash
GET /health
```
Returns system health status including database connectivity and service status.

### Events API
```bash
# Create event
POST /api/events
Content-Type: application/json
{
  "description": "World War II begins",
  "actor": "Germany",
  "target": "Poland",
  "timestamp": "1939-09-01T00:00:00Z"
}

# Get events in time range
GET /api/events?start=1939-01-01&end=1945-12-31&limit=100

# Get specific event
GET /api/events/:id

# Update event
PUT /api/events/:id

# Delete event
DELETE /api/events/:id
```

### Arcs API
```bash
# Create arc (historical period)
POST /api/arcs
Content-Type: application/json
{
  "name": "World War II",
  "description": "Global conflict from 1939-1945",
  "start_time": "1939-09-01T00:00:00Z",
  "end_time": "1945-09-02T00:00:00Z",
  "level": 0
}

# Get overlapping arcs
GET /api/arcs/overlapping?start=1940-01-01&end=1940-12-31

# Get arc hierarchy
GET /api/arcs/:id/hierarchy?max_depth=3
```

### Causal Relationships API
```bash
# Create causal relationship
POST /api/causal/relationships
Content-Type: application/json
{
  "cause_event_id": "event1",
  "effect_event_id": "event2",
  "weight": 0.8,
  "confidence": 0.9,
  "evidence": "Historical documentation shows direct causation"
}

# Get causal chain
GET /api/causal/chains/:event_id?max_depth=5

# Detect causal cycles
GET /api/causal/cycles
```

## 🧪 Testing

### Running Tests
```bash
# Run all tests
npm test

# Run tests in watch mode
npm run test:watch

# Run specific test suite
npm test -- src/services/TemporalService.test.ts

# Run performance tests
npm test -- --grep "performance"
```

### Test Structure
- **Unit Tests**: Test individual functions and classes
- **Integration Tests**: Test service interactions and database operations
- **Performance Tests**: Validate system performance under load
- **E2E Tests**: End-to-end workflow testing

## 📊 Monitoring and Performance

### Built-in Monitoring
- **Health Checks**: `/health` endpoint with detailed system status
- **Connection Pool Monitoring**: Real-time database connection statistics
- **Cache Metrics**: Hit rates, response times, and memory usage
- **Query Performance**: Automatic timeout handling and optimization suggestions

### Performance Features
- **Intelligent Caching**: Multi-layer caching with automatic invalidation
- **Connection Pooling**: Optimized database connection management
- **Query Optimization**: Automatic index creation and query analysis
- **Memory Management**: Configurable limits with graceful degradation

## 🚨 Troubleshooting

### Common Issues

#### Local Mode Issues

**Data Directory Permission Errors**
```bash
# Fix data directory permissions
chmod 755 ./data
mkdir -p ./data/backups

# If running on Windows with WSL
sudo chown -R $(whoami):$(whoami) ./data
```

**Memory Limit Exceeded**
```bash
# Increase memory allocation in your environment file
echo "LOCAL_MAX_MEMORY_MB=1024" >> .env.local

# Monitor current memory usage
curl http://localhost:3000/health | jq '.localStorage.memoryUsage'
```

**Backup and Persistence Failures**
```bash
# Check disk space availability
df -h ./data

# Verify backup directory permissions
ls -la ./data/backups/

```

**Data Corruption Recovery**
```bash
# List available backups
ls -la ./data/backups/

# Restore a graph's live store from its latest backup
# Stop the application first, then:
cp ./data/backups/<graphId>_backup_[latest].json ./data/graphs-live/<graphId>.json

# Clear corrupted cache
rm -f ./data/cache.json
```

**File System Errors**
```bash
# Check file system permissions
ls -la ./data/

# Validate JSON file integrity (each graph's own file is in graphs-live/)
node -e "JSON.parse(require('fs').readFileSync('./data/graphs-live/<graphId>.json', 'utf8')); console.log('valid')"

# Reset local storage (WARNING: This will delete all data)
rm -rf ./data && mkdir -p ./data/backups
```

#### Cloud Mode Issues
```bash
# Neo4j connection failed
# Verify NEO4J_URI, credentials, and network connectivity
npm run health

# Redis connection timeout
# Check Redis service status and REDIS_HOST/PORT
redis-cli ping

# Query timeout errors
# Increase QUERY_TIMEOUT_MS or optimize queries
```

#### Performance Issues
```bash
# Enable performance monitoring
NODE_ENV=development npm run dev

# Check cache hit rates
curl http://localhost:3000/health

# Monitor connection pool
# Check connectionPool stats in health endpoint
```

### Debug Mode
```bash
# Enable detailed logging
DEBUG=app:* npm run dev

# Enable database query logging
DEBUG=database:* npm run dev

# Enable all debug output
DEBUG=* npm run dev
```

## 🔧 Advanced Configuration

### Custom Database Schemas
The system automatically creates necessary Neo4j indexes and constraints. For custom schemas:

```cypher
// Create custom indexes
CREATE INDEX event_actor FOR (e:Event) ON (e.actor);
CREATE INDEX arc_level FOR (a:Arc) ON (a.level);

// Create custom constraints
// An id is unique within a graph, not across graphs: a branch holds its parent's ids.
CREATE CONSTRAINT event_graph_id FOR (e:Event) REQUIRE (e.graphId, e.id) IS UNIQUE;
CREATE CONSTRAINT arc_graph_id FOR (a:Arc) REQUIRE (a.graphId, a.id) IS UNIQUE;
```

### Performance Tuning

#### Neo4j Configuration
```conf
# neo4j.conf additions for high performance
dbms.memory.heap.initial_size=2G
dbms.memory.heap.max_size=4G
dbms.memory.pagecache.size=2G
```

#### Redis Configuration
```conf
# redis.conf additions
maxmemory 1gb
maxmemory-policy allkeys-lru
save 900 1
save 300 10
```

## 🤝 Contributing

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/amazing-feature`)
3. Make your changes
4. Add tests for new functionality
5. Run the test suite (`npm test`)
6. Commit your changes (`git commit -m 'Add amazing feature'`)
7. Push to the branch (`git push origin feature/amazing-feature`)
8. Open a Pull Request

### Development Guidelines
- Follow TypeScript best practices
- Maintain test coverage above 80%
- Use descriptive commit messages
- Update documentation for API changes

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](../LICENSE) file for details.

## 🆘 Support

- **Documentation**: Check this README and inline code documentation
- **Issues**: Report bugs and feature requests via GitHub Issues
- **Discussions**: Use GitHub Discussions for questions and community support

## 🗺️ Roadmap

- [ ] GraphQL API support
- [ ] Real-time collaboration features
- [ ] Advanced visualization options
- [ ] Machine learning integration for pattern detection
- [ ] Multi-language support
- [ ] Enhanced security features
- [ ] Mobile application support

---

**Happy graphing! 📈✨**