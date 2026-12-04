# Autonomous Historical Simulation Engine

The simulation engine evolves an existing timeline **forward** from a point of
divergence. Instead of generating a branch from a what-if prompt, it reads the
causal window already on the graph, infers the pressures acting on it, and
persists one milestone event per hop together with a causal link to its
precursor.

It is exposed through the HTTP API, the CLI, the MCP server, and the web UI.

---

## 1. How a hop is produced

Each hop in `timeline/src/services/SimulationService.ts` does the same five
things:

1. **Read the window.** Collect every event at or before the cursor — the
   graph's real history plus milestones generated earlier in this run.
2. **Infer pressures.** Run `InferenceService.analyzeEventClusters` over the
   window to get `InferredPressure` records.
3. **Pick a domain.** Either the explicitly requested domain, or the one mapped
   from the strongest inferred pressure (`military` and `scientific` map onto
   the `political` and `economic` pressure signals the inference service
   actually produces).
4. **Synthesise a milestone.** Build an event whose actor/target pair is drawn
   from the busiest participants in the window, so the narrative continues the
   story already on the graph rather than inventing unrelated cast members.
5. **Validate and persist.** The candidate passes
   `ValidationService.validateCreateEvent` and
   `TemporalService.preventTemporalParadox` before `EventRepository.create`
   writes it and `CausalService.createCausalLink` links it to its precursor.

A run therefore cannot inject a record the write API would reject, and a
generated milestone can never precede its cause.

Each persisted milestone and link is recorded as a version, as every write
is. When that fails, the write is undone (as the write routes undo one they
cannot version) and the run stops with a `SimulationRecordError`, rather than
carrying on and reporting success for milestones no version holds. What came
before it stays, versioned; a link that fails leaves its milestone, versioned,
without the link. How each caller sees it is under
[A step that cannot be versioned](#a-step-that-cannot-be-versioned).

### Bounds

| Input | Bound |
| :--- | :--- |
| `steps` | a whole number, 1–10; anything else (`1.5`, `11`) is refused (400), not floored or clamped |
| `timeAdvanceMonths` (HTTP) / `step` (service) | a whole number of the graph's own months (or, in the service, years), at least 1; a value that is not a number is refused (400) |
| `stepDurationMs` | a fixed span in milliseconds, positive; not with the above |
| `aggressiveness` | 0.0–1.0; biases causal weight and importance; a value that is not a number (`null` included) is refused (400) |
| `dryRun`, `stream` | `true` or `false`; anything else (the string `"true"`) is refused (400), so a preview is never run for real |
| `domain` | `political` \| `military` \| `economic` \| `scientific` \| `social` \| `environmental` |

With neither `timeAdvanceMonths` nor `stepDurationMs`, a hop is **one year of
the graph's own calendar** (not twelve months: a world's year can have
thirteen). Months and years are stepped in that calendar through
`@althistory/calendar` (`addCalendarStep`): a world's primary calendar when the
graph has world calendars, whose days, months and years are not Earth's, and
the Gregorian otherwise. A hop keeps the day of the month and the time of day
(the day cut to a shorter month); a month is never a world's festival days.
Hop *n* is *n* steps from the anchor, not one step from hop *n − 1*, so a day
cut to a short month is not carried on: monthly from January 31 gives
February 28 (or 29), March 31, April 30. Every hop's moment is worked out
before anything is written, so a run whose last hop would pass the end of the
timeline is refused whole (400). Only `stepDurationMs` steps a fixed number of
milliseconds, added exactly on the axis however deep the anchor (rounded to a
whole millisecond). `steps`, `stepDurationMs`, `timeAdvanceMonths` and
`aggressiveness` that are not numbers (`"3"`, or `null`) are refused (400)
rather than ignored.

`preview` runs the identical algorithm without writing, so a plan and a real run
produce the same milestones.

---

## 2. HTTP API

`POST /api/inference/simulate` — scoped to the graph named by the `X-Graph-Id`
header (the same `resolveGraphContext` middleware every graph route uses).

```jsonc
// Request
{
  "steps": 3,
  "timeAdvanceMonths": 6,          // optional: months of the graph's calendar; or "stepDurationMs": 31536000000;
                                    // neither: one year of the graph's calendar
  "anchorEventId": "event_...",     // optional; defaults to the latest event
  "domain": "military",             // optional; defaults to dominant pressure
  "aggressiveness": 0.5,
  "seedContext": "A blockade of the eastern trade routes",
  "dryRun": false,                  // routes through preview()
  "stream": false                   // or send Accept: text/event-stream
}
```

