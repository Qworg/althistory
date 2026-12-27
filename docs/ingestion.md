# Ingestion

Getting history *into* a graph. There are two doors — the CLI and the HTTP
API — and behind both is the same pipeline.

Written from the implementation: `timeline/src/services/ingestion/`
(extractors, `mergeExtractions`, the orchestrator),
`timeline/src/api/routes/ingest.ts` and `timeline/src/cli/engine/`.

## What ingestion does

1. **Extract** dated events (and, optionally, arcs and causal links) from a
   source — pasted text, a web page, or Wikidata.
2. **Validate** what came out and report what it could not use.
3. **Persist** it: immediately (the CLI or MCP working on the files, without
   the app), or after a review step (the API, which the CLI and MCP use while
   the app is running).

The extractor produces *events*, not prose. Each one has a description, an
actor, a target, a timestamp and a confidence. Nothing is invented: if the
source does not state a date, no event is produced for it (in a graph with
world calendars, a sentence without one goes to the review undated).

## Extraction modes

`GET /api/health` answers `languageModel.configured`: whether a provider key
is set. Without one the app's wizard disables LLM extraction and says the rows
were read by rules.

`--mode` on the CLI's `ingest text`; `useLLM` over the API. The other ingest
commands take no `--mode`: `ingest url` reads a Wikipedia page without a model,
and any other page as `hybrid` does (the model when a provider key is set,
patterns otherwise); `ingest wikidata` reads structured data and asks no model.
The two readings are:

| Mode | What it does | When to use |
| --- | --- | --- |
| `pattern` | Regular expressions over the text. No network, no cost, no key. | Offline, deterministic, or when you want to see what the patterns alone find. |
| `llm` | Asks a model. Requires a provider key. | Prose that patterns miss. |
| `hybrid` (default) | Runs both and merges the two readings. | Almost always. |

`hybrid` merges by the *event*, not by the wording: a model paraphrase of the
same sentence is not written a second time. Where both readings found the same
event, the higher-confidence copy wins and the model's relationships still
name the surviving event.

`--mode llm` **fails** when no model answered, rather than presenting
pattern output as the model's: with no provider configured, with the
provider's own reason when the request failed (a retired or unknown model, a
refused key, a rate limit that outlasted the retries, an answer cut off at the
token limit, a refusal), and when the model found no events.

