# Export format

The Althistory export document is what `GET /api/export` returns and what
`althistory export` writes. It is the interchange format: an export can be
imported into another graph, and a third party can read it without running
the server.

This document is written from the implementation, not from the design:
`timeline/src/services/ExportService.ts` builds the document,
`timeline/src/services/ImportService.ts` reads it, and
`timeline/src/api/routes/export.ts` is the HTTP surface. Where the two
disagree, the code is what ships — so if you find a mismatch, that is a bug
and worth an issue.

## Top level

```json
{
  "version": "1.0" | "1.1",
  "metadata": { "...": "..." },
  "data": { "...": "..." },
  "provenance": { "...": "..." }
}
```

| Field | Type | Always present | Meaning |
| --- | --- | --- | --- |
| `version` | `"1.0"` or `"1.1"` | yes | The **format** version. `"1.0"` when every date in `data` (an entity embedded in `crossGraphRefs` included) is inside what a JavaScript `Date` holds (about ±275,760 years), exactly as it was before deep time, with the same checksum; `"1.1"` when any date lies beyond it. Import accepts both and nothing else; any other value is rejected with the error code `VERSION_MISMATCH`. |
| `metadata` | object | yes | Provenance and integrity information about the export itself. |
| `data` | object | yes | The graph's entities. This is the section the checksum covers. |
| `provenance` | object | only with `includeProvenance` | How the graph was built. |

Three versions are in play and they mean different things:

- `version` — the shape of *this document*. `"1.0"`, or `"1.1"` for a history
  with dates beyond a `Date`'s range. The two have the same shape; `"1.1"` only
  allows an **expanded year** in a date, written as ISO 8601 writes it past
  `9999`: a sign and six digits or more (`"+300000-01-01T00:00:00.000Z"`,
  `"-499999-06-15T00:00:00.000Z"`). Years are astronomical, as ISO 8601 has
  them: `0000` is 1 BCE, so `-499999` is 500,000 BCE. See
  [docs/specs/deep-time.md](specs/deep-time.md), which also says how far the
  timeline reaches (±9 × 10¹⁸ ms, about ±285 million years).
- `metadata.graphVersion` — the number of the graph's committed version the
  data was read from: the latest, unless `version` pinned another. Versions
  count from `0`, so a graph's first commit (an import's, say) is `0`; a graph
  with no committed version at all also reads `0`, so `0` alone does not say
  which.
- `metadata.sourceVersion` — the version of the Althistory build that wrote
  the file (`"1.0.0"` unless configured otherwise).

## `metadata`

| Field | Type | Meaning |
| --- | --- | --- |
| `graphId` | string | The graph the entities came from. |
| `graphName` | string | Its name at export time. |
| `description` | string? | Its description, omitted when empty. |
| `exportedAt` | string (ISO 8601) | When the export ran. |
| `sourceVersion` | string | The exporting build, as above. |
| `graphVersion` | number | The committed version exported (the latest unless `version` pinned one). Versions count from `0`; a graph with no committed version also reads `0`. |
| `checksum` | string | Lowercase hex SHA-256 of the `data` section. See below. Import verifies it when present; a document without one is imported with a `MISSING_CHECKSUM` warning, since nothing could be verified. |
| `filters` | object? | Present **only** when `scope=filtered`; records the filters that were applied, so a reader can tell a partial export from a full one. |
| `adjustments` | object? | Present **only** when the graph holds records an import would refuse: what the document changes or leaves out so that it can be imported, with every original. See [What an export settles](#what-an-export-settles). |
| `calendar` | object? | The graph's world calendars, when it has them: a calendar set, `{ version: 2, dayLength, calendars, primary }`, in the shape [docs/specs/world-calendars.md](specs/world-calendars.md) defines. An export of an older version (`version`) has the calendars that version had. They name the dates; the dates in `data` are positions on the timeline, as every graph stores them. Import restores the set on a new graph: a calendar in it that no longer checks out is left out rather than failing the import, and a file written before calendar sets (`epochYear`, `eraLabel`, `name`, `monthNames`) is read as the set it stands for. Imported into a graph that already exists, the dates keep their places but are shown in that graph's calendars; when those are not the document's, the import says so with a `CALENDAR_MISMATCH` warning, in the preview and in the result (the CLI, in `warnings`). So does a document without a `calendar` imported into a graph that has one, unless it writes every date in that graph's notation: its Gregorian dates will be shown as the world's. A document without dates gets no such warning. |

## `data`

All four arrays are always present, even when empty. `crossGraphRefs` is
present only when the graph has any.

What people said about the graph's suggested links (rejections and ratings,
`/api/causal/suggestions/feedback`) is not part of the document. An import
starts without any.

