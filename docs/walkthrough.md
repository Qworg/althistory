# A tour of althistory

This is the illustrated version of the
[one-minute walkthrough video](media/walkthrough.mp4). It follows a demo
graph, **The Engine Age**, which asks what happens if Charles Babbage finishes
the Analytical Engine in 1843 and Victorian Britain gets programmable
computing a century early.

To follow along with your own copy, run `./start-local.sh` from the
repository root and open <http://localhost:5173>.

> Every picture here is captured from the running app by `media/`, so it shows
> the interface as it is now. To refresh them after a UI change, see
> [Screenshots and video](../README.md#screenshots-and-video).

## 1. The workspace

![The workspace: view navigation on the left, toolbar along the top, filters on the right](images/workspace.png)

A graph is one history: its events, the arcs that group them, and the causal
links between them. The **graph selector** in the top right switches between
graphs. The left-hand **Views** switch between the timeline, causal graph and
actor perspective; *Collapse* at the foot of the list shrinks them to an icon
rail. The **toolbar** holds everything that changes the graph: creating events
and arcs, branching and copying, import, ingestion, export and versions. The
**filter panel** on the right narrows every view by text, date range, actor
or confidence. It starts closed so the view has the full width; *Show Filters*
(or `Shift+F`) opens it, and any filter in force is listed above the view
either way. The **Live sync** badge in the toolbar shows whether this window
is receiving changes other people or agents make to the open graph. It is on
by default; turning it off stops the live updates, not your own saves, and
*Retry* brings it back after a dropped connection. The **?** button
beside the graph selector (or the `?` key) opens *Help & reference*: every
keyboard shortcut, grouped by the view it works in, and a glossary of the
terms used here. Shortcuts of a single key can be switched off in *Settings*,
under Accessibility, which helps with dictation.

## 2. The timeline

![The timeline: nested arcs above the event marks, with a tooltip on one event](images/timeline.png)

**Arcs** are periods of the history: *Building the Engine*, *The Calculating
Offices*, *The Clerks' Rebellion*. Arcs nest, so *Engines on the Wire* is a
sub-period of *The Calculating Offices*: it shows as a small **+** on its
parent and opens onto the row below when you click it (or press `Shift+Enter`
on the arc). Each **event** is a mark on the axis. Hover one to see what
happened, who did it (the *actor*), to whom (the *target*), and when.

## 3. Inferred pressures

![The pressure analysis panel: three pressures, average confidence 0.92](images/pressure-analysis.png)

Under the timeline, althistory looks for clusters of related events and infers
the **pressures** behind them. In the demo, the Bank of England following
Lloyd's onto the engines reads as economic pressure, the clerks' protests as
social pressure, and Parliament's debate and Act as political pressure. The
confidence threshold hides the weaker inferences.

These are suggestions, drawn dashed on the timeline, and they change as events
do. Open one and choose **Keep in history** to make it part of the graph: it is
then saved, versioned, exported and copied like any other record, and can be
removed or undone. The confidence threshold in the panel hides the weaker
inferences; an event's own confidence is drawn as a **firm** filled mark from
0.75, a **probable** ring around a small core from 0.4, and a **speculative**
open dashed ring below that (an event with no score is drawn firm).

## 4. The causal graph

![The causal graph in the Cause to effect layout](images/causal-graph.png)

**Causal Graph** shows the same events as a network. Every arrow is a
cause-and-effect link with a type (direct, indirect or contributory) and a
weight, drawn as its thickness. The graph opens in *Time order*, left to right
by date as on the timeline, with events that have no link yet in rows of their
own below the linked ones. A stretch much longer than the usual gap between
events is drawn shorter than it was, so that a few far-off events do not press
the rest together; the timeline keeps every distance. *Cause to effect* reads top to bottom from causes
to effects. Selecting an event keeps its causes and consequences lit and fades
the rest. *Explore Paths* steps through the chains that lead on from it,
strongest first; closing it gives you back the view you had. *Draw Link*
(`D`) adds a cause-and-effect link by hand: pick the cause, then the effect,
and its type, weight and confidence. *Suggest Links* asks the server to
propose likely links from the selected event to its neighbours; the proposals
are drawn dashed and nothing is saved until you accept one.

## 5. Actor perspective

![The actor perspective for the Prussian General Staff](images/actor-perspective.png)

**Actor Perspective** follows one actor through the history. Pick an actor to
see how often they act and how often they are acted upon, and over what span
of time. Switch between the **Chronological** layout (`C`), one lane per date,
and the **Thematic** layout (`T`), which groups the same events by role so
recurring kinds of action stand together. Select an event to edit it, or to go
to it on the timeline or in the causal graph.

## 6. Bringing history in

![The ingestion wizard with pasted text](images/ingestion-text.png)

**Bring in history › Extract from text or Wikipedia…** in the toolbar
extracts events from a Wikipedia article, a Wikidata query, or pasted text. Without a language model configured, a deterministic pattern
reader does the extraction. With one configured, the model reads the text as
well; [`ingestion.md`](ingestion.md) describes the modes and what they cost.

![The review table: three extracted events, each editable, with a confidence score](images/ingestion-review.png)

Nothing is written straight away. The extraction lands in a **review table**:
correct an actor, fix a date, untick a row you do not want, then add them
with the button that says what goes into which graph (*Add 3 events to The
Engine Age*).
Sentences with no date the reader recognises are counted above the table
rather than dropped silently.

## 7. Graphs and branches

![The graph selector open, listing Vael (an invented world, in its own years), the main graph and a branch](images/graphs-and-branches.png)

You can keep as many graphs as you like. **Branching** forks a graph so you
can explore a counterfactual, here *Clerks Prevail*, in which Parliament
bans the engines outright, without touching the original: *Branch or copy…*
in the toolbar's **Graph** menu (`Shift+B`) makes one, and *Compare branches*
shows where a branch departs from its baseline. A plain copy, made from the
same dialog, is an independent duplicate with no link back.
[`branch-merge-resolver.md`](branch-merge-resolver.md) covers combining two
graphs again.

Every change is saved as a version. *Versions*, in the **Graph** menu, shows
what an earlier one held and what differs from now, and branches from it or
restores it. A deleted graph stays under *Deleted* in the Graph Manager until
you restore it or delete it permanently (with its backups and exports).

*Graph › Export* writes the graph as a file another althistory can import
(.json), or as something to read: a document (.md) or a page to print (.html).

Two more items of the **Graph** menu help when a history is thin:

- **Generate…** drafts a new history from an idea, a branch from an event, or
  events to fill a stretch. With a language model set up on the server, the
  model writes a new history or a branch, and whoever runs the server pays for
  one request a run, or up to three when it fails. Without a model the events
  are placeholders to rewrite, and the panel says so before and after. A branch
  leaves out the original's later events unless you choose to keep them. A run
  goes on when the panel is closed, and can be cancelled: a branch that is still
  being copied is then removed, and anything else already written stays.
- **Simulate forward…** extends the open graph past its last event in steps,
  driven by the pressures its history already shows. It is a preview first:
  choose how many steps and how far each may reach, read the events it would
  add, then **Add** them to the graph or **Discard** the preview. What it adds
  is generated, not recorded, and is marked as a hypothesis; version history
  can restore the graph to before the run.
- **Check this history…** lists what contradicts itself (an effect dated before
  its cause, a loop of causes, an event outside its arc), what is thin (long
  silences, events nothing leads to or follows from, events in no arc) and
  periods that could be arcs. Each event and arc it names has a button that
  shows it on the timeline.

## 8. Make your own

![The graph selector open, listing Vael (an invented world, in its own years), the main graph and a branch](images/graphs-and-branches.png)

A fresh install has no history until you make one. Open the **graph selector**
in the top right and choose **New Graph**, type a name and create it. **Add a
description or world calendars…** (or **Manage** → **New Graph**) opens the
fuller form, where you can give the graph a description and, if it is an
invented world, a **world calendar**: its months and festival days, leap rules,
eras, length of day and how its dates are written. A graph can have more than
one calendar; the header's calendar switch chooses which one its dates are
shown in. Existing graphs get a calendar from **Graph › Calendar…**; changing
it asks before re-dating what is already there.

Once a graph is open, everything can be built by hand:

- **Events.** **Create Event** in the toolbar (or `E`) opens the event form:
  description, actor, target, date, and optional confidence and notes. The
  date field reads year-first text (`1843`, `1843-11-20`, `44 BCE`) or the
  graph's own world dates. Drag an event to move it in time; on a touch screen
  hold it until it lifts, then drag.
- **Arcs.** **Create Arc** (or `A`) makes a period with a start, an end and an
  optional parent arc; *Shift-drag* across the timeline draws one over that
  span. Drag an arc's edges to resize it, or its body to move it.
- **Links.** In the Causal Graph view, select an event and use **Draw Link**
  (`D`) to pick its cause or effect and the link's type, weight and confidence.
  A cause may happen at the same moment as its effect but never after it.
- **Editing and deleting.** Select any event or arc to open its inspector, or
  right-click it (hold on touch) for the same actions. Delete asks first and
  can be undone; edits made in the timeline can be undone with `Ctrl+Z`.
- **Everything at once.** **Check this history…** and **Generate…** in the
  **Graph** menu help when a history is empty or thin; **Bring in history**
  extracts or imports events from elsewhere.

## 9. Keep it safe

Every change to a graph is saved as a numbered **version**. **Graph ›
Versions** opens the history: choose a version to see what it held and what
differs from the graph now, **Branch** from it to explore another route, or
**Restore** it. Restoring writes a new version, so it can itself be undone by
restoring the version before it.

**Deleting a graph** moves it out of the way rather than destroying it. The
**Graph Manager** (graph selector → **Manage**) lists the graphs, their
branches and the **Deleted** ones. A deleted graph can be restored from there;
only **Delete permanently** removes it, with its backups and exports, and asks
first. Deleting a graph while it is open switches to another one.

**Back up, restore and upgrade** are covered step by step for a local install
in [the README](../README.md#back-up-restore-and-upgrade) and for the Docker
stack in [`production-deployment.md`](production-deployment.md#back-up-restore-and-upgrade).
Take a backup before upgrading: an older release cannot read versions a newer
one wrote, so the copy made before is the way back. Exports (**Graph ›
Export**) are a portable copy of a graph and its calendars, without its
versions or keys.

**Settings** (the gear in the header) holds the layout (sidebar or top bar),
the colour theme (light, dark or follow the system), **High contrast**, and the
per-browser preferences; the filters and view settings you were last using are
remembered in this browser too. **API Keys** there opens the key manager for an
admin key ([`api-integration.md`](api-integration.md#the-api-keys-screen)) and
**This browser's key** lets you paste a narrower key into this browser only.

## 10. The same, from a script

Building, generating, branching and exporting histories are also CLI commands
and MCP tools, so agents and scripts can do them too. *Check this history…* is
in the app and the API ([`api-integration.md`](api-integration.md#checking-a-history)):

```bash
./bin/althistory graph create "The Engine Age"
./bin/althistory ingest url "https://en.wikipedia.org/wiki/Analytical_engine" -g <graphId>
# With the app running that only stages it; write it with:
./bin/althistory ingest approve <jobId> -g <graphId>
./bin/althistory export <graphId> --format readable   # or json, html, ...
./bin/althistory mcp          # stdio MCP server for Claude, Cursor and others
```

See the [CLI reference](../timeline/src/cli/README.md) and the
[MCP agent guide](mcp-agent-guide.md).
