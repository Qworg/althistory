# Integrating with the API

Using Althistory from outside: authenticating, scoping to a graph, reading and
writing entities, handling jobs and webhooks, and moving a graph in and out.

Written from the implementation — `timeline/src/api/middleware.ts`,
`timeline/src/models/ApiKey.ts`, `timeline/src/services/RateLimitService.ts`,
`timeline/src/services/JobService.ts`. The authoritative route list is the
OpenAPI document the server serves at `GET /api/openapi.json`.

## Authenticating

**Which routes require a key.** `/api/export`, `/api/import`, `/api/ingest`,
`/api/keys`, `/api/batch`, `/api/validate`, `/api/suggest`, `/api/stream`,
`/api/generate`, the `/api/graphs` endpoints, **and** the five entity groups — `/api/events`,
`/api/arcs`, `/api/causal`, `/api/temporal` and `/api/inference`. The entity
groups used to be the exception: they mounted only graph resolution, so anyone
who could reach the port could read a timeline, rewrite it and run inference.
They now mount `authenticate` + `requireAuth` + `rateLimit()` and, on each
route, `authorize(...)` with the permission listed under [Permissions](#permissions).
The OpenAPI document marks those operations `auth: 'required'` when that guard
is mounted, and `timeline/src/api/entity-auth.test.ts` fails if the marker and
what the router actually answers ever disagree.

**The one exception is local execution.** `API_AUTH_REQUIRED` decides, and it
defaults to `true`. The only alternative default is local execution
(`LOCAL_EXECUTION_ENABLED=true`), where it defaults to `false` so `npm run dev`
and the bundled UI work on a developer's machine without a key. Set
`API_AUTH_REQUIRED=true` to enforce keys there too, or `false` in any
deployment that deliberately wants anonymous entity access (a test rig, a
single-user box behind a firewall). A value that is not a boolean is a startup
error rather than a guess.

**A key that is sent is always checked.** Where keys are optional, a request
with no key is served anonymously, but a request that presents one is held to
it exactly as where keys are required: an unknown, revoked or expired key is a
`401` (not a quiet fall-back to anonymous access), and a valid key gets only
its own permissions and `allowedGraphs` (`403` otherwise) and is charged to its
own rate limit. So a key narrowed for an agent or a script stays narrow on a
development server too -- which guards against mistakes, not against its
holder: where keys are optional, anyone who can reach the server can drop the
key and be served anonymously. A keyless request that a page on another origin
may have made through a browser is refused, though (`403`, code
`UNTRUSTED_ORIGIN`): a state-changing one on any route, and any one on the
entity routes. See [CORS](#authenticating) below for which origins count as
trusted.

The exception covers **only the five entity groups**. Every other authenticated
group -- `/api/graphs`, `/api/keys`, `/api/export`, `/api/import`, `/api/batch`,
`/api/ingest`, `/api/stream` -- requires a key in every mode. So a local
deployment with no key can read events but not list the graphs it might name in
`X-Graph-Id`; give the UI a key if it needs the graph list.

Always open: `GET /api`, `GET /api/health`, `GET /api/info` and
`GET /api/openapi.json`. The document reports the mode the process is actually
in — the entity operations carry `security` when a key is required and an empty
`security` when it is not — so `GET /api/openapi.json` is how you check a
deployment rather than assuming.

**From a browser on another origin**, the server answers CORS only for the
origins `CORS_ORIGIN` lists (comma-separated, or `*` for any). Unset, it sends
no CORS headers at all -- except in development, where the Vite dev server
(`http://localhost:5173`) is allowed -- so a page on another site cannot read
its answers. The bundled UI does not need CORS: it is served from the API's
own origin, or reaches it through the Vite proxy at `/api`. An allowed origin
may send `X-API-Key`, `Authorization`, `X-Graph-Id`, `Idempotency-Key` and
the other headers the routes read. Credentials (cookies) are never allowed;
keys travel in headers.

CORS hides answers; it does not stop a page sending a "simple" request (a POST
with no body, `mode: 'no-cors'`). So a request **without a key the server
accepts** is refused (`403`, code `UNTRUSTED_ORIGIN`) when a browser says it
came from elsewhere: `Sec-Fetch-Site` `cross-site` or `same-site` (another port
on the same host), or -- for a browser that does not send `Sec-Fetch-Site`, as
on a plain-http LAN or tailnet address -- a state-changing request whose
`Origin` is not the request's own host. Clients that send no `Origin` (curl,
the CLI, agents) are not affected. `LOCAL_DEV_AUTH_BYPASS` does not stand the
admin key in for such a request either. What that means in practice:

- **An origin `CORS_ORIGIN` lists is trusted**, and so is every page on it.
  `CORS_ORIGIN=*` trusts every page on every site, which turns this check off
  for keyless requests; do not set it where keys are optional. `null` (the
  origin of sandboxed frames and `file:` pages, which any page can produce) is
  never trusted, even when listed. In development, any page on the Vite dev
  server's origin (`http://localhost:5173`) is trusted.
- **The host comparison is exact**, port included (only case and the scheme's
  default port are ignored): `Origin` must name `Host` or one of the hosts in
  `X-Forwarded-Host`. The Vite dev proxy sends
  `X-Forwarded-Host`, and Caddy (the compose web image) keeps `Host`. A proxy
  that rewrites `Host` -- nginx with `proxy_set_header Host $host` drops the
  port -- must also send `X-Forwarded-Host` with the host the browser used.
- **DNS rebinding** (a hostile name that resolves to this machine, so the
  page really is same-origin with the server) is answered by `Host`, not by
  this check: in local mode the server answers only `localhost`, IP addresses
  and the names in `API_ALLOWED_HOSTS`, and refuses any other `Host` with
  `421` (code `UNKNOWN_HOST`). Cloud mode does not check `Host`; it requires
  keys.

Where a key is required, send it either way:

```http
X-API-Key: ak_live_...
```
```http
Authorization: Bearer ak_live_...
```

The scheme is read without regard to case (`bearer`, `ApiKey` and `Token` work
too). `Basic`, `Digest`, `Negotiate` and `NTLM` carry no key and count as none,
as does a scheme with nothing after it (`Bearer` alone); any other
`Authorization` value counts as a key, and is refused if it is not one.

Keys are created by an `admin` key:

```bash
curl -X POST http://localhost:3000/api/keys \
  -H "X-API-Key: $ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{"name":"ci","permissions":["read:events","read:arcs","read:relationships","read:graphs","export"]}'
```

The response contains the full key **once**. Only a hash and a prefix are
stored; there is no way to read it again.

In the app, **Settings, API Keys** does the same; see
[The API Keys screen](#the-api-keys-screen).

**The last admin key is kept.** A key cannot revoke or delete itself (`400`).
An update, revoke or delete that would leave no active key with `admin` that
lasts (one that expires within the hour does not count: it would leave none
an hour later) and may open every graph (one limited to certain graphs does not
count: it cannot manage the others) is refused with `409` and
`{"error": {"code": "LAST_ADMIN_KEY", "message": "...", "requestId": "..."}}`,
and nothing is changed: no key could manage every key any more, and only a restart
would recover. A start that finds no such key (the last one expired, say)
gives `ADMIN_API_KEY` its access to all graphs back, whether it was revoked, had expired
or was limited to certain graphs, and says so in the log; if that is not set, or
had its `admin` taken away, it generates an admin key.
Give another key `admin` first.

**An admin key limited to certain graphs** (`allowedGraphs` a list) manages only
the keys within them: those whose own `allowedGraphs` is a list that names no
other graph. It cannot lift its own limit, nor make or change a key to reach
further: an `allowedGraphs` beyond its own, `"*"`, or one left out on create
(which means `"*"`) is a `403` with code `KEY_SCOPE_EXCEEDED`, whether or not the
graphs named exist. So is reading, changing, narrowing, revoking or deleting a
key that reaches further, and `GET /api/keys` and `/stats` leave such keys out.

The fields are checked before anything is stored, on create and on
`PUT /api/keys/:id`, and a malformed one is a `400`: `permissions` is a
non-empty list of the permissions below; `allowedGraphs` is `"*"` (the
default) or a non-empty list of graph ids, matched exactly; each `rateLimit`
field (`requestsPerMinute`, `requestsPerHour`, `requestsPerDay`,
`batchSizeLimit`, `concurrentStreams`) is a positive integer; `isActive` (on
update) is `true` or `false`; `expiresAt` is described below. A field that is
not one of a key's, and an update that gives none, are a `400` too, so a
mistyped `expiresAt` cannot look like an expiry that was set. A graph id in
`allowedGraphs` has to name a graph that exists; one the key already names may
stay when the graph has since been deleted.

**Expiry.** `expiresAt` is ISO 8601, a day that exists, in the future, and says
its time zone: `2030-06-01T12:00:00Z` or `2030-06-01T14:00:00+02:00`. A date
alone (`2030-06-01`) is the start of that day in UTC. `2030-02-31`, "next
friday" and a time with no zone are a `400`. It is stored and shown in UTC.
`PUT /api/keys/:id` changes it, and `"expiresAt": null` takes it away; an
expired key that is given a later expiry works again.

**Revoking is final.** `POST /api/keys/:id/revoke`, and `PUT` with
`"isActive": false`, revoke a key and record when (`revokedAt`). A revoked key
stays in the list with its usage history and cannot be made active again:
`"isActive": true` answers `409` with code `KEY_REVOKED`. Create a new key
instead. (The one exception is the server's own `ADMIN_API_KEY` at a start where
no admin key for all graphs works.) `DELETE` removes the key and its history.

`GET /api/keys` shows each key's permissions, `allowedGraphs`, `rateLimit`,
`expiresAt`, `lastUsedAt`, the id of the key that made it (`createdBy`, absent
on keys made before it was recorded) and whether it is the server's own
(`rateLimitExempt`). `?activeOnly=true` leaves out revoked and expired keys.

Earlier versions did not check these, so a stored key may hold other values.
The server reads a stored key with the meaning it had then, never more
loosely; the checks above apply when a key is created or changed. So `isActive`
`0` or `""` is inactive; an `expiresAt` in epoch milliseconds expires when it
did, and one that is not a date never expires; a request limit of `0`, `null`,
`""` or below is kept and still refuses every request, and `".5"` or `"1e1"`
lets through what it did (1, 10). A limit that is not a number at all, which
used to limit nothing, takes the default. A string `allowedGraphs` is that one
graph, where it used to match graph ids by substring. A key that would not have
loaded then -- no name, permissions that are not a list of real ones, an empty
`allowedGraphs` list -- still does not: it is not listed, authenticates nothing
and counts for nothing, and is kept in the file value for value (the file is
rewritten as JSON, so an integer beyond 2^53 does not survive exactly). The
server logs its id and why at start; `DELETE /api/keys/:id` removes it. One with
no id is logged by its position in the file, to be removed by hand. Fields and limits this
version does not know (a newer version's) are kept in the file, until an update
sets `rateLimit`.

`GET /api/keys/me` returns what the current key is and may do: its name, prefix,
permissions, graphs, limits and expiry. Any key may ask, and only about itself.
`GET /api/keys/:id/usage` returns how much of its rate limits it has spent, and
`history`: its requests in each clock hour (UTC) of the last 24, oldest first,
kept with the rate-limit counters (the dashboard draws it as a bar per hour).

### The API Keys screen

**Settings** (at the foot of the sidebar, or in the top bar), **API Keys**. It
needs a browser key with `admin`; with any other key the entry is disabled and
says so. A browser key limited to certain graphs sees only the keys within
those graphs, and can give no more than it has.

**The list** shows each key's name, first characters, state (Active, Expired,
Revoked), permissions, graphs, limits, dates and the key it was made with. "This
browser's key" marks the one this browser sends, and "Server's own key" the one
set as `ADMIN_API_KEY`, which has no rate limits. For each key:

- **Usage**: what it has used of its minute, hour and day, and its requests in
  each of the last 24 hours. Requests with the server's own key are not counted.
- **Edit** (not on a revoked key): name, permissions, graphs, limits and expiry.
  Only the fields that changed are sent, to `PUT /api/keys/:id`, and an emptied
  expiry is taken away.
- **Revoke**: the key is refused from then on and stays in the list with its
  history. It cannot be undone.
- **Delete**: the key and its history are gone.

**Create New Key** asks for:

| Field | |
| --- | --- |
| Key name | To know it by in the list. |
| Permission set | *Read only* (the `read:*` permissions and `export`), *Read & write* (also `write:*` and `import`), *Full access, without admin* (also `ingest` and `generate`), or *Custom*. No preset holds `admin`: choose *Custom* and tick it. |
| Graphs this key can use | All, or only the ones ticked. |
| Rate limits | Requests a minute, an hour and a day. Empty takes the server's default (60, 1,000 and 10,000). Opening the app takes about 16 requests, so give a key a person will browse with 600 a minute or more, and raise the other two with it. |
| Expiration | In your own time zone; it is sent as the UTC instant. Empty for none. |

The whole key is shown **once**, on the next page. *Copy* it, or choose *Use it
in this browser…* to put it to work here at once, in place of the key this
browser used. Closing the page asks whether you have saved it.

The screen asks again before a change that would take `admin` from this
browser's own key, narrow its graphs, or make it expire sooner. The server
refuses to revoke or delete the key that asks, and to leave no lasting admin key
(see *The last admin key is kept*, above).

### Getting a key into the bundled UI

The SPA sends a key when it has one. It reads `localStorage` (`api_key` or
`auth_token`) and otherwise `VITE_API_KEY`, which Vite bakes into the bundle at
build time (`frontend/src/services/api.ts`). A deployment that requires a key
can supply it one of these ways:

- **Bake it in at build time.** Set `VITE_API_KEY` for the web build; the
  compose stack passes it as a build argument (`VITE_API_KEY=... docker compose
  build web`). The value ends up in the JavaScript every visitor downloads, so
  treat it as public: give it the narrowest permissions the UI needs
  (`read:events`, `read:arcs`, `read:relationships`, `read:graphs`, the
  matching `write:*` if the UI should edit, `export`), and rotate it by
  rebuilding. Use an `admin` key there only if the UI is genuinely trusted with
  key management.
- **Set `localStorage` yourself.** A page, an extension or the browser console
  can run `localStorage.setItem('api_key', 'ak_...')`; the client picks it up
  on the next request. `./start-local.sh` uses the other half of the same
  mechanism: it writes `VITE_API_KEY` into `frontend/.env.local`, which Vite
  bakes into the dev bundle.
- **Paste it when asked.** When the graph list is refused (`401` with no key or
  a rejected one, `403` for a key without `read:graphs`) the app shows a
  key-entry panel in place of the view (`ApiKeyRequired`); the key is stored in
  `localStorage` as above, once the server has accepted it.
- **Change it under Settings, This browser's key.** The dialog shows the name of
  the key the app sends, what it may do, on which graphs, until when, and its
  first characters (never the whole key), from `GET /api/keys/me`. Another key
  can be entered there, or the stored one forgotten.

**A stored key the server refuses is kept, and nothing takes its place.** The
app says that it was refused, and keeps what is on screen, a half-filled form
included; the key built into the bundle is used only if the person chooses it.
Until then the app does not go on sending the refused key, so it does not use
up the attempts the server allows an address, and edits saved offline wait.

**Edits saved offline that the key may not send wait too.** When the server
answers one with `403` (the key lacks the permission, or may not open the graph
it was made in), it stays on the device, in order, until the browser uses
another key or the person discards it; edits to other graphs go on being sent.
The app says so, and says before another key is taken when it could not send
what waits.

**What a key may not do is not offered.** The app disables what the key lacks a
permission for (a key with only `read:*` gets a "Read-only key" mark beside the
tools) and says which one is missing. That is a courtesy: the server checks
every request, and what the app cannot tell beforehand it reports in the
server's terms. A changed key is noticed when a request is refused, or when the
person comes back to the tab after a minute.

## Deleting and restoring a graph

`DELETE /api/graphs/:id` deletes a graph with its events, arcs, links and
versions. From then on it is not found (`404`) by any route, CLI command or MCP
tool, and `GET /api/graphs` leaves it out; its branches carry `deletedParent`.
If it was the active graph, another becomes active: the graph it was branched
from if there is one, or the graph changed last.

- `GET /api/graphs?status=deleted` lists the deleted graphs, with
  `deleted.at`.
- `POST /api/graphs/:id/restore` (`write:graphs`) brings one back with the same
  id, contents, versions and status, so its branches and the keys limited to it
  find it again. It becomes active only when no graph is.
- `POST /api/graphs/:id/delete-permanently` (`admin`) removes a deleted graph
  for good. The body is `{"name": "..."}`, the graph's name; any other is a
  `400`. A graph that is not deleted answers `409` `GRAPH_NOT_DELETED`. Its
  backups and the finished exports made from it go too; what was downloaded, and
  what exports of other graphs embedded from it, stays.

A permanent deletion is refused with `409` `GRAPH_IN_USE` while a copy, an
export, a branch, a merge, a read of the whole graph or a collection is under
way (a copy or an export job counts from its start): ask again when it is done. Deleting,
restoring and removing a graph wait their turn as a write does, so they can
answer `503` `GRAPH_BUSY`. A removal the server could not finish, because it was
stopped or a file would not go (`data.complete` is `false`), is finished when it
next starts, or when the same request is sent again; the graph is gone from the
first moment.

`POST /api/graphs/:id/branch` takes an optional `version`: the branch then
starts from the graph as it was at that version, and a merge between the two
counts from there.

A branch of thousands of events takes some seconds. If the answer gets lost on
the way (a proxy that gave up, a dropped connection), the branch may have been
made all the same. Send an `Idempotency-Key` header, a new UUID for each branch,
and the request can be repeated: the same key answers with the branch it already
made, or waits for the one still being made, and never makes a second. After a
minute of waiting it is a `503` `BRANCH_IN_PROGRESS` with a `Retry-After`: send
the same request again. A `408` says that nothing was made and nothing is being
made. With another name, description or version, or once the branch has been
renamed or deleted, it is a `409` `IDEMPOTENCY_KEY_REUSED`; its `details.branch`
is the branch the key made: `{ "id", "name", "deleted" }`. The answer to a
repeated request is the branch as it was made: if the graph has changed since,
its `branchPoint` is older than the graph's newest version. Send a new key to
have a branch with those changes.

`GET /api/graphs/:id/divergence` says where a branch departs from the graph it
was made from, over every event of both: `first` holds the earliest event the
branch tells otherwise (another description, actor, target or time), as it was
(`from`, null when the branch added it) and as the branch has it (`to`, null
when it removed it), or is null when nothing differs. `onlyInBranch` and
`onlyInParent` are the ids only one of the two has now, and `unreadable` names
those that differ but cannot be read, as `GET /api/graphs/:id/data` does. A
change of calendar that kept the dates as written is no difference. The dates
are in the branch's calendar, or with `?dates=parent` in the parent's;
`X-Graph-Calendar` names it. The key must be allowed both graphs. A graph
that is not a branch answers `400`; a deleted parent answers `404`.

What takes a graph whole (a branch, a copy, a merge, a rollback) is refused with
`500` `DATA_CORRUPTION` when a record of it cannot be read; the message names
the record, and nothing is made. An export goes through, so that the rest can be
saved: it leaves the record out and names it in `metadata.adjustments`
([export-format.md](export-format.md#what-an-export-settles)). `GET
/api/graphs/:id/data` shows what there is, and names the rest in `unreadable`.

## Permissions

| Permission | Grants |
| --- | --- |
| `read:events` | Read events: `GET /api/events*`, `GET /api/arcs/:id/events`, `GET /api/causal/chain/:eventId`, `GET /api/causal/relationships/:eventId`, the temporal views, and the inference analyses. |
| `write:events` | Create, update and delete events (`POST`/`PUT`/`DELETE /api/events`), take back a deletion (`POST /api/events/:id/restore`: the same id, with its links), and run `POST /api/inference/simulate`, which persists the events it infers. |
| `read:arcs` | Read arcs: `GET /api/arcs*`, and the temporal views. |
| `write:arcs` | Create, update and delete arcs, and take back a deletion (`POST /api/arcs/:id/restore`: the same id, with its events and child arcs). |
| `read:relationships` | Read causal links and suggestions. |
| `write:relationships` | Create, update and delete causal links, and take back a deletion (`POST /api/causal/link/:id/restore`: the same id); `POST /api/inference/simulate` also writes them. |
| `read:graphs`, `write:graphs` | Read, and create/update/delete/restore, graphs. |
| `export` | Export a graph. |
| `import` | Import a document into a graph. |
| `ingest` | Run web/text/Wikidata ingestion. |
| `generate` | Start generation jobs (`POST /api/generate/*`): a timeline, a branch or an expansion drafted by the app. A key without it may still generate if it holds every write permission the run uses (see [Generating a history](#generating-a-history)). |
| `admin` | Manage API keys, including other keys' permissions, and [remove a deleted graph for good](#deleting-and-restoring-a-graph). |

A route that reads two kinds of entity asks for both permissions: the temporal
timeline, overlap, gap, density and `validate-event` routes need
`read:events` **and** `read:arcs`, and `GET /api/temporal/constraints`, which
checks the causal links as well, needs `read:relationships` too; `GET /api/causal/chain/:eventId` needs
`read:relationships` **and** `read:events` (it answers the starting event as
well as the links), and so does `GET /api/causal/relationships/:eventId` (it
answers the event); `POST /api/causal/validate` needs `read:events` **and**
`read:relationships`; `GET /api/arcs/:id/events` needs `read:arcs` **and**
`read:events`, because it answers events. `authorize` requires all of the
permissions a route lists, so one read permission never stands in for another.

A key may also be restricted to particular graphs (`allowedGraphs`); that is
checked on the entity routes too, so a key issued for one graph answers `403`
for any other, whatever its permissions.

Four groups are predefined: `readOnly`, `readWrite`, `full` and `admin`. You
may also pass an explicit list. `generate` is in `full` and `admin`, not in
`readWrite`: a key made from `readWrite` can still generate through its writes,
but it is the `generate` permission that says a key may start jobs that spend the
app's model key. Those jobs write graphs, events, arcs and links, so give it as you
would a write permission.

## Scoping to a graph

A key may be restricted to particular graphs (`allowedGraphs`). For most
routes the **request** is scoped by the `X-Graph-Id` header:

```http
X-Graph-Id: 7f3c...
```

For those routes the header is the only thing that scopes a request. A graph
id in a body or a query string is not read as the scope; when a body carries
one it must match the header or the request is rejected. The batch routes
(`POST /api/batch/*`) take `graphId` in the body as an optional check of that
kind: leave it out, or give the same graph, or get a `400` with nothing
written; every entity they create records the scoped graph. With no header the
request uses the *active* graph; if there is no active graph the request fails
rather than silently operating on the wrong one.

The active graph is one per server, shared by every client, so changing it
(`POST /api/graphs/:id/activate`) needs `write:graphs` **and** a key that may
access every graph (`allowedGraphs: "*"`). A key limited to some graphs, an
admin key included, gets `403` (code `ACTIVATION_NEEDS_ALL_GRAPHS`) even for one of its
own: it would redirect every other client's header-less requests. Send
`X-Graph-Id` instead.

**Making a graph** needs such a key too. A new graph is not among a limited
key's graphs, and is not added to them, so the key could not open what it had
made: creating, branching or copying a graph, an import with mode `create-new`
(or its preview), approving an extraction into a new graph, and generating a
timeline or branch (except as a `dryRun`) answer `403` with code
`NEW_GRAPH_OUTSIDE_KEY_SCOPE`. Make the graph with another key, then add it to
this one's `allowedGraphs`.

Reading the active graph (`GET /api/graphs/active`) with a key limited to some graphs, when the active graph is
not one of them, answers `403` with code `ACTIVE_GRAPH_OUTSIDE_KEY_SCOPE`, and
does not name the graph. The key is not at fault: list the graphs it may access
(`GET /api/graphs`) and send `X-Graph-Id` for one. A `403` without a code here
means the key lacks `read:graphs`.

Other writes can still move the active graph as a side effect, for a key
limited to some graphs as for any other with `write:graphs`: deleting the
active graph (one of its own) makes the first other active graph the active one
(the key cannot choose which). Creating a graph when none is active makes the
new one active. Archiving the active graph does not move it: it stays the
active graph, and requests without `X-Graph-Id` go on reading and writing it.
Clients that must not depend on the active graph should always send
`X-Graph-Id`.

**Import is the exception.** `POST /api/import` does not read `X-Graph-Id`: it
takes its target from the body's `targetGraphId`, and creates a new graph when
that is omitted, or when `mode` is `create-new` (which a key restricted to some graphs may not do). Such a key
also gets `403` for a `targetGraphId` (or, on `validate-incremental`, a `graphId`) outside them, and
an import job is visible to, and cancellable by, only the key that started it.

**What an import's `mode` does.** Left out, it is `merge` when `targetGraphId` is
given and `create-new` when it is not (it used to be `create-new` either way, so
the target was ignored). A target that does not exist is a `404`. `create-new` makes a new graph from the
document. `merge` adds the document to `targetGraphId`: an id the graph already
holds is a conflict, settled by `conflictResolution` (`skip` keeps the graph's
own, `overwrite` takes the document's, `rename` imports the document's under a
new id, `manual` asks). `replace` makes `targetGraphId` the document: an id the
two share is the document's version, whatever `conflictResolution` says, so
there are no conflicts to settle (the preview lists none), and everything the
graph holds that the document does not name is deleted. The preview's
`toUpdate` counts the shared ids, `toCreate` the new ones and `toDelete` the
graph's others, exactly as the import does them.

A preview takes the import's own body, `conflictResolution` and
`manualResolutions` included, and its counts are what that import would do:
`toSkip` counts what the graph keeps. Its `errors` say why the import would be
refused (a wrong checksum, say). A record the graph already holds unchanged is
listed with `identical: true` and severity `warning`, and needs no choice.

The answers of `/api/import/validate`, `/api/import/preview` and the import
itself (and its job's `result`) list every warning in `warnings`, and beside it
`warningGroups`: the same warnings by `code`, each with its `count` and the
`first` five. Read the groups when a file has thousands of records.
A `targetGraphId` that does not exist is a `404`, from every import route.

**Text extraction reads a graph only when named.** `POST /api/ingest/text`
reads `X-Graph-Id` to find the graph the text is for (its world calendars tell
the model how the world writes a date), but has no active-graph fallback:
with no header, no graph is read. A graph that does not exist is a `404`, and
one the key may not access a `403`.

**Merge reads two graphs.** `POST /api/graphs/:id/merge` checks the key against
both the target `:id` and the body's `sourceGraphId`.

**Listings are scoped too.** A key restricted to some graphs sees only those in
`GET /api/graphs` (and the `total` counts only those) and in
`GET /api/graphs/:id/branches`. `GET /api/graphs/active`, and
`POST /api/graphs/copy` without a `sourceGraphId`, answer `403` when the
active graph is outside the key's list.

## Dates

Send historical dates and times as ISO 8601: `1843-11-20`, `1843-11-20T14:30:00Z`,
`1066-10-14T09:30+05:00`. A time with no zone (`1843-11-20T14:30`) is UTC, never
the server's local time. The event, arc and batch routes read a date the way
the CLI, the MCP tools, ingestion and the app do (`readWorldTimestamp` in
[`calendar/`](../calendar/README.md)): a date and time is that instant; a
date, a month or a year alone (`1843-11-20`, `1871-03`, `1066`) names that UTC
period, is stored at its first moment with a month's or year's
`metadata.datePrecision` recorded, and as an arc's `end_time` is the period's
last moment. The query-string filters (and the time ranges of the temporal,
inference and export routes) read ISO 8601 as instants; text that starts
with a digit and is not ISO 8601 (`312`) is refused there. Dates a body sends
to be checked rather than stored (`/api/validate/*`, `/api/suggest/*`, a
`time_range` copy's `timeRange`) are read as the event routes read them, with
the graph's calendars. An import reads a document's dates with the calendars
of the graph it goes into: `POST /api/import/validate` does too when given
`?targetGraphId=…&mode=merge` (or `replace`), and otherwise reads them as a
new graph would, with the document's own.

A date that does not exist (`2019-02-31`, `1870-13-01`) is refused, and so
are a zone offset on a date without a time (`2023-01-01+05:00`, whose "day"
would start at 19:00 the day before; `Z` there is allowed, since every date
is UTC) and the year `-000000`. ISO 8601 writes a year past 9999 with its
sign (`+012000-01-01`), and so do the responses; `12000-01-01`, without it, is
read too, in a world graph as in any other. A number alone is never a year and
a month run together: `202301` is not January 2023. Where year-first text is
read (a graph without world calendars) it is the year 202,301, as `312` is the
year 312 and as an axis labels the year 300,000 `300000`; in a world graph,
where only the world's notation and ISO 8601 are read, it is refused. In a graph
without world calendars, year-first text is read as the app's forms and the
CLI read it (`312`, `44 BCE`, `1843-11-20 9:30`, in UTC), at the precision it
states. Other text is refused with the reason, whether it starts with a digit
(`0`) or is prose (`January 1, 2023`): no date a request gives is read in the
server's zone. (An import still reads prose a graph stored before, so an old
export imports.) Responses always
write dates as `toISOString` does (`1843-11-20T14:30:00.000Z`).

**Deep time** ([the spec](specs/deep-time.md)). The timeline is not limited to
what a JavaScript `Date` holds (about ±275,760 years): it reaches ±9 × 10¹⁸ ms,
about ±285 million years. Beyond year 9999, or before year 0, ISO 8601 writes
the year with a sign and six digits or more, and so do the responses
(`+300000-01-01T00:00:00.000Z`, `-499999-06-15T00:00:00.000Z`). ISO years are
astronomical: year `0000` is 1 BCE, so `-499999` is 500,000 BCE and `-000043`
is 44 BCE; the routes read that spelling too, and year-first text (`300000 BCE`).
A minus sign before fewer than six digits (`-0043`) is refused: it could be
43 BCE or 44 BCE. Every event also
carries `timestamp_ms`, and every arc `start_time_ms` and `end_time_ms`: the
same moment as exact milliseconds on the timeline (1970 is `"0"`), a decimal
**string**, because JSON has no bigint and a number rounds past 2^53 (about
285,000 years). Order and compare by it, not by `Date.parse` of the text. A
moment past the bound is refused with `400`. The CLI and the MCP tools return
the same as `timestampMs`, `startTimeMs` and `endTimeMs`.

**In a graph with world calendars** ([the spec](specs/world-calendars.md)),
the event and arc routes, and `POST /api/batch/*`, also take a date as the
world writes it (`"Thaw 4, 312 AR"`, `"Thaw 312 AR"` for a month, `"312 AR"`
for a year, a time after a comma), in any of its calendars, or as fields:
`{ "calendar": "reckoning", "era": "AR", "year": 312, "month": "Thaw",
"day": 4 }`. A month or a year is stored at its first moment with
`metadata.datePrecision` and `metadata.dateCalendar` (the calendar it was
given in, so "Flooding 312 TC" stays the Tide-count's half-year) recorded; as
an arc's `end_time`, a day, month or year written without a time is its last
moment. An ISO date or date and time is read as anywhere else, but an ISO
month or year is refused there (a Gregorian month is no period of the world's),
and so is text that is neither ISO 8601 nor the world's notation (`400`),
never read as a Gregorian date. A new date on `PUT /api/events/:id` or a batch
`update_event` replaces the old one's precision and calendar, and keeps the
rest of the metadata; a new event (`POST /api/events`, a batch `create_event`)
records its date's precision the same way. Only an ISO day keeps a
`metadata.datePrecision` the request states (the app sends ISO with the
precision its form read); a month, a year or a date in the world's notation
states its own. Responses give each date's place on the
timeline as ISO 8601; the query-string filters (`startTime`, `endTime`) and
the temporal and inference routes take those, a date alone, and in a graph with
world calendars a date in the world's notation.

**Changing a graph's calendar** (`PUT /api/graphs/:id` with `calendar`, or
`null` to remove it). A stored date is a moment, so another calendar writes
the same moments as other dates. With `"dryRun": true` nothing is changed and
the answer's `calendarChange` says how many of the graph's dates would read
differently (`changed`, of `dates`), up to five `examples` (`before`,
`after`), and whether the dates could be kept as written instead
(`writtenDates`: `possible`, and the `problems` if not). Then choose:

- `"confirmDateChanges": true` keeps the moments: events stay where they are
  on the timeline and their dates read as the examples say;
- `"keepDates": "written"` keeps the dates: events and arcs move to where the
  new calendar puts them, a month or a year to its first moment. It is refused
  when the new calendar lacks a date (a month of another name, an hour past
  the day), or when a cause would come after its effect, an arc would end
  before it starts, or an event or an arc would leave its arc.

Without either, a change under which any date would read differently is a `409`
(`CALENDAR_CHANGES_DATES`) with the same report in `error.details`; dates that
cannot be kept are a `409` too (`CALENDAR_DATES_NOT_KEPT`). The change is one
version of the graph (`calendarChange` in its version says the calendars
before and after), and rolling back to a version from before it restores the
calendar with the dates. A graph without dates takes any calendar at once.

The change holds the graph from the first date it reads to the last it writes,
so edits sent meanwhile wait their turn (see `GRAPH_BUSY` below). An edit that
waited is made in the graph's new calendars: a date in the world's notation is
read with them, but one given as an instant (ISO 8601) was read off the old
ones, so it is refused with `409` `CALENDAR_CHANGED`. Read the graph again and
send the date it has now. A client that keeps dates longer than a request (a
form left open, a queue) can have the same check made: send `X-Graph-Calendar`
with the write, the `calendarStamp` of the calendars it read the dates with
([`calendar/`](../calendar/README.md); `gregorian` for a graph without any).
The header is optional, and says nothing about a write that gives no instant.
A change of names or of the notation alone moves no date, so what was read
before it is still taken.

A `GET` scoped to a graph answers with the same header: `X-Graph-Calendar` is
the stamp of the calendars the instants in it are of. A client that writes them
out in a calendar compares it with the stamp of the one it has, and where they
differ reads the graph (`GET /api/graphs/:id`) again first. A read sent during a
change waits until the dates have moved; one that was under way says `changing`,
and is to be sent again.

What is asked for now and done later is held to the same: an export job whose
range has an instant, an import into a graph, or a generated branch fails with
"calendar has changed" and changes nothing when the graph's calendars changed
before its turn. Ask for it again.

Restoring a deleted event or arc puts it back at the dates it had, in the
calendar the graph has now; where that calendar lacks the date it is refused
(`CALENDAR_DATES_NOT_KEPT`). An extraction approved after the change has its
dates read again in the new calendar ([ingestion](ingestion.md)).

An older version keeps the calendars it had: `GET /api/graphs/:id/data?version=`
answers its `calendar` beside its contents, and an export of a version names its
dates with that version's. A branch made from a `version` has that version's
calendar as it has its dates. A deleted graph keeps its calendar, and is
restored with it.

**A time range is spelled one way.** In a body it is an object with
`startTime` and `endTime` (`start` and `end` are read as the same thing), as
`timeRange` on `POST /api/inference/analyze-clusters` and `/detect-patterns`;
in a query string it is two parameters, `startTime` and `endTime`, as on
`GET /api/events` and `GET /api/inference/actor-relationships`. The JSON
`timeRange` that `actor-relationships` took inside its query string is still
read, but is deprecated. The OpenAPI document names the body form `TimeRange`.
Either query bound may be given alone (from a moment on, or up to one), and a
start that is not before the end is a `400`.

> **A day, a month or a year alone is the whole of it, at either end of a
> range.** As a start, `1900` is `1900-01-01T00:00:00Z`; as an end it is the last
> moment of 1900, so `startTime=1900&endTime=1900` is that year and
> `endTime=1900-06-15` includes the 15th. A bound with a time is that moment. An
> arc's `end_time` is read the same way, and so are an export's
> `filters.timeRange` and a copy's `timeRange`. (An end used to be its first
> moment, which left the day it named out.) In a graph with world calendars a
> bound may be written in the world's notation (`Thaw 312 AR`), and an ISO month
> or year, which is no period of that world, is a `400`.

## What a write is checked for

Every door that writes (`POST`/`PUT /api/events`, `/api/arcs`,
`/api/causal/link`, every `POST /api/batch/*` route and the [write stream](#writing-over-a-websocket))
applies the same rules, which are the importer's too, and
`POST /api/causal/validate`, `POST /api/validate/graph` and
`POST /api/validate/incremental` check by them, and what a graph holds its
export can restore. (`POST /api/validate/graph` checks a graph as an import
would: what an import takes but no write does -- an id with a slash, text over
its limit, an event in an arc that is not there -- is among its `warnings`.)

- **An event lies within the arc it is placed in.** `metadata.arcId` names an arc
  of the graph (a `400` otherwise), and the event's date is within its span
  (`TEMPORAL_CONSTRAINT`, `400`, naming the event, the arc and its dates). A
  change to an arc's dates that would leave events of it outside is refused the
  same way, naming up to five of them. A batch is judged by the state it ends in,
  so one transaction can move an arc and its events together. A graph from
  before this rule can hold events outside their arc: they can still be edited,
  as long as the edit does not take them further out, `GET
  /api/temporal/constraints` lists them, as it lists whatever else an import
  would refuse, and an export
  [writes them without the arc and keeps the originals](export-format.md#what-an-export-settles).
- **An `id` a client gives is usable text**: not empty, no space at its ends, at
  most 200 characters, no slash, backslash or control character. `metadata`, if
  given, is an object.
- **An event's or an arc's confidence is `metadata.confidence`**, a number from 0
  to 1 (or `null` for none). Anything else is a `400`, and so is a `confidence`
  beside the other fields, where only a link has one. A value from before this
  rule loads, exports and stays through an edit that does not change it, and an
  import keeps it with a warning.

- **Text has a length limit**, in characters: an event's `description` 50,000,
  its `actor` and `target` 1,000 each; an arc's `name` 1,000 and `description`
  50,000; a link's `evidence` 10,000. A longer value is a `400` that names the
  field and both lengths; a batch with one is refused whole, before anything is
  written. The limits are for new text, where a person, a program or a model
  sends it:
  - a link's `evidence`, at every door that makes or changes a link from new
    text (the limit is in the causal service): the routes, batch, the stream,
    the CLI and MCP tools, an ingestion (its `reasoning` is the evidence; a link
    over the limit is not made). A generation or a simulation cuts the evidence
    it writes itself to the limit, ending it with "…", and refuses a
    counterfactual prompt over 2,000 characters before it starts;
  - an event's and an arc's text, at the routes, batch, the stream, the CLI and
    MCP tools (the direct engine), ingestion approval (the review step reports
    it as an error), and `althistory ingest` in direct mode (refused before
    anything is written);
  - not to text a graph already held: `POST /api/import` and
    `althistory import` (either engine) load an old export whatever its text
    holds, and the validator's repair turns a stored link round with its
    evidence as it is. Nor to the events and arcs a generation or a simulation
    writes (model output, which the server bounds by how much it asks for).

  **Import is not subject to the text limits at all.** A key with the `import`
  permission can write events, arcs and links of any length through
  `POST /api/import` (or `althistory import`); the only bound is the request
  body's size cap, which the import routes state (`PAYLOAD_TOO_LARGE`, `413`).
  Grant `import` with that in mind.
- **A date is text.** A number (`"timestamp": 1776`) is a `400`: it used to be
  read as milliseconds since 1970, so `1776` was 1.776 seconds into 1970. Send
  `"1776"` or `"1776-07-04"` (see [Dates](#dates)). The checking routes
  (`/api/validate/*`, `/api/suggest/*`) refuse a number the same way (they used
  to read it as milliseconds), so a check passes only what a write would store.
- **A link's type is one of `direct`, `indirect` or `contributory`** (`type` or
  `relationship_type`; `direct` when none is given). Any other value is a `400`;
  it used to be stored as `direct`. Its `strength`/`weight` and `confidence` are
  numbers from 0 to 1, and its `evidence` is required.
- **An arc's `level` may be left out on create**, at every door (`POST /api/arcs`,
  `POST /api/batch/arcs`, a batch `create_arc`, the stream, the CLI): an arc with
  a parent then sits one level below it, and one without is a root (level 0),
  as an update already derived it. In a batch the parent may come later in the
  same batch. A `level` that is given must be a whole number that fits.
- **A graph's `PUT`** takes `status` `active` or `archived` only (`deleted` is
  `DELETE /api/graphs/:id`'s to set, and `POST /api/graphs/:id/restore`'s to
  undo: `active` on a deleted graph is a `404` that says so), and a `name` that is a non-empty string of
  at most 255 characters; anything else is a `400`, not a `500`. Creating or
  branching a graph likewise needs a `name` that is a non-empty string and a
  `description`, if any, that is a string.
- **`POST /api/validate/incremental` needs `additions`** (an object of
  `events`, `arcs` and/or `relationships` lists); an empty body is a `400`, not
  a pass. It reports, as conflicts, what a write would refuse: missing fields,
  text over its limit, a link without evidence or of an unknown type, and a
  link whose cause follows its effect; an event outside its arc, or an arc outside
  its parent or at a level that does not fit it, or that is its own ancestor,
  among the additions or in the graph; an unusable or repeated `id`, or one the
  graph has for another kind of record;
  and a link from an event to itself, or one that closes a loop. An item that is
  not an object is a `400`.
- **Writes to one graph take turns.** Each request reads, checks and writes as
  the only write on its graph, so what it checked still holds when it writes: a
  link created while one of its events is deleted is either removed with the
  event or a `404`. Writes to different graphs do not wait for each other. (A link
  left without its event by an earlier version can be removed with `DELETE
  /api/causal/link`.)
- **An update that changes nothing records no version.** It answers `200` with the
  entity as it is; a body that is not an object, or names no field that can be
  changed, is a `400`.

## Arc hierarchy

An arc can sit inside another. The parent is named in `metadata.parentArcId` (or
as `parent_arc_id` on a create or update, which is recorded the same way), and a
child is always exactly one level below its parent: level 0 is the top, and an
arc with no parent is level 0. The arc routes and `POST /api/batch/*` keep that
true:

- **An impossible parent is a `400`.** An arc named as its own parent, one of its
  own descendants named as its parent, or a parent that is not an arc of the
  graph is refused on `POST /api/arcs`, `PUT /api/arcs/:id`, and the batch
  `create_arc` and `update_arc` steps, at any level (an arc already at level 0
  included). Naming a parent that is not the arc's current one is a move, whatever
  the arc's metadata reads; clearing it (`parent_arc_id: null`, or
  `metadata.parentArcId: null`) makes the arc top level.
- **A level that cannot fit the parent is a `400`.** Level 2 under a level-0
  parent, say, or a level above 0 with no parent. The message says why; name a new
  parent that fits, or set `level` to 0 to make the arc top level. Changing an
  arc's parent without a `level` moves it to its new parent's level + 1.
- **An arc lies within its parent's time span** (start at or after the parent's,
  end at or before it): otherwise `400`, naming the arc and the span. A root is
  constrained by no other arc, and arcs of different branches overlap freely at
  any level.
- **Changing an arc's level or parent moves its subtree with it.** Every
  descendant keeps being its parent's level + 1, three deep or more.
- **Deleting an arc lifts its child arcs.** `DELETE /api/arcs/:id`, a batch
  `delete_arc` and `althistory arc delete` move each child to the deleted arc's
  parent (or make it top level, if the deleted arc was), each with its own subtree
  one level up. If a child would not lie within its new parent's span (only
  possible for data written before the span rule), the delete is refused with a
  `400` that names the child and the span. The response's `data` lists
  `movedChildArcs`. The events assigned to the deleted arc stay, without the arc
  (`unassignedEvents`), and a pressure that named it lets go of it. The feed's
  announcement says how many child arcs moved ("Deleted arc “Age of Sail”, moved
  2 child arcs up a level"), and the graph's head, an export and the live store
  all agree.

A batch (`/api/batch/transaction`, `/api/batch/arcs`) is judged **once, against
the state it ends in**, not step by step, and whatever the order of its steps: a
batch that promotes B and then puts its old parent A under it is valid, and so is
one that creates a child before its parent (name the parent's `id`), moves an
arc under a parent created later in the batch, or widens a parent after making
its child. If the end state is not a valid hierarchy the whole batch is refused
with a `400` (`VALIDATION_ERROR`) before any step runs, atomic or not, so nothing
lands.

A create that names the id of an arc that already exists in the graph (an id is
unique within a graph, so another graph holding the same id does not matter: a
branch holds its parent's ids), or that an earlier step of the batch uses (a
delete and a create of one id included), is refused with a `400` that names the
id, before any step runs: a create never takes the place of another arc. Use an
update, or another id.

The same holds for every create, in cloud and local mode alike: an event or an
arc (`POST /api/events`, `POST /api/arcs`, a batch create) whose id an event
**or an arc** in the graph already has is refused with a `400`
(`VALIDATION_ERROR`) that names the id and what holds it. In local mode the
check and the create are one step, so an event and an arc never share an id. In
cloud mode the database enforces uniqueness only within each kind; the other
kind is checked just before the create, so two requests that create an event
and an arc with one new id at the same moment can still both land. A graph that
already holds an event and an arc with one id (written before this check) keeps
both in its version history. A rebuild of its live store (a rollback, branch,
copy or merge) writes back what the history holds: in cloud mode both, and in
local mode, whose store holds one node per id, the first it reads, logging the
id of the one it leaves out.

**A step that does not apply is a failed step**, whatever its type: an `update_*`
or `delete_*` of an id that is not there fails with the reason ("Not found: …"),
as a step that throws does.

- With `atomic` (the default), any failed step ends the transaction with a `400`
  (`TRANSACTION_FAILED`, `rollbackPerformed: true`) and **nothing changes**: what
  the steps created is removed, and what they updated, moved or deleted is put
  back as it was (a deleted event with its links). No version is recorded and the
  feed says nothing. It is not a database transaction: if something cannot be put
  back (the store refuses a write, say), `rollbackPerformed` is `false` and
  `result.rollbackFailures` lists each entity (`type`, `id`, `error`); that much
  stays in the graph and is versioned.
- Without it, the other steps carry on, and a transaction with any failed step
  answers `207` with `success: false` (before, a step that did not apply left it a
  `200`).

**A batch of creates says what it left out.** `POST /api/batch/events` and
`/relationships` list every item they did not make in `failed` (`index`,
`error`), whether it was refused, passed over by `onError: "skip"` or left out by
`validation: "lenient"`; `success` is `true` and the answer `201` only when that
list is empty, else `207`. A `validation` other than `strict`, `lenient` or
`skip`, or an `onError` other than `abort`, `skip` or `collect`, is a `400`.

**A batch answered `500` may have landed.** In local mode a batch (and a
transaction) records its version, and then saves the graph's live store once
before it answers. If that save fails (a full disk, say), the answer is a `500`
although the entities are in the graph and in its version history (the next
successful save, or the next start, puts them in the live store too). Do not
send a batch of creates again because it failed with a `500`: read the graph
first (`GET /api/events`, say) and send only what is missing, or give the
entities ids of your own, so a repeat is refused as a duplicate instead of
making them twice. There are no idempotency keys for batches.

**The arc steps of a batch land or fail together.** If any arc step fails when it
is carried out (a create the store refuses, say), every arc write the batch made
is put back, whether `atomic` is set or not, and every arc step that had
succeeded is reported as failed with "not applied: another arc step in this batch
failed" (`207`; `400` for an atomic transaction, which puts everything back, as
above). Event and link steps of a non-atomic
transaction keep their own per-step results. When the arc steps are undone, an
event that a step had put in an arc that was then not made **loses that
reference**: an `update_event` that named the
arc ends up in no arc, and its step carries a `warning` saying so. An event the
batch only edited without naming the arc is left as it was, and so is one that
named the id before the batch, unless a step of the batch writes that reference
again (a step that restates the arc id is the batch's own reference, and goes with it). `POST /api/batch/arcs` is the same for every `onError` (`collect` or
`skip`): either every arc is made or none is, and an arc that was skipped or left
out by lenient validation is named in `failed` under its own index with its own
error.

A graph rebuilt from its history (rollback, branch, merge, import) keeps every
arc, including one that lies outside its parent's span because it was stored
before that rule. What it kept against the rule, and anything the live store
refused, is reported three ways: the response of the rollback, merge or import
carries `rebuild: { warnings: [...], skipped: [...] }` (absent when the graph was
whole); the `replaced` message on the live feed carries `warnings` and `skipped`
counts (with "could not be restored" in its summary); and the app shows a notice.
Such an arc can still be renamed or described, but a change to its dates or
parent is judged by the rule.

## Responses

Most routes answer in an envelope:

```json
{
  "success": true,
  "data": { "...": "..." },
  "pagination": { "limit": 50, "offset": 0, "total": 1200, "hasMore": true },
  "requestId": "req-..."
}
```

A list route adds `pagination`; a filtered list also echoes `filters` so you
can confirm what was applied. Follow `pagination.hasMore` — do not assume the
first page is the whole result. `total` is the number of entries the filters
match, so `hasMore` turns false on the last page.

`GET /api/events` (and `GET /api/events/stats/count`) applies every filter it
is given, together, over the whole graph, and pages what they match oldest
first:

| Filter | Matches an event when |
| --- | --- |
| `actor` | its actor is this name. Repeat it for several (`?actor=a&actor=b`): any of them. |
| `target` | its target is this name; repeated, any of them. With `actor`, both must match. |
| `involving` | its actor **or** its target is this name (an actor's own events, on either side); repeated, any of them. |
| `q` | its description, actor or target holds this text, in any case (`q=treaty` finds "The Treaty of Paris"). |
| `startTime`, `endTime` | it is within them. A day, a month or a year alone is the whole of it, so the same day as both is that day (see [Dates](#dates)). Either may be given alone (`filters.timeRange` echoes the missing one as `null`). |

Names are trimmed, as stored names are. "In any case" means both sides are
lowercased: there is no Unicode case folding, so `q=strasse` does not find
"Straße". A bound that is not ISO 8601, a `startTime` after `endTime`, `q` or a
bound given twice, or more than 100 names in one list is a `400`. `filters`
echoes each list as the name when one was given and the list when several
were. No index serves `q`: it reads every event of the graph the other filters
leave, so on a very large graph a search costs a pass over its events (in cloud
mode a seek of the graph's events by time, then a test of each).

To draw a history without reading all of it, ask how it lies in time.
`GET /api/events/stats/periods?periods=200`, with the same filters, cuts the
time from the first event that matches to the last into equal periods (1 to
1,000; 100 when not given) and answers `total`, `first`, `last` and the
`periods` that hold an event, each with its `start`, its `end` (an event at it
is in the next period) and its `count`; a period with none is left out.
`GET /api/events?spread=true&limit=500` answers a sample in place of a page:
that many of the events that match, taken evenly from all of them, the first
and the last included, oldest first (all of them when no more match). It takes
no `offset`, its `total` is still all that match, and its `hasMore` is always
false. Both read every event that matches.

`GET /api/arcs` applies `level`, `startTime` and `endTime` together in the same way:
an arc matches a range it overlaps. `GET /api/temporal/overlaps` pages the same
arcs. `GET /api/temporal/gaps` answers the stretches of a range with no event
(`type=events`, the default) or no arc (`type=arcs`), in order, each with its
`start`, `end`, `durationMs` and what is on either side (`previous` and `next`:
an `id` and a `name`, or `null` at an end of the range). `minGapDuration` is in
milliseconds (an hour by default). An event dated to a month or a year is taken
to fill it.

`GET /api/events/stats/actors` lists the names the events give as actor or
target, the most involved first, each with how many events it is in
(`events`, `asActor`, `asTarget`) and the moments of its first and last
(`first`, `last`); `q` keeps the names that hold the text, `name` (repeated
for several) the names given exactly, which is how to read one actor's own
entry however far down the list it is, and `limit` (100 by default, at most
1,000) and `offset` page it. It reads every event of the graph.

For the causal graph, `GET /api/causal/neighbourhood?eventId=…&depth=2&limit=200`
answers the events within `depth` links (1 to 5) of the focus events
(`eventId`, repeated for several, at most 50), either way along each link, at
most `limit` (up to 1,000) of them, nearest first and, a link further out, by
the strongest link; `GET /api/causal/overview?limit=200` answers the events with
the most links. Both answer the links between the events they hold,
`complete` (false when `limit` cut a neighbourhood short, or when an overview
is not the whole graph), `linksOut` (by event, how many of its links lead to an
event left out: what an expansion would add), and the graph's `totals`. A
neighbourhood reads one bounded query a hop, from an index seek by id; the
overview counts every event's links on each request, which is nothing to
notice on a graph of thousands but about a second at 50,000 events and 250,000
links, so a client should keep the answer rather than ask again.

**Exports are the exception**: `GET /api/export` returns the export document
itself, with no envelope. That is deliberate, so a file written from the
response is a valid export. See [`docs/export-format.md`](./export-format.md).

## Errors

```json
{
  "error": {
    "code": "CAUSAL_PARADOX",
    "message": "Causal paradox: cause event (evt-2) occurs after effect event (evt-1)",
    "details": { "...": "..." },
    "timestamp": "2026-01-01T00:00:00.000Z",
    "path": "/api/causal/link",
    "requestId": "req-..."
  }
}
```

Every route answers an error in this shape, the import and key routes
included (they used to answer `{ "error": "Conflict", "message": ... }` and a
bare `{ "error": { "message" } }`), and so do the batch routes (their
`details` say which item failed and what was rolled back), feedback, the
generation limit, `/health` when its check itself fails (beside
`status: "unhealthy"`), and a refused WebSocket upgrade. A route whose answer
has more beside it keeps that next to `error`: `success: false`, or a merge's
`conflicts` and `anomalies`. `path` is the whole path asked for
(`/api/keys/abc`), without the query string. `code` is the machine-readable
kind of error: branch on it rather than on the wording of `message`, and quote
`requestId` when reporting one. The codes you will meet most:

| `code` | Status | Meaning |
| --- | --- | --- |
| `VALIDATION_ERROR` | `400` | The request failed validation; `message` says which field. |
| `INVALID_JSON` | `400` | The body is not valid JSON ("is not valid JSON"), or is JSON but not an object or array, `null` included ("must be a JSON object or array"). |
| `API_KEY_REQUIRED` | `401` | No key was sent. |
| `KEY_INVALID` | `401` | A key was sent and refused: revoked, expired or unknown ("Invalid or expired API key"). |
| `PERMISSION_DENIED` | `403` | The key lacks the permission the route needs. |
| `GRAPH_ACCESS_DENIED` | `403` | The key may not touch that graph. |
| `NEW_GRAPH_OUTSIDE_KEY_SCOPE` | `403` | The key is limited to certain graphs, so it could not open the graph this would make. |
| `KEY_SCOPE_EXCEEDED` | `403` | An admin key limited to certain graphs asked for, or about, a key that reaches further. |
| `UNKNOWN_HOST` | `421` | A local server was asked for under a host name it does not answer (see `API_ALLOWED_HOSTS`). |
| `NOT_FOUND` | `404` | The entity, graph or job does not exist (`KEY_NOT_FOUND`, `IMPORT_JOB_NOT_FOUND` for those). |
| `CAUSAL_PARADOX`, `TEMPORAL_CONSTRAINT` | `400` | A link whose cause follows its effect; a date outside what its arc allows. |
| `IMPORT_IN_PROGRESS`, `IDEMPOTENCY_CONFLICT` | `409` | An import is already running for that graph; that idempotency key is in use. |
| `IMPORT_NOT_CANCELLABLE` | `409` | An import job to cancel is already saving its result, or has ended. |
| `PAYLOAD_TOO_LARGE` | `413` | The body is over the limit (10 MB; the import routes say theirs). |
| `RATE_LIMITED`, `TOO_MANY_KEY_ATTEMPTS` | `429` | See [Rate limits](#rate-limits); `retryAfter` is in the body too. |
| `GENERATION_LIMITED` | `429` | The key (or the server) already runs as many generations as it may; `retryAfter` says when to try again. |
| `MERGE_CONFLICTS` | `409` | A merge was refused; `conflicts` and `anomalies` beside `error` say why. |
| `MERGE_STALE` | `409` | A merge named the versions it previewed (`expectedTargetVersion`, `expectedSourceVersion`) and one of the graphs has moved on. Nothing was merged; the body is the preview as it is now. |
| `MERGE_CALENDARS_DIFFER` | `409` | One of the graphs moved its dates with a new calendar since the two were the same, and the other has another calendar. Nothing was merged; `details` names the graph to give the calendar to ([more](branch-merge-resolver.md#graphs-with-different-world-calendars)). |
| `IMPORT_REFUSED` | `400` | A synchronous `POST /api/import` was refused: `details.errors` lists each problem (`path`, `code`, `message`), and the rest of the result (`imported`, `warnings`) is beside `error`. |
| `GRAPH_IN_USE` | `409` | A graph to remove for good is being copied, exported, branched, merged or read whole, or its unused files are being removed. Nothing was removed. |
| `COPY_NOT_RUNNING` | `409` | A copy to cancel has already ended, or is ending. |
| `UNSUPPORTED_ENCODING` | `415` | The body's character set or content encoding is not one the server reads; send UTF-8. |
| `REQUEST_TIMEOUT` | `408` | See below. |
| `CALENDAR_CHANGED` | `409` | A date in the request, or in the review to approve, was read with other world calendars than the graph has now. Nothing was saved; read the graph again ([above](#dates)). |
| `BRANCH_IN_PROGRESS` | `503` | An earlier request with the same `Idempotency-Key` is still making the branch. Send it again after `Retry-After` to get that branch. |
| `COLLECTION_IN_PROGRESS` | `503` | The collection asked for with `POST /api/graphs/:id/gc` takes longer than a minute, and goes on; the graph can be used meanwhile. Send the request again after `Retry-After` to wait for its result. |
| `GRAPH_BUSY` | `503` | Another change held the graph for too long. Nothing was saved; see below. |
| `NOT_IMPLEMENTED` | `501` | See the table. |
| `DATA_CORRUPTION` | `500` | A file of the graph's history is missing or damaged, and what was asked needs it; `message` names the record or the version. Nothing was changed. When `message` says that a file could not be read just now, send the request again; when it names a file and the system's code (`EACCES`, `EIO`), that has to be seen to first, though the record can be deleted without it. A damaged record of the graph as it is now is written anew by an edit of it (`PUT`, even one that changes nothing); if something only the history held of it may be lost, the answer's `warnings` (a list of sentences, absent when there is nothing to say) says what. Its deletion takes it out, also when the event, arc or link itself answers `404` because the graph was rebuilt without it (name such a link by its `id`). Then ask again. |
| `SIMULATION_NOT_RECORDED` | `500` | A simulation step was written but could not be versioned, so it was undone and the run stopped; `details` says what was kept, undone and left unversioned (see [the simulation engine](autonomous-simulation-engine.md#a-step-that-cannot-be-versioned)). |
| `GRAPH_REPAIR_FAILED` | `503` | The graph's live store could not be repaired at startup, so writes to it are refused until the server is restarted; reads still work. |
| `INTERNAL_ERROR` | `500` | The server failed. |

An error a route raises is named after its class (`NotFoundError` is
`NOT_FOUND`, `GraphBeingCopiedError` `GRAPH_BEING_COPIED`), unless the class
names a code of its own, which wins over its name (`SimulationRecordError` is
`SIMULATION_NOT_RECORDED`, and that code is in `details.code` as well). So the
list can grow; treat a code you do not know by its status. The CLI gives the
same codes under `--json`, in direct mode and remote. A body refused before the
request was routed (`INVALID_JSON`, `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_ENCODING`)
still gets a `requestId`.

| Status | Meaning |
| --- | --- |
| `400` | The request was malformed, or failed validation. `message` says which field. |
| `401` | No key (`API_KEY_REQUIRED`), or one the server refused (`KEY_INVALID`). |
| `403` | The key is valid but lacks the permission, or may not touch that graph. |
| `404` | The entity, graph or job does not exist. |
| `409` | A conflict the request cannot resolve: a merge refused because of conflicts or anomalies in the result, because a graph changed since its preview, or because one of the two moved its dates with a new calendar (`MERGE_CALENDARS_DIFFER`), the restore of an event, an arc, a link or a graph that is not deleted, a date read with calendars the graph no longer has, or an import already running for that graph (or an idempotency key reused). |
| `408` | The request ran out of its time budget (`QUERY_TIMEOUT_MS`, 2 s by default; ingestion, what reads a whole graph (`GET /graphs/:id/data`, `GET /graphs/:id/divergence`, `POST /graphs/:id/branch`, `/rollback/:version` and `/restore`, and `/merge` with its preview), and a change of calendar have longer ones: see [configuration](configuration.md)). **Nothing was saved**: the work is cancelled before the server answers, so a write is safe to retry. See below. |
| `413` | The body was too large. |
| `415` | The body's character set (`charset=latin9`) or encoding is not supported. |
| `429` | Rate limited, or too many failed key attempts from your address. Honour `Retry-After`. |
| `500` | The server failed. `requestId` identifies it in the logs. |
| `503` | The graph cannot take the request just now: `GRAPH_BUSY` (see below), `BRANCH_IN_PROGRESS`, `COLLECTION_IN_PROGRESS`, or one of the repair codes above. |
| `501` | The operation is listed but not built: `GET /api/inference/anomalies` and `POST /api/inference/predict`. The OpenAPI document marks them `x-not-implemented`. |

### A `408` means nothing was saved

When a request passes its budget the server cancels it, then answers `408`. A
write that was still waiting or running is rolled back (a Neo4j transaction is
rolled back and never committed; the local store and the version history refuse
the write), so retrying a timed-out `POST` cannot create a second event, arc or
link. The timed-out request is not counted against your rate limit if it had not
yet reached the limiter; one that had already been counted stays counted.

One case is not cut off. Once a write has begun to commit, the server lets it
finish rather than leave the live graph and its version history disagreeing; you
then get that write's own reply (a late `201`), not a `408`. So the rule is
simple: a `408` is never a partial or a completed write. A batch or an import
that has already committed its first entity likewise runs to its end.

### A `503` `GRAPH_BUSY` means try again

A graph takes one write at a time, so a write behind an import, a merge or a
long batch waits its turn. The wait does not count against the request's time
budget. After `GRAPH_WRITE_WAIT_MS` (5 s by default) the write is answered `503`
`GRAPH_BUSY` with a `Retry-After`: nothing was saved, and the same request can be
sent again. On the stream the message's `ack` has `success: false` and the code
`GRAPH_BUSY`. A write whose client closed the connection while it waited is
dropped. Jobs wait as long as it takes, reads never wait, and a request that has
saved part of its work already (a simulation past its first step) waits and
finishes rather than stop half-way.

A long import into an existing graph therefore makes every other edit to that
graph wait, or answer `503`, until it is done. An import into a new graph holds
up nothing.

Log the `requestId` on any non-2xx: it is the only thing that ties your failed
request to a server log line.

## Rate limits

Every key carries its own limits:

| Limit | Default |
| --- | --- |
| Requests per minute | 60 |
| Requests per hour | 1 000 |
| Requests per day | 10 000 |
| Batch size | 1 000 entities |
| Concurrent streams | 5 |

The batch size is the most items one `POST /api/batch/events`, `/arcs` or
`/relationships` may carry, and the most operations one
`POST /api/batch/transaction` may hold; a larger request is a `400` and writes
nothing. A key's own `batchSizeLimit` may be lower than the server's 1 000,
never higher.

Responses carry the state:

```http
X-RateLimit-Limit: 60          # requests in the window, a number
X-RateLimit-Window: minute     # minute, hour or day
X-RateLimit-Remaining: 57
X-RateLimit-Reset: 1767225600  # when the window resets, in seconds since 1970
Retry-After: 12                # only on 429
```

The headers describe the minute window until a longer window is the one that
refuses, and then that one (`X-RateLimit-Window: hour`). (`X-RateLimit-Limit`
used to read `60/minute`, which no client could parse as the number it is.)

A window that has already reset reads as unused; the reset timestamps are
per-window, so the minute and the hour can be in different states.

Limits are per key, not per endpoint, and reads and writes count the same.

A key may also ask for 10 merges a minute (`POST /api/graphs/:id/merge`);
the next is a `429` with `Retry-After`. A preview (`dryRun: true`) is not
counted.

**Failed key attempts are limited per address.** A client address that sends
20 keys the server rejects within a minute gets `429` with `Retry-After` for
any further key it has not used successfully recently, until the minute is
up; a request with no key is not an attempt. An attempt counts when the server
has rejected the key, so a burst of good keys (the first requests after a
restart, say) is never turned away; a few checks per address run at once and
the rest wait their turn. IPv6 addresses are counted by their `/64`. Every
client behind one address shares its count: a NAT, and any proxy the server
does not trust -- set `TRUST_PROXY` behind a reverse proxy, or every client
shares the proxy's address. (The Vite dev proxy is one: through it, every
browser on the dev server is the one loopback address.) A key the server
verified in the last few minutes is recognised without the slow hash check, and
is not held back by its address's count (revoking, deleting or changing it
still takes effect at once); a key's `lastUsedAt` is saved at most once a
minute.

**The app's own key is exempt.** The key configured as `ADMIN_API_KEY` (the one
`start-local.sh` puts in the browser bundle) is not rate limited on any route,
and may hold any number of live streams, so a person with several tabs open is
never refused live sync. The exemption belongs to that one key, found by
comparing the stored keys with the environment at start-up, not to the `admin`
permission: an admin key minted through `/api/keys`, and every scoped key given
to an agent, keeps the limits above. Unsetting or changing `ADMIN_API_KEY`
withdraws it. Costs that are not request rates still apply to it, such as the
generation-job caps below. For an exempt key `GET /api/keys/:id/usage` answers
`"rateLimitExempt": true`, empty `currentUsage` windows and an all-zero
`history` (its requests are not counted); `rateLimit` still shows the stored numbers, which are not applied.
The same holds for the import routes' own limiter (10 a minute per key, per IP
when there is no key; polling
`GET /api/import/jobs/:id` has a separate 600 a minute), which skips the app key,
and which sends `Retry-After` like every other `429`. The stream token and
`auth_result` report `concurrentStreams: null` for the app key.

**A minted key built into the bundled UI is not exempt.** The read-only key that
[production-deployment.md](production-deployment.md) tells operators to bake
into the browser bundle keeps the limits above, so size its `rateLimit` for the
tabs and reloads you expect.

Anything else that gets a `429` should show it to the person and honour
`Retry-After`; the bundled UI does.

## Async jobs

Long operations answer `202` with a job instead of doing the work inline. An
export is the common case: above the server's entity threshold (10 000 by
default) it is a job.

```http
GET /api/export/jobs/:id            # status, progress
GET /api/export/jobs/:id/download   # the finished file
DELETE /api/export/jobs/:id         # cancel
```

Poll the status, then download. `status` is one of `pending`, `processing`,
`completed`, `failed`, `cancelled`. A completed export job's
`result.downloadUrl` is the download route for it
(`/api/export/jobs/:id/download`), in the status and in the webhook; the
server's own path to the file is not shown (it was, as `outputPath`). It is a
path, relative to the server: the server does not know the address it is
reached at behind a proxy, so join it to the base URL you call the API at
(and send your key to download it). **Do not poll faster than about once a
second**: the status route counts against your rate limit like any other, and
a tight loop will be turned away before a large export finishes.

A completed export's `result.summary` says what its file is: the graph's id and
its name then (`graphName`), the `format`, the `scope` and `filters` asked for,
the `counts` of records in it and its `size` in bytes. The file's type follows
the format: `application/json`, `text/markdown` or `text/html`.

Cancel a job you no longer want; an abandoned job keeps working and keeps its
file.

An export job belongs to the key that started it: no other key can list,
read, download, cancel or delete it (`404`, as for a job that does not exist),
even one that may read the same graph, and not an `admin` key either -- the
same rule as import and generation jobs. A job that records no owner (one
started in-process rather than through the API, or before jobs recorded one)
is visible to every key that may read its graph, unless it embeds referenced
entities, in which case only an `admin` key sees it.

An import of more than 100 entities (or one sent with `"async": true`) is a job:

```http
GET /api/import/jobs/:id            # status, progress, records { done, total }, cancellable
POST /api/import/jobs/:id/cancel    # 200: it will stop; 409: too late
```

The `result` counts what the import `created`, `updated` (the two together are
`imported`), `skipped` and `deleted`, for each kind of record.

A job that reads `completed` wrote what its `result` says; one that reads
`failed` or `cancelled` wrote nothing: a merge or a replace left its target as
it was, and a graph it was making was removed. That holds for a server that
stops during an import too: its next start records the job as `completed` if
the import had been saved, and otherwise as `failed`, and removes a half-made
graph. A new graph is hidden (`copying`, as a copy's is) until it is whole.

A cancel answers `200` while the import can still be stopped, and the job then
ends `cancelled`. Once it is saving its result (`cancellable: false`) a cancel
is refused with `409` (`IMPORT_NOT_CANCELLABLE`) and the import finishes; so is
a cancel of a job that has ended. The job as it stands is in `job`.

A graph copy is always a job:

```http
POST /api/graphs/copy               # 202: { id, jobId, status: "in_progress", ... }
GET /api/graphs/copy/:id            # in_progress (with progress), completed, failed or cancelled
POST /api/graphs/copy/:id/cancel    # 202: still in_progress, with cancelling: true
```

`copyType` is `full` (the default), `time_range` (with a `timeRange`) or
`filtered` (with a `filter`). A filter takes `actors`, `targets`, `arcLevels`
and `minConfidence` (0 to 1): an event is kept when an actor or a target names
it, with the arcs it is in and those above them, and a causal link when both
its events are kept and it is at least that sure. An unknown filter, an empty
one, or a `timeRange` or `filter` sent with another `copyType` is a `400`.

The copy's `id` is the id of the graph it makes. That graph exists as soon as
the copy starts, with the status `copying`, and it fills while the copy runs.
Until the copy completes it is not listed by `GET /api/graphs` (ask for
`?status=copying` to see it), and any other request about it, by id or by
`X-Graph-Id`, as a copy's, a merge's or a branch's source, or as an import's
target, is a `409`. When the copy completes it becomes `active`, like any
graph.

A completed copy reports `copiedNodes` and `copiedRelationships`, and
`skipped` when its graph left out part of what it was copied from: entities the
source's history holds that no write accepts, each by `type`, `id` and
`reason`. A copy that is short of anything else fails rather than complete.

A copy that fails is removed, graph and all: its status is `failed`, with a
plain reason in `error_message`. A copy the server was running when it stopped
is removed when the server starts again; copy the graph again. A copy that
finished but whose end the server could not record (its disk was full, say)
is listed and usable as soon as it finished, while its status stays
`in_progress`; the next start records it as `completed`. A copy's graph is
never made the active graph while it fills, even when the active graph is
deleted meanwhile.

To stop a copy, `POST /api/graphs/copy/:id/cancel` (with `write:graphs`; a key
limited to some graphs since it started a copy may still follow and cancel it). It answers `202` at
once, and the copy reads `in_progress` with `cancelling: true` until it stops at
its next batch; its graph is then removed and its status is `cancelled`. A copy
that has ended, or has finished copying and is recording its end, can no longer
be cancelled: `409`, with its status in `data`. The export job routes do not
show or cancel a copy's job.

### Webhooks

`POST /api/export/jobs` accepts an optional `webhook` field — the URL to
notify. (The request field is `webhook`; the job records it as
`webhookUrl`.) The automatic async path of `GET /api/export` does **not** take
one: it creates its job without a webhook. When a job that has one reaches a
terminal state, the server POSTs the result there, in the background:

- up to **4 attempts**, backing off 1 s, then 2 s, then 4 s;
- **30 s** per attempt;
- a `4xx` is permanent and not retried — **except** `408` and `429`, which
  are retried along with `5xx` and network failures.

Delivery is recorded separately from the job's own status: a webhook that never
arrives does not make the job failed, and a failed job still attempts delivery.
A cancelled job sends none, also when it was cancelled while it ran.
`GET /api/export/jobs/:jobId` (and the list) shows it as
`webhookDeliveryStatus`: `pending` until it has ended, then `delivered`,
`failed` (every attempt was refused or lost) or `abandoned` (the server stopped
first), with the reason in `webhookDeliveryError`. A job without a webhook has
neither field, and neither shows the URL.

**Every webhook is signed**, so that its receiver can tell that this server sent
it. Each job's webhook has its own secret. Give one as `webhookSecret` (16 to 256
printable ASCII characters, no spaces), or leave it out and the server makes one
and returns it as `webhookSecret` in the `202`, **once**. It is never shown
again, and the server forgets it when the delivery has ended. Each attempt
carries:

```http
X-Althistory-Timestamp: 1767225600
X-Althistory-Signature: v1=5f2b...
```

The signature is the hex HMAC-SHA256, keyed with the whole secret as text
(`whsec_` included), of the timestamp, a dot and the raw body. Check it over the
bytes as they arrived, before parsing them, compare in constant time, and refuse
a timestamp more than a few minutes old, so that a recorded delivery cannot be
sent again later:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

// rawBody: the request body as text or a Buffer, not the parsed JSON.
function isFromAlthistory(headers, rawBody, secret, toleranceSeconds = 300) {
  const timestamp = headers['x-althistory-timestamp'] ?? '';
  const signature = headers['x-althistory-signature'] ?? '';
  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!/^\d+$/.test(timestamp) || age > toleranceSeconds) return false;

  const expected = 'v1=' + createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
  const given = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}
```

A retry is signed again with its own time. The same job can arrive twice (an
answer lost on the way back is retried), so treat `jobId` as the key. A job
created before webhooks were signed is delivered unsigned.

The target is checked before it is POSTed to. A loopback, link-local or
private address, or a `localhost` name, is refused when the job is created. At
delivery the host name is resolved too, and the webhook is refused (and not
retried) when any address it resolves to is private, so a name such as
`metadata.google.internal` or `127.0.0.1.nip.io` cannot reach an internal
service. A name that fails to resolve is retried like a network failure. What
this does not close is DNS rebinding — a name that answers publicly for the
check and privately when the connection is made — which, like the outbound
web fetcher, needs an egress policy at the network level.

**Webhooks are per job, not a subscription.** There is no long-lived
registration, no list of endpoints, and no event stream. To learn about a
change, poll the entity, or create a job with a webhook for the operation you
started.

## Generating a history

The app drafts timelines itself, with the same generator as `althistory
generate`, so a client (the CLI, the MCP server, your own) needs no model key and
the app stays the one writer of its graphs. A request starts a **job**: a model
call takes seconds to minutes.

```bash
# An alternate history, or an invented world ("world", never both)
curl -s -X POST http://localhost:3000/api/generate/timeline \
  -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"premise":"What if the tide never turned?","divergencePoint":"The wall holds in 1200","eventCount":8}'
# 202 -> { "id": "gen_…", "status": "running", "progress": 5, "phase": "drafting", … }

curl -s -H "X-API-Key: $KEY" http://localhost:3000/api/generate/jobs/gen_…
curl -s -X POST -H "X-API-Key: $KEY" http://localhost:3000/api/generate/jobs/gen_…/cancel
```

| Route | Starts | Graph |
| --- | --- | --- |
| `POST /api/generate/timeline` | A new graph from `premise` and `divergencePoint`, or from a `world` (with its `calendar`). Also `startDate`, `endDate`, `eventCount`, `depth`, `style`, `graphName`. | none: it makes one |
| `POST /api/generate/branch` | A branch of a graph at `divergeAtEventId`, drafted from `counterfactualPrompt`, named `branchName`. | `X-Graph-Id`: the source graph |
| `POST /api/generate/expand` | Interpolated events in a graph, an `arcId` or a `timeWindow`, recorded as an arc of their own. | `X-Graph-Id` |
| `GET /api/generate/jobs[/:id]` | The key's jobs, or one. | |
| `POST /api/generate/jobs/:id/cancel` | | |

Every start also takes `provider` (`openai` | `anthropic`), `model` and
`dryRun`. The model **key** is the app's (`ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`); a request can choose the provider and model, never supply a
key.

**A job** reports `status` (`running`, `completed`, `failed`, `cancelled`),
`progress` (0 to 100), `phase` (`planning`, `drafting`, `copying` for a
branch, `graph`, `arcs`, `events`, `links`, `done`), a `message`, the `graphId` once
the graph can be opened, what it has `written`, and, once completed, its `result`: the graph, arcs, events and
links, as the CLI prints them. The result's `source` says who wrote the events:
`"model"`, or `"template"` when the app has no model key or the model's answer
could not be used, which is a skeleton to rewrite, not a history. A
request that cannot run (a premise without a point of divergence, a branch point
that does not exist, a graph the key may not access) is refused at once with
`400`, `404` or `403` and makes no job.

**It writes as it goes**: the graph and its calendar, then the arcs, then the
events, then the causal links, each announced on the [live change
feed](#watching-a-graph-live), so a person with the graph open sees it fill in.
A job is not a transaction. **Cancelling** stops it before its next write (a
model call already in flight finishes first, and its answer is not written), and
what it had written **stays**: the job's `written` and message say how much, and
the half-written graph is an ordinary graph to finish, edit or delete. The one
exception is a branch that is still copying its source: it is not listed until it
is whole, and a cancel or a failure then removes it. A cancelled job carries
`"unwinding": true` until its run has stopped. Read on until it is gone: only then
are `written`, `graphId` and `message` final, and until then the job counts as
running toward the limits below.

**Who may.** `generate`, or every write permission the run uses: `write:graphs`,
`write:events`, `write:arcs` and `write:relationships` for a timeline or branch;
`write:events` and `write:arcs` for an expansion. A branch or expansion also needs
access to its graph (`allowedGraphs`). A timeline or branch makes a new graph, as
`POST /api/graphs` does, so a key limited to certain graphs may only try one out
(`dryRun`).

**Cost.** A job spends the app's model key: one request, and up to two more when
it fails with an error that may pass. So on top of the key's request rate
limit a start is refused with `429` and `Retry-After` when the key already has 2
jobs running, has started 30 in the last hour, or the app is running 4 jobs
(`GENERATION_MAX_RUNNING_PER_KEY`, `GENERATION_MAX_PER_KEY_PER_HOUR` and
`GENERATION_MAX_RUNNING_TOTAL` change them). The generator also clamps the number
of events a job may ask for (3 to 30 for a timeline). Whether to confirm before
starting is the client's call; `dryRun` is the cheap preview, though it still
calls the model. Reading and cancelling a job are not charged to the request rate
limit, so polling once a second is fine.

**A job belongs to the key that started it**: another key's job is a `404`. Jobs
are kept in memory for 24 hours (200 at most); a restart forgets them, and
whatever a running job had written stays, except a branch not yet whole, which is
removed.

In the web app this is **Graph › Generate…**. It starts, follows and cancels the
same jobs, and finds a run again after a reload of the page.

## Checking a history

`GET /api/validate/graph` checks the graph named in `X-Graph-Id` and changes
nothing. It needs `read:events`, `read:arcs` and `read:relationships`. In the web
app it is **Graph › Check this history…**.

```bash
curl -s -H "X-API-Key: $KEY" -H "X-Graph-Id: $GRAPH" http://localhost:3000/api/validate/graph
# { "graphId": "…", "checked": { "events": 19, "arcs": 4, "relationships": 24 },
#   "totals": { "problem": 0, "thin": 2, "idea": 0 },
#   "findings": [ { "kind": "long_gap", "level": "thin", "total": 2, "items": [ … ] } ],
#   "notJudged": [] }
```

| `level` | Kinds |
| --- | --- |
| `problem` | The rules an import holds a document to (`causal_order`, `event_within_arc`, `arc_within_parent`, `link_event_missing` and the rest), `event_arc_missing`, and `causal_loop`: one for each group of events that cause each other, with the shortest way round. |
| `thin` | `long_gap` (at least five times the usual time between one date with an event and the next, and a twentieth of the history), `no_links` or `event_unlinked`, `no_arcs` or `event_without_arc`, `arc_empty`, and `arc_uneven` (half of an arc or more without an event, and more than events placed by chance would leave). |
| `idea` | `new_arc` (events close together and in no arc) and `arc_same_span`. |

`total` counts everything found; `items` holds the first 50 of a kind, and an item
names at most 12 events or arcs, each with its description or name and its dates.
`notJudged` names the checks there was too little for (`long_gap` under 6 events,
`arc_uneven` with the number of arcs under 6 events): that they found nothing says
nothing. An event dated to a day, a month or a year fills it.
Gaps and groups are measured against the graph's own events, so the same rules
serve a history of a week and one of 250 million years. `POST /api/validate/graph`
is another thing: it judges the document in its body.

## Only through the API

These have no place in the web app, for the reason given:

| Route | Why |
| --- | --- |
| `POST /api/validate/graph`, `POST /api/validate/incremental` | They judge data in the request before it is stored. The app's own forms and import do so as they go. |
| `POST /api/suggest/arcs` | It groups events that lie within 30 days of each other and does not look at the arcs there are. The check above suggests arcs at the history's own scale. |
| `POST /api/suggest/completeness` | Its gaps are 90 and 180 days, and its score follows from them, so a history of centuries is always "incomplete". The check above says what is missing instead. |
| `POST /api/suggest/relationships`, `POST /api/suggest/pressures` | They judge events in the request. The causal graph has suggestions for the stored ones. |
| `GET /api/temporal/overlaps`, `GET /api/temporal/density` | Arcs overlap in most histories, and density is a count per period: input for a program, not a finding. |
| `GET /api/temporal/gaps`, `GET /api/temporal/constraints` | The check above says the same by name and date. |
| `POST /api/inference/analyze-clusters`, `/detect-patterns`, `/similarity`, `GET /api/inference/actor-relationships` | Scores from counting words, dates and actors, for a program to weigh. |
| `GET /api/inference/anomalies`, `POST /api/inference/predict` | Not built: they answer `501`. |
| References to another graph | They come only with an imported document that has them, and an export keeps them ([export-format.md](export-format.md)). The causal graph draws a link into another graph; nothing makes one. |

A page that is not on Wikipedia is read by no route: the server does not open
arbitrary addresses for a caller. Send its text to `POST /api/ingest/text`, or
stop the app and run `althistory --direct ingest url`.

## Writing over a WebSocket

For a high-volume writer there is one socket per session instead of a request
per entity. `POST /api/stream/token` (with `X-Graph-Id`; needs `write:events`)
answers a single-use token good for five minutes, and `ws://…/api/ws/stream?token=`
opens the session. Send `{"type":"event" | "arc" | "relationship","requestId","data":{…}}`
(the same fields as the HTTP routes, dates read by the same rule) and each is
answered with an `ack` carrying the new id, or `success: false` and a `code`. Each
message is charged to the key's request rate limit, at most 4 are in flight, and
the key and the graph are re-checked on every message: once the graph is deleted
(or is being filled by a copy), the next write is refused with `GRAPH_NOT_FOUND`,
an `error` frame with that code follows, and the socket is closed. If the
graph's record cannot be read at that moment, the write is refused with
`GRAPH_UNAVAILABLE` and the session stays open: send it again. The same
socket carries the live change feed below.

## Watching a graph live

Anything that changes a graph -- the app, the CLI, an agent through MCP, a batch,
an import, a generation job -- is announced to every client watching it, over the
same WebSocket as the [write stream](#writing-over-a-websocket). The bundled UI
watches the open graph and shows the changes within about a second, without a
reload.

```bash
# 1. A token for a read-only socket. `mode: "feed"` needs read:events only.
curl -s -X POST http://localhost:3000/api/stream/token \
  -H "X-API-Key: $KEY" -H "X-Graph-Id: $GRAPH" -H "Content-Type: application/json" \
  -d '{"mode":"feed"}'
# 2. Connect:  ws://localhost:3000/api/ws/stream?token=<token>   (single use, 5 minutes)
# 3. Watch a graph (or "*" for the graph list):
#      -> {"type":"subscribe","graphId":"<graph>"}
#      <- {"type":"subscribed","graphId":"<graph>","epoch":"…","seq":41,"replayed":0}
#      <- {"type":"change","graphId":"<graph>","seq":42,"kind":"entities",…}
```

A subscription needs `read:events` and access to the graph (`*`, the graph list,
needs `read:graphs`; it hears only graphs the key may access). A socket may watch
10 graphs at once and counts against the key's concurrent streams. The key is
**checked at every change it would hear, and every 30 seconds**: a key that is revoked or loses `read:events`
has its socket closed (`KEY_INVALID`), and one that loses a graph is sent
`{"type":"unsubscribed","reason":"access_revoked"}` and hears no more of it. Send
`{"type":"ping"}` at least every few minutes (answered with `pong`): a session
idle for 5 minutes is closed, and every session ends after 30 minutes, which is
what the reconnect below is for.

**A key that lost the graph it had open** cannot mint a token for that graph
any more (403). To keep watching the graph list, ask for a token for the list
alone: `{"mode":"feed","channel":"*"}` with no `X-Graph-Id`, which needs
`read:graphs` as well as `read:events`. The socket is bound to no graph; any
graph it then subscribes to is checked on its own, as on every feed socket.

Watching needs `read:events` alone, but a change is told only as far as the key
could read it over HTTP: entities the key may not read (arcs without
`read:arcs`, links without `read:relationships`) are left out of an `entities`
change, its `summary` becomes a count, and a change with nothing left to show is
not sent. Replays are redacted the same way. Jobs a key started are stopped when
the key is revoked or deleted.

**A `change` message** carries `graphId`, `seq`, `at`, the `actor` and a `kind`:

| `kind` | When | Fields |
| --- | --- | --- |
| `entities` | Events, arcs, links or kept pressures were created, updated or deleted. | `operation`, `entities: [{type, id}]`, `summary` ("Added event “Census of 1851”"). A deleted event's links are listed with it. |
| `replaced` | A branch, rollback, merge or import replaced the graph as a whole, once the app serves the new head. | `reason`, `counts`, `summary`. Refetch everything. |
| `graph` | A graph was made, renamed, given or stripped of a calendar, deleted, or restored (`operation` `update`, `fields` `["status"]`). | `operation`, `fields`, `name`, `summary`. |
| `generation` | A generation job moved. | `jobId`, `status`, `phase`, `progress`, `message`, `source`, `written`. |

A pressure that is kept is announced like any other record (`type` `pressure`).
One that is only suggested is found in the events on every read, so a reader
refetches the pressures when it hears of a change to the events or arcs too.

**Who.** `actor` is `{kind, name, keyId}`: `person` (the web app), `agent` (an MCP
server), `cli`, `api`, `generation` (a job, named after the key that started it)
or `system`; `name` is the API key's name. A client says what it is with the
`X-Althistory-Client` request header (`web`, `mcp` or `cli`; anything else is
`api`), and a browser tab sends its own id in `X-Client-Id`, which comes back as
`origin`, so a tab can tell its own edits from other writers'. Both are claims
used only to label changes for people who may already read the graph. `origin`
is sent only to sockets of the key that made the change, so another key cannot
learn a tab's id and pose as it; in local mode every client shares the admin
key, so there it is advisory.

**A message is sent after the change is in the app's store**, so a client that
refetches on it sees the change.

**Catching up.** Each message has a `seq`, counted across all graphs, and the
`subscribed` reply carries the server's `epoch` (one per process) and the `seq`
the feed was at. Keep both, and the last `seq` you saw per graph. After a dropped
connection, get a new token, connect, and subscribe again with `epoch` and
`since`: the server replays what you missed, in order, straight after `subscribed`
(`replayed` says how many), or sets `resync` (`gap`: more than the last 500
changes to that graph happened, or the graph was deleted; `epoch`: the server
restarted) and you refetch the graph. The graph list is never replayed: refetch it
after a reconnect. A sequence number is used rather than a version number because
not every change makes a version (a graph's name, a generation's
progress).

**Decisions behind it**

- *Where it lives.* `GraphService`'s `onHeadReplaced` hook (typed in
  `LiveStoreSyncService`) fires only for the four operations that replace a head,
  so it cannot announce an agent adding one event. The feed is a write-level bus
  (`ChangeFeedService`) that the versioning bridge, the live-store sync (which
  `onHeadReplaced` triggers, and which now says why the head was replaced), the
  graph service and the generation jobs publish to. A batch is announced by the
  versioning bridge too: once per kind of change, with one version for the batch.
- *Conflicts.* A generation job never rewrites an existing item: a timeline or
  branch writes a new graph, an expansion adds new events and an arc. So there is
  nothing to skip or lock. When a person and an agent edit the same item, the last
  write wins, both are in the graph's history, and the person is told the item
  changed (the notice and the highlight) rather than having it replaced silently.
- *Single process.* The feed, its catch-up rings, the stream tokens and the
  generation jobs are in memory: one replica, as `CLOUD_SINGLE_REPLICA_STATE`
  already requires. Scaling out would need `ChangeFeedService.publish`,
  `subscribe` and `replay` moved onto a shared channel (Redis pub/sub for the
  fan-out, a Redis stream for the ring and the counter), the stream tokens in a
  shared store, and the generation jobs in the job repository; the socket handler
  and the routes would not change.

## Moving a graph in and out

```bash
# out
curl -s "http://localhost:3000/api/export?scope=full" \
  -H "X-Graph-Id: $GRAPH" -H "X-API-Key: $KEY" > graph.json

# in -- the document goes in the body's `data`, and the target graph is
# `targetGraphId` (the header is not read here).
jq -n --slurpfile g graph.json \
  --arg target "$OTHER_GRAPH" \
  '{data: $g[0], targetGraphId: $target, mode: "merge", conflictResolution: "skip"}' \
  | curl -X POST http://localhost:3000/api/import \
      -H "X-API-Key: $KEY" -H 'Content-Type: application/json' -d @-
```

Import does not merge: combine two graphs with the merge endpoint, which
validates the anomalies a plain import would not. See
[`docs/branch-merge-resolver.md`](./branch-merge-resolver.md).

## A worked example

```bash
KEY=ak_live_...
GRAPH=7f3c...

# What graphs can I see?
curl -s http://localhost:3000/api/graphs -H "X-API-Key: $KEY"

# Read the events. The list is oldest first.
curl -s "http://localhost:3000/api/events?limit=50&offset=0" \
  -H "X-Graph-Id: $GRAPH"

# Add one
curl -s -X POST http://localhost:3000/api/events \
  -H "X-Graph-Id: $GRAPH" \
  -H 'Content-Type: application/json' \
  -d '{"description":"The Congress adopts the Declaration","actor":"Continental Congress","target":"Kingdom of Great Britain","timestamp":"1776-07-04T00:00:00.000Z"}'

# Link two events. The cause may not follow the effect; the same moment is
# fine. The link carries `type` and `strength` (not `weight`).
curl -s -X POST http://localhost:3000/api/causal/link \
  -H "X-Graph-Id: $GRAPH" -H 'Content-Type: application/json' \
  -d '{"causeEventId":"evt-1","effectEventId":"evt-2","relationship":{"type":"direct","strength":0.9,"confidence":0.8,"evidence":"Contemporary account"}}'
```

## Causal links

A link says why. **`evidence` is required** at every door that makes or
changes one, and a missing, empty or whitespace-only value is refused with a
`400` and the message "evidence is required: …":

| Door | Where `evidence` goes |
| --- | --- |
| `POST /api/causal/link` | `relationship.evidence` |
| `PUT /api/causal/link` | `relationship.evidence`, optional here, but if given it must not be blank: evidence can be changed, not taken away |
| `POST /api/batch/relationships` | `evidence` on each item. One item without it refuses the whole batch (`400`, nothing written), whatever `validation` and `onError` say |
| `POST /api/batch/transaction` | `data.evidence` of each `create_relationship`. One without it refuses the whole transaction before any step runs |
| a `relationship` message on the write WebSocket | `data.evidence` (`data.reasoning` is accepted as an older name) |
| the CLI and MCP | `althistory causal link --evidence`, `althistory_link_events` `evidence` |

There is no default: nothing fills in "Observed historical causality" or an
empty string for you.

**Importing is the exception.** An export made before the rule can hold a link
with no evidence, and it must still import. `POST /api/import` and
`althistory import` keep that link and store `(no evidence recorded)` as its
evidence, and report it (a `MISSING_EVIDENCE` warning on `/api/import`, a line
in the CLI's `warnings`). Edit the link to replace the placeholder.

An export made in cloud mode before links had ids of their own can hold two
links between one pair of events under one `cause->effect` id. It still
imports: the first keeps the id, each later one is given `<id>~2`, `<id>~3`, ...,
and `/api/import` reports each as a `RENAMED_ID` warning. (An id shared with an
event or an arc is still refused as `DUPLICATE_ID`.)

**Every link has an id of its own**, in local and cloud mode alike, so two
links between the same two events are two links: each is versioned, announced
on the live feed and deletable under its own id. `GET /api/causal/relationships`
returns the ids, and `POST /api/causal/link` answers with the id of the link it
made (`data.relationship.id`).

`PUT` and `DELETE /api/causal/link` take an optional **`id`** in the body (next
to `causeEventId` and `effectEventId`). With it, exactly that link is changed or
removed, and a link that is not between those two events in this graph is a
`404`. Without it they act on the oldest link of the pair. `DELETE` answers with
the id it removed (`data.id`), and takes the `id` alone too, without the events.
So does the `delete_relationship` step of `POST /api/batch/transaction`: its
`data` is `cause_event_id` and `effect_event_id`, or `id`, or all three. Its
result then carries that `id`.

In cloud mode, links stored before ids existed are named once, when the server
starts (never by a read): for each pair of events the oldest such edge takes
`cause->effect`, the id older versions already used in the version history and on
the live feed, and any further edge between the same two events takes a new
`link_<uuid>`; the version history is then updated so it holds each of them
under its own id. Both id forms are accepted wherever an id is.

### Suggested links

`GET /api/causal/suggestions` lists the links the graph suggests but does not
have, the most confident first (`read:relationships`). With `eventId`, only the
links that event would be in, as cause or effect. Only pairs at most **30 days**
apart are considered, counted in the graph's own days: a world calendar with
30-hour days has a longer window. A pair the graph already links, or one
someone rejected, is left out either way round.

```bash
curl -s "http://localhost:3000/api/causal/suggestions?eventId=$EVENT&minConfidence=0.6&limit=20" \
  -H "X-Graph-Id: $GRAPH" -H "X-API-Key: $KEY"
```

`pagination.total` counts every suggestion that passed the filters. A page
reaches at most **1,000** deep: `offset + limit` past that is a `400`, because
every suggestion above the page is held while the graph is scanned. Narrow the
suggestions with `eventId` or a higher `minConfidence` instead. Suggestions of
equal confidence are ordered by their events (time, then id), so consecutive
pages join up.

Without `eventId` the server evaluates at most **500,000 pairs** in one
request. A graph with more pairs inside the window (thousands of events within
a month of one another) has an even sample of them evaluated, spread over its
whole timeline rather than its earliest events, and answers `truncated: true`.
`total` then counts only the pairs evaluated. Narrow it with `eventId` to see
every pair of one event. `POST /api/suggest/relationships` has the same budget
and the same `truncated` flag.

A suggestion is not in the link's shape. To accept one, create the link:

| `POST /api/causal/link` | From the suggestion |
| --- | --- |
| `causeEventId` | `cause_event_id` |
| `effectEventId` | `effect_event_id` |
| `relationship.type` | `suggested_relationship.relationship_type` |
| `relationship.strength` | `suggested_relationship.weight` |
| `relationship.confidence` | `suggested_relationship.confidence` |
| `relationship.evidence` | `reasoning` (or your own words; it is required) |

To decline one, `POST /api/causal/suggestions/feedback` with
`{ causeEventId, effectEventId, rejected: true }` (`write:relationships`).
The pair is not suggested again in that graph. A `rating` (`helpful`,
`not_helpful`, `needs_improvement`) with an optional `comment` and
`improvementSuggestion` (500 characters each) is kept with the pair and
hides nothing. `GET /api/causal/suggestions/feedback` lists what is kept, the
most recent first. `DELETE /api/causal/suggestions/feedback?causeEventId=…&effectEventId=…`
takes back a rejection, either way round: the pair can be suggested again, and
its rating and comments stay. Add `what=all` to forget the pair altogether. A
graph keeps feedback on at most 10,000 pairs; past that, new feedback is a
`409` until some is forgotten.

The feedback stays with the graph's files (`suggestion-feedback/` under the
data directory). A branch and a full copy of the graph take it with them,
because their events keep their ids. A partial copy, an export and an import
do not. Deleting the graph for good removes it.

## Confidence, and pressures

Three numbers from 0 to 1 are easily taken for one another.

| Number | Where | Says |
| --- | --- | --- |
| An event's confidence | `metadata.confidence` | How sure the record is. The app draws an event as firm from 0.75, probable from 0.4 and speculative below; one with none recorded is drawn as firm. A `confidence` beside `description` is not read, and the value is stored as it is sent, so check the range yourself. |
| A link's confidence | `relationship.confidence` | How sure it is that the one caused the other. Its `weight` says how much (`strength` is an older name for it). |
| A pressure's confidence | `confidence_score` | For a suggested pressure, how strongly the words of its events point one way. It is no probability that the pressure was real. For one you keep in your own words, whatever you say it is. |

**How pressures are found.** `GET /api/inference/pressures` reads the graph's
events with a rule, not a model, and stores nothing. For each kind (economic,
social, political, environmental) it has a list of English words, and looks for
whole words in the description, the actor and the target. Text in another
language gives none. It looks at the events near each other in time: within four
times the usual gap between two events of the graph, so hours in a crisis and
decades in a kingdom's history. Two events with words of one kind are the least
it needs. The score starts at 0.3, gains up to 0.4 for the share of the events
in that time that use such words, and 0.05 for each event after the first, up to
four; it never passes 0.9. Suggestions change as the events do.

**Keeping one** makes it a record of the graph: it is versioned, exported,
copied and merged like an event.

```bash
# What the events suggest (status "suggested") and what the graph keeps ("kept")
curl -s http://localhost:3000/api/inference/pressures -H "X-API-Key: $KEY" -H "X-Graph-Id: $GRAPH"

# Keep one: a suggestion sent back as it came, or your own words
curl -s -X POST http://localhost:3000/api/inference/pressures \
  -H "X-API-Key: $KEY" -H "X-Graph-Id: $GRAPH" -H 'Content-Type: application/json' \
  -d '{"description":"Bread prices drove people out","confidence_score":0.4,"pressure_type":"social","evidence_event_ids":["evt-1"]}'
```

- `?status=kept` or `suggested`, `?type=` and `?minConfidence=` narrow the list.
  Without `minConfidence`, every kept pressure is given, however low its score.
- `tentative` is true for every suggestion, and for a kept pressure that scores
  below 0.5 or has none of its events left.
- While a kept pressure shares at least half of a suggestion's events and is of
  the same kind, that suggestion is not made again.
- Keeping one that is kept already is a `409`. `DELETE
  /api/inference/pressures/:id` takes it out, and `POST …/:id/restore` puts it
  back under the same id.

## What this API does not offer

- **No long-lived webhook subscriptions** — webhooks are per job (above).
- **No change feed over plain HTTP.** Changes are pushed over the WebSocket
  ([above](#watching-a-graph-live)); there is no server-sent-events endpoint and
  no webhook per graph. A client that cannot hold a socket polls the entity.
- **No partial metadata update.** `PUT /api/events/:id` replaces `metadata`
  wholesale when you send it — send the whole object, not a patch.
- **No cross-graph query.** One request reads one graph. A reference into
  another graph is a reference, not a join.