| Field | Type | Meaning |
| --- | --- | --- |
| `events` | array | See below. |
| `arcs` | array | See below. |
| `causalRelationships` | array | The causal links. |
| `inferredPressures` | array | The pressures **kept** in the graph (someone chose Keep, called `POST /api/inference/pressures`, or an import brought them in). The ones `GET /api/inference/pressures` only suggests are found in the events each time it is asked and are stored nowhere, so they are not here: a graph that keeps none has `inferredPressures: []`. |
| `crossGraphRefs` | array? | References into another graph. Omitted when empty. |

### `data.events[]`

```json
{
  "id": "evt-1",
  "description": "The Continental Congress adopts the Declaration",
  "actor": "Continental Congress",
  "target": "Kingdom of Great Britain",
  "timestamp": "1776-07-04T00:00:00.000Z",
  "metadata": { "arcId": "arc-1" },
  "sourceRef": "wikipedia:Declaration_of_Independence"
}
```

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `id` | string | yes | Stable identifier, unique within the graph. Import conflict handling is keyed on it. |
| `description` | string | yes | What happened. |
| `actor` | string | yes | Who acted. |
| `target` | string | yes | Who or what was acted on. |
| `timestamp` | string (ISO 8601) | yes | When. Comparisons are by instant. An import reads it as the API reads a date ([the spec](specs/world-calendars.md), Req 16): ISO 8601, or year-first text without a world (`"1871-03"`, `"44 BCE"`), or in a graph with world calendars the world's notation, with the target graph's calendars; a month or a year records its `datePrecision` unless `metadata` states one. |
| `metadata` | object? | no | Free-form. `arcId` records the arc the event belongs to — that is where the association lives, not in a column of its own. `datePrecision` (`"month"` or `"year"`) says the source stated only that much of the date: "March 1871" is stored as `1871-03-01` with `datePrecision: "month"`, and the UI shows it as "Mar 1871". Absent means a full date. `confidence`, a number from 0 to 1, says how sure the record is; another value is kept, with a warning. |
| `sourceRef` | string? | no | Where the event came from, when it was ingested. |

### `data.arcs[]`

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `id` | string | yes | Stable identifier. |
| `name` | string | yes | The arc's name. |
| `description` | string | yes | What the arc covers. |
| `start_time` | string (ISO 8601) | yes | Inclusive start. |
| `end_time` | string (ISO 8601) | yes | Inclusive end; must be after `start_time`. |
| `level` | number | yes | Depth in the arc hierarchy: `0` is the outermost. |
| `parent_arc_id` | string \| null | yes | The containing arc, or `null` at the top. Must name an arc in the same document. |
| `metadata` | object? | no | Free-form; `confidence` as an event's. |
| `sourceRef` | string? | no | Provenance. |

### `data.causalRelationships[]`

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `id` | string | yes | Stable identifier. |
| `cause_event_id` | string | yes | Must name an event in this document, or one in `causeGraphId`. |
| `effect_event_id` | string | yes | Same. |
| `weight` | number | yes | Strength, `0..1`. |
| `evidence` | string | yes | Why the link is claimed. Non-empty. A document from before evidence was required may hold a link without it: the importers keep that link, store `(no evidence recorded)` and warn. |
| `confidence` | number | yes | Confidence, `0..1`. |
| `relationship_type` | `"direct"` \| `"indirect"` \| `"contributory"` | yes | The kind of link. |
| `metadata` | object? | no | Free-form, as an event's. The app does not use it: it comes with an imported document and goes out again. Anything but an object is left out by an import, with a warning. |
| `sourceRef` | string? | no | Provenance. |
| `causeGraphId` | string? | no | Set when the cause lives in another graph. |
| `effectGraphId` | string? | no | Set when the effect lives in another graph. |

