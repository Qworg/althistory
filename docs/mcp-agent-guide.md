# Althistory Agent Integration & Model Context Protocol (MCP) Guide

This guide explains how AI agents (including Anthropic Claude Desktop, Google Antigravity, Cursor, Roo Code, and autonomous LLM pipelines) connect to and interact with the **Althistory** temporal and causal history platform.

---

## 1. Architecture Overview

Althistory provides an **Agent-First Interface** designed specifically for LLMs to write histories (real, alternate, or of invented worlds with their own calendars) by hand or whole-cloth, ingest historical sources, query causal reasoning paths, and validate timeline consistency.

```mermaid
flowchart TD
    subgraph Agents ["AI Agent Clients"]
        Claude["Claude Desktop"]
        Cursor["Cursor / Roo Code"]
        CustomAgent["Autonomous Agent Loop"]
    end

    subgraph Interface ["Althistory Agent Interface"]
        MCP["McpServer<br/>(stdio JSON-RPC 2.0)"]
        CLI["althistory CLI<br/>(JSON Envelopes)"]
    end

    subgraph Core ["Althistory Engine"]
        Direct["DirectEngine<br/>(In-Process Local Storage)"]
        Remote["RemoteEngine<br/>(HTTP / Tailscale Daemon)"]
        Generator["TimelineGenerator<br/>(5-Pass Synthesis)"]
        Validator["GraphValidator<br/>(Paradox & Cycle Detection)"]
    end

    Agents -->|stdio JSON-RPC| MCP
    Agents -->|subprocess execution| CLI
    MCP --> Remote
    MCP --> Direct
    CLI --> Direct
    CLI --> Remote
    Direct --> Generator
    Direct --> Validator
    Remote -->|"HTTP: entities, generation jobs"| App["Running app<br/>(one writer, live change feed)"]
    App --> Generator
```

### Protocol Standards
- **Transport:** Standard input/output (`stdio`) JSON-RPC 2.0.
- **Protocol Version:** MCP `2024-11-05`.
- **Capabilities:** `tools` and `prompts`.
- **Output Purity:** All operational diagnostics, log messages, and debug traces are strictly directed to `stderr`. `stdout` carries exclusively clean JSON-RPC protocol frames or machine-readable JSON envelopes.
- **Execution Modes:**
  - **Remote Mode (the default when the app is running, or `--url <daemon-url>`):** Works through a running Althistory server (local, LAN, or Tailscale node). The app is the one writer of its graphs, and every command works through it, generation included.
  - **Direct Mode (`--direct`):** In-process execution using local JSON storage (`timeline/data`), requiring no external daemon or network sockets. Only for when **no app is running**: the command refuses while an app answers on `127.0.0.1:3000`, because the app keeps its own copy of each graph in memory and writes the same files, and with no lock between them each would overwrite the other's changes without an error. (`ALTHISTORY_ALLOW_DIRECT=1` overrides the refusal, for an app that keeps its data somewhere else.)

---

## 2. MCP Client Configuration

`npm link` in the clone puts `althistory` on your PATH. If your client cannot
find it (Claude Desktop on macOS starts with a minimal PATH), give the full
path to `bin/althistory` in the clone instead; it runs through `npx`, so
`node` must be on the client's PATH.

