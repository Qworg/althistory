/**
 * What each operation of the API does.
 *
 * This table is REQUIRED: the document builder throws for a route that is not
 * in it, so a route that is added and not described fails the build rather
 * than being given a generic summary.
 *
 * The keys are `METHOD /path` in Express syntax (`:id` for a path parameter).
 *
 * The details here were read from the route source, not inferred from the path:
 * which middleware a route runs, what shape it answers, what it takes, and
 * what it answers with. An earlier version of this file inferred all of that
 * from the path prefix and got most of it wrong.
 */

import { entityOperationAuth } from '@/api/entityAuth';

/** Why a key limited to certain graphs is refused making another, and changing keys that reach further. */
const NEW_GRAPH_REFUSAL =
  '(code `NEW_GRAPH_OUTSIDE_KEY_SCOPE`) the key is limited to certain graphs, so it could not open the new one.';
const KEY_SCOPE_REFUSAL =
  '(code `KEY_SCOPE_EXCEEDED`) it is limited to certain graphs, and the key asked about, or the `allowedGraphs` sent, reaches further.';

export interface OperationSpec {
  /** One line: what the operation does. */
  summary: string;
  /**
   * Whether the operation needs an API key.
   *
   * `required` means a keyless request is refused with 401 (and a key without
   * the permission with 403). `optional` means the route does not require one.
   *
   * For the entity groups this value is NOT hand-written: `ENTITY_AUTH` below
   * is the same decision the routers mount (`api/entityAuth.ts`), so the
   * document cannot promise a key the router does not ask for, or the other way
   * round. `entity-auth.test.ts` checks the value against what the mounted
   * router actually answers.
   */
  auth: 'required' | 'optional';
  /** The schema of the request body, when the operation takes one. */
  request?: string;
  /** Whether the request body is required. */
  requestRequired?: boolean;
  /** The schema of the payload the operation returns. */
  response?: string;
  /**
   * How the payload is wrapped.
   *
   * `data` -- the routes that answer `{ success, data, message, requestId }`.
   * `bare` -- the routes that answer the payload itself.
   */
  envelope?: 'data' | 'bare';
  /** Whether the envelope can carry `warnings`: what the caller should be told of an edit that was made. */
  warnings?: boolean;
  /** Whether the payload is a list of the response schema. */
  responseIsList?: boolean;
  /** The status code of a successful response. */
  status?: number;
  /** Whether the operation is scoped to a graph by the `X-Graph-Id` header. */
  graphScoped?: boolean;
  /** Whether it answers with the calendars of its dates (`X-Graph-Calendar`) though it is not scoped by the header. */
  namesCalendar?: boolean;
  /**
   * Whether its body gives dates that may have been read with the graph's
   * calendars: it takes `X-Graph-Calendar`, and may answer 409 `CALENDAR_CHANGED`.
   */
  givesDates?: boolean;
  /** Whether it writes a graph named in the path or the body, and so may answer `503 GRAPH_BUSY` as a scoped write does. */
  waitsForGraph?: boolean;
  /**
   * Request headers of the operation's own, for one that reads a header in a
   * way `graphScoped` does not describe (an optional `X-Graph-Id` with no
   * active-graph fallback).
   */
  headers?: Array<{ name: string; required?: boolean; description: string }>;
  /** Query parameters the operation takes. */
  query?: Array<{ name: string; type?: string; required?: boolean; description?: string; enum?: readonly string[] }>;
  /** Response codes this operation can answer with, beyond the usual ones. */
  responses?: Record<string, string>;
  /** Whether the operation answers with a file rather than JSON. */
  producesFile?: boolean;
  /**
   * The route exists but its work is not built: it answers 501 (#83). The
   * document marks it `x-not-implemented` and lists no success response, so
   * a client cannot mistake it for a working operation.
   */
  notImplemented?: boolean;
}

/**
 * The `auth` marker for `/api/events`, `/api/arcs`, `/api/causal`,
 * `/api/temporal` and `/api/inference`.
 *
 * Those five groups share one switch (`API_AUTH_REQUIRED`, defaulting to
 * required outside local execution), so they share one value here rather than
 * repeating a literal that could be edited out of step with the router.
 */
const ENTITY_AUTH: OperationSpec['auth'] = entityOperationAuth();

/** The pagination parameters the list routes take. */
const PAGE = [
  { name: 'page', type: 'integer', description: 'The page to read, from 1.' },
  { name: 'pageSize', type: 'integer', description: 'How many entries a page holds.' },
];

const LIMIT_OFFSET = [
  { name: 'limit', type: 'integer', description: 'How many entries to return.' },
  { name: 'offset', type: 'integer', description: 'How many entries to skip.' },
];

/** The temporal routes' page: the server's `MAX_QUERY_RESULTS` bounds it too. */
const temporalPage = (fallback: number, most: number) => [
  {
    name: 'limit',
    type: 'integer',
    description:
      `How many to return, from 1 to ${most} (${fallback} by default), and never more than the server's ` +
      '`MAX_QUERY_RESULTS`: `pagination.limit` says what was used.',
  },
  { name: 'offset', type: 'integer', description: 'How many to skip.' },
];

/** How every route that takes a time range reads a bound (`requestBound`). */
const BOUND =
  'ISO 8601: a day, a month or a year alone is the whole of it (its first moment as the start, its last as the end). ' +
  "In a graph with world calendars it may be a date in the world's notation, and an ISO month or year is refused.";

const TIME_RANGE = [
  { name: 'startTime', type: 'string', required: true, description: `The start of the range. ${BOUND}` },
  { name: 'endTime', type: 'string', required: true, description: `The end of the range. ${BOUND}` },
];

/**
 * The filters of `GET /api/events` and its count: every one given applies,
 * together, and either bound may be given alone. A list filter is the
 * parameter repeated, once for each name (`?actor=a&actor=b`), each name
 * trimmed.
 */
const EVENT_FILTERS = [
  {
    name: 'actor',
    type: 'string',
    description: 'Only the events of this actor; repeat it for several (an event of any of them).',
  },
  {
    name: 'target',
    type: 'string',
    description: 'Only the events with this target; repeat it for several. With `actor`, both must match.',
  },
  {
    name: 'involving',
    type: 'string',
    description:
      'Only the events whose actor or target is this name (an actor’s own events, on either side); repeat it for several.',
  },
  {
    name: 'q',
    type: 'string',
    description:
      'Only the events whose description, actor or target holds this text, in any case: both are lowercased, with no ' +
      'Unicode case folding (`strasse` does not find `Straße`). No index serves it: it reads every event the other filters leave.',
  },
  {
    name: 'startTime',
    type: 'string',
    description: `Only the events from this time on. May be given without \`endTime\`. ${BOUND}`,
  },
  {
    name: 'endTime',
    type: 'string',
    description: `Only the events up to and including this time. May be given without \`startTime\`; the same day as both is that day. ${BOUND}`,
  },
];

/** The size of a part of the causal graph (`GET /api/causal/neighbourhood` and `/overview`). */
const GRAPH_PART_LIMIT = {
  name: 'limit',
  type: 'integer',
  description: 'The most events to answer, from 1 to 1000 (200 when not given).',
};