**Causal order.** The cause may not happen *after* its effect. A cause at the
same instant as its effect is allowed — the two can be part of the same
occurrence, and day-level timestamps make such pairs common. This is the one
rule the whole project uses (`timeline/src/utils/causalOrder.ts`), and the
importer, the merge, the validator and the CLI all apply it. A new date for an
event is held to it too: `PUT /api/events/:id`, the CLI's `event update`, a
batch transaction's `update_event` steps and an import into an existing graph
that overwrites its events (`POST /api/import` with `mode: "merge"` and
`conflictResolution: "overwrite"`, and the CLI's `import --strategy overwrite`,
in either engine) refuse a date that would put one of the event's causes after
it, or one of its effects before it, with the message link creation gives, so
a graph's own export keeps importing. The graph's own links count as well as
the document's. An import is planned and judged once, before anything is
written, and a refused import writes nothing. The plan settles each entity the
graph already holds by the resolution -- the graph keeps its own (`skip`), the
document's replaces it (`overwrite`), or the document's is added as a renamed
copy (`rename`); under `manual`, by the choice made for its conflict -- and the
graph it ends with is judged: every link the import writes, at the dates its
events end with (the document's for an event written or renamed, whose copy the
document's links join; the stored one for an event the graph keeps or alone
holds), and every link of the graph's whose event an overwrite re-dates. An end
that names the target graph (`causeGraphId`, `effectGraphId`) is an end in it,
and is written without that id; an end in another graph is not judged here,
even when this graph holds an event with the same id. A cause after its effect
is not a conflict with a resolution to choose: no choice makes it valid, so it
is refused (`CAUSAL_PARADOX`, with the path of the link, or of the event whose
new date inverts one of the graph's links). So is a cycle the import closes
among events at one moment (the one way links in order can loop): a link it
writes, or a link of the graph's between events an overwrite moves to one
moment; a cycle the graph already held is left to the validator. A conflict
on an event the graph does not hold (one outside the arc it names) settled
`rename` writes it under its own id, and settled `skip` leaves it out, with
every link of the document's that joins it (a `LINK_LEFT_OUT` warning says
which), so no link is written to an event that is not there. Both engines make
and write the same plan (`ImportService.planDocument`), and the dry checks make and judge it without writing it, so `valid` says
whether that import would go in: `POST /api/import/validate` with
`targetGraphId`, `mode` and the `conflictResolution` the import will use, and
`POST /api/import/validate-incremental` with `conflictResolution` and, under
`manual`, `manualResolutions` (`skip` when none is given, as for the import; one
the import does not take answers 400). A batch
is judged step by step, atomic or not: each `update_event` is held to the
graph as that step finds it, as `PUT` would be, and each `create_relationship`
to its events' dates as they are then. A failed atomic batch does not undo its
earlier updates, so no step may leave a link out of order, even for a moment.
The cost is the order of the steps: a cause and its effect that both move
later go effect first (and both earlier, cause first); moved the other way
round, the first step is refused. Delete a link, or an event (its links go
with it), before the step that would invert it. A link that was
already inverted (imported, or made before this check) does not block a move;
the validator reports it. Under `replace` the graph becomes the document, so
its links are judged at the document's dates alone.

### `data.inferredPressures[]`

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `id` | string | yes | Stable identifier. |
| `description` | string | yes | The pressure as a sentence, as the app shows it. The sentence the detection writes names the time its events span, so it is written for the events the pressure still rests on in this document, not as it was stored; any other wording is as it was given. |
| `confidence_score` | number | yes | `0..1`. |
| `pressure_type` | `"economic"` \| `"social"` \| `"environmental"` \| `"political"` | yes | The kind of pressure. |
| `evidence_event_ids` | string[] | yes | The events it is inferred from. |
| `affected_arc_ids` | string[] | yes | The arcs it bears on. |

### `data.crossGraphRefs[]`

| Field | Type | Meaning |
| --- | --- | --- |
| `localEntityId` | string | The entity in *this* graph that points elsewhere. |
| `localEntityType` | `"event"` \| `"arc"` \| `"relationship"` | Its type. |
| `referencedGraphId` | string | The graph it points into. |
| `referencedEntityId` | string | The entity there. |
| `referencedEntityType` | `"event"` \| `"arc"` | Its type. |
| `embeddedEntity` | object? | The referenced entity, copied into this document. Present only when `embedReferences` was requested **and** the caller may read the referenced graph. |
| `embeddedEntityStatus` | `"embedded"` \| `"forbidden"` \| `"missing"` \| `"unreadable"` | Why `embeddedEntity` is or is not there: the caller was not allowed to read the other graph, the entity no longer exists, or it is there but could not be read. |