When the althistory app is running on `127.0.0.1:3000`, the server works
through it, so what an agent writes appears in the app as it goes; otherwise
it works on the local files (`timeline/data`, the same store the app reads).
The server looks again at each call (an answer is trusted for a few seconds),
so an MCP client that starts the server before `./start-local.sh` is handed
over to the app as soon as it answers: no restart is needed. While it works on
the files it saves them after each call that writes (and every second during a
long one), so an app that starts and opens a graph reads what the agent wrote;
the handover waits for a call still running before it closes the files. The
one window left is a write made between the app loading a graph and the
server's next look for the app (a few seconds): the app does not see it until
it next reads the graph from disk.
Ingestion is the one tool that behaves differently: without the app
`althistory_ingest_text` writes at once; with it, the app only stages the
extraction, and `althistory_approve_ingestion` writes it. Every other tool
works either way, `althistory_generate_timeline` and
`althistory_branch_timeline` included: through the app they run as its
generation jobs (see [Watching an agent work](#watching-an-agent-work)), with
no need to stop the app. Do not add `--direct` while the app is running: it
refuses, because two processes would write the same files. Working through the
app, the server uses
`ALTHISTORY_API_KEY` if its `env` sets one (give an agent a scoped key that
way), and otherwise the app's own admin key, which `start-local.sh` writes to
`timeline/.env.local`. For another server, also pass `--url`.

To draft with a model, put `ANTHROPIC_API_KEY` (or `OPENAI_API_KEY`) in
`timeline/.env.local`, before or after the first `./start-local.sh`: the script
adds what the file is missing and keeps the rest (restart a running app to pick
the key up). The agent's own model does not count. The key belongs
wherever the drafting runs: with the app running, generation is a job in the
app's process, so the app's key is used, as for ingestion; without the app,
the server drafts itself. Both read `timeline/.env.local`. Without a key,
generation returns a template marked `"source": "template"`.

### A. Claude Desktop / Cursor / Roo Code / Cline
`claude_desktop_config.json` (`~/.config/Claude/` on Linux,
`~/Library/Application Support/Claude/` on macOS), `.cursor/mcp.json`, or your
extension's settings:

```json
{
  "mcpServers": {
    "althistory": {
      "command": "althistory",
      "args": ["mcp"]
    }
  }
}
```

To give the server a model key of its own instead, add
`"env": { "ANTHROPIC_API_KEY": "<your key>" }`; it is used only when the app is
not running.

### B. Claude Code

```bash
claude mcp add --scope user althistory -- althistory mcp
```

`--scope user` makes the tools available in every project; without it they
exist only in the directory you ran it in. Claude Code lists the prompts as
`/althistory:worldbuild`, `/althistory:alternate_history` and
`/althistory:grow_history` (typing `/mcp__althistory__worldbuild` works too).
It passes a slash command's words to the prompt's arguments in order, split
on whitespace, so run the prompt on its own (or with the one-word arguments:
`/althistory:worldbuild AR 1000`) and describe the world in your next message.

---

### Watching an agent work

With the app open on a graph, an agent's changes appear in it within about a
second, without a reload: hand-written events, arcs and links, a branch, a
rollback, a new calendar, and drafts. The app holds a read-only socket to the
server's change feed, which announces every committed change whoever made it.

- **Who and what.** A notice says it ("An agent (Claude) added 3 events to
  “The Tide War”"; "The command line rolled back “The Tide War”"), naming the
  key the agent works under, and the new marks pulse for a few seconds. Your own
  edits in the window are not announced back to you.
- **Drafting.** `althistory_generate_timeline` and `althistory_branch_timeline`
  start a job in the app that writes as it goes: the graph and its calendar,
  then the arcs, then the events, then the causal links, so a person watching
  sees the graph fill in. The tool waits for the job and returns its result.
  Cancelling the call (or Ctrl-C on the CLI) cancels the job: it stops before its
  next write, and **what it had written stays in the graph**; the error says how
  much. A draft is never rolled back, so a cancelled one can be finished, edited
  or deleted like any other graph.
- **Cost.** A job spends the app's model key, so each API key may have 2 jobs
  running and start 30 in an hour, and the app runs at most 4 at once
  (`GENERATION_MAX_RUNNING_PER_KEY`, `GENERATION_MAX_PER_KEY_PER_HOUR`,
  `GENERATION_MAX_RUNNING_TOTAL`). A refused start says when to retry. A
  key needs the `generate` permission (or every write permission the run uses).
  `dryRun` drafts a preview and writes nothing, but still calls the model.
- **The window was closed, or the connection dropped.** The app reconnects and is
  caught up: the server replays what it missed, or tells the app to refetch the
  graph. Nothing is lost.
- **Turning it off.** The toolbar's "Live sync" badge turns it off, and the app
  remembers; the changes then appear when the app next refreshes its data.

## 3. Three ways to work

The server offers one prompt for each way of working (MCP `prompts/list`). A
client shows them to its user (Claude Code: `/althistory:worldbuild`). Every
argument is optional: the prompt tells the agent to ask for what is missing.
Without MCP, `althistory prompt <name> key=value… --plain` prints the same
text for any agent that can run a command.

| Prompt | Arguments, in order | For |
| --- | --- | --- |
| `worldbuild` | `eraLabel`, `epochYear`, `world` | An invented world with no real history under it: calendar, ages, events, causes, checked as it goes. |
| `alternate_history` | `premise`, `divergencePoint` | Real history turned at one moment: a draft, grounded in what really happened before the turn, then branched. |
| `grow_history` | `graphId` | A graph you already have: read it, extend one thread, validate, branch. Without an id the agent lists the graphs and asks. |

### Inventing a world

An invented world keeps its own time. Every event still sits at a position on
one linear timeline (its `timestamp`), because sorting, validation and the
causal-order checks read positions. The graph's **world calendars** name those
positions in the world's own terms, and they can have any shape: any number of
months of any length, festival days that belong to no month, leap rules,
weeks, a day of the world's own length divided into its own hours, eras
counted up and back, and several calendars at once (two cultures' reckonings
of the same days). The full description is in
[`docs/specs/world-calendars.md`](specs/world-calendars.md).

There are two ways to give a graph a calendar:

- **Simple:** `epochYear`, `eraLabel`, `calendarName` and `monthNames`. This is
  the Gregorian calendar with the world's own year count and month names:
  with `{ "epochYear": 1000, "eraLabel": "AR" }`, the position stored as
  1311-03-04 reads "Mar 4, 312 AR". Without `eraLabel` a year reads
  "Year 312"; years before the epoch count back ("1 before AR").
- **Any shape:** `calendar`, a calendar set:

```json
{
  "version": 2,
  "dayLength": 108000,
  "primary": "reckoning",
  "calendars": [{
    "id": "reckoning",
    "name": "the Reckoning of the Rising",
    "parts": [
      { "name": "Lowtide", "days": 30 }, { "name": "Greywater", "days": 30 },
      { "name": "Midyear's Day", "days": 1, "intercalary": true },
      { "name": "Longnight", "days": 30 },
      { "name": "The Drowned Days", "days": 4, "intercalary": true }
    ],
    "leapRules": [{ "every": 6, "part": 4, "days": 1 }],
    "epoch": 0,
    "eras": [{ "label": "AR", "from": 1 }],
    "week": { "days": ["Firstfast", "Netday", "Saltday"], "skipsIntercalary": true },
    "time": { "hoursPerDay": 20, "minutesPerHour": 100, "secondsPerMinute": 100 }
  }]
}
```

A longer one, with twelve months and a second calendar beside the first, is
[`examples/vael-calendars.json`](examples/vael-calendars.json).

Dates then go in and come out in the world's notation. `althistory_create_event`
takes `timestamp: "Greywater 4, 312 AR"` (or an ISO 8601 timestamp), and
`althistory_create_arc` takes the same for `startTime` and `endTime`. A month or a
year alone ("Greywater 312 AR") is stored at its first day, with its precision
recorded; as an arc's `endTime`, a day, month or year written without a time
means its last moment. Every tool result gives an event's date as the world
writes it (`worldDate`) beside its `timestamp`, and an arc's as `worldStart` and
`worldEnd`. These are written only as finely as the world's notation shows a
time (its minutes, say); to keep an exact moment, give the `timestamp`. `althistory_export_context` shows each date in the world's
notation, with its place on the timeline (an ISO 8601 instant) in brackets. Text written about the world, sent to
`althistory_ingest_text` with the graph named, has its dates read in the
world's notation too.

Setting a calendar replaces the whole calendar. Names cannot contain a `|`,
braces or a control character; month, festival and weekday names cannot
contain a comma, brackets or a double quote either, month, festival names
and era labels cannot contain a digit, and each calendar's era labels (and
its name for the years before them) must be its own, not another calendar's
of the world. A set whose text would read back as another date (a festival
"Midyear 3" beside a month "Midyear"; two calendars that both write "Year 5")
is refused, with the text that collides.

The calendar is kept when the graph is branched or copied, travels in the
export document's `metadata.calendar`, and comes back on import.

A session that builds a world by hand:

1. `althistory_create_graph` with `calendar` (or the simple `epochYear`, `eraLabel`, `calendarName`, `monthNames`).
2. `althistory_create_arc` for each age; `parentArcId` nests a reign inside an age.
3. `althistory_create_event` for each event, with `arcId` to place it.
4. `althistory_link_events` from each cause to its effect. A cause dated after
   its effect is refused, and the refusal is usually a question about the
   history rather than a typo.
5. `althistory_validate_graph`, then `althistory_export_context` to read it back.
6. `althistory_branch_timeline` at an event, to explore another course. A branch
   of a world stays in that world and its calendar.

`althistory_generate_timeline` with `world` drafts a skeleton instead: a model
writes it when `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` is set where it runs (the
app's, with the app running; otherwise the server's), told
that the world is not Earth and to date events in the world's own calendar; without a key it is a
template of generic ages to rewrite. The result's `source` says which.

Give `evidence` (or its alias `reasoning`) on every `althistory_link_events`
call: it is required, and a call without it, or with a blank one, is refused. Ingesting prose about a world (`althistory_ingest_text`
into a graph with a calendar) tells the model the calendar too; the offline
pattern reader cannot read invented years: in a world graph it leaves every
sentence undated (nothing is created without a review), so use a model.

---

## 4. Available MCP Tools Reference

The server exposes 30 tools. `althistory schema --mcp` prints their JSON
schemas. A required argument that is missing is refused by name. Every
`timestamp` a tool returns is an ISO 8601 stored date (see the calendar
above; a year beyond 0000-9999 is signed with six digits or more), and the same
moment is given as exact milliseconds on the timeline in `timestampMs` (arcs:
`startTimeMs`, `endTimeMs`), a decimal string; a date a tool takes is ISO 8601, year-first text without a world, or
in a world its notation, as each tool below says.

### Reading

A call's arguments are checked against the tool's schema: an unknown argument,
a value of the wrong type or a choice that is not offered is refused, naming the
argument. A boolean or a number sent as text is read by what it says (`"false"`
is false).

#### `althistory_list_graphs`
List the graphs, with their calendars.
- `deleted`: `true` lists the deleted graphs instead, those `althistory_restore_graph` can bring back. No other tool finds a deleted graph.

#### `althistory_export_context`
Read a whole graph back.
- `graphId` *(required)*
- `format`: `"markdown"` (default: arcs, events with their arc and what they lead to, causal links with reasoning; dated in the world's calendar when there is one, otherwise year first as typed, at the precision recorded: `1871`, `44-03-15 BCE`; records of the graph that could not be read, because a file is damaged, are named at the top) | `"json"` (the [export document](export-format.md)) | `"dot"`.

#### `althistory_list_events`
A graph's events with their ids.
- `graphId` *(required)*, `actor` (the exact name), `search`, `from`, `to`.

#### `althistory_get_event`
- `graphId`, `eventId` *(required)*.

#### `althistory_list_arcs`
- `graphId` *(required)*.

#### `althistory_list_versions`
What each write did, newest first, as `v3`, `v2`, ...
- `graphId` *(required)*, `limit` (default 50).

#### `althistory_query_causal_path`
Every causal path from one event to another.
- `graphId`, `fromEventId`, `toEventId` *(all required)*
- `maxDepth`: the longest path followed, in links (default 100). `truncated: true`, with a `note`, means the search stopped early, so there may be paths it does not list.

### Writing by hand

#### `althistory_create_graph`
Create an empty graph to write into.
- `name` *(required)*, `description`
- `epochYear`, `eraLabel`, `calendarName`, `monthNames`: a simple world calendar (the Gregorian one with the world's year count and month names). A label, name or month names need `epochYear`. `monthNames` is a list of twelve.
- `calendar`: instead, world calendars of any shape (a calendar set; see *Inventing a world*). Not with the simple fields.

#### `althistory_update_event`
Correct an event in place; give only what changes. Its links stay.
- `graphId`, `eventId` *(required)*; `description`, `timestamp`, `actor`, `target`.

#### `althistory_update_arc`
- `graphId`, `arcId` *(required)*; `name`, `description`, `startTime`, `endTime`, `parentArcId`, or `removeParent` to take it out of its parent.

#### `althistory_delete_event`
Removes the event and every link to or from it. Destructive.
- `graphId`, `eventId` *(required)*.

#### `althistory_unlink_events`
Removes a causal link; both events stay. Destructive.
- `graphId` *(required)*, and `causeId` with `effectId` (the oldest link between them), or `linkId`, or all three.

#### `althistory_delete_arc`
Its events stay, in no arc; child arcs move up. Destructive.
- `graphId`, `arcId` *(required)*.

#### `althistory_delete_graph`
Deletes a whole graph, such as a rejected draft: its events, arcs, links and versions go with it, and its branches can no longer be compared or merged with it. Destructive; a rollback does not bring it back, `althistory_restore_graph` does. Removing it for good is the author's to do, in the app or with `althistory graph purge`: no tool does it.
- `graphId` *(required)*.

#### `althistory_restore_graph`
Brings a deleted graph back as it was, with its versions.
- `graphId` *(required)*: one `althistory_list_graphs` lists with `deleted: true`.

#### `althistory_rollback_graph`
Puts the graph back as it was at an earlier version, as a new version. Destructive.
- `graphId` *(required)*, `version` *(required)*: `"v2"` or `"2"`.

#### `althistory_merge_graphs`
Brings what one graph changed (usually a branch) into another. Without `apply` it writes nothing and reports what the merge would add, change and delete, its conflicts, its warnings and the versions it compared; `success` says whether the merge would go through as asked, and `message` what would stop it. Show that to the author first. Destructive once applied; a rollback undoes it. See [branch-merge-resolver.md](branch-merge-resolver.md).
- `sourceGraphId`, `targetGraphId` *(required)*.
- `apply`: `true` to merge.
- `strategy`: `"keep-source"` | `"keep-target"`, for every conflict. Without it a conflict stops the merge.
- `expectedTargetVersion`, `expectedSourceVersion`: the `targetVersion` and `sourceVersion` of the preview the author saw (`"v3"`, or `"none"`). A graph that has changed since stops the merge.
- `allowUnrelated`: `true` to merge graphs with no version in common.
- `allowIncompleteHistory`: `true` to merge although versions of the history are missing.
- When one of the graphs was given a new calendar with its dates kept as written, the merge is refused (`MERGE_CALENDARS_DIFFER`) until the other has that calendar too; the refusal names the `althistory_set_calendar` call.

#### `althistory_set_calendar`
Give a graph a world calendar, change it, or remove it.
- `graphId` *(required)*
- `epochYear`, `eraLabel`, `calendarName`, `monthNames`; or `calendar` (a calendar set of any shape); or `fromGraphId`, to give it the calendars another graph has; or `clear` set to `true` to remove it. The fields given replace the whole calendar, so a field left out is removed.
- In a graph that has events, a calendar that makes any date read differently is refused with how many and examples. `dryRun` asks for the same without trying. Then `confirmDateChanges` set to `true` leaves the events where they are on the timeline, and `keepDates` set to `"written"` keeps their dates and moves them (refused, with the reasons, where the new calendar has no such date or an order would break). Show the author the examples and ask which. A rollback to the version before restores the calendar too.

#### `althistory_create_arc`
An age, era, reign or campaign that holds events.
- `graphId`, `name`, `startTime`, `endTime` *(required)*: ISO 8601 (or, without a world, year first: `312`, `44 BCE`), or in a world graph a date in the world's notation (an `endTime` without a time, a day, month or year, means its last moment).
- `description`, `parentArcId` (the arc it sits inside; it is placed one level below it).

#### `althistory_create_event`
- `graphId`, `description`, `timestamp` *(required)*: ISO 8601 (or, without a world, year first: `312`, `44 BCE`), or in a world graph a date in the world's notation ("Greywater 4, 312 AR"; a month or a year alone records its precision).
- `actor`, `target`, `arcId` (puts the event in that arc; if that fails, the error names the event that was created).

#### `althistory_assign_to_arc`
Put an existing event inside an arc.
- `graphId`, `eventId`, `arcId` *(required)*

#### `althistory_link_events`
Record that one event caused another.
- `graphId`, `causeId`, `effectId` *(required)*
- `evidence` *(required in effect)*: why the cause led to the effect, in a sentence. `reasoning` is accepted as an alias; one of the two must have something in it, and a call with neither (or only blank text) is refused with "evidence is required".
- `type`: `"direct"` (default) | `"indirect"` | `"contributory"`
- `weight`: 0 to 1 (default 1)

### Generating

#### `althistory_generate_timeline`
Draft a new graph whole-cloth. Give **either** `premise` and `divergencePoint`
(an alternate history) **or** `world` (an invented world), not both.
- `premise`, `divergencePoint`: the what-if, and where real history turns.
- `world`: the world in a few sentences. The graph gets a calendar: `epochYear` defaults to the start date's year (give it as an ISO day or in the world's notation), or 1000, so `eraLabel`, `calendarName` and `monthNames` can be given without it. A calendar on an alternate history is refused.
- `startDate`, `endDate`: ISO 8601 (a date-time without a zone is read as UTC), or year first for an alternate history (`44 BCE`; an `endDate` means the last moment of the day, month or year it names), or for a world a date in its notation. Without `startDate`, an alternate history starts at the date the divergence point names (`476`, `44 BC`, `15 March 44 BC`, `18 June 1815`), else one the premise names, and runs 15 years; if neither names one the call is refused, so give `startDate`. Every written event is marked `metadata.generationSource` (`model` or `template`); a world starts at `startDate`, or its epoch, and runs 300 years (or to `endDate`, however far: the timeline reaches about 285 million years either way, and a year beyond 9999 is written `+300000-01-01`).
- `eventCount` (default 8), `style`: `"academic"` | `"narrative"` | `"concise"`, `dryRun`.
- The result's `source` is `"model"`, or `"template"` when there was no model key or the model's answer was unusable: a generic skeleton to rewrite, not a history.
- Through the running app this is a job: the call returns when the draft is written (a model call takes seconds to minutes), the app shows it fill in meanwhile, and cancelling the call stops it with what it wrote kept.

#### `althistory_branch_timeline`
Branch a graph at one of its events and draft a different course from there. Like generation, it drafts with a model only when the server has a key, and its result's `source` says which.
- `sourceGraphId`, `divergeAtEventId`, `counterfactualPrompt`, `branchName` *(required)*
- `eventCount` (default 6), `dryRun`.
- The branch keeps the history up to the pivot. The source's events, links and arcs after it are left out of the branch (`droppedLaterEvents` counts them) unless `keepLaterEvents` is true.

#### `althistory_simulate_timeline`
Evolve a graph forward from an event with a mechanical model of the pressures between its actors. It never calls a model: its events are terse and often repetitive, which makes them prompts for what to write rather than finished history.
- `graphId` *(required)*
- `steps` (a whole number, 1–10, default 3; anything else is refused), `timeAdvanceMonths` (whole months of the graph's own calendar, a world's when it has one; default: one year of that calendar), `anchorEventId` (default: the latest event)
- `domain`: `"political"` | `"military"` | `"economic"` | `"scientific"` | `"social"` | `"environmental"`
- `aggressiveness` (0–1, default 0.5), `seedContext`, `dryRun`.

#### `althistory_list_ingestions`
The extractions waiting in the running app, newest first.

#### `althistory_review_ingestion`
What one holds: events, arcs, links and problems, with the ids to approve.
- `jobId` *(required)*.

#### `althistory_approve_ingestion`
Write it into a graph.
- `jobId` *(required)*; `graphId`, or `graphName` for a new graph (made by the app, and removed if the import fails);
  `eventIds` (only these events; left out, those the review shows as `selected`).
- `confirmReimport`: only after a refusal saying an import a restart cut off may already be in the graph.

Staged jobs survive a restart of the app and are dropped after a week; only the API key that made a job can see it. A row whose year was written with no BC or AD shows `metadata.eraAssumed` and is not selected: check it with the author.

#### `althistory_ingest_text`
Extract events, arcs and causal links from prose. **With the app running it writes nothing**: the result has `pendingReview.jobId` for the two tools above, and `groupArcs` and `inferCauses` must be left out.
- `text` *(required)*, `graphId` (a new graph when omitted)
- `mode`: `"pattern"` | `"llm"` | `"hybrid"` (default)
- `groupArcs`, `inferCauses` (default true), `dryRun`.
- `includeAssumedEra`: without the app, also write events whose year has no BC or AD; they are otherwise left out and counted in `leftOut`. Not taken by the app, whose review asks.

### Checking

#### `althistory_validate_graph`
Inverted chronology, causes after their effects, arcs that do not contain their events, cycles.
- `graphId` *(required)*, `strict` (warnings fail too), `autoRepair` (clamp arc bounds, prune cycle edges).

---

## 5. Tailscale & Remote Network Access

When running the Althistory daemon across a Tailnet:
1. Start the server with Tailscale enabled:
   ```bash
   ./start-local.sh --tailscale
   # or
   npm run dev:tailscale
   ```
2. The UI listens on the machine's Tailscale IP only (e.g. `http://100.x.y.z:5173`) and the script prints it; it refuses to start when Tailscale has no address. The backend stays on `127.0.0.1`: the tailnet reaches the API through the UI's proxy, which forwards `/api` and `/health`.
   In this mode every request needs a key (`API_AUTH_REQUIRED` defaults to `true`, and `LOCAL_DEV_AUTH_BYPASS` is forced off), and the UI carries none: each browser pastes one. Give remote agents a key created for them with the admin key, with only the permissions they need.
3. Remote agents connect via CLI, through the UI's address:
   ```bash
   althistory --url http://100.x.y.z:5173 --api-key <their-key> graph list
   ```
   Through the UI's proxy, the MagicDNS name works too (`--url http://box.tailnet.ts.net:5173`). A local-mode backend reached directly rather than through the proxy (with `HOST` opened past the loopback) answers only `localhost`, IP addresses and the names in `API_ALLOWED_HOSTS`, and refuses any other `Host` with `421 UNKNOWN_HOST` (the guard against DNS rebinding): list each name agents use there, exactly, since `*.ts.net` or `.ts.net` is not a pattern.
4. Remote web browsers on your Tailnet access the interactive D3/Cytoscape visualizer at `http://100.x.y.z:5173` (or its MagicDNS name).
5. This is Vite's development server: run it only on a tailnet whose devices you trust, and keep Vite current (`npm audit`), since a dev-server file-read flaw reaches every device that can reach the port. Its "open in editor" link answers only loopback clients, and in this mode Vite listens only on the Tailscale address, so every browser, the developer's own included, connects from a non-loopback address: the link works for no one. To serve agents or people you do not fully trust, deploy the built app instead (`docs/production-deployment.md`, with its Tailscale overlay).