`hybrid` (and `useLLM` over the API) keeps the pattern reading when the model's
request fails, and says so: the result carries `llmError`, the reason the
model was not used. A failure to suggest links keeps the model's events and
sets `llmError` too. `llmError` is absent when the model answered, and when no
model is configured at all; `--provider` naming a provider whose key is not set
is reported in it, for `ingest text` and `ingest url` alike (a generation says
the same in its result's `modelError`). The reason names the provider, the
model and the status, and a refusal its category when the API gives one; a
refused key is reported only as refused, and the provider's own text, which
can quote part of the key, goes to the server's log rather than to the
result.

### What the patterns read

Dates written in full or as a month or a year, with `BC`, `BCE`, `AD`, `CE`,
years below 1000, ordinals (`3rd of March 1871`), decades and parts of a year
(`early 1812`, `mid-1812`, `the winter of 1812`, read as the year).

A range in any of these shapes ("4 April 431 – 25 April 404 BC", "April 431 to
May 404 BC", "c. 300 – c. 250 BC") is dated at its start, which takes the era it
does not write from the end; one that cannot be read whole is left undated.
"446/5 BC" is 446 BC. A number after a time word is a year only when what
follows cannot be a thing it counts (punctuation, a small word, a verb or a
name): "In 1500 villages" is undated. A range is one
date, at its start (`218-201 BC`, `between 1914 and 1918`, `July 1-3, 1863`,
`6 April - 29 May 1453`, `March-April 1917`), and its words stay in the
description. A leading date is removed from a description only when a comma
follows it. A date that does not exist (`31 February 1900`) produces no event:
it is listed in `extraction.impossibleDates`, never moved to a date that does
exist. A sentence with no date read goes to `skippedSentences`: a missing date
is better than a wrong one.

A number is read as a year cautiously. One of one to three digits needs an
era, or a time word before it (`in 451`), and never a counted noun, a
thousands group or a unit after it. Without an era it is read as AD and the row
carries `eraAssumed`; in a text that counts BC it is BC only when the last date
before it was BC and it follows within 50 years, the text counts no year AD and
the years around it do not count up; otherwise it is no date. Such a row never
starts selected.

A date the text gives only as a limit is not when the event happened. A year
after "before" or "after" is not read (`before 1066`); a full date after them,
or any date after "until" or "since", is read, but its row never starts
selected.

An actor or a target is read only when the sentence plainly names it, and is
left empty otherwise (the article's title is not the actor of its sentences).
`context.defaultActors` fills in only where no actor was read. A row starts
selected only when the target comes straight after the verb (or the actor after
"by") and the two are not one party under two names. The confidence says how
sure the reader is of the date, actor and target; any other row scores at most
0.5.

Pasted text over 500,000 characters and articles over 2 MB of wikitext are
refused, and a sentence over 2,000 characters is not read.

### Prose about an invented world

Ingesting text into a graph with world calendars (see
[the MCP guide](mcp-agent-guide.md#inventing-a-world) and
[the spec](specs/world-calendars.md)) tells the model how each of them names
a date, and has it write every date that way: "the Tide War began on
Midyear's Day, 141 AR" is read by the graph's own calendar, a month or a year
alone ("in Thaw of 141 AR") with that precision. The review step shows and
takes dates in the world's notation too. Without a model, the patterns read
only the world's own notation: a sentence with such a date is dated, and any
other goes to the review undated and unselected, for the reviewer to date
(the CLI, which has no review, counts it in `unread`).

Both ingestion paths do this. The CLI's in-process ingestion (the CLI and the
MCP server when no app is running) reads the target graph's calendar, and
also names the arcs it groups the events into in the world's years. The app's
review flow reads the calendar of the graph its `X-Graph-Id` header names, on
all three extraction routes (`POST /api/ingest/text`, `/url` and `/wikidata`),
after checking the key may use that graph; the app's import wizard sends the graph it will
import into, and the CLI sends `--graph-id`. A request without the header is read
without a calendar. The review table shows every date in the world's calendar,
and the box you edit holds it in the world's notation; ISO 8601 typed there
is read too. An arc's edited end without a time is the last moment of the
day, month or year it names.

### Provider selection

The provider is inferred from the environment, or named with `--provider`:

| Provider | Key |
| --- | --- |
| `openai` | `OPENAI_API_KEY` |
| `anthropic` | `ANTHROPIC_API_KEY` |

If the selected provider has no key, no client is built and extraction stays
pattern-based. `--model` and `--temperature` are passed through to the
provider. The default models are `claude-haiku-5-5` (Anthropic) and
`gpt-4o-mini` (OpenAI). No temperature is sent to Anthropic unless
`--temperature` is given: Claude Haiku 5.5 accepts only its default, and
refuses a request that sets another. A 429 or a 529 is retried by the
provider's SDK (twice, with backoff) before the request counts as failed.

### Cost

`llm` and `hybrid` make **two** model calls per source document, whatever the
event count: one to extract the events, one to suggest the causal links
between them. Link-following does not add model calls — the Wikipedia
extractor runs without a model client. `pattern` costs nothing.

`--dry-run` still calls the model: it skips *writing*, not reading.

Each call may write up to 32,000 output tokens on Anthropic (the request
streams, and Claude Haiku 5.5 thinks before it answers, which counts toward
that), enough for an extraction of well over a hundred events. On OpenAI a
known model is asked for its own output limit (`gpt-4o-mini` and `gpt-4o`
16,384, `gpt-4.1` 32,768, `gpt-4-turbo` and `gpt-3.5-turbo` 4,096, dated
variants such as `gpt-4o-mini-2024-07-18` included); for a model named with
`--model` that the client does not know, no limit is sent, and OpenAI applies
the model's own maximum. The reasoning models (`o1`, `o3`, `o4`, `gpt-5` and
their variants) are sent neither `max_tokens`, which they refuse, nor a
temperature unless `--temperature` is given; their reasoning counts toward
their output limit.
An answer that reaches the limit is reported as cut off (`stopped at
max_tokens`), not as unreadable JSON: give the text in smaller parts.

## The CLI

```bash
# Pasted text, a file, or stdin
althistory ingest text "On 4 July 1776 the Congress adopted the Declaration."
althistory ingest text --file ./sources/revolution.txt
cat article.txt | althistory ingest text

# A web page (HTTPS only)
althistory ingest url https://en.wikipedia.org/wiki/French_Revolution
althistory ingest wikidata --preset historical-events --limit 50
```

With the app running these commands only stage the extraction. Write it with:

```bash
althistory ingest jobs                              # what is waiting
althistory ingest review <jobId>
althistory ingest approve <jobId> -g <graphId>      # or --graph-name "<name>"
```

The flags below from `--provider` to `--min-confidence` work only without the
app; with it they are refused.

| Flag | Meaning |
| --- | --- |
| `-g, --graph-id <id>` | Target graph. Creates one when omitted. |
| `--graph-name <name>` | Name for the graph created when `-g` is absent. |
| `-m, --mode <mode>` | `ingest text` only: `pattern`, `llm` or `hybrid`. Default `hybrid`. |
| `--provider`, `--model`, `--temperature` | Model selection (`ingest text` and `ingest url`). |
| `--group-arcs` | Cluster the extracted events into narrative arcs. |
| `--infer-causes` | Infer causal links between them. |
| `--min-confidence <0..1>` | Drop events below this confidence. |
| `--dry-run` | Show what would be written; write nothing, not even the graph. |
| `--follow-links`, `--depth`, `--max-pages`, `--filter` | URL ingestion: follow links out of the page. |

`ingest url` accepts any public HTTPS page, not only Wikipedia. The fetch
refuses internal addresses — including a public-looking name that resolves to
one — caps the body at 5 MB **decompressed**, and follows at most five
redirects, checking each hop.
That is the in-process CLI; the HTTP API (and the CLI against a running app)
reads Wikipedia articles only.

## The HTTP API

All routes are under `/api/ingest` and require the `ingest` permission.

The three extraction routes take an optional `context`: `defaultTimeRange`
(`{ start, end }`), `defaultActors`, `knownEntities`, `locale` and
`instructions`. The range's ends are read as every door reads a date, in the
calendar of the graph the optional `X-Graph-Id` header names, when it has one
(its notation, then ISO 8601; without one, year-first text such as `1066` or
`44 BCE` too), and an end is the last moment of what it names. For Wikidata
the range is part of the query, so `limit` counts rows inside it. Text that rule
cannot read, or a range that ends before it starts, is refused with a 400
naming the field (`context.defaultTimeRange.start`).

| Route | Purpose |
| --- | --- |
| `POST /api/ingest/text` | Extract from pasted text. Answers a **preview**. |
| `POST /api/ingest/url` | Extract from a Wikipedia page (`strategy: "wikipedia"` or `"auto"`). |
| `POST /api/ingest/wikidata` | Extract from a Wikidata item. |
| `GET /api/ingest/jobs` | The key's own jobs, newest first. |
| `GET /api/ingest/jobs/:id` | The job's status. |
| `GET /api/ingest/jobs/:id/preview` | What was extracted, for review; with an `X-Graph-Id`, dated in the calendars that graph has now. |
| `POST /api/ingest/jobs/:id/approve` | Commit the reviewed extraction to the `X-Graph-Id` graph, or to a new one (`graphName`, needs `write:graphs` and a key not limited to certain graphs; hidden until the import succeeds, and removed if it fails or the server stops first). |
| `DELETE /api/ingest/jobs/:id` | Discard it. |

### Fetching from Wikipedia and Wikidata

Wikimedia rate-limits by client: a request identified only by its IP gets 10
a minute, a bot with a User-Agent that names a contact gets 200
([Rate limits](https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits)).
The server sends `AlthistoryBot/1.0 (https://github.com/Qworg/althistory)`,
plus `WIKIMEDIA_CONTACT` if you set it, starts at most one request every
400 ms across all ingestions, and on a 429 or 503 waits out `Retry-After` (or
5 s, 10 s, 20 s without one) before retrying, up to three times. A 50-page
crawl therefore takes upwards of 20 s; ingest routes get a 5-minute budget
(`INGEST_TIMEOUT_MS`). If Wikimedia is still refusing after the retries, the
route answers **503** with `details.retryAfterSeconds` when Wikimedia gave one;
a missing page is **404**, an address that is not a Wikipedia article, an
unsafe `linkFilter` or a Wikidata id that is not a `Q` number is **400**
naming the field, and a service that cannot be reached is **502**.

### The review step

Unlike the CLI, the API does **not** write on extraction. It answers with an
`IngestionPreview`:

```json
{
  "jobId": "job-abc",
  "status": "review",
  "extraction": {
    "events": [ "..." ],
    "arcs": [ "..." ],
    "relationships": [ "..." ],
    "sources": [ "..." ]
  },
  "validationIssues": [ "..." ]
}
```

Jobs are kept as one file each in `ingestion-jobs/` in the data directory, so a
review survives a restart of the server. They are dropped a week after they last
changed, at most 200 (or 50 MB) are held, and once a review is imported its text
and rows are dropped. An extraction that was still running when the server
stopped is lost. If the server stopped during an import into an existing
graph, the job comes back with `"interrupted": true`: it may already be in the
graph, and approving it again needs `"confirmReimport": true` (`ingest approve
--confirm-reimport`, or `confirmReimport` for `althistory_approve_ingestion`).
An import into a new graph that was cut off leaves nothing: the next start
removes the hidden graph, and the job is approved again as usual.

In the approval, `approvedEventIds` (and the arc and relationship lists) says
what to import: a list that is present is the choice, even when empty, and an
id the job does not hold is refused. Approving nothing is refused, and the job
stays in review. Importing an event the graph already holds (same description
and date) succeeds with an `ALREADY_IN_GRAPH` warning.

Nothing is saved until `POST /api/ingest/jobs/:id/approve`. That is
deliberate: extraction is lossy and a human should see what the model
produced before it becomes history.

Approval is bound to the graph the request is scoped to. A `targetGraphId` in
the body must match the resolved graph context, so a key cannot approve an
extraction into a graph it cannot access. The reviewer's dates are read
with that graph's calendars, not those the job was extracted with: a date in
a world's notation goes only into a graph of that world.

A graph can be given another calendar between the extraction and its approval.
The review then keeps the dates the text gives, not the moments they were: each
is read again in the graph's calendar. One that calendar does not have is taken
off its row in the preview, and an approval that includes the row is refused
(`409` `CALENDAR_CHANGED`, the dates in `error.details.dates`) until the row is
given a date in `edits` or left out. The wizard shows the same rows without a
date, and says so.

`validationIssues` are worth reading: they name the events that were dropped
and why (no date, no actor, below the confidence threshold).

## Sources

| Source | What it reads | Notes |
| --- | --- | --- |
| `text` | A sentence stream. | Dated sentences become events. |
| `wikipedia` | Article prose. | Link-following and depth are bounded (depth ≤ 3). |
| `wikidata` | An item's claims. | Dates and participants come from the item, at the precision Wikidata gives (a day, a month, a year; a decade to a billion years as a year), BCE years included. A date beyond the timeline's range, about 285 million years either side of 1970 (the formation of the Earth, the Big Bang), is left out of the events and counted: the preview's `extraction.droppedRows` (and the CLI result's `droppedRows`) holds the total number of Wikidata results (one per place of an item) and, per reason (`no-date`, `unreadable`, `before-timeline`, `after-timeline`, `outside-range`, and with `--min-confidence` `below-confidence`), the count, the number of distinct items and the first ten item ids. The review step says "3 Wikidata results (1 item) were left out: the date is beyond the timeline (older than about 285 million years)". |
| `text` | Pasted text — or the text of a fetched page. | `ingest url` on a non-Wikipedia page reads it as a text document, so its events are `text`-sourced. |

Events ingested **through the API** carry a `sourceRef` naming where they came
from, and that value survives export. Events ingested **through the CLI** do
not: the CLI writes description, actor, target and timestamp only. If you need
the provenance, use the API door.

## What ingestion does not do

- It does not invent dates. An undated sentence yields no event (in a world
  graph, an undated row that cannot be imported until it is dated).
- It does not merge into an existing event. Re-ingesting the same source
  produces the same events again; see [conflict handling](#conflicts).
- It does not run the merge validator. Two graphs combine through
  [`docs/branch-merge-resolver.md`](./branch-merge-resolver.md), which checks
  anomalies an import would not.

## Conflicts

The API path creates new entities; it does not reconcile with what is already
in the graph. To combine an ingested graph with another one, export and
import with a conflict strategy (`skip`, `overwrite`, `rename`, `manual`), or
merge the graphs — see [`docs/export-format.md`](./export-format.md) for the
document and [`docs/branch-merge-resolver.md`](./branch-merge-resolver.md)
for the merge.