A cross-graph reference is stored on the entity it describes (in
`metadata.crossGraphRefs`) and hoisted here on export. There is no separate
registry. Althistory itself has no way to make one: a reference comes into a
graph only with an imported document that has it.

### What an import records, and an export leaves out

An import stamps the `metadata` of each event and arc it stores: `imported`,
`importedAt`, `sourceGraphId`, `sourceGraphVersion`, `importMode`,
`importJobId`, `importedBy`, and, when they apply, `originalId` and
`originalCreatedAt`. The stamps say how the entity came into that graph, so
they stay there: an export leaves them out, and a graph exported, imported
into a new graph and exported again gives the same entities. With
`includeProvenance` the stamps that say where an entity came from are kept;
`importJobId` and `importedBy` (the id of the API key that ran the import)
are in no export.

An import keeps a reference whose graph is not on the server it runs on, with a
`REFERENCE_NOT_FOUND` warning: it joins nothing. (A *link* to such a graph is
refused.)

### `provenance`

Present when `includeProvenance=true`. Mirrors the graph's own provenance:
how it was created, from what, and by which operation. Its shape is the
graph's, not the export format's — see `ExportProvenance` in
`timeline/src/services/ExportService.ts`.

## What an export settles

Every write is held to the importer's rules, so a graph's export imports. A
graph written to before those rules can break them, and its backup must still
restore, so an export always writes a document that imports. Where the graph
breaks a rule the document differs from it, and `metadata.adjustments` holds
everything it differs in, whole. The graph itself is not changed.

| In the graph | In the document |
| --- | --- |
| An arc whose parent is missing, does not hold its span or is, through others, under it; an arc at the top level that names a parent | At the top level (`parent_arc_id: null`, `level: 0`). The arcs under it stay under it and move with it. |
| An arc at a level that is not one below its parent's (or not 0 without a parent) | At the level that is. |
| An event dated outside an arc it is placed in | Not placed in that arc. It keeps its date, and any other arc it is in. |
| A link's `weight` or `confidence` that is not a number from 0 to 1 | What the app shows for it: 0.5 and 0.7. |
| A date in a form no import reads, `metadata` that is not an object, a cross-graph reference that names no entity, a pressure's ids of events or arcs that are gone | The date in ISO 8601; the rest without what cannot be read. |
| A link whose event is gone, or is in a graph that is gone; one from an event to itself; one of an unknown type; one whose cause follows its effect; one that closes a loop of links at one moment | Left out. |
| A record whose `id` a record of another kind has (an event keeps it before an arc, an arc before a link, a link before a pressure) | Left out. |
| An event or an arc without its required text or a readable date, an arc that does not end after it starts, a pressure of an unknown type | Left out. |

`metadata.adjustments`, present only when there is something in it:

