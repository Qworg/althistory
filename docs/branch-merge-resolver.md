# Comparing and merging branches

A merge brings one graph's changes (the *source*, usually a branch) into
another (the *target*, usually the baseline it was made from). It is done by
the server, `POST /api/graphs/:id/merge` with the target as `:id`; the app's
*Compare branches* dialog, the CLI's `althistory graph merge` and the MCP tool
`althistory_merge_graphs` are ways to ask for it.

## 1. What a merge does

A merge is **three-way**. It compares both graphs with the version they last
had in common, the *base*, record by record:

| Since the base | The merge |
| :--- | :--- |
| changed, added or deleted in one graph only | takes that, a deletion included |
| changed the same way in both | keeps it |
| changed in both, differently | a **conflict** |
| deleted in one, changed in the other | a **conflict** |
| deleted in one, given something new in the other (a link, a child arc, an event placed in the arc) | a **conflict**; `dependents` lists what it was given |

What a deletion takes with it is not an edit of its own. Deleting an event
deletes its links; deleting an arc lets go of its events and lifts its child
arcs; both release the pressures that name them. Each follows the deletion: if
the merge keeps the event, it keeps its links too. A link deleted by itself,
before its event, is a deletion of its own: it stays deleted when the merge keeps
the event, unless the other side changed the link.

An arc's level follows from its parent, so moving an arc is no change to the arcs
below it: the other side's edits to them, and the arcs it added there, are taken
as they are, and the merge sets every level from the top down. A level that was
already wrong in the target is left alone.

### The base

The versions of all graphs form one history (`services/mergeHistory.ts`). A
version follows the one before it in its graph, a branch's first version follows
its parent's at the branch point, and a merge's version also follows the source
version it merged. The base is the newest version both graphs follow, so:

- the first merge of a branch starts from the branch point, which is the version
  the branch was made from (`version` of `POST /api/graphs/:id/branch`, or the
  newest at the time);
- the next starts from what the last merge took in, and does not ask again what
  was already chosen;
- a branch of a branch, and two branches of one graph, merge from where their
  lines meet.

A **restore** of an older version records a new version. What it means for the
next merge depends on what it undid:

- *A merge.* The versions from that merge on are no longer common history, for
  either graph, even where the branch has since merged them back in. Merging the
  branch again brings its changes again, and merging the restored graph into the
  branch takes none of the branch's own work away. Restoring the merged version
  puts the merge back, and it counts again. Where the branch had merged the graph
  since, the graph's own deletions and edits from after the undone merge come back
  through the branch too.
- *Only edits.* The restore is an edit like any other: what it took away is
  deleted in the next merge, and listed in the preview, as if each record had been
  deleted by hand.

A version of a graph that is lost or cannot be read may have been a merge or a
restore, which the merge then does not know of. It says so (`HISTORY_INCOMPLETE`)
and goes on; look over what it is about to change. The CLI and the agent's tool
stop there unless told to go on.

### Two-way merges

Graphs with no version in common (or whose common version cannot be read) have
no base, and nobody can say which side changed what. The merge then says so
(`mode: "two-way"` and an `UNRELATED_HISTORIES` warning), adds what only the
source has, makes every record that differs a conflict, and deletes nothing.

## 2. Previewing

```jsonc
POST /api/graphs/<target>/merge
{ "sourceGraphId": "graph_branch", "conflictResolution": "manual", "dryRun": true }
```

If the answer to a merge is lost (a dropped connection, a proxy that gave up),
the merge may still be running. Ask for a preview with `"afterWrites": true`: it
answers once the changes to the target that are under way are done, and
`upToDate` then says whether the merge was made. While they are not done it is a
`503` `GRAPH_BUSY`; ask again after its `Retry-After`. At most three previews
run at once, two of them for one API key; the others wait.

A preview writes nothing. It answers `200` when the merge could go ahead as it
is, and `409` (`MERGE_CONFLICTS`) when there are conflicts or anomalies. Every
answer of the route, preview or not, carries the same report:

