# The Althistory CLI

`althistory` is the agent-first interface to the system: every command reads
JSON on stdout, writes its progress to stderr, and answers with a semantic
exit code (`0` success, `1` general error, `2` validation failed, `3`
authentication failed, `4` not found, `5` connection failed). The codes mean
the same in both modes: a service's own refusal in direct mode (a weight out
of range, a cause after its effect, a missing entity) exits `2` or `4`, as the
daemon's answer does in remote mode, and an error's `meta.mode` names the mode
the command ran in, or would have (a flag the CLI refuses before it chooses).
`bin/althistory` runs the TypeScript without type-checking it each time
(`TS_NODE_TRANSPILE_ONLY`, on unless you set it to `false`), which cuts a
command's start-up from about four seconds to about one and a half.

The CLI runs in two modes. Without flags it looks for this clone's app on
`127.0.0.1:3000`: if althistory answers there (even 503, while its services
warm up; then `[::1]:3000`), the CLI talks to it over HTTP. Its key is
`--api-key`, else `ALTHISTORY_API_KEY` (so a scoped key you give an agent is
the one used), else the app's own admin key, found where the app finds it: the
environment's `ADMIN_API_KEY`, then `timeline/.env.local` (which
`start-local.sh` writes), then `timeline/.env`. Every request that names
a graph says so in the `X-Graph-Id` header the daemon reads; otherwise it runs
in process against the local store. `--url` names another daemon (its key from
`--api-key` or `ALTHISTORY_API_KEY`), and `--direct` forces in-process mode,
for when **no app is running**: the CLI refuses it while an app answers on
`127.0.0.1:3000` (or `[::1]:3000`), because two processes would write the same
files with no lock between them, each overwriting the other's changes without
an error. Set `ALTHISTORY_ALLOW_DIRECT=1` to run it anyway, for an app that
keeps its data somewhere else. Every command, generation included, works
through the app, so `--direct` is never needed beside one.

In-process mode opens the data directory as the app does, repairing any live
store a killed process left behind its version history, under a lock on the
directory (`.live-store-repair.lock`). If an app is starting on the same
directory and repairing it at that moment (before it answers on the port, so
the CLI found none), the command stops with exit code `1` and the error code
`REPAIR_IN_PROGRESS`, having written nothing: run it again once the app
answers (it then goes through the app). The lock covers the repair only; it
does not make `--direct` safe beside a running app.

A relative path is read against the directory you ran the command in:
`bin/althistory` runs the CLI from `timeline/`, and passes your directory on as
`ALTHISTORY_CWD` (set on every run; under an npm script, such as `npm run
cli`, it is the directory the script runs in -- the package's, as npm runs
scripts there -- not the one you ran npm from), which `import <file>`, `export -o`,
`ingest text --file` and `--calendar-file` resolve against. A path that names
no file is reported as `File not found: <absolute path>`, and a directory as
`Not a file: <absolute path>` (exit `4` for both).

## The commands