| Field | Type | Meaning |
| --- | --- | --- |
| `counts` | object | How many of each: `arcsLifted`, `arcsRelevelled`, `eventsUnplaced`, `scoresReset`, `otherChanges`, `eventsLeftOut`, `arcsLeftOut`, `linksLeftOut`, `pressuresLeftOut`, `unreadable`. A count of zero is left out. |
| `changed` | array | The records the document holds with other values: `type`, `id`, `reasons` (a sentence each) and `original`, the fields that were changed as the graph holds them (`null` for one it does not have). |
| `leftOut` | array | The records that are not in `data`: `type`, `id`, `reasons`, and `record`, the whole of it (a link's evidence too), or `null` for one that could not be read. |

```json
"adjustments": {
  "counts": { "arcsLifted": 1, "linksLeftOut": 1 },
  "changed": [
    {
      "type": "arc",
      "id": "siege",
      "reasons": ["Arc \"The siege\" (1950-01-01 to 1960-01-01) does not lie within its parent \"The war\" (1939-01-01 to 1945-01-01)"],
      "original": { "level": 1, "parent_arc_id": "war", "metadata": { "parentArcId": "war" } }
    }
  ],
  "leftOut": [
    {
      "type": "relationship",
      "id": "link-7",
      "reasons": ["Link link-7 names the event e9, which is not in the graph"],
      "record": { "id": "link-7", "cause_event_id": "e1", "effect_event_id": "e9", "evidence": "A letter of 1941", "weight": 0.5, "confidence": 0.5, "relationship_type": "direct" }
    }
  ]
}
```

**A record that could not be read.** A record whose file in the data directory
is damaged or missing cannot be in the document. It is not passed over: it is
in `leftOut` with `record: null` and a reason that says so, and counted under
`unreadable`. This is the one thing an export does not keep, so look for it in
an older export or a backup. A link to such an event is left out too, whole. A
filtered export names every unreadable record of the graph, since whether the
filters would take one is not known.

The export says so when it is made: in the app under the download, on the CLI's
stderr (and as `adjustments` in its answer), and as `summary.adjustments` of an
export job. `POST /api/export/count` and a job's `summary.counts` have an
`unreadable` too, when there are any. An import of the document names each entry in its warnings:
`EXPORT_UNREADABLE` for a record that could not be read, `EXPORT_ADJUSTED` for
every other. The originals of those are not imported: keep the file, which is
the only place that has them, or correct the graph and export it again.
`GET /api/temporal/constraints` names the same records in the graph itself.

The block is in `metadata`, so the checksum does not cover it. An export that
settles nothing is byte for byte what it was, with the same checksum.

## The checksum

`metadata.checksum` is the lowercase hex SHA-256 of the **serialised `data`
section**, exactly as those bytes appear in the document — not of a
re-serialisation, and not of the whole file.

That matters because `metadata` precedes `data`: the checksum has to be
computed before the document is written, and it has to describe the bytes a
reader will actually see. So the exporter builds the `data` section twice,
identically: once to hash it, once to write it. Both passes use the same
generator (`exportDataChunks`), and the JSON is emitted in a fixed key order,
so the two are byte-identical.

To verify an export (save this beside it as `verify.cjs` and run
`node verify.cjs`; it prints `true`):

```js
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const doc = JSON.parse(fs.readFileSync('export.json', 'utf8'))
const data = JSON.stringify(doc.data) // fixed key order, see below
const ok = createHash('sha256').update(data, 'utf8').digest('hex') === doc.metadata.checksum
console.log(ok)
```

Key order inside `data` is `events`, `arcs`, `causalRelationships`,
`inferredPressures`, `crossGraphRefs`. Within each entity the keys are the
order listed in the tables above. A re-serialisation that reorders keys will
not match — compare bytes, not values.

A link's `metadata` was added without a new format version. It is absent from a
link that has none, so a document without any is byte for byte what it was, and
one written before it verifies and imports as it did. An older release takes a
document that has it too: its checksum check hashes `data` as parsed, and its
import checks only the fields it knows, so it does not refuse the new field. Its
exports leave a link's `metadata` out, and `althistory import --direct` drops
it, so the field may not survive a round trip through an older release.

## Producing an export

`GET /api/export` — see [`docs/api-integration.md`](./api-integration.md) for
auth and graph scoping. Query parameters:

| Parameter | Values | Default | Meaning |
| --- | --- | --- | --- |
| `format` | `json` \| `readable` \| `html` | `json` | The file to make. `json` is the document described here; the others are [for reading](#a-document-to-read). |
| `scope` | `full` \| `filtered` | `full` | `filtered` applies `filters` and records them in `metadata.filters`. |
| `filters` | filter object | — | **Required** for `filtered`, **rejected** for `full`. A `timeRange` bound that is a day, a month or a year alone is the whole of it, at either end. |
| `version` | number | head | Export a committed version instead of the current graph. |
| `includeProvenance` | boolean | `false` | Add the `provenance` section. |
| `embedReferences` | boolean | `false` | Embed referenced entities; subject to per-graph authorisation. |

The filter object takes any of these, and an event must satisfy each one given:

| Filter | Keeps |
| --- | --- |
| `timeRange` | `{ "start", "end" }`, ISO 8601: the events within it and the arcs that overlap it. Leave out one end to leave it open. |
| `actors`, `targets` | The events by any of the actors, on any of the targets. |
| `eventIds` | Those events. |
| `arcIds` | Those arcs, and the events directly in one of them. |

A filter not listed here, or a `filters` that names nothing, is a `400`: it
is never read as "everything". An event comes with the arcs it is in, so when
events are chosen by actor, target or id, the document holds only those arcs.

A filtered export is a document the importer accepts. It holds the links
whose two events it holds, each arc's ancestors as well as the arc (an arc's
parent must be in the document), and the pressures that name an arc it holds, or
that name no arc and rest on an event it holds, each naming only the arcs and
events the document holds.

`POST /api/export/count` takes the same body and answers how many `events`,
`arcs`, `relationships` and `pressures` the file would hold, without making it.

A graph above the server's entity threshold (10 000 by default) is exported
as an **async job**: the route answers `202` with a job id instead of the
document. Poll `GET /api/export/jobs/:id`, then download
`GET /api/export/jobs/:id/download`. The CLI does this for you.

From the CLI:

```bash
althistory export <graph-id> --format json          # the document above
althistory export <graph-id> -o export.json         # the same, to a file
althistory export <graph-id> --format markdown      # tables with ids, for a model or a script
althistory export <graph-id> --format readable      # a document to read, as Markdown
althistory export <graph-id> --format html          # the same, as a page to print
althistory export <graph-id> --format dot           # Graphviz
althistory export <graph-id> --format graphml       # GraphML for graph tools
```

Without `--format` (or with `--json`) the CLI prints its JSON envelope, with the
document as text in `data.content`; `import` wants the document.

Only `json` is this format. The others are renderings of the same data.
Both CLI engines write the same document: in remote mode it is the daemon's,
and in direct mode the CLI builds it with the server's own code
(`ExportService`, in memory up to the entity threshold and streamed above
it), so the two differ only in `exportedAt`. Both render the other formats
from that document. A graph that does not exist is refused with exit code `4`
in either mode.

### A document to read

`format` `readable` (Markdown, `.md`) and `html` (a page that prints well)
write the graph for people: its arcs as sections, one inside another, each
event with its date (in the calendar the graph had at the version exported) and what
caused it and what it led to, then its pressures and its sources. It has no
ids, and text that Markdown or HTML would read as markup is escaped. An event
in several arcs is told under the first, and the others name it and say where.
It is not a backup: it says less than the JSON, and cannot be imported.

A filtered document says which part of the graph it is. One of a graph whose
records an export has to settle says how many it changed or left out, and one
of a graph with records that could not be read says so first.

`POST /api/export/sync` answers `{ format, content, adjustments? }` for these,
`GET /api/export` and a job's download the file itself. `includeProvenance`
and `embedReferences` are for `json` alone, and are a `400` with another
format.

## Importing

`POST /api/import`, or `althistory import <file>`. The importer:

1. Validates the document — `version` must be `"1.0"` or `"1.1"`; ids must be unique
   (an arc or event id listed twice, or shared by an arc and an event, is refused under every conflict strategy, by
   the API as `DUPLICATE_ID` and by the CLI with a message naming both entries'
   positions, before anything is written);
   every reference (`parent_arc_id`, `cause_event_id`, `effect_event_id`,
   `evidence_event_ids`, `affected_arc_ids`) must resolve within the document
   (or, in a merge, the graph) unless it names another graph; causal order
   must hold.
2. Checks whether the document's entities collide with the target graph:
   an event, arc, link or pressure whose id the graph already holds is a
   conflict.
3. Applies the conflict strategy (`skip`, `overwrite`, `rename`, or `manual`
   to review them) to every kind alike, and attaches cross-graph references to
   their entities. Under `rename` the arcs' new ids are settled first, and
   every reference to a renamed entity follows it: an arc's parent, an event's
   arc (`metadata.arcId` and `metadata.arc_ids`), a link's events and a
   pressure's events and arcs.
4. In `replace` mode, the graph becomes the document. An id the two share
   is not a conflict: the document's version is written, whatever the
   strategy, so a kept entity never points at one the same import deletes.
   Everything the graph holds that the document does not name is deleted. The
   preview lists no conflicts, and counts the shared ids in `toUpdate` and the
   graph's others in `toDelete`, as the import does them. (Steps 2 and 3 are
   for `merge`.)