The default response is the usual envelope:

```jsonc
{ "success": true, "data": { "graphId", "domain", "steps", "stepDurationMs", "step", "events", "relationships", "pressures", ... }, "requestId": "..." }
```

### Streaming

With `"stream": true` or an `Accept: text/event-stream` header, the route emits
server-sent events and flushes each milestone **before** the next hop begins:

| Event | Payload |
| :--- | :--- |
| `event_created` | the milestone event, its driving pressure, and the causal link |
| `causal_link_created` | the persisted link alone |
| `simulation_complete` | the full serialised result |
| `simulation_error` | `{ code, message, details?, requestId }` if a hop fails mid-run: an application error's own code, message and details, as the error envelope gives them (`VALIDATION_ERROR`; `SIMULATION_NOT_RECORDED`, below), or `INTERNAL_ERROR` and "The simulation failed" for anything else, whose detail is in the server log under `requestId` |

Because headers are committed once the first frame is written, a mid-run failure
is reported as a `simulation_error` frame rather than an HTTP status code, and
the stream is always closed.

### A step that cannot be versioned

When a milestone or its link is written but its version cannot be recorded,
the write is undone and the run stops. A caller sees:

- **HTTP, without streaming** (the frontend; the remote CLI; MCP through the
  daemon): `500` with the usual error envelope. `error.message` names the step
  and whether its milestone or its link failed ("Simulation step 2: its
  milestone could not be recorded as a version; it was undone, and the run
  stopped there"); the version store's own reason goes to the server log, not
  the response. `error.details` is
  `{ code: "SIMULATION_NOT_RECORDED", step, kept, undone, notVersioned }`, the
  last three each `{ events: [ids], relationships: [ids] }`. The code, which
  is `error.code` as well, is how a client tells this 500 from any other.
  `kept` is what the run wrote and versioned before it stopped; `undone` is the
  write that was taken back; `notVersioned` is a write whose undo failed too
  (it is in the live graph only, and the live feed is told so).
- **HTTP, streaming:** an `event_created` frame for every milestone in `kept`
  (one whose link failed has no `causal_link_created` after it), then a
  `simulation_error` frame with that `message`, `code` and `details`.
- **CLI:** exit 1 with that message (in remote mode prefixed
  `Remote request failed (500):`) and, under `--json`, the code
  `SIMULATION_NOT_RECORDED` and the same `details`, in either mode.

---

## 3. CLI

```bash
althistory generate simulate \
  --graph-id <id> \
  --steps 3 \
  --months 6 \
  --domain military \
  --anchor <eventId> \
  --aggressiveness 0.6 \
  --seed "A blockade of the eastern trade routes" \
  --dry-run
```

`--months` is a whole number of months of the graph's own calendar, at least
1, and `--steps` a whole number of steps from 1 to 10; anything else (`abc`,
`1.5`, `0`, `11`) is refused with exit 2 in either mode.
Without it a hop is one year of the graph's calendar. The command takes no
`--provider` or `--model`: the simulation is a mechanical model of the graph's
pressures and never calls a language model.

`--direct` runs the engine in-process; otherwise the command calls the
`/api/inference/simulate` route over HTTP. Both paths map the engine result
through `cli/engine/simulationMapper.ts`, so a run is described identically
either way.

---

## 4. MCP

The `althistory_simulate_timeline` tool wraps the same engine. See
[`docs/mcp-agent-guide.md`](./mcp-agent-guide.md#9-althistory_simulate_timeline).

---

## 5. Web UI

`frontend/src/components/branch/SimulationLauncherPanel.tsx` provides the
controls (steps, months per hop, domain, aggressiveness, seed context, preview)
and lists the generated milestones. Months per hop is empty by default, and
then sends nothing: a hop is one year of the graph's calendar. It is mounted as the **Simulate forward**
tab of the *Compare branches* dialog
(`BranchComparisonModal`), which the toolbar's *Compare branches* action opens.
When a run completes, the modal refetches the branch so the dual-lane canvas
picks up the new milestones.

`apiClient.inference.simulate(graphId, options)` sends `timeAdvanceMonths`
as months, which the engine steps in the graph's calendar; an explicit
`stepDurationMs` wins.