export const OPERATIONS: Record<string, OperationSpec> = {
  // --- service -------------------------------------------------------------
  'GET /api': {
    summary: 'What this service is and where its parts live.',
    response: 'ServiceInfo',
    envelope: 'bare',
    auth: 'optional',
  },
  'GET /api/health': {
    summary: 'Whether the service is up.',
    response: 'Health',
    envelope: 'bare',
    auth: 'optional',
  },
  'GET /api/info': {
    summary: 'The API description, its features and its endpoints.',
    response: 'ServiceInfo',
    envelope: 'bare',
    auth: 'optional',
  },
  'GET /api/openapi.json': {
    summary: 'This document: the OpenAPI description of the API.',
    response: 'GenericObject',
    envelope: 'bare',
    auth: 'optional',
  },

  // --- graphs --------------------------------------------------------------
  'GET /api/graphs': {
    summary: 'List the graphs.',
    response: 'Graph',
    responseIsList: true,
    auth: 'required',
    query: [
      {
        name: 'status',
        type: 'string',
        description:
          'Only the graphs with this status: `active`, `archived`, `deleted` or `copying` (a copy is still filling it). Deleted graphs and copies are listed only when asked for.',
      },
      ...LIMIT_OFFSET,
    ],
  },
  'POST /api/graphs': {
    summary: 'Create a graph.',
    request: 'GraphRequest',
    requestRequired: true,
    response: 'Graph',
    status: 201,
    auth: 'required',
    responses: { 403: `The key lacks \`write:graphs\`; or ${NEW_GRAPH_REFUSAL}` },
  },
  'GET /api/graphs/active': {
    summary: 'The graph that requests without a graph header are about.',
    response: 'Graph',
    auth: 'required',
    responses: {
      403:
        'The key lacks `read:graphs`; or (code `ACTIVE_GRAPH_OUTSIDE_KEY_SCOPE`) the active graph is not one ' +
        'the key may access -- list the graphs it may and send `X-Graph-Id`.',
    },
  },
  'GET /api/graphs/:id': {
    summary: 'Read one graph.',
    response: 'Graph',
    auth: 'required',
  },
  'PUT /api/graphs/:id': {
    summary:
      'Rename a graph, change its description or calendar, or archive it. A calendar that changes how dates read ' +
      'needs `confirmDateChanges` or `keepDates: "written"`; `dryRun` answers what it would do (the `CalendarChange` ' +
      'schema, in `calendarChange`). The change is one version, and rolling back to the one before restores the calendar.',
    request: 'GraphUpdate',
    response: 'Graph',
    auth: 'required',
    waitsForGraph: true,
    responses: {
      404: 'The graph does not exist or is deleted. A deleted graph is brought back by `POST /api/graphs/:id/restore`, not by its status.',
      409:
        'Nothing was changed: dates would read differently and that was not confirmed (code `CALENDAR_CHANGES_DATES`), ' +
        'or they cannot be kept as written (`CALENDAR_DATES_NOT_KEPT`). The details are a `CalendarChange`.',
    },
  },
  'DELETE /api/graphs/:id': {
    summary:
      'Delete a graph. It keeps its events, arcs, links and versions, is not found by any other route, and can be restored.',
    response: 'GenericObject',
    auth: 'required',
    waitsForGraph: true,
  },
  'POST /api/graphs/:id/restore': {
    summary:
      'Bring a deleted graph back as it was: the same id, contents, versions and status. `GET /api/graphs?status=deleted` lists the deleted graphs.',
    response: 'Graph',
    auth: 'required',
    waitsForGraph: true,
    responses: {
      404: 'The graph does not exist, or was permanently deleted.',
      409: 'The graph is not deleted (code `GRAPH_NOT_DELETED`).',
      503: 'Its contents could not be checked against its newest version (code `GRAPH_REPAIR_FAILED`), and it stays deleted; or it is busy with another change (code `GRAPH_BUSY`): try again after `Retry-After`.',
    },
  },
  'POST /api/graphs/:id/delete-permanently': {
    summary:
      'Remove a deleted graph for good: its contents, its versions, its backups and the finished exports made from it. ' +
      'Needs `admin`, and the name of the graph in the body. `data.complete` is `false` when the graph is gone but some ' +
      'of its files could not be removed: the same request again tries them, and so does the next start of the server.',
    request: 'PermanentDeletionRequest',
    requestRequired: true,
    response: 'GenericObject',
    auth: 'required',
    waitsForGraph: true,
    responses: {
      400: 'The name is not the name of the graph (a run of spaces counts as one).',
      404: 'The graph does not exist.',
      409: 'The graph is not deleted (code `GRAPH_NOT_DELETED`): delete it first. Or a copy, an export, a branch, a merge, a read of the whole graph or a collection is under way (code `GRAPH_IN_USE`): nothing was removed; ask again when it is done.',
    },
  },
  'POST /api/graphs/:id/activate': {
    summary:
      'Make a graph the active one: the graph every request without `X-Graph-Id`, from every client, reads. ' +
      'Needs `write:graphs` and a key that may access every graph (`allowedGraphs: "*"`).',
    response: 'GenericObject',
    auth: 'required',
    responses: {
      400: 'The graph is archived.',
      404: 'The graph does not exist or is deleted.',
      403: 'The key lacks `write:graphs`, or (code `ACTIVATION_NEEDS_ALL_GRAPHS`) is limited to some graphs.',
    },
  },
  'GET /api/graphs/:id/versions': {
    summary: 'The version history of a graph, newest first.',
    response: 'GraphVersion',
    responseIsList: true,
    auth: 'required',
    query: [
      ...LIMIT_OFFSET,
      {
        name: 'q',
        type: 'string',
        description:
          'Only the versions with this text (at most 200 characters) in their number (`v12`, `version 12`), name, description (as recorded, or as the app words it: `from a file`) or counts (`2 links added`). `pagination.total` then counts those.',
      },
    ],
  },
  'PUT /api/graphs/:id/versions/:version/label': {
    summary: 'Name a version, so it can be found again; an empty label clears the name.',
    request: 'VersionLabelRequest',
    requestRequired: true,
    response: 'GraphVersion',
    auth: 'required',
    responses: {
      400: 'The version is not a non-negative integer, or the label is not a string of at most 80 characters.',
      404: 'The graph or the version does not exist.',
    },
  },
  'POST /api/graphs/:id/rollback/:version': {
    summary:
      'Roll a graph back to an earlier version. The response carries `rebuild: { warnings, skipped }` when the rebuild ' +
      "kept arcs that lie outside their parent's span or could not write an entity (absent when the graph was whole).",
    response: 'Graph',
    auth: 'required',
    waitsForGraph: true,
    responses: {
      400: 'The version is not a non-negative integer.',
      404: 'The graph or the version does not exist.',
      500: 'A record of that version cannot be read (code `DATA_CORRUPTION`, which names it): nothing was changed.',
    },
  },
  'POST /api/graphs/:id/branch': {
    summary:
      'Branch a graph: copy it at its head, or at the `version` given (with the calendars it had then), under a new name.',
    headers: [
      {
        name: 'Idempotency-Key',
        description:
          'Optional: 8 to 200 characters, new for each branch (a UUID). Sent again with the same key, the request ' +
          'answers with the branch it already made, or waits for the one it is making (503 `BRANCH_IN_PROGRESS` past a ' +
          'minute), instead of making a second.',
      },
    ],
    request: 'BranchGraphRequest',
    requestRequired: true,
    response: 'Graph',
    status: 201,
    auth: 'required',
    responses: {
      400: 'The name is missing, the version is not a non-negative integer, or the Idempotency-Key is not one.',
      403: `The key lacks \`write:graphs\` or may not access the graph; or ${NEW_GRAPH_REFUSAL}`,
      404: 'The graph or the version does not exist.',
      409: 'The Idempotency-Key was sent with another branch, or its branch has been renamed or deleted (code `IDEMPOTENCY_KEY_REUSED`; `details.branch` says which: `{ id, name, deleted }`).',
      500: 'A record of the graph as it is branched cannot be read (code `DATA_CORRUPTION`, which names it): no branch was made.',
      503: 'An earlier request with this Idempotency-Key is still making the branch (code `BRANCH_IN_PROGRESS`): send the same request again after `Retry-After`.',
    },
  },
  'GET /api/graphs/:id/branches': {
    summary: 'The branches of a graph.',
    response: 'Graph',
    responseIsList: true,
    auth: 'required',
  },
  'POST /api/graphs/:id/merge': {
    summary:
      'Merge a source graph into this one: a three-way merge from the version the two last had in common. What only one ' +
      'side changed, added or deleted applies by itself; a record both changed, or one changed and the other deleted, is ' +
      'a conflict. `dryRun` previews it; send the versions the preview names as `expectedTargetVersion` and ' +
      '`expectedSourceVersion` so that its choices are never applied to later edits.',
    request: 'MergeRequest',
    requestRequired: true,
    // The merged graph, with the merge result (the new version, the conflicts
    // and the anomalies) beside it.
    response: 'Graph',
    auth: 'required',
    waitsForGraph: true,
    responses: {
      400: 'The request cannot be read, or a combined value is not one its field can hold (a date that is not a date, say).',
      409:
        'Nothing was merged, and the body holds the whole report (`MergeReport`). `MERGE_CONFLICTS`: conflicts that ' +
        'need a choice, or anomalies in the result. `MERGE_STALE`: a graph is no longer at the version expected. ' +
        '`MERGE_CALENDARS_DIFFER`, without the report: a change of calendar that kept the written dates has moved ' +
        'those of one graph since the two were the same, and the other has another calendar. `details` names the ' +
        'graph to give the calendar to (`giveCalendarTo`), whose (`calendarFrom`) and what to keep (`keepDates`).',
      429: 'The key asked for more than 10 merges in a minute. A preview (dryRun) is not counted.',
    },
  },
  'GET /api/graphs/:id/data': {
    summary:
      'The contents of a graph at its head, or at one of its versions, with the world calendars it had then: a later ' +
      'change of calendar may have moved its dates. Records whose files are missing or damaged are left out, and named ' +
      'beside `data`: `unreadable: [{ type, id }]` (absent when there are none).',
    response: 'GraphData',
    auth: 'required',
    query: [
      {
        name: 'version',
        type: 'integer',
        description:
          'The version to read (a non-negative integer, as `GET /api/graphs/:id/versions` lists them); the head when absent.',
      },
    ],
    responses: {
      400: 'The version is not a non-negative integer.',
      404: 'The graph or the version does not exist.',
    },
  },
  'GET /api/graphs/:id/divergence': {
    summary:
      'Where a branch departs from the graph it was made from: over every event of both, at the cost of what differs. ' +
      'The key must be allowed the parent graph too.',
    query: [
      {
        name: 'dates',
        type: 'string',
        enum: ['branch', 'parent'],
        description:
          'Whose calendar the dates of `first` are of, where the two have others: the branch (the default) or its ' +
          'parent. `X-Graph-Calendar` names it.',
      },
    ],
    namesCalendar: true,
    response: 'BranchDivergence',
    auth: 'required',
    responses: {
      400: 'The graph is not a branch.',
      404: 'The graph, or the one it was made from, does not exist or was deleted.',
      500: 'The newest version of one of the two cannot be read (code `DATA_CORRUPTION`); the message names it.',
    },
  },
  'GET /api/graphs/:id/storage': {
    summary: 'What a graph takes on disk: its records, its version history and, in local mode, its live store.',
    response: 'GraphStorage',
    auth: 'required',
    responses: { 404: 'The graph does not exist.' },
  },
  'POST /api/graphs/:id/gc': {
    summary:
      'Collect the objects no version of a graph refers to any more. `freedBytes` leaves out files with other hard ' +
      'links, which stay on the disk under those names. The graph can be read and changed meanwhile. One collection ' +
      'of a graph runs at a time: a request sent while it runs waits for that one and gets its result.',
    response: 'GenericObject',
    auth: 'required',
    responses: {
      404: 'The graph does not exist.',
      500: 'A version cannot be read, so what it needs is unknown (code `DATA_CORRUPTION`): nothing more was removed.',
      503: 'The collection takes longer than a minute and goes on (code `COLLECTION_IN_PROGRESS`): send the request again after `Retry-After` to wait for its result.',
    },
  },
  'POST /api/graphs/copy': {
    summary:
      'Start copying a graph, in full or in part. The copy runs as a job; poll GET /api/graphs/copy/:copyId with the `id` returned.',
    request: 'CopyGraphRequest',
    requestRequired: true,
    response: 'CopyProgress',
    status: 202,
    auth: 'required',
    responses: {
      403:
        'The key lacks `write:graphs`; or (code `NEW_GRAPH_OUTSIDE_KEY_SCOPE`) it is limited to certain graphs, ' +
        'so it could not open the copy.',
    },
  },
  'GET /api/graphs/copy/:copyId': {
    summary:
      'The progress of a copy: in_progress, completed, failed or cancelled (a failed or cancelled copy was removed, and no graph was kept). ' +
      "Until it completes, the copy's graph is not listed and any other request about it is a 409.",
    response: 'CopyProgress',
    auth: 'required',
  },
  'POST /api/graphs/copy/:copyId/cancel': {
    summary:
      'Stop a running copy: it stops at its next batch, its graph is removed, and its status becomes cancelled ' +
      '(`cancelling` until then).',
    response: 'CopyProgress',
    status: 202,
    auth: 'required',
    responses: {
      404: 'No copy has that id.',
      409: 'The copy has ended, or has finished copying and is recording its end: it can no longer be cancelled.',
    },
  },

  // --- events --------------------------------------------------------------
  'GET /api/events': {
    summary: 'List the events of a graph, with filters and pagination.',
    response: 'Event',
    responseIsList: true,
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [
      ...EVENT_FILTERS,
      ...LIMIT_OFFSET,
      {
        name: 'spread',
        type: 'boolean',
        description:
          '`true` for a sample instead of a page: `limit` of the events that match, taken evenly from all of them, the ' +
          'first and the last included. Takes no `offset`, and `hasMore` is always false.',
      },
    ],
    responses: {
      '400':
        'A bound that is not ISO 8601, `startTime` not before `endTime`, `q` or a bound given twice, more than 100 names in one list filter, a bad `limit`/`offset`, or `spread` with an `offset`.',
    },
  },
  'POST /api/events': {
    givesDates: true,
    summary: 'Create an event.',
    request: 'EventRequest',
    requestRequired: true,
    response: 'Event',
    status: 201,
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'GET /api/events/:id': {
    summary: 'Read one event.',
    response: 'Event',
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'PUT /api/events/:id': {
    givesDates: true,
    summary: 'Change an event. Only the fields that are given are changed.',
    request: 'EventUpdate',
    response: 'Event',
    warnings: true,
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'DELETE /api/events/:id': {
    summary:
      'Delete an event, and the relationships that refer to it. Also one that only the version history still names, ' +
      'because its stored record was damaged when the graph was last rebuilt from it.',
    response: 'GenericObject',
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'POST /api/events/:id/restore': {
    summary:
      'Take back the deletion of an event: it returns under the same id, as the version history last held it, with the ' +
      'links its deletion took and its place in the pressures that rest on it. What the graph no longer allows is left out and listed.',
    response: 'RestoredEvent',
    auth: ENTITY_AUTH,
    graphScoped: true,
    status: 201,
    responses: {
      404: 'The graph’s history has no deletion of an event with this id.',
      409:
        'The event is in the graph already; or (`CALENDAR_DATES_NOT_KEPT`) the graph has had another calendar since, ' +
        'which does not have the date the event had.',
    },
  },
  'GET /api/events/stats/count': {
    summary: 'How many events a graph has, with the filters applied.',
    response: 'GenericObject',
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: EVENT_FILTERS,
  },
  'GET /api/events/stats/periods': {
    summary:
      'How many events each stretch of the history holds, with the filters applied: the time from the first event that ' +
      'matches to the last, cut into equal periods. Reads every event that matches.',
    response: 'EventPeriods',
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [
      ...EVENT_FILTERS,
      {
        name: 'periods',
        type: 'integer',
        description: 'Into how many periods the time is cut (1 to 1000; 100 when not given).',
      },
    ],
    responses: { '400': 'A bad filter, or `periods` that is not a whole number from 1 to 1000.' },
  },
  'GET /api/events/stats/actors': {
    summary:
      'The names the events give as actor or target, the most involved first (then by name), with how many events ' +
      'each is in, on which side, and its first and last. Reads every event of the graph.',
    response: 'ActorSummary',
    responseIsList: true,
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [
      { name: 'q', type: 'string', description: 'Only the names that hold this text, in any case (lowercased).' },
      {
        name: 'name',
        type: 'string',
        description: 'Only this exact name (trimmed): one actor’s own entry. Repeat it for several, up to 100.',
      },
      { name: 'limit', type: 'integer', description: 'How many names to return (1 to 1000; 100 when not given).' },
      { name: 'offset', type: 'integer', description: 'How many names to skip.' },
    ],
  },

  // --- arcs ----------------------------------------------------------------
  'GET /api/arcs': {
    summary: 'List the arcs of a graph, with filters and pagination.',
    response: 'Arc',
    responseIsList: true,
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [
      { name: 'level', type: 'integer', description: 'Only the arcs at this level.' },
      {
        name: 'startTime',
        type: 'string',
        description: `Only the arcs still running after this time; with \`endTime\`, those that overlap the range. ${BOUND}`,
      },
      {
        name: 'endTime',
        type: 'string',
        description: `Only the arcs begun before this time. May be given without \`startTime\`. ${BOUND}`,
      },
      ...LIMIT_OFFSET,
    ],
  },
  'POST /api/arcs': {
    givesDates: true,
    summary:
      'Create an arc. A parent named in `metadata.parentArcId` or `parent_arc_id` must be an arc of the graph, ' +
      "a child sits one level below it, and it lies within the parent's time span; an arc with no parent is " +
      'level 0; otherwise `400`.',
    request: 'ArcRequest',
    requestRequired: true,
    response: 'Arc',
    status: 201,
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'GET /api/arcs/:id': {
    summary: 'Read one arc.',
    response: 'Arc',
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'PUT /api/arcs/:id': {
    givesDates: true,
    summary:
      'Change an arc. Only the fields that are given are changed. Changing its level or parent moves its ' +
      "subtree with it (every descendant stays its parent's level + 1). `400` for a parent that is the arc " +
      'itself, one of its descendants or no arc of the graph, for a level that does not fit its parent ' +
      "(name a new parent, or set level 0), and for dates outside its parent's span. A null `parent_arc_id` " +
      'or `metadata.parentArcId` makes it top level.',
    request: 'ArcUpdate',
    response: 'Arc',
    warnings: true,
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'DELETE /api/arcs/:id': {
    summary:
      "Delete an arc. Its child arcs are not deleted: each moves to the deleted arc's parent (or becomes " +
      'top level), with its subtree one level up, and `data` lists them as `movedChildArcs`. `400` if a child ' +
      "would not lie within its new parent's span. Its events stay, unassigned (`unassignedEvents`), and " +
      'pressures let go of it.',
    response: 'GenericObject',
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'POST /api/arcs/:id/restore': {
    summary:
      'Take back the deletion of an arc: it returns under the same id, as the version history last held it, with the ' +
      'events and child arcs its deletion let go of and its place in the pressures that act on it. What was moved ' +
      'elsewhere since stays there, and what the graph no longer allows is left out; both are listed.',
    response: 'RestoredArc',
    auth: ENTITY_AUTH,
    graphScoped: true,
    status: 201,
    responses: {
      404: 'The graph’s history has no deletion of an arc with this id.',
      409: 'The arc is in the graph already.',
    },
  },
  'GET /api/arcs/:id/events': {
    summary: 'The events an arc contains, with the arc itself.',
    response: 'ArcEvents',
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [...LIMIT_OFFSET],
  },
  'GET /api/arcs/:id/children': {
    summary: 'The arcs nested inside an arc, with the parent itself.',
    response: 'ArcChildren',
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'POST /api/arcs/:id/validate-hierarchy': {
    summary: 'Check that an arc nests within its parent arcs and contains its child arcs.',
    response: 'GenericObject',
    auth: ENTITY_AUTH,
    graphScoped: true,
  },

  // --- causal --------------------------------------------------------------
  'POST /api/causal/link': {
    summary: 'Link two events causally.',
    request: 'CausalLinkRequest',
    requestRequired: true,
    response: 'CausalRelationship',
    status: 201,
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'PUT /api/causal/link': {
    summary: 'Change a causal link: its weight, evidence or confidence.',
    request: 'CausalLinkUpdate',
    requestRequired: true,
    response: 'CausalRelationship',
    warnings: true,
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'DELETE /api/causal/link': {
    summary:
      'Remove a causal link. The link is named in the body; OpenAPI 3.0 says a ' +
      'consumer may ignore the body of a DELETE, so a generated client cannot ' +
      'call this route.',
    request: 'CausalLinkDelete',
    requestRequired: true,
    response: 'GenericObject',
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'POST /api/causal/link/:id/restore': {
    summary:
      'Take back the deletion of a causal link: it returns under the same id, as the version history last held it. ' +
      '`400` if its events are no longer in the order a cause takes.',
    response: 'RestoredLink',
    auth: ENTITY_AUTH,
    graphScoped: true,
    status: 201,
    responses: {
      404: 'The graph’s history has no deletion of a link with this id, or one of its events is no longer in the graph.',
      409: 'The link is in the graph already.',
    },
  },
  'GET /api/causal/chain/:eventId': {
    summary:
      'The chain of effects that follow an event: every path of 1 to `maxDepth` links, shortest first. ' +
      'The walk is bounded (10,000 paths, 100,000 links in all); `data.complete` is false when it stopped ' +
      'at a bound, and the paths are then the shortest part of the answer.',
    response: 'GenericObject',
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [{ name: 'maxDepth', type: 'integer', description: 'How far down the chain to follow.' }],
  },
  'GET /api/causal/cycles': {
    summary:
      'The causal cycles in the graph of at most 20 links, each once (from its smallest event id), the most ' +
      'severe first. The search is bounded (10,000 cycles, 100,000 links in all, and a step budget); ' +
      '`complete` is false when it stopped at a bound, and `pagination.total` then counts the cycles found.',
    response: 'CausalCycle',
    responseIsList: true,
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [...LIMIT_OFFSET],
  },
  'GET /api/causal/suggestions': {
    summary:
      'Relationships the graph suggests but does not have, the most confident first. ' +
      'Every event of the graph is a candidate; only pairs at most 30 days apart are considered, ' +
      "counted in the graph's own days (a world calendar's day length when it has one). A pair already " +
      'linked or rejected through `POST /api/causal/suggestions/feedback` is left out, either way round. ' +
      '`pagination.total` counts them all. `offset + limit` may be at most 1000 (a 400 past it): narrow ' +
      'the suggestions with `eventId` or `minConfidence` instead. Without `eventId` the scan evaluates at most ' +
      '500,000 pairs: a denser graph has an even sample of its pairs evaluated, spread over its whole ' +
      'timeline, answers `truncated: true` beside `pagination`, and `total` counts the pairs evaluated. ' +
      'Ties in confidence are ordered by the events (time, then id), so pages join up.',
    response: 'CausalSuggestion',
    responseIsList: true,
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [
      {
        name: 'eventId',
        type: 'string',
        description:
          'Only the links this event would be in, as cause or effect. An event not in the graph is a 404. `event_id` is accepted too.',
      },
      { name: 'minConfidence', type: 'number', description: 'Only the suggestions this sure (0 to 1, default 0.5).' },
      ...LIMIT_OFFSET,
    ],
  },
  'POST /api/causal/suggestions/feedback': {
    summary:
      'Say what you think of a suggested link. A rejected pair is not suggested again in this graph; ' +
      'a rating and its notes are kept with the pair.',
    request: 'SuggestionFeedbackRequest',
    requestRequired: true,
    response: 'SuggestionFeedback',
    status: 201,
    auth: ENTITY_AUTH,
    graphScoped: true,
    responses: {
      409: 'The graph already keeps feedback on 10,000 pairs, the most it keeps: forget some first (`DELETE` with `what=all`).',
    },
  },
  'GET /api/causal/suggestions/feedback': {
    summary: 'The feedback kept in the graph, one record per pair, the most recently changed first.',
    response: 'SuggestionFeedback',
    responseIsList: true,
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [
      { name: 'limit', type: 'integer', description: 'How many to return (1 to 1000, default 100).' },
      { name: 'offset', type: 'integer', description: 'How many to skip (default 0).' },
    ],
  },
  'DELETE /api/causal/suggestions/feedback': {
    summary:
      'Take back the feedback on one pair, either way round (both records, if it was given both ways). ' +
      'By default only the rejection (undo): the pair can be suggested again, and its rating and comments ' +
      'stay. `what=all` forgets the pair. The events need not exist any more.',
    response: 'SuggestionFeedbackRemoved',
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [
      { name: 'causeEventId', type: 'string', required: true, description: 'One event of the pair.' },
      { name: 'effectEventId', type: 'string', required: true, description: 'The other event of the pair.' },
      {
        name: 'what',
        type: 'string',
        enum: ['rejection', 'all'],
        description:
          '`rejection` (the default): take back the rejection only. `all`: forget everything said about the pair.',
      },
    ],
    responses: { 404: 'The pair is not rejected (`what=rejection`), or has no feedback (`what=all`).' },
  },
  'GET /api/causal/relationships': {
    summary: 'Every causal relationship of the graph.',
    response: 'CausalRelationship',
    responseIsList: true,
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'GET /api/causal/relationships/:eventId': {
    summary:
      'The causal links of one event, split by the role it plays: `relationships.asCause` (it is the cause) ' +
      'and `relationships.asEffect` (it is the effect), each a list of links as `GET /api/causal/relationships` lists them. ' +
      'Needs `read:events` as well as `read:relationships`, because it answers the event.',
    response: 'EventRelationships',
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [
      {
        name: 'direction',
        type: 'string',
        description: 'Which relationships to look for: `cause`, `effect` or both.',
      },
    ],
  },
  'GET /api/causal/neighbourhood': {
    summary:
      'The events within `depth` links of the focus events, either way along each link, nearest first (and, a link ' +
      'further out, those reached by the strongest link first), at most `limit` of them; with every link between two ' +
      'of them, and for each how many of its links lead outside. Needs `read:events` as well as `read:relationships`.',
    response: 'CausalGraphPart',
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [
      {
        name: 'eventId',
        type: 'string',
        required: true,
        description:
          'A focus event; repeat it for several (at most 50). Ids the graph does not hold are answered in `missing`.',
      },
      { name: 'depth', type: 'integer', description: 'How many links out, from 1 to 5 (2 when not given).' },
      GRAPH_PART_LIMIT,
    ],
    responses: { 404: 'No focus id is an event of the graph.' },
  },
  'GET /api/causal/overview': {
    summary:
      'The events with the most links (then the earliest), at most `limit` of them, with every link between two of ' +
      'them, and for each how many of its links lead outside: a large graph seen whole. Reads every event of the graph ' +
      'and every link, on each request (about a second at 50,000 events and 250,000 links). ' +
      'Needs `read:events` as well as `read:relationships`.',
    response: 'CausalGraphPart',
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [GRAPH_PART_LIMIT],
  },
  'POST /api/causal/validate': {
    summary: 'Check one proposed causal link for a temporal paradox and for problems with its own fields.',
    request: 'CausalLinkRequest',
    response: 'CausalLinkCheck',
    auth: ENTITY_AUTH,
    graphScoped: true,
  },

  // --- temporal ------------------------------------------------------------
  'GET /api/temporal/timeline': {
    summary: 'The timeline of the graph: its events and arcs over time.',
    response: 'GenericObject',
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [
      ...TIME_RANGE,
      { name: 'includeArcs', type: 'boolean', description: 'Include the arcs.' },
      { name: 'includeEvents', type: 'boolean', description: 'Include the events.' },
      ...temporalPage(100, 1000),
    ],
  },
  'GET /api/temporal/overlaps': {
    summary: 'The arcs that overlap a range of time, earliest first.',
    response: 'Arc',
    responseIsList: true,
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [
      ...TIME_RANGE,
      { name: 'level', type: 'integer', description: 'Only the arcs at this level.' },
      ...temporalPage(50, 1000),
    ],
  },
  'GET /api/temporal/gaps': {
    summary:
      'The stretches of a range in which no event happens, or no arc runs, in order. The stretch before the first ' +
      'and the one after the last count too, up to the ends of the range. An event dated to a month or a year is ' +
      'taken to fill it.',
    response: 'TemporalGaps',
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [
      ...TIME_RANGE,
      { name: 'type', type: 'string', description: 'What leaves the gaps: `events` (the default) or `arcs`.' },
      {
        name: 'minGapDuration',
        type: 'integer',
        description: 'Only the gaps at least this many milliseconds long (3600000, an hour, by default).',
      },
      ...temporalPage(20, 100),
    ],
  },
  'GET /api/temporal/density': {
    summary:
      'How densely the events are spread over time: `eventCount` in the range, and `eventDensity` in events per ' +
      '`granularity` unit (`densityUnit` names it; a month is the mean Gregorian month, 30.436875 days). In a ' +
      "graph with world calendars the unit is the primary calendar's own: its day, its hour, its week, and its " +
      'month as its mean year over its months.',
    response: 'GenericObject',
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [
      ...TIME_RANGE,
      {
        name: 'granularity',
        type: 'string',
        description: 'The unit of `eventDensity`: `hour`, `day` (the default), `week` or `month`.',
      },
      { name: 'type', type: 'string', description: 'What to count: `events` (the default), `arcs` or `both`.' },
    ],
  },
  'GET /api/temporal/constraints': {
    summary:
      'Check the stored graph by the rules an import applies: every arc starts before it ends, a child arc names a ' +
      'parent that exists, sits one level below it, lies within its span and is not its own ancestor, an event is ' +
      "dated within the arc it is placed in, no causal link's cause follows its effect, no links lead back to where " +
      'they came from, every link joins two events, is of a known type and has scores from 0 to 1, and no two kinds ' +
      'of record share an id. What it names is what an export changes or leaves out (docs/export-format.md). ' +
      'An event in an arc that is not there is in `warnings` (rule `event_arc_missing`): an import takes it. ' +
      'Answers `valid`, `violationCount` and `violations` (each with its `rule`, `entityType`, `entityId` and `message`; ' +
      'with `details` when `includeDetails=true`). Needs `read:relationships` as well as `read:events` and `read:arcs`.',
    response: 'GenericObject',
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [{ name: 'includeDetails', type: 'boolean', description: "Add each violation's `details`." }],
  },
  'POST /api/temporal/validate-event': {
    summary:
      'Whether one event fits the span of each arc named: `isValid` for each, with a `message` where it does not.',
    request: 'EventPlacementCheckRequest',
    response: 'EventPlacementCheck',
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'POST /api/temporal/validate-arc-nesting': {
    summary: 'Whether one arc lies within the span of another, with a `message` when it does not.',
    request: 'ArcNestingCheckRequest',
    response: 'ArcNestingCheck',
    auth: ENTITY_AUTH,
    graphScoped: true,
  },

  // --- inference -----------------------------------------------------------
  'POST /api/inference/analyze-clusters': {
    summary: 'Cluster the events of the graph.',
    request: 'ClusterAnalysisRequest',
    response: 'GenericObject',
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'POST /api/inference/detect-patterns': {
    summary: 'Find the patterns the graph contains.',
    request: 'PatternDetectionRequest',
    response: 'GenericObject',
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'GET /api/inference/pressures': {
    summary:
      'The pressures of the graph, the surest first: those it keeps (`status` `kept`), and those its events suggest ' +
      '(`suggested`), found by rule in all of its events each time and stored nowhere. A suggestion is always ' +
      '`tentative`, a kept pressure when its confidence is below 0.5. The time a rule looks at at once follows the ' +
      "graph's own scale: four times the usual gap between two events.",
    response: 'InferredPressure',
    responseIsList: true,
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [
      { name: 'type', type: 'string', description: 'Only the pressures of this type.' },
      { name: 'status', type: 'string', description: '`kept` or `suggested`: only those.' },
      { name: 'minStrength', type: 'number', description: 'Only the pressures this strong.' },
      {
        name: 'minConfidence',
        type: 'number',
        description:
          'Only the pressures this sure. Left out, suggestions below 0.3 are, and every kept pressure is given.',
      },
      ...LIMIT_OFFSET,
    ],
  },
  'POST /api/inference/pressures': {
    summary:
      'Keep a pressure in the graph: one it suggested, sent back as it was given, or one in your own words. It is ' +
      'versioned, exported, copied and merged like an event, and linked to the events and arcs it names. Without ' +
      '`affected_arc_ids` those are the arcs its events are placed in, or else the arcs that span all of its time.',
    request: 'KeepPressureRequest',
    response: 'InferredPressure',
    auth: ENTITY_AUTH,
    graphScoped: true,
    status: 201,
    responses: {
      404: 'An event or an arc it names is not in the graph.',
      409: 'The pressure is kept already.',
    },
  },
  'DELETE /api/inference/pressures/:id': {
    summary: 'Take a kept pressure out of the graph. Its events and arcs stay as they are.',
    auth: ENTITY_AUTH,
    graphScoped: true,
    responses: { 404: 'The graph keeps no pressure with this id.' },
  },
  'POST /api/inference/pressures/:id/restore': {
    summary:
      'Take back the removal of a kept pressure: it returns under the same id, without the events and arcs that have ' +
      'left the graph since.',
    response: 'RestoredPressure',
    auth: ENTITY_AUTH,
    graphScoped: true,
    status: 201,
    responses: {
      404: 'The graph’s history has no removal of a pressure with this id.',
      409: 'The pressure is in the graph already.',
    },
  },
  'GET /api/inference/actor-relationships': {
    summary:
      'How the listed actors relate: `interactions` counts the events in which any of them acts or is acted on, and ' +
      '`pairs` lists each pair of them with the events one directs at the other (`interactions`), most first. A ' +
      "pair's `strength` is its interactions over the events either of the two takes part in, so it does not change " +
      'when other actors are named. At most 100 actors; only their events are read.',
    response: 'GenericObject',
    auth: ENTITY_AUTH,
    graphScoped: true,
    query: [
      {
        name: 'actors',
        type: 'string',
        required: true,
        description:
          'The actors to relate, at least two: repeat the parameter (`?actors=A&actors=B`) or give a JSON array.',
      },
      {
        name: 'startTime',
        type: 'string',
        description: `Only the events from this time on, alone or with \`endTime\`; it must be before \`endTime\`. ${BOUND}`,
      },
      {
        name: 'endTime',
        type: 'string',
        description: `Only the events up to and including this time, alone or with \`startTime\`. ${BOUND}`,
      },
      {
        name: 'timeRange',
        type: 'string',
        description:
          'Deprecated: the range as a JSON object with startTime and endTime. Use `startTime` and `endTime`.',
      },
      {
        name: 'minInteractions',
        type: 'integer',
        description: 'Only the pairs with at least this many events (2 by default).',
      },
      { name: 'includeStrength', type: 'boolean', description: 'Give each pair its `strength` (true by default).' },
    ],
  },
  'POST /api/inference/similarity': {
    summary: 'How similar two events are.',
    request: 'SimilarityRequest',
    response: 'GenericObject',
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'GET /api/inference/anomalies': {
    summary:
      'Not implemented: answers 501 (`NOT_IMPLEMENTED`). For what the server can find, see ' +
      '`POST /api/inference/detect-patterns` and `GET /api/temporal/constraints`.',
    notImplemented: true,
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'POST /api/inference/predict': {
    summary: 'Not implemented: answers 501 (`NOT_IMPLEMENTED`). `POST /api/inference/simulate` runs the graph forward.',
    notImplemented: true,
    auth: ENTITY_AUTH,
    graphScoped: true,
  },
  'POST /api/inference/simulate': {
    summary: 'Simulate a historical scenario. The answer may be streamed as server-sent events.',
    request: 'SimulationRequest',
    response: 'GenericObject',
    auth: ENTITY_AUTH,
    graphScoped: true,
  },

  // --- suggest -------------------------------------------------------------
  'POST /api/suggest/relationships': {
    summary: 'Relationships the graph suggests.',
    request: 'RelationshipSuggestionRequest',
    response: 'Suggestions',
    envelope: 'bare',
    auth: 'required',
    graphScoped: true,
  },
  'POST /api/suggest/arcs': {
    summary: 'Arcs the graph suggests, from the events that cluster together.',
    request: 'ArcSuggestionRequest',
    response: 'Suggestions',
    envelope: 'bare',
    auth: 'required',
    graphScoped: true,
  },
  'POST /api/suggest/completeness': {
    summary: 'What the graph is missing: gaps in time, actors and causes.',
    response: 'CompletenessReport',
    envelope: 'bare',
    auth: 'required',
    graphScoped: true,
  },
  'POST /api/suggest/pressures': {
    summary: 'The pressures the graph suggests.',
    request: 'PressureSuggestionRequest',
    response: 'Suggestions',
    envelope: 'bare',
    auth: 'required',
    graphScoped: true,
  },

  // --- validate ------------------------------------------------------------
  'GET /api/validate/graph': {
    summary:
      'Check the stored graph as a person would want it checked. `findings` are grouped by `kind` and come in three ' +
      'levels: `problem` (a rule of `GET /api/temporal/constraints` is broken, or `causal_loop`: causes lead round to ' +
      'themselves), `thin` (`long_gap`, long beside the usual gap of this history; `no_links`, `event_unlinked`, ' +
      '`no_arcs`, `event_without_arc`, `arc_empty`, `arc_uneven`) and `idea` (`new_arc`, `arc_same_span`). Each item ' +
      'names the events and arcs it is about, with their dates; at most 50 of a kind are listed and `total` counts ' +
      'them all. Needs `read:events`, `read:arcs` and `read:relationships`.',
    response: 'HistoryCheck',
    envelope: 'bare',
    auth: 'required',
    graphScoped: true,
  },
  'POST /api/validate/graph': {
    summary:
      'Validate a whole graph given in the body, by the rules an import applies. What an import takes and a write ' +
      'does not (an unusable id, text over its limit, an arc that is not there) is in `warnings`.',
    request: 'GraphValidationRequest',
    response: 'GraphValidationReport',
    envelope: 'bare',
    auth: 'required',
  },
  'POST /api/validate/incremental': {
    summary:
      'Validate only the part of a graph that changed. The graph comes from the ' +
      '`X-Graph-Id` header; a `graphId` in the body is ignored.',
    request: 'IncrementalValidationRequest',
    response: 'IncrementalValidationReport',
    envelope: 'bare',
    auth: 'required',
    graphScoped: true,
  },

  // --- export --------------------------------------------------------------
  'GET /api/export': {
    summary:
      'Export a graph. Above the entity threshold the export becomes a job, ' +
      'and the answer is 202 with the job id.',
    response: 'ExportDocument',
    envelope: 'bare',
    auth: 'required',
    graphScoped: true,
    query: [
      {
        name: 'graphId',
        type: 'string',
        description:
          'The graph to export. It has to agree with the `X-Graph-Id` header; ' + 'a contradiction is a 400.',
      },
      { name: 'scope', type: 'string', description: '`full` or `filtered`.' },
      {
        name: 'format',
        type: 'string',
        description:
          '`json` (the default: the export document, which can be imported), `readable` (a document to read, as Markdown) or `html` (the same as a page that prints well).',
      },
      { name: 'version', type: 'integer', description: 'The version to export; the head by default.' },
      { name: 'includeProvenance', type: 'boolean', description: 'Include the provenance section.' },
      {
        name: 'embedReferences',
        type: 'boolean',
        description: 'Embed the entity each cross-graph reference points at.',
      },
      { name: 'filters', type: 'string', description: 'The filters, as a JSON object or as bracket notation.' },
    ],
    responses: {
      202: 'The graph is above the threshold; an export job was created.',
    },
  },
  'POST /api/export/sync': {
    summary:
      'Export a graph and return the document. With `format` `readable` or `html`, `data` is `{ format, content, adjustments? }`: the text of the file, and how it differs from the graph.',
    request: 'ExportRequest',
    requestRequired: true,
    response: 'ExportDocument',
    auth: 'required',
    graphScoped: true,
  },
  'POST /api/export/count': {
    summary: 'How many of each kind of record an export with the same body would hold. Makes no file.',
    request: 'ExportRequest',
    requestRequired: true,
    response: 'ExportCounts',
    auth: 'required',
    graphScoped: true,
  },
  'POST /api/export/validate': {
    summary: 'Check that an export document is well formed.',
    request: 'ExportDocument',
    requestRequired: true,
    response: 'ExportCheckReport',
    auth: 'required',
  },
  'POST /api/export/jobs': {
    summary: 'Create an export job.',
    request: 'ExportRequest',
    requestRequired: true,
    response: 'ExportJobCreated',
    status: 202,
    auth: 'required',
    graphScoped: true,
  },
  'GET /api/export/jobs': {
    summary: 'The export jobs this key started (and those that record no owner, on graphs it may read).',
    response: 'Job',
    responseIsList: true,
    auth: 'required',
    query: [{ name: 'status', type: 'string', description: 'Only the jobs with this status.' }, ...LIMIT_OFFSET],
  },
  'GET /api/export/jobs/:jobId': {
    summary: 'One export job.',
    response: 'Job',
    auth: 'required',
  },
  'DELETE /api/export/jobs/:jobId': {
    summary: 'Cancel a running export job, or delete a finished one. Only the key that started it may.',
    response: 'GenericObject',
    auth: 'required',
  },
  'GET /api/export/jobs/:jobId/download': {
    summary: 'Download the file an export job wrote.',
    response: 'ExportDocument',
    auth: 'required',
    producesFile: true,
  },
  'GET /api/export/stats': {
    summary: 'How many export jobs there are, and how they ended.',
    response: 'GenericObject',
    auth: 'required',
  },

  // --- import --------------------------------------------------------------
  'POST /api/import/validate': {
    summary: 'Check that an export document can be imported. Needs the `import` permission.',
    query: [
      {
        name: 'targetGraphId',
        type: 'string',
        description:
          "The graph it would go into: its dates are read with that graph's calendars (with mode merge or replace).",
      },
      {
        name: 'mode',
        type: 'string',
        description:
          'merge (the default with a targetGraphId), replace or create-new (the default without: the document is read with its own calendars).',
      },
      {
        name: 'conflictResolution',
        type: 'string',
        description:
          'skip (the default), overwrite, rename or manual, as the import takes it; any other answers 400. The document is checked, planned and judged as that import would be (with mode merge, a link may join an event only the graph holds, and a cause after its effect is judged at the dates the import ends with), so valid says whether it would go in.',
      },
    ],
    request: 'ExportDocument',
    requestRequired: true,
    response: 'ValidationReport',
    envelope: 'bare',
    auth: 'required',
  },
  'POST /api/import/validate-incremental': {
    summary:
      'Check that an export document can be merged into a graph that already exists, as the import with the same conflictResolution would: valid says whether it would go in.',
    request: 'IncrementalValidationRequest',
    requestRequired: true,
    response: 'ValidationReport',
    envelope: 'bare',
    auth: 'required',
  },
  'POST /api/import/preview': {
    summary: 'What the import with the same body would change, without changing it.',
    request: 'ImportPreviewRequest',
    requestRequired: true,
    response: 'ImportPreview',
    envelope: 'bare',
    auth: 'required',
    responses: {
      403: `The key lacks \`import\` or may not access the target; or, for \`create-new\`, ${NEW_GRAPH_REFUSAL}`,
    },
  },
  'POST /api/import': {
    summary:
      'Import an export document. `mode` left out is `merge` with a `targetGraphId` and `create-new` without one.',
    request: 'ImportRequest',
    requestRequired: true,
    response: 'ImportJob',
    envelope: 'bare',
    status: 201,
    auth: 'required',
    waitsForGraph: true,
    responses: {
      202: 'The import is running as a job.',
      403: `The key lacks \`import\` or may not access the target; or, for \`create-new\`, ${NEW_GRAPH_REFUSAL}`,
      409: 'An import is already running for this graph, or the idempotency key was used.',
    },
  },
  'GET /api/import/jobs/:jobId': {
    summary: 'One import job.',
    response: 'ImportJob',
    envelope: 'bare',
    auth: 'required',
  },
  'POST /api/import/jobs/:jobId/cancel': {
    summary:
      'Ask an import job to stop. It stops before anything it writes counts: its status becomes `cancelled`, a new graph is removed, and a merge or replace leaves its target as it was.',
    response: 'GenericObject',
    auth: 'required',
    responses: {
      404: 'No import job has that id, or another key started it.',
      409: 'Too late (code `IMPORT_NOT_CANCELLABLE`): the import is saving its result and will finish, or it has ended. The job is in `job`.',
    },
  },

  // --- ingest --------------------------------------------------------------
  'POST /api/ingest/url': {
    summary: 'Extract entities from a web page.',
    headers: [
      {
        name: 'X-Graph-Id',
        description:
          'The graph the extraction is for: its world calendars read `context.defaultTimeRange`. ' +
          'Optional, and unlike the graph-scoped routes there is no active-graph fallback: without it no graph ' +
          'is read. A graph that does not exist is a 404; one the key may not access, a 403.',
      },
    ],
    request: 'IngestUrlRequest',
    requestRequired: true,
    response: 'IngestPreview',
    envelope: 'bare',
    auth: 'required',
  },
  'POST /api/ingest/wikidata': {
    summary: 'Extract entities from Wikidata.',
    headers: [
      {
        name: 'X-Graph-Id',
        description:
          'The graph the extraction is for: its world calendars read `context.defaultTimeRange`. ' +
          'Optional, and unlike the graph-scoped routes there is no active-graph fallback: without it no graph ' +
          'is read. A graph that does not exist is a 404; one the key may not access, a 403.',
      },
    ],
    request: 'IngestWikidataRequest',
    requestRequired: true,
    response: 'IngestPreview',
    envelope: 'bare',
    auth: 'required',
  },
  'POST /api/ingest/text': {
    summary: 'Extract entities from a piece of text.',
    headers: [
      {
        name: 'X-Graph-Id',
        description:
          'The graph the text is for: its world calendars tell the model how the world writes a date, and the dates it gives are read in them. ' +
          'Optional, and unlike the graph-scoped routes there is no active-graph fallback: without it no graph ' +
          'is read. A graph that does not exist is a 404; one the key may not access, a 403.',
      },
    ],
    request: 'IngestTextRequest',
    requestRequired: true,
    response: 'IngestPreview',
    envelope: 'bare',
    auth: 'required',
  },
  'GET /api/ingest/jobs': {
    summary:
      "The key's own extraction jobs, newest first: `{ jobs: [{ id, source, status, createdAt, events, arcs, relationships }] }`.",
    response: 'GenericObject',
    envelope: 'bare',
    auth: 'required',
  },
  'GET /api/ingest/jobs/:id/preview': {
    summary: 'The entities an extraction found, for review.',
    headers: [
      {
        name: 'X-Graph-Id',
        description:
          'The graph the review goes into: its dates are then answered as an approval would write them, in the ' +
          'calendars that graph has now. One they do not have is left empty, with a `validationIssues` entry. Optional: ' +
          'without it, as extracted.',
      },
    ],
    response: 'IngestPreview',
    envelope: 'bare',
    auth: 'required',
  },
  'GET /api/ingest/jobs/:id': {
    summary: 'One extraction job.',
    response: 'IngestPreview',
    envelope: 'bare',
    auth: 'required',
  },
  'POST /api/ingest/jobs/:id/approve': {
    summary:
      'Approve the entities an extraction found, so they are imported, into the X-Graph-Id graph or a new one (`graphName`).',
    request: 'IngestApproveRequest',
    response: 'GenericObject',
    envelope: 'bare',
    auth: 'required',
    graphScoped: true,
    responses: {
      403: `The key lacks \`ingest\` or may not access the graph; or, for a new graph, ${NEW_GRAPH_REFUSAL}`,
      409:
        'The review is not awaiting approval; or (`CALENDAR_CHANGED`) the graph has other calendars than the text was ' +
        'read with, and they do not have the dates in `details.dates`: give those rows a date in `edits`, or leave them out.',
    },
  },
  'DELETE /api/ingest/jobs/:id': {
    summary: 'Discard an extraction and the entities it found.',
    response: 'GenericObject',
    envelope: 'bare',
    auth: 'required',
  },

  // --- generate ------------------------------------------------------------
  'POST /api/generate/timeline': {
    summary:
      'Start a job that drafts a timeline: an alternate history from a premise and a point of ' +
      'divergence, or an invented world. The job writes the graph, its arcs, events and links as it ' +
      'goes, and reports `source` (`model` or `template`). Needs `generate` (or every write permission).',
    request: 'GenerateTimelineRequest',
    requestRequired: true,
    response: 'GenerationJob',
    envelope: 'bare',
    status: 202,
    auth: 'required',
    responses: {
      403: `The key lacks the permissions, or may not access the graph; or, unless it is a \`dryRun\`, ${NEW_GRAPH_REFUSAL}`,
      429: 'The key, or the app, is at its limit of generation jobs; see `Retry-After`.',
    },
  },
  'POST /api/generate/branch': {
    summary:
      'Start a job that branches a graph at an event and drafts what follows. The graph comes from ' +
      'the `X-Graph-Id` header and the key must be allowed it.',
    request: 'GenerateBranchRequest',
    requestRequired: true,
    response: 'GenerationJob',
    envelope: 'bare',
    status: 202,
    auth: 'required',
    graphScoped: true,
    responses: {
      403: `The key lacks the permissions, or may not access the graph; or, unless it is a \`dryRun\`, ${NEW_GRAPH_REFUSAL}`,
      429: 'The key, or the app, is at its limit of generation jobs; see `Retry-After`.',
    },
  },
  'POST /api/generate/expand': {
    summary:
      'Start a job that adds interpolated events to a graph, an arc or a time window, recorded as an ' +
      'arc of their own. The graph comes from the `X-Graph-Id` header and the key must be allowed it.',
    request: 'GenerateExpandRequest',
    requestRequired: true,
    response: 'GenerationJob',
    envelope: 'bare',
    status: 202,
    auth: 'required',
    graphScoped: true,
    givesDates: true,
    responses: { 429: 'The key, or the app, is at its limit of generation jobs; see `Retry-After`.' },
  },
  'GET /api/generate/jobs': {
    summary: "The key's generation jobs, newest first, without their results.",
    response: 'GenerationJobList',
    envelope: 'bare',
    auth: 'required',
  },
  'GET /api/generate/jobs/:id': {
    summary:
      "One generation job: its status and progress, and its result once it completed. Another key's job is a 404.",
    response: 'GenerationJob',
    envelope: 'bare',
    auth: 'required',
  },
  'POST /api/generate/jobs/:id/cancel': {
    summary:
      'Cancel a generation job. It stops before its next write; what it already wrote stays in the ' +
      'graph, except a branch that is still being copied, which is removed. `unwinding` is set until ' +
      'the run has stopped. A job that already finished is returned as it is.',
    response: 'GenerationJob',
    envelope: 'bare',
    auth: 'required',
  },

  // --- keys ----------------------------------------------------------------
  'GET /api/keys': {
    summary:
      'The API keys, with their pagination. An admin key limited to certain graphs is shown the keys within them.',
    response: 'ApiKeyList',
    envelope: 'bare',
    auth: 'required',
    query: [
      { name: 'activeOnly', type: 'boolean', description: 'Only the keys that work: neither revoked nor expired.' },
      ...PAGE,
    ],
  },
  'POST /api/keys': {
    summary: 'Create an API key. The secret is returned once, and only once.',
    request: 'ApiKeyRequest',
    requestRequired: true,
    response: 'CreateApiKeyResponse',
    envelope: 'bare',
    status: 201,
    auth: 'required',
    responses: { 403: `The key lacks \`admin\`; or ${KEY_SCOPE_REFUSAL}` },
  },
  'GET /api/keys/me': {
    summary: 'The key the request was made with.',
    response: 'ApiKey',
    envelope: 'bare',
    auth: 'required',
  },
  'GET /api/keys/stats': {
    summary: 'How many keys there are, and how they are used.',
    response: 'GenericObject',
    envelope: 'bare',
    auth: 'required',
  },
  'GET /api/keys/:id': {
    summary: 'One API key.',
    response: 'ApiKey',
    envelope: 'bare',
    auth: 'required',
    responses: { 403: `The key lacks \`admin\`; or ${KEY_SCOPE_REFUSAL}` },
  },
  'GET /api/keys/:id/usage': {
    summary: "How much of the key's rate limits has been used.",
    response: 'ApiKeyUsage',
    envelope: 'bare',
    auth: 'required',
    responses: { 403: `The key lacks \`admin\`; or ${KEY_SCOPE_REFUSAL}` },
  },
  'PUT /api/keys/:id': {
    summary: 'Change an API key: its name, permissions, graphs, limits or expiry; or revoke it.',
    request: 'ApiKeyUpdate',
    response: 'ApiKey',
    envelope: 'bare',
    auth: 'required',
    responses: {
      403: `The key lacks \`admin\`; or ${KEY_SCOPE_REFUSAL}`,
      409: 'LAST_ADMIN_KEY: the change would leave no active admin key for every graph that lasts past the next hour. KEY_REVOKED: a revoked key cannot be made active again.',
    },
  },
  'POST /api/keys/:id/revoke': {
    summary: 'Revoke an API key, without deleting it.',
    response: 'GenericObject',
    envelope: 'bare',
    auth: 'required',
    responses: {
      403: `The key lacks \`admin\`; or ${KEY_SCOPE_REFUSAL}`,
      409: 'LAST_ADMIN_KEY: no other active admin key for every graph lasts past the next hour.',
    },
  },
  'DELETE /api/keys/:id': {
    summary: 'Delete an API key.',
    response: 'GenericObject',
    auth: 'required',
    responses: {
      403: `The key lacks \`admin\`; or ${KEY_SCOPE_REFUSAL}`,
      409: 'LAST_ADMIN_KEY: no other active admin key for every graph lasts past the next hour.',
    },
  },

  // --- batch ---------------------------------------------------------------
  'POST /api/batch/events': {
    givesDates: true,
    summary: 'Create many events at once, recorded as one version of the graph.',
    request: 'BatchEventsRequest',
    requestRequired: true,
    response: 'BatchResult',
    status: 201,
    auth: 'required',
    graphScoped: true,
    responses: { 207: 'Some items were not made; `failed` lists each with why.' },
  },
  'POST /api/batch/arcs': {
    givesDates: true,
    summary:
      "Create many arcs at once, recorded as one version of the graph. The arcs' parents and levels are judged " +
      'once, against the state the whole batch ends in (a child may come before its parent); `400` if that is ' +
      'not a valid hierarchy, with nothing created. All or none: if any arc is not made, none is (`207`).',
    request: 'BatchArcsRequest',
    requestRequired: true,
    response: 'BatchResult',
    status: 201,
    auth: 'required',
    graphScoped: true,
    responses: { 207: 'Some items were not made; `failed` lists each with why.' },
  },
  'POST /api/batch/relationships': {
    summary: 'Create many causal relationships at once, recorded as one version of the graph.',
    request: 'BatchRelationshipsRequest',
    requestRequired: true,
    response: 'BatchResult',
    status: 201,
    auth: 'required',
    graphScoped: true,
    responses: { 207: 'Some items were not made; `failed` lists each with why.' },
  },
  'POST /api/batch/transaction': {
    givesDates: true,
    summary:
      'Apply many changes at once. A step that does not apply (an id that is not there) is a failed step, ' +
      'like one that throws. With `atomic` (the default) a failed step ends the transaction with a `400` and ' +
      'puts everything back as it was, the updates and deletes too: nothing changes, and no version is ' +
      'recorded. Without `atomic` the other steps carry on and any failed ' +
      'step makes the response a `207` with `success: false`. A create of an arc whose id exists, or that ' +
      'an earlier step uses, is a `400`. What the transaction leaves is ' +
      'recorded as one version of the graph. Its arc steps are judged once, against the state they end in: ' +
      'a hierarchy that is not valid there (a parent that is the arc itself, its descendant or missing, a ' +
      "level that does not fit, dates outside the parent's span) is a `400` before any step runs, whatever " +
      "the order of the steps. `delete_arc` lifts the arc's children. The arc steps land or fail together: if " +
      'one fails when carried out, every arc write is put back (atomic or not) and the arc steps that had ' +
      'succeeded report "not applied: another arc step in this batch failed". Causal order is judged step ' +
      'by step, atomic or not: an `update_event` with a new date is held to the graph as that step finds it, ' +
      'as `PUT /api/events/:id` is, and fails if it would put a cause after its effect ("Causal paradox ' +
      'detected"). A cause and its effect that both move later go effect first; both earlier, cause first.',
    request: 'BatchTransactionRequest',
    requestRequired: true,
    response: 'BatchTransactionResult',
    auth: 'required',
    graphScoped: true,
    responses: {
      207: 'Not atomic, and a step failed; the other steps were applied (the arc steps all fail together).',
    },
  },

  // --- feedback ------------------------------------------------------------
  'GET /api/feedback/config': {
    summary:
      'Whether in-app feedback is on (FEEDBACK_ENABLED), whether this server files it as GitHub issues, and the ' +
      'repository to send people to otherwise.',
    response: 'FeedbackConfig',
    auth: 'optional',
  },
  'POST /api/feedback': {
    summary:
      'File an in-app feedback report as a GitHub issue, with its screenshot. Limited per client and across ' +
      'clients (FEEDBACK_RATE_PER_CLIENT, FEEDBACK_RATE_GLOBAL). 503 when the server has no token: use the ' +
      'GitHub form. A key is needed when the entity routes need one (API_AUTH_REQUIRED).',
    request: 'FeedbackReport',
    requestRequired: true,
    response: 'FiledFeedback',
    status: 201,
    auth: ENTITY_AUTH,
    responses: {
      429: 'Too many reports; `Retry-After` says when to try again.',
      502: 'GitHub refused the report.',
      404: 'Feedback is turned off on this server (FEEDBACK_ENABLED=false).',
      503: 'This server does not file feedback (FEEDBACK_GITHUB_TOKEN unset), or GitHub is limiting it.',
    },
  },

  // --- stream --------------------------------------------------------------
  'POST /api/stream/token': {
    summary:
      'Issue a short-lived token for a WebSocket session: a write session, or with `mode: "feed"` a ' +
      'read-only session for the live change feed (see docs/api-integration.md). The graph the ' +
      'socket is bound to comes from the `X-Graph-Id` header; a `graphId` in the body is ignored. ' +
      'A feed token with `channel: "*"` and no header is for the graph list alone.',
    request: 'StreamTokenRequest',
    response: 'StreamToken',
    envelope: 'bare',
    status: 201,
    auth: 'required',
    graphScoped: true,
  },
};