5. Judges the graph the import ends with, as the settled strategy leaves it,
   and refuses it whole if it is wrong: a cause after its effect, a cycle it
   closes among events at one moment, and the arc hierarchy
   (`ARC_HIERARCHY_VIOLATION`) -- each arc it writes within the span of the
   parent it ends with and a level below it, the graph's arcs under one it
   re-spans still within it, each event it writes (or whose arc it writes)
   within its arc's final span, and no event placed in an arc of the
   document's that the import skips. An arc it moves takes the graph's arcs
   under it along, one level apart. An arc's parent is its `parent_arc_id`
   when that names one; only when it is absent, null or empty is the
   `metadata.parentArcId` the CLI, MCP and the generator record read, as the
   export reads it, in both engines -- when the two disagree, the field
   wins, and a field of another type is refused (`INVALID_TYPE`). Both
   engines record the parent the arc ends with in its `metadata.parentArcId`
   too (and none for a top-level arc), so the live store, which reads the
   parent from there, agrees with the head. A live store rebuilt from an
   older head records the head's parent the same way, and none for a
   top-level arc, whatever that head says; the head itself is left as it
   was. Each entity has one conflict at
   most: an id the graph holds is its `duplicate-id` conflict, and the choice
   made for it is the one applied; an arc the graph does not hold that lies
   outside its parent (as the document gives the parent or as the graph holds
   it) is flagged instead, since which one it ends under depends on how the
   parent's conflict is settled. The dates a refusal names are in the graph's
   world calendar (then ISO 8601) when it has one. A refusal in a merge that
   some choice on the conflicts clears carries `settleable: true`: the check
   tries the other choices (`skip`, `overwrite`, `rename`, one per entity) on
   the entities with a conflict that can change it -- an id the graph holds,
   or a new event or arc outside its arc or parent -- and marks it when a
   combination of them leaves the import without it (the same link out of
   order, the same cycle link, the same arc out of place or out of span, the
   same event outside the same arc). The import wizard, which checks before
   the choices are made, shows only those as warnings and still blocks the
   rest. Each refusal is judged on its own, so two that need opposite choices
   are both marked though no one set of choices clears both. The search is
   bounded, and is exact only within its bounds: a refusal whose search would
   try more than 729 combinations of choices (or vary more than 9 arcs), or
   whose search would overrun what is left of its budget (the work of judging
   100,000 entities, shared by every refusal of one check, which searches
   the cheapest first), is marked without being tried, rather than block an
   import a choice might allow. A refusal with no conflict that could change
   it is never marked, and costs the budget nothing. A link to an event the import skips (and the graph does not hold)
   is left out with a warning (`LINK_LEFT_OUT`); a pressure lets go of such an
   event or arc, with a warning (`PRESSURE_LEFT_OUT`), and is left out if it
   is left naming none of its events, or none of its arcs. An event placed in
   an arc that the import does not end with and the document does not give
   -- one neither holds, which a filtered export can leave out, or, in
   `replace`, any arc the document leaves out, since only the document's
   arcs exist after it -- is imported without that arc, with a warning
   (`ARC_LEFT_OUT`) that says which of the two it was. A document arc written whole by `overwrite` is
   judged as written: a parent it names at level 0 is refused, not taken as
   a promotion to the top.