| Field | Holds |
| :--- | :--- |
| `mode`, `base` | `three-way` or `two-way`; the common versions, `[{ graphId, version }]`, or `null` |
| `targetVersion`, `sourceVersion` | The versions compared; `null` for a graph with none |
| `summary` | Counts of what is `added`, `modified` and `deleted`, by kind of record |
| `changes` | Each record the merge changes in the target: `{ entityType, entityId, change, label }` |
| `conflicts` | See below |
| `anomalies` | What would not hold together in the result; any of them blocks the merge |
| `warnings` | What to know before going ahead: `UNRELATED_HISTORIES`, `CALENDAR_MISMATCH` (a merge never changes the target's world calendars), `TARGET_ALREADY_INVALID`, `HISTORY_INCOMPLETE` |
| `upToDate` | The target already has everything in the source |

### Graphs with different world calendars

A stored date is a moment, and a merge compares and copies moments. Where one
graph was given a new calendar and its events stayed where they are, the
moments of both still mean the same place on the timeline: the merge goes ahead
and warns (`CALENDAR_MISMATCH`), since what it brings over is then shown in the
target's calendar.

Where a new calendar **kept the dates as written**, every moment of that graph
moved. Merged with a graph that did not make the change, its old moments would
be other dates. So if either side has moved its dates since the merge base and
the calendars differ, the merge is refused: `409` `MERGE_CALENDARS_DIFFER`, for
a preview too, and nothing is written. `error.details` says what to do: give
the graph `giveCalendarTo` the calendar of `calendarFrom`, with `keepDates` as
named (`written`), and merge again. The merge dialog has a button for it. Both
graphs' dates are then where the same calendar puts them, and only what someone
edited is a change. A change that was rolled back, and one both graphs made
alike, stop nothing; a branch counts the changes it was made from.

```jsonc
{
  "entityType": "event",            // event | arc | relationship | pressure
  "entityId": "event_...",
  "reason": "both-changed",         // both-added | source-deleted | target-deleted | differs
  "baseVersion": { ... },           // as it was in the base, when it was there
  "targetVersion": { ... },         // null when the target deleted it
  "sourceVersion": { ... },         // null when the source deleted it
  "suggestedResolution": "keep-target"
}
```

`suggestedResolution` is advisory. The app does not show it and starts every
conflict unresolved, so a merge cannot go through with a record nobody looked at.

## 3. Merging

`conflictResolution` is `keep-target` or `keep-source`, for every conflict at
once, or `manual` (when left out), with a choice for each conflict keyed
`${entityType}:${entityId}`. With `manual` and a conflict left out, nothing is
written and the answer is the `409` above. A strategy only settles conflicts; it
never overrides what one side alone changed.

```jsonc
{
  "sourceGraphId": "graph_branch",
  "conflictResolution": "manual",
  "expectedTargetVersion": 12,      // from the preview
  "expectedSourceVersion": 5,
  "manualResolutions": {
    "event:event_abc": "keep-target",
    "arc:arc_xyz": "keep-source",
    "event:event_def": { "strategy": "merged", "value": { "description": "Both at once" } }
  }
}
```

**Send the versions you previewed.** With `expectedTargetVersion` and
`expectedSourceVersion`, a graph that has changed since is not merged: the
answer is `409` `MERGE_STALE` with `stale: true` and the report as it is now.
Without them the choices are applied to whatever the graphs hold when the
request arrives. The app and the CLI always send them. After a stale answer the
app previews the merge afresh, keeps the choices whose conflict is unchanged and
asks for the others again. The report in the stale answer itself is worked out
with the choices that were sent. A deleted graph is not merged, either way round:
`404`. Restored (`POST /api/graphs/:id/restore`), it merges as before.

For a conflict with a deletion, the side that deleted the record is the choice
to delete it.

A key may ask for ten merges a minute (`429` past that); previews are not
counted.

A merge and its preview read two whole graphs, so they have a time budget of
their own: `MERGE_TIMEOUT_MS`, a minute unless it is set. One that runs past it
answers `408` and has merged nothing. A client that got no answer at all cannot
know whether the merge was made: preview it again. `upToDate: true` says that
it was. The app does this by itself.

A merge writes one version of the target, whose `mergeParent` is the source
version it took in. When there is nothing to bring, no version is written.

### Combining fields

`{ "strategy": "merged", "value": { ... } }` is applied over the target's
record: `{ ...target, ...value, id }`. The value is read as any other write is,
and refused with a `400` naming the record and the field:

- a date is read by the target's calendar rules and stored as ISO 8601; text that
  is not one (`soon`, `2019-02-31`) is refused;
- a description, actor, target or name may not be blank, and the limits on
  length and range are those of the entity routes;
- the record keeps its `id`, and a field keeps its kind of value;
- a field may be cleared with `null` only where one side has a `null`, or the
  source does not have the field;
- `__proto__`, `constructor` and `prototype` are not field names.

In the app, **Combine fields** starts each field on the side that changed it. A
date and its precision are one field, and so is each entry of the metadata. Text,
numbers and dates also take a value of your own, checked as you type.

### What is checked before anything is written

The merged graph is checked in the preview and again when merging. Only what the
merge itself would break is reported: a problem the target had already does not
make it unmergeable, unless the merge makes it worse (an event further outside
its arc, a cause later still after its effect). Putting one fault of a record
right does not make the merge answer for another the record had. A new fault is
found even when an older one of the same record, or of an arc above it, hides it
from an export.

| `type` | The result would have |
| :--- | :--- |
| `causal_cycle` | causal links between events at one moment that lead back to where they start (a loop through a link out of order is that link's `temporal_inversion`) |
| `temporal_inversion` | a cause after its effect (the same moment is allowed; the one rule is `utils/causalOrder.ts`) |
| `orphan_relationship` | a link to an event that is not there |
| `orphan_reference` | an arc in a parent, or a pressure on an event or arc, that is not there |
| `arc_cycle` | arcs inside each other |
| `invalid_export` | an export that the importer would refuse for any other reason, such as an event outside its arc. The findings an export is settled by are asked (`services/exportable.ts`), so a merge never makes a graph whose export would have to change or leave out a record |

## 4. Comparing in the app

*Compare branches* opens on a branch against the graph it was made from: with a
branch open, that branch and its parent; with an original open, its newest
branch. With no such graph the side is left for you to choose. Deleted graphs
are not offered: a branch whose original was deleted says so.

Both graphs are read whole before anything is said about them. While one is
loading, or when one could not be read, the dialog shows no figures and offers
no merge. It says when the two sides are the wrong way round (and swaps them),
and when they are unrelated.

The *point of divergence* is the earliest event that only one graph has, or whose
text, actor, target or date is not the same in both. An event that differs in
other ways (its arc, its confidence, a note), an arc or a causal link does not
split the histories, but it is a difference: it is counted, and listed under
*Differences* and *Summary*. The two graphs are called the same only when their
events, arcs and causal links all are.

Once every conflict has an answer, the merge step previews the merge again with
those answers, so the summary and the list of changes are those of the merge
*Merge branch* makes.

## 5. Taking back a deletion

A record's id is what ties it to the same record in a branch, so undoing the
deletion of an event brings back the same id:
`POST /api/events/:id/restore` (with `X-Graph-Id`) finds the version that last
deleted the event and restores it from the one before, with its links, its arc and its place in the
pressures that rest on it. A link whose other event is gone, or an arc that no
longer covers the event, is left out and named in the answer (`lostLinks`,
`releasedFromArc`). It is `409` when the event is in the graph, and `404` when
the graph's history has no deletion of it. When the version it would come from
cannot be read the restore is refused (`500`), rather than bringing back an older
state of the event. The app takes the `409` as an undo that is already done.

`POST /api/arcs/:id/restore` and `POST /api/causal/link/:id/restore` do the
same for an arc and for a link, with the same `404`, `409` and `500`. An arc
returns with the events and child arcs its deletion let go of, and its place in
the pressures that act on it. Only the deletion is taken back: an event put in
another arc since, or a child arc moved since, stays there, and one whose dates
do not fit is left out (`leftEvents`, `leftChildArcs`, each with a reason).
An arc whose parent is gone, or no longer covers it, returns at the top level
(`releasedFromParent`). A link returns only when both its events are in the
graph (`404`) and still in order (`400`). Either is refused (`400`) when another
record of the graph has taken its id.

## 6. Where it lives

| Layer | File |
| :--- | :--- |
| The merge | `mergeGraph` in `timeline/src/services/GraphService.ts`; `threeWayMerge.ts`, `mergeHistory.ts`, `mergedEntityValidation.ts` and `mergeExportCheck.ts` beside it |
| Restoring an event, an arc, a link | `restoreDeletedEvent.ts`, `restoreDeletedArc.ts` and `restoreDeletedLink.ts` in `timeline/src/services/` |
| CLI | `timeline/src/cli/engine/mergeGraphs.ts`; see [`timeline/src/cli/README.md`](../timeline/src/cli/README.md) |
| API client | `apiClient.graphs.mergeDetailed` in `frontend/src/services/api.ts` (returns a refused merge's report instead of throwing) |
| Comparison | `BranchComparisonModal.tsx` and `comparePair.ts` in `frontend/src/components/branch/` |
| Merge step | `BranchMergeModal.tsx`, `CombineFields.tsx` and `mergeFields.ts` there |