| Command | What it does |
|:---|:---|
| `status` | Reports the health and the execution mode. |
| `graph list\|create\|info\|calendar\|branch\|merge\|diff\|rollback\|delete` | Manages the graphs. `calendar` gives a graph an invented world's calendar, or removes it with `--clear`. |
| `event add\|list\|get\|update\|delete` | Manages the events of a graph. `add` and `update` both take the description as `-d, --description` (`add` also takes the older `--desc`, or the description as its argument). |
| `arc create\|list\|get\|delete\|assign` | Manages the narrative arcs. `assign` puts an event inside an arc. `delete` keeps the arc's child arcs: they move to its parent (or the top) and its events stay, unassigned. |
| `causal link\|unlink\|list\|paths` | Manages the causal links and finds the paths between two events. `causal link` requires `--evidence <text>` (`-r, --reasoning` is the same option): a link without evidence is refused. |
| `ingest text\|url\|wikidata` | Extracts events from a text, a page or Wikidata. |
| `generate timeline\|branch\|expand\|simulate` | Generates an alternate history or an invented world, a branch, an expansion or a simulation. |
| `validate` | Validates a graph, and with `--auto-repair` repairs what it can. Takes the graph with `-g`, as every other command does, or as its argument. |
| `export` | Exports a graph as `json`, `markdown`, `dot` or `graphml`. The `json` document is the server's in both modes (direct mode builds it with the server's `ExportService`, so it reads the graph's latest version -- the version head, as the daemon does -- not the live store), so the two differ only in `exportedAt`, and it is written byte for byte as made, so its checksum verifies; the other formats are rendered from it, with ingested text kept to its Markdown table cell (a `\|` or a line break cannot add a column or a row). A graph that does not exist exits `4`. Takes the graph with `-g`, or as its argument. |
| `import` | Imports a graph from an export document (a file, read against the directory you ran the command in, or the JSON itself), with `--strategy skip\|overwrite\|rename` for ids the graph already holds. Without `-g` it makes a new graph, in both modes, even when the document names a graph that exists; `-g` names the graph to merge into, and one that does not exist is refused. A file whose name starts like JSON (`[draft].json`) is read as the file. The document is checked before a graph or an entity is written, by the server importer's own checks (`ImportService.validateFormat`, then its temporal and cross-graph checks): every entity's raw fields (a weight of `"5"`, a missing confidence or an unknown `relationship_type` is refused, not filled in), ids (an event without one), references, a cause after its effect (judged as the API importer judges it, on the plan of what the import writes, at the dates it ends with: the stored time of an end only the `-g` graph holds or that `skip` keeps, the document's for one written, overwritten or renamed -- a renamed event's links join its copy -- and the graph's own links to an event `overwrite` re-dates), the arcs' fields and hierarchy, a stated `version` and a `checksum` (drop it from an edited document) -- a refusal lists the reasons with their codes (`VERSION_MISMATCH`, `CHECKSUM_MISMATCH`, `ORPHAN_REFERENCE`, `CAUSAL_PARADOX`, ...). What that check warns of is shown in `warnings` in both modes, a whole document without a checksum among them (a fragment is not warned about it). A document without a `version` is a fragment (a `data` section to merge with `-g`, say): it need not carry the rest of `metadata` (a field it gives must have the right type) or its links' ids, and in direct mode a link's event or an arc's parent may be in the `-g` graph rather than in the document; remote mode sends the document to the daemon, which requires a whole export. The import is all or nothing: if a write fails, or the causal service refuses a link (a cycle among events at one moment, say, or the replacement of a link under `overwrite`, whose old link is put back as it was), every write is undone, a graph the import made is removed, and the command exits non-zero; anything that could not be undone is named in the error. Direct mode keeps what the API importer keeps of each entity -- its `sourceRef`, a link's own id (a link the document gives under an id the graph already has is that link, which the strategy settles: kept, replaced, or written as a copy under a fresh id; one under a new id is a new link, even between two events the graph already links; a fragment's link without an id is known by its two events), and the inferred pressures, under the same strategy; a link that names another graph for an end (its graph is checked to exist) is kept in the graph's version as a link to that graph's event, as the API importer keeps it, even when this graph holds events with the same ids. Both modes write one plan, made by the API importer's planner (`ImportService.planDocument`) on the graph's head: the same conflicts (an event or an arc outside the arc that holds it, as the document or the graph gives that arc, among them), the same ids, and the same judgement, which also refuses a cycle the import closes among events at one moment, and judges the arc hierarchy the import ends with as the arc routes do (`ARC_HIERARCHY_VIOLATION`): each arc it writes within the span of the parent it ends with, a level below it, the graph's arcs under one it re-spans still within it, and each event it writes (or whose arc it writes) within its arc's final span -- an arc it moves takes its subtree with it, one level apart, in both modes, and an event placed in an arc of the document's that the import skips is refused; an arc `overwrite` writes is judged as written, so one that names a parent at level 0 is refused. An arc's parent is its `parent_arc_id` when that names one, and its `metadata.parentArcId` only when it does not (the field wins when they disagree), as the API importer reads it; both record the final parent in the metadata too, so the live store agrees with the head. Each entity has one conflict at most (the strategy, or the choice made for it, is the one applied), and a refusal names its dates in the graph's world calendar when it has one. A link to an event the import skips and the graph does not hold is left out with a warning; a pressure lets go of such an event or arc, with a warning, and is left out if it names none of its events (or none of its arcs); an event placed in an arc neither the document nor the graph holds is imported without it, with a warning. References into the `-g` graph are checked against its head, as the API importer checks them. Each entity is written under the plan's id even where the live store has drifted from the head: an event, arc or link the live store holds under that id is written over, and if the live store has lost something of the head the import builds on (the parent of an arc it writes, an end of a link it writes), it is rebuilt from the head once the plan is judged and before anything is written, so the CLI ends where the API does. The rebuild, and what it reported, is said in `warnings`; anything only the live store held is gone, and a write that then fails says the rebuild is kept (it is not undone with the import). A section of `data` that is not a list is refused (exit 2), in both modes. `conflicts` counts the ids the target graph already held; in remote mode the daemon reports only what it skipped, so it is exact under `skip` and 0 under `overwrite` and `rename`. In remote mode a document of more than 100 entities is imported by a job on the daemon; the CLI waits for it (up to ten minutes, retrying a failed read and honouring `Retry-After`) and reports its result, and a job that fails exits non-zero. If the wait ends without an outcome -- reads that keep failing, a job the daemon no longer knows, or one still running after ten minutes -- the error names the job and says it may still be running. (The CLI also stops at once if the daemon hands back a job that by its own clock began more than its 30-minute stale-job threshold ago, as an old job returned for a repeated request would be; a job the CLI started itself cannot reach that age within the ten-minute wait.) In every case the error names the job: look it up (`GET /api/import/jobs/<id>`) or list the graphs before importing again. An arc or event id listed twice in the document is refused under every strategy, before anything is written ("arc id \"X\" appears twice in the document, at arcs[0] and arcs[2]"): one entry would have to win, and the importer does not guess which. Each import is recorded as one version holding only the entities it wrote, at a cost that follows the import, not the size of the graph (a batch that deletes an event or a link still reads every link in the graph). An arc and an event with the same id are refused too, in the document or against an id the graph already uses for the other kind. |
| `schema` | The JSON Schema of every command, with the required options and arguments marked required (`--mcp` for the MCP tool dictionary, `--tool` for one tool). The default output used to be the MCP tool dictionary; it is now the command schema, which is what the flag list has always described. |
| `mcp` | The stdio MCP server: the tools, and the prompts below. |
| `prompt [name] [key=value…]` | Prints an agent prompt (`worldbuild`, `alternate_history`, `grow_history`) with its arguments filled in; without a name, lists them. `--plain` prints the bare text, for an agent without MCP. |

## The ingestion modes

`ingest text --mode` selects how the text is read, and the three modes are
three different things:

- `pattern` reads the text with the deterministic extractor only;
- `llm` asks the language model, and fails when no model answered, rather
  than reporting a pattern extraction as a model one -- with the provider's
  reason when the request failed (a retired model, a refused key, an answer
  cut off at the token limit);
- `hybrid` reads the text both ways and keeps the union. When the model's
  request fails it keeps the pattern reading, and the result's `llmError`
  says why the model's is missing.

The union is a union of *events*, not of readings: when the two readings
describe the same event -- the model paraphrasing the sentence the patterns
read -- they become one event, and the copy with the higher confidence wins.
The two readings are matched on the event itself, not on the wording: the
date it happened and the words that say who did what. A model that answers
"Adoption of the Declaration of Independence" has still found the event the
sentence "On 4 July 1776, the Continental Congress adopted the Declaration
of Independence" describes, so a hybrid ingestion does not write every event
twice.

`--dry-run` writes nothing at all: not the events, and not the graph it would
have written to.

`ingest url` reads a Wikipedia article through the Wikipedia extractor, and a
page on any other site as a web document: the page is fetched over HTTPS,
converted from HTML to text and read by the text extractor -- with the
language model when one is configured, and with the patterns when it is not.
It is not read the way the pasted text is: the pasted text has three modes
and defaults to the union of the two readings, while `ingest url` has no mode
of its own and the web document extractor asks the model first and falls back
to the patterns.

The web document fetch refuses a page that is not served over HTTPS, and a
host that is internal: a loopback, private, link-local or unique-local
address, whether it is written as an IPv4 or an IPv6 literal, and the names
that are reserved for internal use (`localhost`, `*.local`, `*.internal`). A
host *name* is looked up first, and the page is refused when any address it
resolves to is internal. The fetch then makes its own lookup, which is not
pinned to the checked addresses, so a name whose answer changes between the
two (DNS rebinding) can still reach an internal address; this is in-process
mode only, where the CLI already runs with the caller's own network access.
The body is read as a stream and the page is refused once it grows past five
megabytes.

## The generation flags

`generate timeline --depth` is the number of levels of arcs the timeline has:
at depth one the arcs are the periods, and every further level wraps them in
an enclosing arc. `--style` (`academic`, `narrative`, `concise`) is how the
timeline is written. `generate expand --time-window` is the window to
interpolate into, as two dates separated by a slash (`1871-03/1871-09`,
`2020-01-01T00:00:00Z/2020-12-31T00:00:00Z`, or in a world graph
`Thaw 310 AR/Gale 320 AR`), read as every date is, its end without a time the
last moment it names; the expansion is recorded as
an arc, a child of the arc it expands when there is one.

## Deep time

A history is not limited to what a JavaScript `Date` holds (years -271821 to
275760). Every date the CLI reads and writes may lie anywhere on the axis, about
285 million years either side of 1970 ([docs/specs/deep-time.md](../../../docs/specs/deep-time.md)).
Dates beyond year 9999 are ISO 8601 with a signed, six-digit year
(`+300000-01-01T00:00:00.000Z`, `-499999-03-15`). ISO years before 1 CE are
astronomical: year 0 is 1 BCE, so `-000043` is 44 BCE and `-499999` is
500,000 BCE. In a date, a minus sign goes only before ISO's six digits:
`-0043` or `-43` could be 43 BCE or 44 BCE, so it is refused with both; write
`44 BCE` or `-000043`. `--epoch-year` is different: it takes a number, not a
date, and counts the ISO way, so `--epoch-year -43` is 44 BCE (six digits work
too).

Because a `Date` cannot hold such a moment, every event or arc a command prints
also carries it as whole milliseconds from 1970, as a decimal string (JSON has
no `bigint`): `timestampMs` on an event, `startTimeMs` and `endTimeMs` on an
arc, next to the ISO text. Read those, not `new Date(...)`, for ordering and
arithmetic in a script; a command's input is always the date text, and a field
named `*Ms` in input is ignored.

## Invented worlds

A graph can keep an invented world's own calendars, of any shape: a day of
any length divided its own way, months and festival days, leap years, eras, a
week, and how dates are written; several at once, one of them shown first.
`--calendar-file <path>` gives them as JSON, in the shape
[docs/specs/world-calendars.md](../../../docs/specs/world-calendars.md)
defines (`{ "version": 2, "dayLength": 108000, "calendars": [ … ],
"primary": "reckoning" }`). The command refuses a set it could not read
dates back in, and says which field is wrong.

In such a graph every command that takes a date takes it as the world writes
it: a day ("Thaw 4, 312 AR", with a time after a comma if it matters), a month
("Thaw 312 AR") or a year ("312 AR"), in any of its calendars. A month or a
year is recorded with that precision, and an arc's end without a time is the
last moment of the day, month or year it names. ISO-8601 text is still read,
as a moment on the graph's timeline.

For a world that keeps Earth's calendar and only counts its own years, the
simple flags are enough: `--epoch-year` is the stored year that is the world's
year 1, `--era-label` is written after a year ("312 AR"; without one, "Year
312"), `--calendar-name` names the calendar, and `--month-names` gives the
twelve months the world's names, January's first, separated by commas, one per
line, or as a JSON list. A month name cannot contain a comma, a `|`, brackets,
a double quote, or a control character; an era label cannot contain a digit.
`graph create`, `graph calendar` and `generate timeline --world` take these
flags, and all three take `--calendar-file` instead. `graph calendar`
replaces the whole calendar, so give everything you want to keep.

`generate timeline --world <text>` chronicles an invented world from its
founding instead of turning real history at a point of divergence: give
`--world`, or `--premise` and `--divergence-point`, never both. The graph gets
a calendar, its epoch defaulting to `--start-date`'s year or 1000 (give the
start as an ISO day, `1871-03-04`, or in the world's notation: an ISO year or
month alone is no period of the world), and the
chronicle runs for 300 years unless `--end-date` says otherwise. With a model
key the model is told the world is not Earth and how its calendars write a date;
without one it is a template of ages to rewrite. `generate branch` of a world
stays in that world and its calendar, and the arcs a world's timeline is
grouped into are named in its years.

`--plain export --format markdown` (without `--plain` the Markdown comes inside the JSON envelope) describes the world's calendars and dates each
event in the one shown, with its place on the timeline beside it ("Thaw 4,
312 AR (2358-11-19T06:00:00.000Z)"), so an agent reading it knows how to write
the world's dates. `ingest text` into a graph with calendars tells the model
how they name a date and has it write dates that way; the pattern reader
reads only Gregorian dates, so in a world it dates (and creates) nothing. See [the MCP guide](../../../docs/mcp-agent-guide.md#inventing-a-world).

## Generation through the daemon

`generate timeline`, `generate branch` and `generate expand` work through the
app: `POST /api/generate/timeline`, `/branch` and `/expand` start a job in the
app, which runs the same generator, holds the model key (`ANTHROPIC_API_KEY` or
`OPENAI_API_KEY`, which is why `--provider` and `--model` are the app's to
honour) and writes to its own graphs, so the app stays the one writer. The CLI
polls the job (`GET /api/generate/jobs/:id`), prints its progress on stderr and
the result on stdout, and the result's `source` says whether a model or the
template wrote the events (`"source": "template"` is a skeleton to rewrite).
When a model was configured but its answer was not used -- the request failed,
or it held fewer than three usable events -- the result's `modelError` says why.
Because a run writes as it goes, a person with the app open sees the graph fill
in.

- **Ctrl-C** cancels the job: it stops before its next write, and what it had
  written stays in the graph (the error says how much). A second Ctrl-C quits.
  A run that outlives 30 minutes (`ALTHISTORY_GENERATION_TIMEOUT_MS` changes
  it) is cancelled the same way.
- **The key** needs the `generate` permission (or `write:graphs`,
  `write:events`, `write:arcs` and `write:relationships`; an expansion needs
  only the events and arcs), and for `branch` and `expand` access to the graph.
- **Limits**: a key may have 2 jobs running and start 30 an hour, and the app
  runs 4 at once; a refused start is a `429` with `Retry-After`.
- **`--dry-run`** drafts a preview and writes nothing, but still calls the
  model.

`generate simulate` works through the daemon too, on
`POST /api/inference/simulate`; it is a mechanical model and never calls a
language model, so it takes no `--provider` or `--model`. `--steps` is a
whole number from 1 to 10 and `--months` a whole number, at least 1 (anything
else exits `2`, in either mode); `--months` is months of the graph's own calendar, stepped there: in a world graph, the world's months, not
30.4-day spans. Without it a hop is one year of the graph's calendar, in either
mode. Each hop is that many months from the anchor (so January 31 monthly is
February 28, March 31, April 30), and a run whose last hop would pass the end of
the timeline is refused before it writes anything.

## What the daemon cannot do

The daemon's ingestion routes do not write anything. They run the extractor
and return a *review job* that holds the extracted entities until a reviewer
approves it, so a remote `ingest` creates no events: the result says so
(`"eventsCreated": 0`, and the `pendingReview` block names the job the
entities are waiting in), and no graph is created for `--graph-name` either.
The provider is the daemon's, so `--provider` and `--model` are the daemon's
business in remote mode, and the daemon's `/api/ingest/url` route reads
Wikipedia only -- a page on any other site needs in-process mode: stop the
app and run `ingest url` again.

The remote engine computes the graph diff and the causal paths itself: the
daemon serves `GET /api/graphs/:id/data` and `GET /api/causal/relationships`,
but no diff route and no path route.

The remote validator is the CLI's own. The daemon's `POST /api/validate/graph`
validates the arrays it is given, so the CLI fetches the graph's events, arcs
and relationships and runs the same validator the direct engine runs -- which
also finds the causal cycles and the cross-graph references that the daemon's
validator does not look for.

`--auto-repair` removes the link of a paradoxical causal pair and adds the
reversed one, so that every surviving link points forward in time; it does
not have to break a cycle to do it. A link the store refuses to delete is
reported as such and the repair carries on: the daemon looks the ends of a
link up before it deletes it, so an orphaned link is still there after the
repair, and the report says so instead of claiming that it was removed. The
repairs that were made are listed in `repairsApplied`, and the ones that were
not -- with the reason -- in `repairFailures`.

A reference that points into another graph is not deleted: the fix for that is
to copy the entity into this graph, not to remove the reference. The same goes
for a causal link whose end lives in another graph, and for a reference whose
cross-graph lookup failed: a reference that could not be checked is left
alone.