`althistory import` checks a document before it writes anything. In remote
mode the daemon does, exactly as above. In direct mode the CLI runs the same
checks, by the server importer's own code, with three allowances for a
document without a `version` -- a fragment, such as a `data` section merged
into a graph with `-g`: it need not state a version, carry the rest of
`metadata` (a field it gives must have the right type), or give its links ids (such a link is known by its two events: the graph's link
between them is that link, which the strategy settles; one the graph has none
for gets a fresh id). For
any document, a link's event or an arc's parent may be in the `-g` graph
rather than in the document (one in neither is refused, not skipped), and a
link with an end in the graph -- or an end `skip` leaves as the graph holds
it -- is checked for a cause after its effect against the stored event's
time. Without `-g` the CLI imports into a new graph, as
`POST /api/import` does by default. A CLI import is all or nothing: a write
that fails, or a link the causal service refuses, undoes the others and
removes a graph the import made, and anything that could not be undone is
named in the error. The CLI keeps what the document says of each entity as
the API importer does: an entity's `sourceRef`, a link's `metadata`, the
references to other graphs (`crossGraphRefs`), a link's own id (the plan's:
an event, arc or link the live store holds under an id the plan writes is
written over, even one the graph's version does not hold, so the CLI ends
where the API does) and the inferred pressures, checked as the server checks
them (a pressure's events and arcs may also be in the `-g` graph) and under
the same conflict strategy. Both modes write one plan, judged as in step 5. A link that names another graph for an end is
written as the API importer writes it: to the graph's version (and so its
export) as a link to that graph's event, even when the target graph holds an
event with the same id; the live store, which holds the graph's own events,
does not list it. A `data` section whose
`events`, `arcs`, `causalRelationships` or `inferredPressures` is not a list
is refused with `INVALID_TYPE`, by the API and the CLI alike.

Import is **not** a merge: see
[`docs/branch-merge-resolver.md`](./branch-merge-resolver.md) for combining
two graphs, which validates anomalies a plain import would not.
