import type { RouteEntry } from './routeInventory';
import { OPERATIONS, OperationSpec } from './operations';
import { ALL_PERMISSIONS } from '@/models/ApiKey';
import { TEXT_LIMITS } from '@/utils/inputLimits';

/**
 * The OpenAPI 3.0 description of the HTTP API.
 *
 * The PATHS and the METHODS come from the live Express router, and what each
 * operation does comes from `operations.ts`. The two are checked against each
 * other in `openapi.test.ts`, and the builder THROWS for a route that has no
 * description -- so a route that is added and not documented fails the build
 * rather than being given a generic summary.
 */

const API_VERSION = '1.0.0';

/** The parts of a path Express declares as parameters. */
const PATH_PARAMETER = /:([A-Za-z0-9_]+)/g;

/**
 * An Express path in OpenAPI's templating: `/graphs/:id` becomes
 * `/graphs/{id}`.
 *
 * The inventory keeps the Express form, because that is what the router
 * declares; only the document uses the template.
 */
export function toOpenApiPath(path: string): string {
  return path.replace(PATH_PARAMETER, '{$1}');
}

/** The path parameters a route declares, as OpenAPI parameters. */
function pathParameters(path: string): Array<Record<string, unknown>> {
  const names = new Set<string>();
  for (const match of path.matchAll(PATH_PARAMETER)) {
    names.add(match[1]);
  }

  return [...names].map((name) => ({
    name,
    in: 'path',
    required: true,
    schema: { type: 'string' },
    description: `The ${name} identifier.`,
  }));
}

/** The header that scopes a request to a graph, for the routes that honour it. */
const GRAPH_HEADER_PARAMETER = {
  name: 'X-Graph-Id',
  in: 'header',
  required: false,
  schema: { type: 'string' },
  description:
    'The graph the request is about. Without it the active graph is used; ' +
    'a graph that does not exist is a 404, and one a copy is still filling is a 409.',
};

/** The header that says what calendars a write's dates were read with. */
const CALENDAR_HEADER_PARAMETER = {
  name: 'X-Graph-Calendar',
  in: 'header',
  required: false,
  schema: { type: 'string' },
  description:
    'For a body that gives a date as ISO 8601: the stamp of the calendars it was read with (`calendarStamp` of ' +
    '`@althistory/calendar`; `gregorian` for a graph without a world). When the graph has others now, the write is ' +
    'refused (409 `CALENDAR_CHANGED`) rather than landing on another date.',
};

/** What a read of a graph says of its dates. */
const CALENDAR_RESPONSE_HEADER = {
  'X-Graph-Calendar': {
    description:
      "The stamp of the calendars the answer's instants are of (`calendarStamp` of `@althistory/calendar`; " +
      '`gregorian` for a graph without a world), or `changing` when they changed while it was made: send the ' +
      'request again. When it is not the stamp of the calendars you have for the graph, read the graph again.',
    schema: { type: 'string' },
  },
};

/** What a write that gives a date answers when the graph's calendars are not those it was read with. */
const CALENDAR_CHANGED_RESPONSE =
  "`CALENDAR_CHANGED`: the graph's calendars changed while the write waited its turn, or are not the ones " +
  '`X-Graph-Calendar` names, and the body gives a date as ISO 8601. Nothing was saved. Otherwise, the operation ' +
  'conflicts with the current state.';

/**
 * The error responses a route can answer with.
 *
 * The 401 and the 403 belong to the routes that require a key: a route that
 * does not mount `requireAuth` cannot answer 401, whatever it is sent.
 */
const ERROR_RESPONSES: Record<string, string> = {
  400: 'The request was malformed or failed validation.',
  404: 'The graph, entity or job does not exist.',
  408: 'The request ran out of its time budget (`QUERY_TIMEOUT_MS`, 2 seconds by default; longer for ingestion, and for a change of calendar or a rollback `CALENDAR_TIMEOUT_MS` and for a merge `MERGE_TIMEOUT_MS`, 60 seconds each). Nothing was saved, so a write is safe to retry. A write that had already begun to commit is not cut off: it finishes and answers with its own result.',
  409: 'The operation conflicts with the current state.',
  500: 'The server failed to complete the request.',
};

/** What a write to a graph answers when another write held the graph for too long. */
const GRAPH_BUSY_RESPONSE =
  'The graph is busy with another change (`GRAPH_BUSY`): an import, a merge or a long batch held it for longer than a request waits (`GRAPH_WRITE_WAIT_MS`, 5 seconds by default). Nothing was saved; try again after `Retry-After`.';

const AUTH_ERROR_RESPONSES: Record<string, string> = {
  401: 'No API key was presented, or the key is not valid.',
  403: 'The key may not perform this operation on this graph.',
};

/** The simple form of a world calendar: the Gregorian one with the world's year count and month names (see `@althistory/calendar`). */
const GRAPH_CALENDAR_SCHEMA = {
  type: 'object',
  description:
    "An invented world's calendar. Timestamps stay Gregorian; the calendar relabels the year (and, with " +
    '`monthNames`, the month) when a date is shown: the stored year `epochYear` is year 1 of the world.',
  properties: {
    epochYear: {
      type: 'integer',
      description:
        'The stored year that is year 1: any year the timeline holds (about 285 million either way; 0 and below are 1 BCE and before).',
    },
    eraLabel: {
      type: 'string',
      maxLength: 16,
      description: 'Written after the year ("312 AR"). Without one, "Year 312".',
    },
    name: { type: 'string', maxLength: 80, description: 'What the calendar is called.' },
    monthNames: {
      type: 'array',
      items: { type: 'string', minLength: 1, maxLength: 24 },
      minItems: 12,
      maxItems: 12,
      description:
        "The world's names for the twelve months, January's first; distinct. The months keep their stored lengths.",
    },
  },
  required: ['epochYear'],
  additionalProperties: false,
};

/** A world's calendars of any shape (docs/specs/world-calendars.md). */
const WORLD_CALENDAR_SET_SCHEMA = {
  type: 'object',
  description:
    "An invented world's calendars, of any shape, naming positions on the graph's one timeline. Responses always " +
    'carry the calendar as a set; a calendar sent in the simple form is stored as one Gregorian-shaped calendar.',
  properties: {
    version: { type: 'integer', enum: [2] },
    dayLength: {
      type: 'integer',
      minimum: 1,
      maximum: 1000000,
      description: "Seconds of the timeline in the world's day (86400 for Earth's).",
    },
    primary: { type: 'string', description: 'The id of the calendar shown unless another is picked.' },
    calendars: {
      type: 'array',
      minItems: 1,
      maxItems: 8,
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,31}$' },
          name: { type: 'string', maxLength: 80 },
          parts: {
            type: 'array',
            minItems: 1,
            maxItems: 100,
            description: 'The year in order: months, and runs of festival days (intercalary) that belong to no month.',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', maxLength: 24 },
                days: { type: 'integer', minimum: 1, maximum: 1000 },
                intercalary: { type: 'boolean' },
              },
              additionalProperties: false,
              required: ['name', 'days'],
            },
          },
          leapRules: {
            type: 'array',
            maxItems: 20,
            description: 'Days added to (or taken from) a part in year Y when (Y - offset) is a multiple of every.',
            items: {
              type: 'object',
              properties: {
                every: { type: 'integer', minimum: 1 },
                offset: { type: 'integer' },
                part: { type: 'integer', minimum: 0 },
                days: { type: 'integer' },
              },
              additionalProperties: false,
              required: ['every', 'part', 'days'],
            },
          },
          epoch: { type: 'integer', description: 'The timeline day on which year 1 begins.' },
          eras: {
            type: 'array',
            items: {
              type: 'object',
              properties: { label: { type: 'string', maxLength: 16 }, from: { type: 'integer' } },
              additionalProperties: false,
              required: ['label', 'from'],
            },
          },
          beforeEra: { type: 'string', maxLength: 16 },
          week: {
            type: 'object',
            properties: {
              days: { type: 'array', items: { type: 'string' } },
              epochWeekday: { type: 'integer' },
              skipsIntercalary: { type: 'boolean' },
            },
            additionalProperties: false,
            required: ['days'],
          },
          time: {
            type: 'object',
            properties: {
              hoursPerDay: { type: 'integer' },
              minutesPerHour: { type: 'integer' },
              secondsPerMinute: { type: 'integer' },
            },
            additionalProperties: false,
          },
          notation: {
            type: 'object',
            properties: {
              date: { type: 'string' },
              month: { type: 'string' },
              year: { type: 'string' },
              festival: { type: 'string' },
              time: { type: 'string' },
            },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
        required: ['id', 'name', 'parts', 'epoch'],
      },
    },
  },
  additionalProperties: false,
  required: ['version', 'dayLength', 'calendars', 'primary'],
};

/**
 * The extraction context every ingest route reads (`parseExtractionContext` in
 * `routes/ingest.ts`).
 */
const INGEST_CONTEXT_SCHEMA = {
  type: 'object',
  description:
    'Hints for the extraction. `defaultTimeRange` is read as every door reads a date: with the X-Graph-Id ' +
    "graph's world calendars when it has them (the world's notation, then ISO 8601), otherwise ISO 8601 or " +
    'year-first text ("1066", "44 BCE"); its start is the first moment of what it names and its end the last. ' +
    'A range that cannot be read, or that ends before it starts, is refused with a 400 naming the field ' +
    '(`context.defaultTimeRange.start`, `.end`, or the range).',
  properties: {
    defaultTimeRange: {
      type: 'object',
      properties: { start: { type: 'string' }, end: { type: 'string' } },
      required: ['start', 'end'],
    },
    defaultActors: { type: 'array', items: { type: 'string' } },
    knownEntities: { type: 'array', items: { type: 'string' } },
    locale: { type: 'string' },
    instructions: { type: 'string' },
  },
};

/** The metadata a request gives an event or an arc: free, but for what the app reads (`entityRules.ts`). */
const ENTITY_METADATA = {
  type: 'object',
  properties: {
    confidence: {
      type: 'number',
      minimum: 0,
      maximum: 1,
      nullable: true,
      description: 'How sure the record is. A `confidence` beside the other fields is refused.',
    },
  },
  additionalProperties: true,
};

const SCHEMAS: Record<string, Record<string, unknown>> = {
  /**
   * The shape of a request or response this document does not describe in
   * detail. The routes that use it take and return their own bodies.
   */
  GenericObject: {
    type: 'object',
    description: 'An object whose properties depend on the operation.',
    additionalProperties: true,
  },
  SimpleCalendar: GRAPH_CALENDAR_SCHEMA,
  WorldCalendarSet: WORLD_CALENDAR_SET_SCHEMA,
  CalendarInput: {
    description: 'A calendar set of any shape, or the simple form (stored as a set).',
    oneOf: [{ $ref: '#/components/schemas/WorldCalendarSet' }, { $ref: '#/components/schemas/SimpleCalendar' }],
  },
  Graph: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      description: { type: 'string' },
      status: {
        type: 'string',
        enum: ['active', 'archived', 'deleted', 'copying'],
        description:
          '`copying`: a copy is still filling the graph. It is not listed unless asked for by this status, and is a 409 everywhere else until the copy completes. `deleted`: not listed unless asked for by this status, and a 404 everywhere else until it is restored.',
      },
      deleted: {
        type: 'object',
        description:
          'On a deleted graph: when it was deleted, and the status a restore gives it back. Absent on one deleted before this was recorded, which is restored as `active`.',
        properties: {
          at: { type: 'string', format: 'date-time' },
          from: { type: 'string', enum: ['active', 'archived'] },
        },
        required: ['at', 'from'],
      },
      version: {
        type: 'integer',
        description: 'A count of changes to the graph record. Not a version of its history: see headVersion.',
      },
      headVersion: {
        type: 'integer',
        nullable: true,
        description:
          'The newest version of its history, as GET /api/graphs/:id/versions numbers them and a rollback takes them; null when it has none, left out when it could not be read. In the answers of the list, a read, a create, an update, a branch and a rollback.',
      },
      parentGraphId: { type: 'string' },
      branchPoint: {
        type: 'integer',
        nullable: true,
        description: 'On a branch: the version of its parent it was made from (null when the parent had none).',
      },
      deletedParent: {
        type: 'object',
        description:
          'On a branch whose parent is deleted, in the answers of the list, a read, an update and a restore: no compare or merge with the parent until it is restored.',
        properties: {
          id: { type: 'string' },
          name: { type: 'string', description: 'Left out when it is gone for good, or the key may not read it.' },
          restorable: { type: 'boolean', description: 'False when it was permanently deleted.' },
        },
        required: ['id', 'restorable'],
      },
      createdAt: { type: 'string', format: 'date-time' },
      updatedAt: { type: 'string', format: 'date-time' },
      calendar: { $ref: '#/components/schemas/WorldCalendarSet' },
    },
    required: ['id', 'name', 'status', 'version'],
  },
  GraphRequest: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      description: { type: 'string' },
      calendar: { $ref: '#/components/schemas/CalendarInput' },
    },
    required: ['name'],
  },
  GraphUpdate: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      description: { type: 'string' },
      status: { type: 'string', enum: ['active', 'archived'] },
      // Inline rather than a $ref: in OpenAPI 3.0 `nullable` only counts next
      // to a `type`, so a nullable reference cannot be written.
      calendar: {
        type: 'object',
        description: 'A new calendar (a calendar set of any shape, or the simple form), or null to remove it.',
        nullable: true,
        oneOf: [{ $ref: '#/components/schemas/WorldCalendarSet' }, { $ref: '#/components/schemas/SimpleCalendar' }],
      },
      dryRun: {
        type: 'boolean',
        description:
          'With `calendar`: answer what it would do to the dates (`calendarChange`, beside the unchanged graph in `data`) and change nothing.',
      },
      keepDates: {
        type: 'string',
        enum: ['moments', 'written'],
        default: 'moments',
        description:
          'With `calendar`: `moments` keeps every event where it is on the timeline, so its date may read differently; `written` keeps the dates as they read, moving the events and arcs, and is refused where that is not possible.',
      },
      confirmDateChanges: {
        type: 'boolean',
        description:
          'With `calendar`: that dates may read differently. Without it a change that keeps the moments is refused (409) when any date would.',
      },
    },
  },
  CalendarChange: {
    type: 'object',
    description: "What a new calendar does to a graph's dates.",
    properties: {
      dates: { type: 'integer', description: 'The dates the graph has: one of an event, two of an arc.' },
      changed: { type: 'integer', description: 'How many would read differently, the moments kept.' },
      events: { type: 'integer', description: 'The events they belong to.' },
      arcs: { type: 'integer', description: 'The arcs they belong to.' },
      examples: {
        type: 'array',
        maxItems: 5,
        items: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['event', 'arc'] },
            id: { type: 'string' },
            name: { type: 'string', description: "An event's description, an arc's name." },
            field: { type: 'string', enum: ['timestamp', 'start_time', 'end_time'] },
            before: { type: 'string', description: 'The date as it reads now.' },
            after: { type: 'string', description: 'The date as the new calendar writes the same moment.' },
          },
          required: ['type', 'id', 'name', 'field', 'before', 'after'],
        },
      },
      writtenDates: {
        type: 'object',
        description: 'The other choice, `keepDates: "written"`.',
        properties: {
          possible: { type: 'boolean' },
          moved: { type: 'integer', description: 'How many dates would move on the timeline.' },
          problemCount: { type: 'integer' },
          problems: {
            type: 'array',
            maxItems: 5,
            description:
              'Why it is not possible: a date the new calendar lacks, a cause that would come after its effect, an arc that would end before it starts, an event or an arc that would leave its arc.',
            items: {
              type: 'object',
              properties: {
                type: { type: 'string', enum: ['event', 'arc', 'link'] },
                id: { type: 'string' },
                message: { type: 'string' },
              },
              required: ['type', 'id', 'message'],
            },
          },
        },
        required: ['possible', 'moved', 'problemCount', 'problems'],
      },
    },
    required: ['dates', 'changed', 'events', 'arcs', 'examples', 'writtenDates'],
  },
  BranchGraphRequest: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      description: { type: 'string' },
      version: {
        type: 'integer',
        minimum: 0,
        description:
          'The version of the graph the branch starts from, as `GET /api/graphs/:id/versions` numbers them; the newest when absent. It is recorded as the `branchPoint`, where a later merge starts.',
      },
    },
    required: ['name'],
  },
  PermanentDeletionRequest: {
    type: 'object',
    properties: {
      name: { type: 'string', description: "The graph's name, as it is written, to confirm it is the right one." },
    },
    required: ['name'],
  },
  CopyGraphRequest: {
    type: 'object',
    properties: {
      targetName: { type: 'string', description: 'The name of the new graph.' },
      description: { type: 'string' },
      sourceGraphId: {
        type: 'string',
        description: 'The graph to copy. Without it the active graph is copied. The key must be allowed to read it.',
      },
      copyType: {
        type: 'string',
        enum: ['full', 'time_range', 'filtered'],
        description: '`full` by default; a `timeRange` or a `filter` needs its own type.',
      },
      timeRange: {
        type: 'object',
        description:
          "Required for a `time_range` copy: the range to keep, read with the source graph's calendars; an end without a time is the last moment it names.",
        properties: { start: { type: 'string' }, end: { type: 'string' } },
        required: ['start', 'end'],
      },
      filter: {
        type: 'object',
        description:
          'Required for a `filtered` copy: what to keep. At least one must be given, and one not listed here is a 400. An event is kept when any of actors and targets names it, with the arcs it is in and those above them.',
        additionalProperties: false,
        properties: {
          actors: { type: 'array', items: { type: 'string' } },
          targets: { type: 'array', items: { type: 'string' } },
          arcLevels: { type: 'array', items: { type: 'integer' }, description: 'Keep the arcs of these levels.' },
          minConfidence: {
            type: 'number',
            minimum: 0,
            maximum: 1,
            description:
              'Leave out the causal links less sure than this (a link that records no confidence counts as 0.7). Given alone, every event and arc is kept.',
          },
        },
      },
    },
    required: ['targetName'],
  },
  CopyProgress: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The copy, named by the graph it makes.' },
      jobId: { type: 'string' },
      name: { type: 'string' },
      status: { type: 'string', enum: ['in_progress', 'completed', 'failed', 'cancelled'] },
      progress: { type: 'number' },
      cancelling: {
        type: 'boolean',
        description: 'Present (true) while a cancelled copy is stopping; it then reads `cancelled`.',
      },
      created_at: { type: 'string', format: 'date-time' },
      completed_at: { type: 'string', format: 'date-time' },
      duration: { type: 'number', description: 'How long the copy took, in milliseconds.' },
      error_message: { type: 'string', description: 'Why a failed copy failed; it was removed.' },
      sourceGraphId: { type: 'string' },
      targetGraphId: { type: 'string' },
      copiedNodes: { type: 'integer' },
      copiedRelationships: { type: 'integer' },
      skipped: {
        type: 'array',
        description:
          "Present when the copy's live store, built from its version, refused some of it (data the source's history holds but no write accepts): each by type, id and reason. A copy missing anything else fails.",
        items: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['event', 'arc', 'relationship'] },
            id: { type: 'string' },
            reason: { type: 'string' },
          },
        },
      },
    },
  },
  GraphVersion: {
    type: 'object',
    properties: {
      version: { type: 'integer' },
      parentVersion: { type: 'integer', nullable: true },
      operation: { type: 'string' },
      description: { type: 'string' },
      label: { type: 'string', description: 'A name the author gave this version.' },
      timestamp: { type: 'string', format: 'date-time' },
      userId: { type: 'string' },
      calendarChange: {
        type: 'object',
        description: "Set when the version changed the graph's calendars; null for none.",
        properties: {
          before: { type: 'object', nullable: true },
          after: { type: 'object', nullable: true },
        },
      },
    },
    required: ['version', 'operation', 'timestamp'],
  },
  StorageUse: {
    type: 'object',
    properties: {
      files: { type: 'integer' },
      bytes: { type: 'integer', description: 'The space the files take on disk, in bytes (whole blocks).' },
    },
    required: ['files', 'bytes'],
  },
  GraphStorage: {
    type: 'object',
    properties: {
      files: { type: 'integer' },
      bytes: {
        type: 'integer',
        description: 'The space all of it takes on disk, in bytes. Backups and export files are not counted.',
      },
      sharedBytes: {
        type: 'integer',
        description:
          'How much of `bytes` is in files with other hard links: those a branch shares with its original, or a ' +
          'backup made of links. Adding up several graphs counts these more than once, and deleting this graph does ' +
          'not free them while the other links are there.',
      },
      parts: {
        type: 'object',
        properties: {
          objects: { $ref: '#/components/schemas/StorageUse' },
          versions: { $ref: '#/components/schemas/StorageUse' },
          packs: { $ref: '#/components/schemas/StorageUse' },
          live: { $ref: '#/components/schemas/StorageUse' },
          other: { $ref: '#/components/schemas/StorageUse' },
        },
        description:
          '`objects`: the records, and the trees of recent versions. `versions`: the recent versions. `packs`: older ' +
          'versions, compressed. `live`: the graph as it is now (local mode). `other`: its metadata.',
      },
    },
    required: ['files', 'bytes', 'sharedBytes', 'parts'],
  },
  VersionLabelRequest: {
    type: 'object',
    properties: {
      label: { type: 'string', maxLength: 80, description: 'The name; empty clears it.' },
    },
    required: ['label'],
  },
  GraphData: {
    type: 'object',
    properties: {
      events: { type: 'array', items: { type: 'object' } },
      arcs: { type: 'array', items: { type: 'object' } },
      relationships: { type: 'array', items: { type: 'object' } },
      pressures: { type: 'array', items: { type: 'object' } },
      calendar: {
        ...WORLD_CALENDAR_SET_SCHEMA,
        nullable: true,
        description: 'The world calendars the graph had at that version, which its dates are in; null for none.',
      },
    },
  },
  BranchDivergence: {
    type: 'object',
    properties: {
      parentGraphId: { type: 'string' },
      parentVersion: {
        type: 'integer',
        nullable: true,
        description:
          'The version of the parent the branch is measured against: its branch point, or the head when that is not ' +
          'recorded or cannot be read.',
      },
      version: { type: 'integer', nullable: true, description: 'The version of the branch.' },
      first: {
        type: 'object',
        nullable: true,
        description:
          'The earliest event that happens otherwise (its description, actor, target or time), added or removed; null ' +
          'when the branch has made no such change. A moved event is dated where the branch has it. A date that only ' +
          'a change of calendar put at another moment is no change.',
        properties: {
          from: {
            type: 'object',
            nullable: true,
            description: 'The event where the branch began; null for one it added.',
          },
          to: {
            type: 'object',
            nullable: true,
            description: 'The event as the branch has it; null for one it removed.',
          },
        },
        required: ['from', 'to'],
      },
      onlyInBranch: {
        type: 'array',
        items: { type: 'string' },
        description: 'The ids of the events the branch has and the parent, as it is now, does not.',
      },
      onlyInParent: { type: 'array', items: { type: 'string' }, description: 'The same, the other way round.' },
      unreadable: {
        type: 'array',
        items: {
          type: 'object',
          properties: { type: { type: 'string', enum: ['event'] }, id: { type: 'string' } },
          required: ['type', 'id'],
        },
        description: 'The changed events whose records cannot be read, and which were not compared.',
      },
    },
    required: ['parentGraphId', 'parentVersion', 'version', 'first', 'onlyInBranch', 'onlyInParent', 'unreadable'],
  },
  MergeRequest: {
    type: 'object',
    properties: {
      sourceGraphId: { type: 'string' },
      conflictResolution: {
        type: 'string',
        enum: ['keep-target', 'keep-source', 'manual'],
        description:
          'How conflicts are settled: one side for all of them, or `manual` (when left out), each by its entry in ' +
          '`manualResolutions` (one without an entry refuses the merge). It decides conflicts only; what one side changed ' +
          'applies whatever it is.',
      },
      manualResolutions: {
        type: 'object',
        description:
          'By `type:id` (`event:evt_1`): `keep-source`, `keep-target`, or `{ "strategy": "merged", "value": {…} }`, the ' +
          'fields to change on the target’s record. Dates are read as in every other request. An entry for a record ' +
          'that is not in conflict takes or declines that change.',
      },
      dryRun: { type: 'boolean', description: 'Report what the merge would do, and write nothing.' },
      afterWrites: {
        type: 'boolean',
        description:
          'With `dryRun`: answer only once the changes to the target that are under way are done (503 `GRAPH_BUSY` while ' +
          'they are not). For a merge whose answer was lost: `upToDate` then says whether it was made.',
      },
      expectedTargetVersion: {
        type: 'integer',
        nullable: true,
        description:
          'The `targetVersion` of the preview the choices were made on (null for a graph with no version). When the graph ' +
          'has moved on, nothing is merged: 409 `MERGE_STALE`, with a new preview.',
      },
      expectedSourceVersion: { type: 'integer', nullable: true, description: 'The same, for `sourceVersion`.' },
    },
    required: ['sourceGraphId'],
  },
  MergeReport: {
    type: 'object',
    description: 'What a merge found and does; beside the merged graph in a 200, and beside the error in a 409.',
    properties: {
      success: { type: 'boolean' },
      dryRun: { type: 'boolean' },
      stale: { type: 'boolean', description: 'A graph was not at the version expected; the rest is a new preview.' },
      upToDate: { type: 'boolean', description: 'The target has merged this version of the source already.' },
      newVersion: {
        type: 'integer',
        description: 'The version the merge made; absent when there was nothing to merge.',
      },
      mode: {
        type: 'string',
        enum: ['three-way', 'two-way'],
        description:
          '`two-way` when the graphs have no version in common: every difference is a conflict and nothing is deleted.',
      },
      base: {
        type: 'array',
        nullable: true,
        description: 'The version both sides are compared with (seldom more than one); null for a two-way merge.',
        items: {
          type: 'object',
          properties: { graphId: { type: 'string' }, version: { type: 'integer' } },
        },
      },
      targetVersion: { type: 'integer', nullable: true, description: 'The target’s head, as compared.' },
      sourceVersion: { type: 'integer', nullable: true, description: 'The source’s head, as compared.' },
      summary: {
        type: 'object',
        description:
          'How many of each kind (`event`, `arc`, `relationship`, `pressure`) are `added`, `modified` and `deleted`.',
      },
      changes: {
        type: 'array',
        description: 'Each change the merge makes to the target. An open conflict counts as keeping the target’s side.',
        items: {
          type: 'object',
          properties: {
            entityType: { type: 'string', enum: ['event', 'arc', 'relationship', 'pressure'] },
            entityId: { type: 'string' },
            change: { type: 'string', enum: ['added', 'modified', 'deleted'] },
            label: { type: 'string' },
          },
        },
      },
      conflicts: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            entityType: { type: 'string', enum: ['event', 'arc', 'relationship', 'pressure'] },
            entityId: { type: 'string' },
            reason: {
              type: 'string',
              enum: ['both-changed', 'both-added', 'source-deleted', 'target-deleted', 'differs'],
            },
            sourceVersion: { type: 'object', nullable: true, description: 'Null when the source deleted it.' },
            targetVersion: { type: 'object', nullable: true, description: 'Null when the target deleted it.' },
            baseVersion: {
              type: 'object',
              description: 'The record before either side changed it, when that is known.',
            },
            dependents: {
              type: 'array',
              description:
                'What the other side added to a deleted event or arc since: links, or events and arcs in it.',
              items: { type: 'object' },
            },
            suggestedResolution: { type: 'string' },
          },
        },
      },
      anomalies: {
        type: 'array',
        description:
          'What would not hold together in the result, `invalid_export` (the importer would refuse the graph’s export) ' +
          'among them. No choice of side overrides one; the merge is refused while there is any.',
        items: {
          type: 'object',
          properties: {
            type: { type: 'string' },
            message: { type: 'string' },
            details: { type: 'object' },
          },
        },
      },
      warnings: {
        type: 'array',
        description: 'What to know before merging; none stops it.',
        items: {
          type: 'object',
          properties: {
            code: {
              type: 'string',
              enum: ['UNRELATED_HISTORIES', 'CALENDAR_MISMATCH', 'TARGET_ALREADY_INVALID', 'HISTORY_INCOMPLETE'],
            },
            message: { type: 'string' },
          },
        },
      },
    },
  },
  RestoredEvent: {
    type: 'object',
    properties: {
      event: { $ref: '#/components/schemas/Event' },
      links: { type: 'array', items: { type: 'string' }, description: 'The ids of the links that came back.' },
      lostLinks: {
        type: 'array',
        description: 'The links that could not come back, and why.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            causeEventId: { type: 'string' },
            effectEventId: { type: 'string' },
            reason: { type: 'string' },
          },
        },
      },
      releasedFromArc: {
        type: 'string',
        description: 'The arc the event was in, when that arc is gone or no longer covers its date.',
      },
      deletedInVersion: { type: 'integer' },
    },
    required: ['event', 'links', 'lostLinks', 'deletedInVersion'],
  },
  RestoredArc: {
    type: 'object',
    properties: {
      arc: { $ref: '#/components/schemas/Arc' },
      events: { type: 'array', items: { type: 'string' }, description: 'The ids of the events back in the arc.' },
      childArcs: { type: 'array', items: { type: 'string' }, description: 'The ids of the arcs back under it.' },
      leftEvents: {
        type: 'array',
        description: 'The events that were in it and stay as they are now, and why.',
        items: {
          type: 'object',
          properties: { id: { type: 'string' }, reason: { type: 'string' } },
          required: ['id', 'reason'],
        },
      },
      leftChildArcs: {
        type: 'array',
        description: 'The arcs that were under it and stay as they are now, and why.',
        items: {
          type: 'object',
          properties: { id: { type: 'string' }, reason: { type: 'string' } },
          required: ['id', 'reason'],
        },
      },
      releasedFromParent: {
        type: 'string',
        description: 'The arc it was under, when that arc is gone or no longer covers it: it is then top level.',
      },
      deletedInVersion: { type: 'integer' },
    },
    required: ['arc', 'events', 'childArcs', 'leftEvents', 'leftChildArcs', 'deletedInVersion'],
  },
  RestoredLink: {
    type: 'object',
    properties: {
      relationship: { $ref: '#/components/schemas/CausalRelationship' },
      deletedInVersion: { type: 'integer' },
    },
    required: ['relationship', 'deletedInVersion'],
  },
  Event: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      description: { type: 'string' },
      actor: { type: 'string' },
      target: { type: 'string' },
      timestamp: {
        type: 'string',
        format: 'date-time',
        description:
          'ISO 8601; a year beyond 0000-9999 is signed with six digits or more ("+300000-01-01T00:00:00.000Z").',
      },
      timestamp_ms: {
        type: 'string',
        pattern: '^-?[0-9]+$',
        description:
          'The same moment as exact milliseconds on the timeline (1970 is 0), a decimal string: JSON numbers round past 2^53.',
      },
      metadata: { type: 'object' },
    },
    required: ['id', 'description', 'actor', 'target', 'timestamp'],
  },
  WorldDate: {
    description:
      "A date to store. ISO 8601 (a position on the graph's timeline). In a graph with world calendars, also a date in the world's notation " +
      '("Thaw 4, 312 AR", "Thaw 312 AR" for a month, "312 AR" for a year; a time after a comma), or its fields. A month or a year records ' +
      "`metadata.datePrecision`; as an arc's end, a day, month or year without a time is its last moment. In such a graph, text that is " +
      'neither is refused (docs/specs/world-calendars.md, Req 14-18).',
    oneOf: [
      { type: 'string' },
      {
        type: 'object',
        description:
          'A date in one of the graph\'s calendars, as fields. `year` counts in `era` (a label, or "before"), or is the line year.',
        properties: {
          calendar: { type: 'string', description: "The calendar's id (the primary one when left out)" },
          era: { type: 'string' },
          year: { type: 'integer' },
          month: { oneOf: [{ type: 'string' }, { type: 'integer', minimum: 1 }] },
          day: { type: 'integer', minimum: 1 },
          hour: { type: 'integer', minimum: 0 },
          minute: { type: 'integer', minimum: 0 },
          second: { type: 'integer', minimum: 0 },
        },
        required: ['year'],
        additionalProperties: false,
      },
    ],
  },
  EventRequest: {
    type: 'object',
    properties: {
      description: { type: 'string', maxLength: TEXT_LIMITS.description },
      actor: { type: 'string', maxLength: TEXT_LIMITS.actor },
      target: { type: 'string', maxLength: TEXT_LIMITS.target },
      timestamp: { $ref: '#/components/schemas/WorldDate' },
      metadata: ENTITY_METADATA,
    },
    required: ['description', 'actor', 'target', 'timestamp'],
  },
  EventUpdate: {
    type: 'object',
    properties: {
      description: { type: 'string', maxLength: TEXT_LIMITS.description },
      actor: { type: 'string', maxLength: TEXT_LIMITS.actor },
      target: { type: 'string', maxLength: TEXT_LIMITS.target },
      timestamp: { $ref: '#/components/schemas/WorldDate' },
      metadata: ENTITY_METADATA,
    },
  },
  Arc: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      description: { type: 'string' },
      start_time: {
        type: 'string',
        format: 'date-time',
        description: 'ISO 8601, expanded beyond 0000-9999 (see Event.timestamp).',
      },
      end_time: { type: 'string', format: 'date-time' },
      start_time_ms: {
        type: 'string',
        pattern: '^-?[0-9]+$',
        description: 'The start as exact milliseconds on the timeline, a decimal string.',
      },
      end_time_ms: {
        type: 'string',
        pattern: '^-?[0-9]+$',
        description: 'The end as exact milliseconds on the timeline, a decimal string.',
      },
      level: { type: 'integer' },
    },
    required: ['id', 'name', 'start_time', 'end_time', 'level'],
  },
  ArcRequest: {
    type: 'object',
    properties: {
      name: { type: 'string', maxLength: TEXT_LIMITS.name },
      description: { type: 'string', maxLength: TEXT_LIMITS.description },
      start_time: { $ref: '#/components/schemas/WorldDate' },
      end_time: { $ref: '#/components/schemas/WorldDate' },
      level: {
        type: 'integer',
        description:
          'Optional: without it an arc with a parent sits one level below the parent, and one without is a root (0).',
      },
      parent_arc_id: { type: 'string', nullable: true },
      metadata: ENTITY_METADATA,
    },
    required: ['name', 'start_time', 'end_time'],
  },
  ArcUpdate: {
    type: 'object',
    properties: {
      name: { type: 'string', maxLength: TEXT_LIMITS.name },
      description: { type: 'string', maxLength: TEXT_LIMITS.description },
      start_time: { $ref: '#/components/schemas/WorldDate' },
      end_time: { $ref: '#/components/schemas/WorldDate' },
      level: { type: 'integer' },
      metadata: ENTITY_METADATA,
    },
  },
  CausalRelationship: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      cause_event_id: { type: 'string' },
      effect_event_id: { type: 'string' },
      weight: { type: 'number' },
      evidence: { type: 'string' },
      confidence: { type: 'number' },
      relationship_type: {
        type: 'string',
        enum: ['direct', 'indirect', 'contributory'],
      },
      metadata: {
        type: 'object',
        additionalProperties: true,
        description:
          "Free-form, as an event's. Only a link from an export document carries it; an import keeps it and an export writes it back out, absent when the link has none.",
      },
    },
    required: ['id', 'cause_event_id', 'effect_event_id'],
  },
  CausalLinkRequest: {
    type: 'object',
    properties: {
      causeEventId: { type: 'string' },
      effectEventId: { type: 'string' },
      relationship: {
        type: 'object',
        description:
          'Give the type as `type` or `relationship_type`, and the strength as `strength` or `weight`; one of each pair is required.',
        properties: {
          type: {
            type: 'string',
            enum: ['direct', 'indirect', 'contributory'],
            description: 'The kind of link. Alias: `relationship_type`.',
          },
          relationship_type: {
            type: 'string',
            enum: ['direct', 'indirect', 'contributory'],
            description: 'Alias of `type`; the name the link is stored under.',
          },
          strength: {
            type: 'number',
            minimum: 0,
            maximum: 1,
            description: 'How strongly the cause drives the effect, 0 to 1. Alias: `weight`.',
          },
          weight: {
            type: 'number',
            minimum: 0,
            maximum: 1,
            description: 'Alias of `strength`; the name the link is stored under.',
          },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
          evidence: {
            type: 'string',
            minLength: 1,
            pattern: '\\S',
            maxLength: TEXT_LIMITS.evidence,
            description:
              'Required. Why the link holds. Missing, empty or whitespace-only evidence is refused with a 400.',
          },
        },
        required: ['confidence', 'evidence'],
      },
    },
    required: ['causeEventId', 'effectEventId', 'relationship'],
  },
  CausalLinkUpdate: {
    type: 'object',
    properties: {
      causeEventId: { type: 'string' },
      effectEventId: { type: 'string' },
      id: {
        type: 'string',
        description:
          'Optional. The id of the link to change (from `GET /api/causal/relationships`). Without it the oldest link between the two events is changed. A link that is not between these two events in this graph is a 404.',
      },
      relationship: {
        type: 'object',
        description:
          'The fields to change. `evidence` may be changed but not taken away: an empty or whitespace-only value is refused with a 400.',
        properties: {
          type: { type: 'string', enum: ['direct', 'indirect', 'contributory'] },
          relationship_type: { type: 'string', enum: ['direct', 'indirect', 'contributory'] },
          weight: { type: 'number', minimum: 0, maximum: 1 },
          strength: { type: 'number', minimum: 0, maximum: 1, description: 'Another name for `weight`.' },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
          evidence: { type: 'string', minLength: 1, pattern: '\\S', maxLength: TEXT_LIMITS.evidence },
        },
      },
    },
    required: ['causeEventId', 'effectEventId'],
  },
  CausalLinkDelete: {
    type: 'object',
    properties: {
      causeEventId: { type: 'string' },
      effectEventId: { type: 'string' },
      id: {
        type: 'string',
        description:
          'The id of the link to remove, instead of its two events or beside them. Without it the oldest link between the two events is removed. A link that is not between the events given, or not in this graph, is a 404.',
      },
    },
    anyOf: [
      { required: ['causeEventId', 'effectEventId'] },
      {
        required: ['id'],
        // A link's id alone, not one end of its pair: part of a pair is ambiguous.
        not: { anyOf: [{ required: ['causeEventId'] }, { required: ['effectEventId'] }] },
      },
    ],
  },
  CausalSuggestion: {
    type: 'object',
    description:
      'A causal link the graph suggests. To accept it, create the link with `POST /api/causal/link`: ' +
      '`causeEventId` = `cause_event_id`, `effectEventId` = `effect_event_id`, and `relationship` = ' +
      '`{ type: suggested_relationship.relationship_type, strength: suggested_relationship.weight, ' +
      'confidence: suggested_relationship.confidence, evidence: reasoning }` (the route requires evidence). ' +
      'To decline it, `POST /api/causal/suggestions/feedback` with `rejected: true`.',
    properties: {
      cause_event_id: { type: 'string' },
      effect_event_id: { type: 'string' },
      suggested_relationship: {
        type: 'object',
        properties: {
          weight: { type: 'number', minimum: 0, maximum: 1 },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
          evidence: { type: 'string' },
          relationship_type: { type: 'string', enum: ['direct', 'indirect', 'contributory'] },
        },
        required: ['weight', 'confidence', 'evidence', 'relationship_type'],
      },
      reasoning: { type: 'string', description: 'Why the link is suggested, in words.' },
    },
    required: ['cause_event_id', 'effect_event_id', 'suggested_relationship', 'reasoning'],
  },
  SuggestionFeedbackRequest: {
    type: 'object',
    description: 'Needs `rejected: true`, a `rating`, or both. Both events must be in the graph.',
    properties: {
      causeEventId: { type: 'string' },
      effectEventId: { type: 'string' },
      rejected: { type: 'boolean', description: 'Rejected: the pair is not suggested again in this graph.' },
      rating: { type: 'string', enum: ['helpful', 'not_helpful', 'needs_improvement'] },
      comment: { type: 'string', maxLength: 500 },
      improvementSuggestion: { type: 'string', maxLength: 500 },
    },
    required: ['causeEventId', 'effectEventId'],
  },
  SuggestionFeedback: {
    type: 'object',
    description:
      'What is kept for a suggested pair. Once rejected it stays rejected, whatever is said of it later, until ' +
      'the rejection is taken back (`DELETE /api/causal/suggestions/feedback`, which keeps the rating and ' +
      'comments) or the pair is forgotten (the same with `what=all`). A branch or full copy of the graph ' +
      'carries it; a partial copy, an export and an import do not.',
    properties: {
      causeEventId: { type: 'string' },
      effectEventId: { type: 'string' },
      rejected: { type: 'boolean' },
      rating: { type: 'string', enum: ['helpful', 'not_helpful', 'needs_improvement'] },
      comment: { type: 'string' },
      improvementSuggestion: { type: 'string' },
      createdAt: { type: 'string', format: 'date-time' },
      updatedAt: { type: 'string', format: 'date-time' },
    },
    required: ['causeEventId', 'effectEventId', 'rejected', 'createdAt', 'updatedAt'],
  },
  SuggestionFeedbackRemoved: {
    type: 'object',
    description: 'The pair whose feedback was taken back, and what is still kept about it.',
    properties: {
      causeEventId: { type: 'string' },
      effectEventId: { type: 'string' },
      remaining: {
        type: 'array',
        items: { $ref: '#/components/schemas/SuggestionFeedback' },
        description: 'The records still kept about the pair, either way round (none after `what=all`).',
      },
    },
    required: ['causeEventId', 'effectEventId', 'remaining'],
  },
  InferredPressure: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'No two pressures of one answer share an id.' },
      description: {
        type: 'string',
        description:
          'As it was put when kept. The text the detection writes names the time its events span, so it follows the events a kept pressure still rests on.',
      },
      confidence_score: { type: 'number' },
      pressure_type: {
        type: 'string',
        enum: ['economic', 'social', 'environmental', 'political'],
      },
      // The evidence as display strings, the ids of the events the inference
      // rests on, and the period it was inferred over.
      evidence: { type: 'array', items: { type: 'string' } },
      evidence_event_ids: { type: 'array', items: { type: 'string' } },
      time_range: {
        type: 'object',
        properties: {
          start: { type: 'string', format: 'date-time' },
          end: { type: 'string', format: 'date-time' },
        },
      },
      affected_arc_ids: { type: 'array', items: { type: 'string' }, description: 'The arcs it acts on.' },
      status: {
        type: 'string',
        enum: ['kept', 'suggested'],
        description: '`kept`: a record of the graph. `suggested`: found by rule just now, stored nowhere.',
      },
      tentative: {
        type: 'boolean',
        description: 'Only suggested, or kept with a confidence below 0.5 or with none of its events left.',
      },
    },
    required: [
      'id',
      'description',
      'confidence_score',
      'pressure_type',
      'evidence',
      'evidence_event_ids',
      'affected_arc_ids',
      'status',
      'tentative',
    ],
  },
  KeepPressureRequest: {
    type: 'object',
    properties: {
      id: {
        type: 'string',
        description: 'Left out, one made from its type and events: the id the suggestion has.',
      },
      description: { type: 'string' },
      confidence_score: { type: 'number', minimum: 0, maximum: 1 },
      pressure_type: { type: 'string', enum: ['economic', 'social', 'environmental', 'political'] },
      evidence_event_ids: { type: 'array', items: { type: 'string' }, minItems: 1 },
      affected_arc_ids: { type: 'array', items: { type: 'string' } },
    },
    required: ['description', 'confidence_score', 'pressure_type', 'evidence_event_ids'],
  },
  RestoredPressure: {
    type: 'object',
    properties: {
      pressure: { $ref: '#/components/schemas/InferredPressure' },
      deletedInVersion: { type: 'integer' },
    },
    required: ['pressure', 'deletedInVersion'],
  },
  ExportRequest: {
    type: 'object',
    properties: {
      graphId: { type: 'string' },
      format: {
        type: 'string',
        enum: ['json', 'readable', 'html'],
        description:
          'The file to make: the export document (the default, and the only one that can be imported), a document to read as Markdown, or that document as a page that prints well. `includeProvenance` and `embedReferences` are for `json` only: 400 with another.',
      },
      scope: { type: 'string', enum: ['full', 'filtered'] },
      filters: {
        type: 'object',
        description:
          'Required for `filtered`, refused for `full`. At least one must be given, and one not listed here is a 400; an event must satisfy each. An event comes with the arcs it is in.',
        additionalProperties: false,
        properties: {
          timeRange: {
            type: 'object',
            description: 'ISO 8601; an end left out is open.',
            properties: { start: { type: 'string' }, end: { type: 'string' } },
          },
          actors: { type: 'array', items: { type: 'string' } },
          targets: { type: 'array', items: { type: 'string' } },
          arcIds: { type: 'array', items: { type: 'string' } },
          eventIds: { type: 'array', items: { type: 'string' } },
        },
      },
      includeProvenance: { type: 'boolean' },
      embedReferences: { type: 'boolean' },
      version: { type: 'integer' },
      webhook: { type: 'string', description: 'The URL to POST the result to when the job ends.' },
      webhookSecret: {
        type: 'string',
        minLength: 16,
        maxLength: 256,
        writeOnly: true,
        description:
          'What to sign the webhook with (HMAC-SHA256), as printable ASCII without spaces. Left out, the server makes one and returns it once, in this answer.',
      },
    },
    required: ['scope'],
  },
  ExportCounts: {
    type: 'object',
    properties: {
      events: { type: 'integer' },
      arcs: { type: 'integer' },
      relationships: { type: 'integer' },
      pressures: { type: 'integer' },
      unreadable: {
        type: 'integer',
        description:
          'How many records of the graph could not be read (a damaged or missing file), so that the export does not have them. Left out when all could be read.',
      },
    },
    required: ['events', 'arcs', 'relationships', 'pressures'],
  },
  ExportDocument: {
    type: 'object',
    properties: {
      version: { type: 'string' },
      metadata: {
        type: 'object',
        description:
          'Provenance and integrity. `checksum` is the SHA-256 of the serialised `data` section exactly as written.',
      },
      data: {
        type: 'object',
        properties: {
          events: { type: 'array', items: { type: 'object' } },
          arcs: { type: 'array', items: { type: 'object' } },
          causalRelationships: {
            type: 'array',
            description:
              'The causal links. A link may carry optional free-form `metadata`, as an event or an arc does; it is kept on import and written back on export.',
            items: {
              type: 'object',
              properties: {
                metadata: {
                  type: 'object',
                  additionalProperties: true,
                  description:
                    "Free-form, as an event's. Absent when the link has none; an import leaves out anything that is not an object, with a warning.",
                },
              },
              additionalProperties: true,
            },
          },
          inferredPressures: { type: 'array', items: { type: 'object' } },
          crossGraphRefs: { type: 'array', items: { type: 'object' } },
        },
        additionalProperties: true,
      },
      provenance: { type: 'object' },
    },
    required: ['version', 'metadata', 'data'],
  },

  ImportJob: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      status: { type: 'string' },
      progress: { type: 'number' },
      progressMessage: { type: 'string' },
      records: {
        type: 'object',
        description: 'While its records are being written: how many of them are.',
        properties: { done: { type: 'integer' }, total: { type: 'integer' } },
      },
      cancellable: {
        type: 'boolean',
        description:
          'Whether a cancel would still stop it: false once it is saving its result, once a cancel was asked for, and once it has ended.',
      },
      cancelling: { type: 'boolean', description: 'A cancel was asked for, and it has not stopped yet.' },
      result: {
        type: 'object',
        properties: {
          imported: { $ref: '#/components/schemas/ImportCounts', description: '`created` and `updated` together.' },
          created: { $ref: '#/components/schemas/ImportCounts' },
          updated: { $ref: '#/components/schemas/ImportCounts' },
          skipped: { $ref: '#/components/schemas/ImportCounts' },
          deleted: { $ref: '#/components/schemas/ImportCounts' },
          warnings: { type: 'array', items: { type: 'object' } },
          warningGroups: { $ref: '#/components/schemas/ImportWarningGroups' },
        },
      },
      error: { type: 'string' },
    },
  },

  BatchResult: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      created: {
        type: 'array',
        items: { type: 'string' },
        description: 'The ids of the entities made (of a link, its two event ids joined by `_`).',
      },
      failed: {
        type: 'array',
        description:
          'Every item that was not made, by its index in the request, with why: refused, skipped (`onError: "skip"`) or left out by `validation: "lenient"`. `success` is true only when it is empty.',
        items: {
          type: 'object',
          properties: { index: { type: 'integer' }, error: { type: 'string' } },
          required: ['index', 'error'],
        },
      },
      validationWarnings: {
        type: 'array',
        items: {
          type: 'object',
          properties: { index: { type: 'integer' }, warning: { type: 'string' } },
          required: ['index', 'warning'],
        },
      },
    },
    required: ['success', 'created', 'failed'],
  },
  ApiKey: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      keyPrefix: { type: 'string' },
      permissions: { type: 'array', items: { type: 'string' } },
      allowedGraphs: { $ref: '#/components/schemas/ApiKeyAllowedGraphs' },
      rateLimit: { $ref: '#/components/schemas/ApiKeyRateLimit' },
      rateLimitExempt: {
        type: 'boolean',
        description: "True for the server's own key (ADMIN_API_KEY), which is not rate limited.",
      },
      createdAt: { type: 'string', format: 'date-time' },
      createdBy: {
        type: 'string',
        description: 'The id of the key that created this one. Absent on older keys, and from /api/keys/me.',
      },
      lastUsedAt: { type: 'string', format: 'date-time' },
      isActive: {
        type: 'boolean',
        description: 'False once the key is revoked. An expired key is still true: see expiresAt.',
      },
      revokedAt: { type: 'string', format: 'date-time' },
      expiresAt: { type: 'string', format: 'date-time' },
    },
  },
  ApiKeyUsage: {
    type: 'object',
    required: ['keyId', 'rateLimit', 'currentUsage'],
    properties: {
      keyId: { type: 'string' },
      rateLimit: { $ref: '#/components/schemas/ApiKeyRateLimit' },
      rateLimitExempt: {
        type: 'boolean',
        description:
          "True for the app's own key, the one configured as ADMIN_API_KEY: it is not rate limited on any route and holds any number of streams, so its currentUsage windows are always empty and rateLimit is not applied. Every other key, admin permission or not, is limited.",
      },
      currentUsage: {
        type: 'object',
        required: ['minute', 'hour', 'day'],
        properties: {
          minute: { $ref: '#/components/schemas/ApiKeyUsageWindow' },
          hour: { $ref: '#/components/schemas/ApiKeyUsageWindow' },
          day: { $ref: '#/components/schemas/ApiKeyUsageWindow' },
        },
      },
      history: {
        type: 'array',
        description:
          'The requests counted in each clock hour (UTC) of the last 24, oldest first and the ' +
          'current hour last; an hour with none reads 0. Kept with the rate-limit counters, so a ' +
          'key the rate limiter does not count (rateLimitExempt) reads all zeros.',
        items: {
          type: 'object',
          required: ['start', 'count'],
          properties: {
            start: { type: 'integer', description: 'When the hour starts (epoch ms).' },
            count: { type: 'integer' },
          },
        },
      },
    },
  },
  ApiKeyRateLimit: {
    type: 'object',
    required: ['requestsPerMinute', 'requestsPerHour', 'requestsPerDay', 'batchSizeLimit', 'concurrentStreams'],
    properties: {
      requestsPerMinute: { type: 'integer' },
      requestsPerHour: { type: 'integer' },
      requestsPerDay: { type: 'integer' },
      batchSizeLimit: { type: 'integer' },
      concurrentStreams: { type: 'integer' },
    },
  },
  ApiKeyUsageWindow: {
    type: 'object',
    required: ['count', 'resetAt'],
    properties: {
      count: { type: 'integer' },
      resetAt: {
        type: 'integer',
        nullable: true,
        description:
          'When the window resets, or null when no window is running -- the ' +
          'key was never used, or the window it used has ended.',
      },
    },
  },
  CreateApiKeyResponse: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      key: { type: 'string' },
      permissions: { type: 'array', items: { type: 'string' } },
      allowedGraphs: { $ref: '#/components/schemas/ApiKeyAllowedGraphs' },
      rateLimit: { type: 'object' },
      createdAt: { type: 'string', format: 'date-time' },
      expiresAt: { type: 'string', format: 'date-time' },
    },
    required: ['id', 'key'],
  },
  ApiKeyRequest: {
    type: 'object',
    description: 'A malformed or unknown field is a 400, and nothing is stored.',
    properties: {
      name: { type: 'string', minLength: 1 },
      permissions: { $ref: '#/components/schemas/ApiKeyPermissions' },
      allowedGraphs: { $ref: '#/components/schemas/ApiKeyAllowedGraphs' },
      rateLimit: { $ref: '#/components/schemas/ApiKeyRateLimitRequest' },
      expiresAt: { $ref: '#/components/schemas/ApiKeyExpiry' },
    },
    required: ['name', 'permissions'],
    additionalProperties: false,
  },
  ApiKeyExpiry: {
    type: 'string',
    format: 'date-time',
    nullable: true,
    description:
      'When the key stops working: ISO 8601, a day that exists, in the future, with its time zone (Z or an offset). A date alone is the start of that day in UTC. null is no expiry.',
  },
  ApiKeyPermissions: {
    type: 'array',
    minItems: 1,
    items: { type: 'string', enum: [...ALL_PERMISSIONS] },
  },
  ApiKeyAllowedGraphs: {
    description:
      'Every graph (`"*"`, the default), or a non-empty list of graph ids, matched exactly. ' +
      'A list may not contain an empty or whitespace-only id, nor `"*"` (send `"*"` itself for every graph).',
    oneOf: [
      { type: 'string', enum: ['*'] },
      { type: 'array', minItems: 1, items: { type: 'string', minLength: 1, pattern: '\\S' } },
    ],
  },
  ApiKeyRateLimitRequest: {
    type: 'object',
    description:
      'Any of the limits, each a positive integer; the ones left out keep their defaults (or, on update, their values).',
    additionalProperties: false,
    properties: {
      requestsPerMinute: { type: 'integer', minimum: 1 },
      requestsPerHour: { type: 'integer', minimum: 1 },
      requestsPerDay: { type: 'integer', minimum: 1 },
      batchSizeLimit: { type: 'integer', minimum: 1, description: "Never more than the server's 1000." },
      concurrentStreams: { type: 'integer', minimum: 1 },
    },
  },
  Job: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      type: { type: 'string' },
      status: { type: 'string' },
      progress: { type: 'number' },
      createdAt: { type: 'string', format: 'date-time' },
      result: {
        type: 'object',
        description: "What the job made. An export's file is fetched from `downloadUrl` once the job has completed.",
        properties: {
          downloadUrl: {
            type: 'string',
            description:
              'The path of the file, as `/api/export/jobs/{jobId}/download`: relative to the server it came from, ' +
              'in the status and in the webhook alike, so a webhook receiver joins it to the base URL it calls the API at.',
          },
          summary: {
            type: 'object',
            description:
              "What an export's file holds. The fields besides `graphId` and `scope` are absent on a job from before the server recorded them.",
            properties: {
              graphId: { type: 'string' },
              graphName: { type: 'string', description: "The graph's name when the file was made." },
              scope: { type: 'string', enum: ['full', 'filtered'] },
              format: { type: 'string', enum: ['json', 'readable', 'html'] },
              filters: { type: 'object', description: 'What a `filtered` export was asked for.' },
              calendar: {
                type: 'object',
                nullable: true,
                description: "With `filters`: the calendars of the file's dates, null for none.",
              },
              counts: { $ref: '#/components/schemas/ExportCounts' },
              size: { type: 'integer', description: 'The size of the file, in bytes.' },
              adjustments: {
                type: 'object',
                description: 'How many records of each kind were changed or left out so that the file can be imported.',
              },
            },
          },
          errors: { type: 'array', items: {} },
          warnings: { type: 'array', items: {} },
        },
      },
      error: { type: 'string' },
      webhookDeliveryStatus: {
        type: 'string',
        enum: ['pending', 'delivered', 'failed', 'abandoned'],
        description:
          "How the job's webhook went, apart from the job's own status. `abandoned`: the server stopped first. Absent when the job has no webhook.",
      },
      webhookDeliveryError: { type: 'string', description: 'Why the webhook was not delivered.' },
    },
  },
  ValidationReport: {
    type: 'object',
    properties: {
      valid: { type: 'boolean' },
      errors: { type: 'array', items: { type: 'object' } },
      warnings: { type: 'array', items: { type: 'object' } },
      warningGroups: { $ref: '#/components/schemas/ImportWarningGroups' },
    },
    required: ['valid'],
  },
  ExportCheckReport: {
    type: 'object',
    properties: {
      valid: { type: 'boolean' },
      errors: { type: 'array', items: { type: 'string' } },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    required: ['valid', 'errors', 'warnings'],
  },
  GraphValidationReport: {
    type: 'object',
    properties: {
      valid: { type: 'boolean' },
      errors: {
        type: 'object',
        description:
          'What a write or an import would refuse, by kind: `temporal` (dates, their order, an event outside its arc, ' +
          'an arc outside its parent), `causal` (a cause after its effect, a loop, a score out of range), `referential` ' +
          '(an event, an arc or a parent that is not there) and `data` (missing text, an unusable id or metadata).',
        properties: Object.fromEntries(
          ['temporal', 'causal', 'referential', 'data'].map((kind) => [
            kind,
            {
              type: 'array',
              items: {
                type: 'object',
                properties: { type: { type: 'string' }, message: { type: 'string' } },
                required: ['type', 'message'],
              },
            },
          ])
        ),
        required: ['temporal', 'causal', 'referential', 'data'],
      },
      warnings: { type: 'array', items: { type: 'object' } },
      suggestions: {
        type: 'object',
        properties: {
          missingArcs: { type: 'array', items: { type: 'object' } },
          missingRelationships: { type: 'array', items: { type: 'object' } },
        },
      },
    },
    required: ['valid', 'errors', 'warnings'],
  },
  IncrementalValidationReport: {
    type: 'object',
    properties: {
      valid: { type: 'boolean' },
      conflicts: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            type: {
              type: 'string',
              description:
                '`invalid_data`, `duplicate_id`, `missing_reference`, `temporal_containment`, `temporal_order` or ' +
                '`causal_cycle`.',
            },
            entityType: { type: 'string', enum: ['event', 'arc', 'relationship'] },
            entityId: { type: 'string' },
            message: { type: 'string' },
          },
          required: ['type', 'entityType', 'entityId', 'message'],
        },
      },
      wouldCreate: {
        type: 'object',
        properties: {
          events: { type: 'integer' },
          arcs: { type: 'integer' },
          relationships: { type: 'integer' },
        },
      },
    },
    required: ['valid', 'conflicts', 'wouldCreate'],
  },
  CausalLinkCheck: {
    type: 'object',
    properties: {
      cause: { $ref: '#/components/schemas/Event' },
      effect: { $ref: '#/components/schemas/Event' },
      relationship: { type: 'object' },
      validation: {
        type: 'object',
        properties: {
          isValid: { type: 'boolean' },
          errors: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['isValid', 'errors', 'warnings'],
      },
    },
    required: ['cause', 'effect', 'validation'],
  },
  EventPlacementCheck: {
    type: 'object',
    properties: {
      event: { $ref: '#/components/schemas/Event' },
      validations: {
        type: 'array',
        description: 'One for each arc asked about, in order.',
        items: {
          type: 'object',
          properties: {
            arc: { $ref: '#/components/schemas/Arc' },
            isValid: { type: 'boolean' },
            message: { type: 'string', description: 'Why not, when it is not valid.' },
            timestamp: { type: 'string' },
            arcTimeRange: { $ref: '#/components/schemas/TimeRange' },
          },
          required: ['arc', 'isValid'],
        },
      },
      overallValid: { type: 'boolean' },
    },
    required: ['event', 'validations', 'overallValid'],
  },
  ArcNestingCheck: {
    type: 'object',
    properties: {
      parent: { $ref: '#/components/schemas/Arc' },
      child: { $ref: '#/components/schemas/Arc' },
      isValid: { type: 'boolean' },
      message: { type: 'string', description: 'Why not, when it is not valid.' },
      parentTimeRange: { $ref: '#/components/schemas/TimeRange' },
      childTimeRange: { $ref: '#/components/schemas/TimeRange' },
    },
    required: ['parent', 'child', 'isValid'],
  },
  CausalCycle: {
    type: 'object',
    properties: {
      events: { type: 'array', items: { type: 'string' }, description: 'The ids around the loop.' },
      relationships: { type: 'array', items: { type: 'object' } },
      paradox_severity: { type: 'number' },
    },
    required: ['events', 'relationships', 'paradox_severity'],
  },
  TemporalGaps: {
    type: 'object',
    properties: {
      gaps: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            start: { type: 'string' },
            end: { type: 'string', description: 'The first moment after the gap.' },
            durationMs: { type: 'number' },
            previous: { $ref: '#/components/schemas/TemporalGapEdge' },
            next: { $ref: '#/components/schemas/TemporalGapEdge' },
          },
          required: ['start', 'end', 'durationMs', 'previous', 'next'],
        },
      },
    },
    required: ['gaps'],
  },
  TemporalGapEdge: {
    type: 'object',
    nullable: true,
    description: 'The event or arc at that side of the gap; null where the gap meets the end of the range.',
    properties: {
      id: { type: 'string' },
      name: { type: 'string', description: "The event's description, or the arc's name." },
    },
    required: ['id', 'name'],
  },
  CompletenessReport: {
    type: 'object',
    properties: {
      gaps: {
        type: 'object',
        properties: {
          temporalGaps: { type: 'array', items: { type: 'object' } },
          actorGaps: { type: 'array', items: { type: 'object' } },
          causalGaps: { type: 'array', items: { type: 'object' } },
        },
      },
      overallCompleteness: { type: 'number' },
      suggestions: { type: 'array', items: { type: 'string' } },
    },
    required: ['gaps', 'overallCompleteness', 'suggestions'],
  },
  IngestPreview: {
    type: 'object',
    properties: {
      jobId: { type: 'string' },
      status: {
        type: 'string',
        description:
          "The job's status. `imported` means the entities are in a graph already, and the extraction is empty.",
      },
      extraction: {
        type: 'object',
        properties: {
          events: { type: 'array', items: { type: 'object' } },
          arcs: { type: 'array', items: { type: 'object' } },
          relationships: { type: 'array', items: { type: 'object' } },
          sources: { type: 'array', items: { type: 'object' } },
          overallConfidence: { type: 'number' },
          skippedSentences: { type: 'integer', description: 'Text extraction: sentences with no recognised date.' },
          skippedSentenceTexts: { type: 'array', items: { type: 'string' } },
          llmError: {
            type: 'string',
            description:
              "Why the configured language model's answer was not used, or not all of it (a refused request, an answer cut off at the token limit, a refusal): the extraction kept the pattern reading, or the model's events without its links. Absent when the model answered or none is configured.",
          },
          droppedRows: {
            type: 'object',
            description:
              'Wikidata: results of the query that became no event, counted by reason. Absent when none were left out.',
            properties: {
              total: {
                type: 'integer',
                description: 'Results left out (one per binding, so one per place of an item).',
              },
              reasons: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    reason: {
                      type: 'string',
                      enum: [
                        'no-date',
                        'unreadable',
                        'before-timeline',
                        'after-timeline',
                        'outside-range',
                        'below-confidence',
                      ],
                    },
                    count: { type: 'integer' },
                    items: { type: 'integer', description: 'Distinct Wikidata items among the results.' },
                    itemIds: { type: 'array', items: { type: 'string' }, description: 'The first ten item ids.' },
                    description: { type: 'string' },
                  },
                  required: ['reason', 'count', 'items', 'itemIds', 'description'],
                },
              },
            },
            required: ['total', 'reasons'],
          },
        },
      },
      validationIssues: { type: 'array', items: { type: 'object' } },
    },
  },
  Error: {
    type: 'object',
    description: 'The shape every route answers an error with (docs/api-integration.md, "Errors").',
    properties: {
      error: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            description:
              'What kind of error, for a program to branch on: VALIDATION_ERROR, NOT_FOUND, API_KEY_REQUIRED, ' +
              'KEY_INVALID, PERMISSION_DENIED, RATE_LIMITED, INVALID_JSON, INTERNAL_ERROR, ...',
          },
          message: { type: 'string' },
          details: { type: 'object' },
          retryAfter: { type: 'integer', description: 'Seconds to wait, on a 429.' },
          timestamp: { type: 'string', format: 'date-time' },
          path: { type: 'string' },
          requestId: { type: 'string', description: 'Quote it when reporting the error; the server logs it.' },
        },
        required: ['code', 'message'],
      },
      message: { type: 'string' },
    },
  },
  TimeRange: {
    type: 'object',
    description:
      'A span of time in a body. Every route that takes one takes `startTime`/`endTime`, and `start`/`end` as the ' +
      'same thing; a query string takes `startTime` and `endTime` as two parameters. Each bound is an ISO 8601 ' +
      "date or date and time (`1843-11-20` or `1843-11-20T14:30:00Z`), as the timeline's responses give one; a " +
      'day, a month or a year alone is the whole of it: its first moment as the start, its last as the end. In a ' +
      "graph with world calendars a bound may be a date in the world's notation, and an ISO month or year is refused.",

    // Not `format: date-time`, which a date alone (`1843-11-20`) does not meet: an ISO 8601 date or date and time.
    properties: {
      startTime: { type: 'string', description: 'An ISO 8601 date, or date and time.', example: '1843-11-20' },
      endTime: { type: 'string', description: 'An ISO 8601 date, or date and time.', example: '1843-11-20T14:30:00Z' },
      start: { type: 'string', description: 'Alias of `startTime`.' },
      end: { type: 'string', description: 'Alias of `endTime`.' },
    },
  },
  EventPlacementCheckRequest: {
    type: 'object',
    properties: {
      eventId: { type: 'string' },
      arcIds: { type: 'array', items: { type: 'string' }, description: 'The arcs the event should fall within.' },
    },
    required: ['eventId', 'arcIds'],
  },
  ArcNestingCheckRequest: {
    type: 'object',
    properties: {
      parentArcId: { type: 'string' },
      childArcId: { type: 'string' },
    },
    required: ['parentArcId', 'childArcId'],
  },
  ClusterAnalysisRequest: {
    type: 'object',
    description: 'The events to cluster: by id, or those within a time range. One of the two is required.',
    properties: {
      eventIds: { type: 'array', items: { type: 'string' } },
      timeRange: { $ref: '#/components/schemas/TimeRange' },
    },
  },
  PatternDetectionRequest: {
    type: 'object',
    properties: {
      timeRange: { $ref: '#/components/schemas/TimeRange' },
      actors: { type: 'array', items: { type: 'string' }, description: 'Only events with one of these actors.' },
      targets: { type: 'array', items: { type: 'string' }, description: 'Only events with one of these targets.' },
      minClusterSize: { type: 'integer', minimum: 1, default: 2 },
      minConfidence: { type: 'number', minimum: 0, maximum: 1, default: 0.3 },
    },
    required: ['timeRange'],
  },
  SimilarityRequest: {
    type: 'object',
    properties: {
      eventId: { type: 'string' },
      threshold: { type: 'number', minimum: 0, maximum: 1, default: 0.5 },
      limit: { type: 'integer', minimum: 1, default: 10 },
    },
    required: ['eventId'],
  },
  SimulationRequest: {
    type: 'object',
    properties: {
      anchorEventId: { type: 'string', description: 'The event the simulation continues from.' },
      seedContext: {
        type: 'string',
        description:
          'Recorded on every simulated event. It does not change what is generated (no language model is used).',
      },
      steps: { type: 'integer', minimum: 1 },
      stepDurationMs: { type: 'integer', minimum: 1, description: 'The time between steps, in milliseconds.' },
      aggressiveness: { type: 'number', minimum: 0, maximum: 1 },
      domain: { type: 'string', enum: ['political', 'military', 'economic', 'scientific', 'social', 'environmental'] },
      dryRun: { type: 'boolean', description: 'Answer the plan without writing anything.' },
      stream: {
        type: 'boolean',
        description: 'Answer each milestone as a server-sent event (as does `Accept: text/event-stream`).',
      },
    },
  },
  SuggestionEvent: {
    type: 'object',
    description: "An event to suggest from, in place of the graph's own.",
    properties: {
      id: { type: 'string' },
      description: { type: 'string' },
      actor: { type: 'string' },
      target: { type: 'string' },
      timestamp: { $ref: '#/components/schemas/WorldDate' },
    },
    required: ['id', 'description', 'actor', 'target', 'timestamp'],
  },
  RelationshipSuggestionRequest: {
    type: 'object',
    description: "Without `events`, the graph's own events.",
    properties: {
      events: { type: 'array', items: { $ref: '#/components/schemas/SuggestionEvent' } },
      options: {
        type: 'object',
        properties: {
          minConfidence: { type: 'number', minimum: 0, maximum: 1 },
          maxSuggestions: { type: 'integer', minimum: 1 },
          includeIndirect: { type: 'boolean' },
        },
      },
    },
  },
  ArcSuggestionRequest: {
    type: 'object',
    description: "Without `events`, the graph's own events.",
    properties: {
      events: { type: 'array', items: { $ref: '#/components/schemas/SuggestionEvent' } },
      options: {
        type: 'object',
        properties: {
          minClusterSize: { type: 'integer', minimum: 1 },
          temporalWindow: { type: 'string', description: "An ISO 8601 duration, such as 'P30D'." },
        },
      },
    },
  },
  PressureSuggestionRequest: {
    type: 'object',
    description: "Without `events`, the graph's own events.",
    properties: {
      events: { type: 'array', items: { $ref: '#/components/schemas/SuggestionEvent' } },
    },
  },
  GraphValidationRequest: {
    type: 'object',
    description: 'A graph to check, given whole in the body; nothing is read from or written to a stored graph.',
    properties: {
      events: { type: 'array', items: { $ref: '#/components/schemas/EventRequest' } },
      arcs: { type: 'array', items: { $ref: '#/components/schemas/ArcRequest' } },
      relationships: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            cause_event_id: { type: 'string' },
            effect_event_id: { type: 'string' },
            weight: { type: 'number', minimum: 0, maximum: 1 },
            confidence: { type: 'number', minimum: 0, maximum: 1 },
            relationship_type: { type: 'string', enum: ['direct', 'indirect', 'contributory'] },
          },
          required: ['cause_event_id', 'effect_event_id'],
        },
      },
      checks: {
        type: 'array',
        items: { type: 'string', enum: ['temporal', 'causal', 'referential', 'data', 'all'] },
        description: "Which checks to run; `['all']` when left out.",
      },
    },
  },
  IngestApproveRequest: {
    type: 'object',
    description: 'What to keep of a reviewed ingestion, and where to put it.',
    properties: {
      graphName: {
        type: 'string',
        description:
          'Write into a new graph of this name instead of the X-Graph-Id one (not both). Needs `write:graphs`; the graph is removed if the import fails.',
      },
      approvedEventIds: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Only these events; left out, those staged as selected; empty, none. An unknown id, or nothing chosen, is a 400 and leaves the job in review.',
      },
      approvedArcIds: { type: 'array', items: { type: 'string' } },
      approvedRelationshipIds: { type: 'array', items: { type: 'string' } },
      edits: {
        type: 'object',
        description: 'Changes to extracted items before they are kept, by their temporary id.',
        additionalProperties: {
          type: 'object',
          properties: {
            description: { type: 'string' },
            actor: { type: 'string' },
            target: { type: 'string' },
            timestamp: { type: 'string' },
            name: { type: 'string' },
            start_time: { type: 'string' },
            end_time: { type: 'string' },
            level: { type: 'integer' },
            confidence: { type: 'number' },
            selected: { type: 'boolean' },
          },
        },
      },
      targetGraphId: { type: 'string' },
      mode: { type: 'string', enum: ['merge', 'replace', 'create-new'] },
      conflictResolution: { type: 'string', enum: ['skip', 'overwrite', 'rename'] },
      confirmReimport: {
        type: 'boolean',
        description:
          'Approve a job whose earlier import was cut off by a restart (`interrupted`) and may already be in the graph.',
      },
    },
  },
  Suggestions: {
    type: 'object',
    description: 'A set of suggestions.',
    properties: {
      suggestions: { type: 'array', items: { type: 'object' } },
      truncated: {
        type: 'boolean',
        description:
          'Relationship suggestions only: the graph has more pairs within 30 days of one another than one scan ' +
          'evaluates (500,000), so an even sample of them, spread over the whole timeline, was evaluated; better ' +
          'suggestions may lie among the pairs it skipped.',
      },
    },
  },
  ArcEvents: {
    type: 'object',
    properties: {
      arc: { $ref: '#/components/schemas/Arc' },
      events: { type: 'array', items: { $ref: '#/components/schemas/Event' } },
    },
  },
  ArcChildren: {
    type: 'object',
    properties: {
      parent: { $ref: '#/components/schemas/Arc' },
      children: { type: 'array', items: { $ref: '#/components/schemas/Arc' } },
    },
  },
  EventRelationships: {
    type: 'object',
    properties: {
      event: { $ref: '#/components/schemas/Event' },
      relationships: { type: 'object' },
    },
  },
  ActorSummary: {
    type: 'object',
    description: 'A name the graph’s events give as actor or target.',
    properties: {
      name: { type: 'string' },
      events: { type: 'integer', description: 'The events it is the actor or the target of (once each).' },
      asActor: { type: 'integer' },
      asTarget: { type: 'integer' },
      first: { type: 'string', format: 'date-time', description: 'The moment of its first event.' },
      last: { type: 'string', format: 'date-time', description: 'The moment of its last event.' },
    },
    required: ['name', 'events', 'asActor', 'asTarget', 'first', 'last'],
  },
  EventPeriods: {
    type: 'object',
    description: 'How the events that match lie in time.',
    properties: {
      total: { type: 'integer', description: 'The events that match.' },
      first: {
        type: 'string',
        nullable: true,
        format: 'date-time',
        description: 'The moment of the first; null when none matches.',
      },
      last: { type: 'string', nullable: true, format: 'date-time', description: 'The moment of the last.' },
      periods: {
        type: 'array',
        description:
          'The periods that hold an event, oldest first; one with none is left out. All are of one length, in whole ' +
          'milliseconds, laid end to end from `first`.',
        items: {
          type: 'object',
          properties: {
            start: { type: 'string', format: 'date-time' },
            end: {
              type: 'string',
              format: 'date-time',
              description: 'Where the period ends; an event at it is in the next.',
            },
            count: { type: 'integer' },
          },
          required: ['start', 'end', 'count'],
        },
      },
    },
    required: ['total', 'first', 'last', 'periods'],
  },
  CausalGraphPart: {
    type: 'object',
    description: 'A part of a causal graph: some of its events, oldest first, and every link between two of them.',
    properties: {
      events: { type: 'array', items: { $ref: '#/components/schemas/Event' } },
      relationships: { type: 'array', items: { $ref: '#/components/schemas/CausalRelationship' } },
      focus: {
        type: 'array',
        items: { type: 'string' },
        description: 'A neighbourhood: the focus events the graph holds.',
      },
      missing: {
        type: 'array',
        items: { type: 'string' },
        description: 'A neighbourhood: the focus ids no event of the graph has.',
      },
      depth: { type: 'integer' },
      limit: { type: 'integer' },
      complete: {
        type: 'boolean',
        description:
          'A neighbourhood: every event within `depth` links of the focus is here (false when `limit` cut it short). ' +
          'An overview: every event of the graph is here.',
      },
      linksOut: {
        type: 'object',
        additionalProperties: { type: 'integer' },
        description: 'By event id, how many of its links lead to an event not here (events with none are left out).',
      },
      totals: {
        type: 'object',
        properties: { events: { type: 'integer' }, relationships: { type: 'integer' } },
        description: 'How many events and links the whole graph holds.',
      },
    },
    required: ['events', 'relationships', 'complete', 'linksOut', 'totals'],
  },
  ApiKeyList: {
    type: 'object',
    properties: {
      keys: { type: 'array', items: { $ref: '#/components/schemas/ApiKey' } },
      pagination: { type: 'object' },
    },
  },
  ExportJobCreated: {
    type: 'object',
    properties: {
      jobId: { type: 'string' },
      estimatedSize: { type: 'number' },
      estimatedTime: { type: 'number' },
      webhookSecret: {
        type: 'string',
        description:
          "The secret the server made to sign this job's webhook, shown only here. Absent when the request gave one.",
      },
    },
    required: ['jobId'],
  },
  IncrementalValidationRequest: {
    type: 'object',
    properties: {
      graphId: { type: 'string' },
      additions: { type: 'object' },
      conflictResolution: {
        type: 'string',
        enum: ['skip', 'overwrite', 'rename', 'manual'],
        description: 'As the import will use it (skip when left out); any other answers 400.',
      },
      manualResolutions: {
        type: 'object',
        additionalProperties: { type: 'string', enum: ['skip', 'overwrite', 'rename'] },
        description: 'Under manual: the choice for each conflict, by its id, as the import takes them.',
      },
    },
    required: ['graphId', 'additions'],
  },
  ImportPreviewRequest: {
    type: 'object',
    properties: {
      targetGraphId: { type: 'string' },
      data: { type: 'object' },
      mode: {
        type: 'string',
        enum: ['merge', 'replace', 'create-new'],
        description:
          'Left out: merge when targetGraphId is given, else create-new (which reads no target). ' +
          'replace: the graph becomes the document (no conflicts; what the document does not name is deleted)',
      },
      conflictResolution: {
        type: 'string',
        enum: ['skip', 'overwrite', 'rename', 'manual'],
        description: 'How a merge settles an id the graph already holds; replace has no conflicts to settle',
      },
      manualResolutions: {
        type: 'object',
        additionalProperties: { type: 'string', enum: ['skip', 'overwrite', 'rename'] },
        description:
          'Under manual: the choice for each conflict the preview lists, by its id. A cause after its effect is not such a conflict: no choice makes it valid, and the import is refused (CAUSAL_PARADOX).',
      },
    },
    required: ['data'],
  },
  ImportPreview: {
    type: 'object',
    description:
      'What the import with the same body would do. Its counts are the ones the import ends with; a document that could not be planned counts nothing and says why in errors.',
    properties: {
      toCreate: { $ref: '#/components/schemas/ImportCounts' },
      toUpdate: { $ref: '#/components/schemas/ImportCounts' },
      toSkip: { $ref: '#/components/schemas/ImportCounts' },
      toDelete: { $ref: '#/components/schemas/ImportCounts' },
      conflicts: {
        type: 'array',
        description:
          'Each record the graph and the document both hold, or that does not fit the graph. One with identical: true is a warning and needs no choice.',
        items: { type: 'object' },
      },
      errors: {
        type: 'array',
        description: 'Why the import would be refused; empty when it would go in.',
        items: { type: 'object' },
      },
      warnings: { type: 'array', items: { type: 'object' } },
      warningGroups: { $ref: '#/components/schemas/ImportWarningGroups' },
    },
  },
  ImportWarningGroups: {
    type: 'array',
    description: 'The same warnings by their code: how many of each there are, and the first five of them.',
    items: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        count: { type: 'integer' },
        first: { type: 'array', items: { type: 'object' } },
      },
      required: ['code', 'count', 'first'],
    },
  },
  ImportCounts: {
    type: 'object',
    properties: {
      events: { type: 'integer' },
      arcs: { type: 'integer' },
      relationships: { type: 'integer' },
      pressures: { type: 'integer' },
    },
  },
  ImportRequest: {
    type: 'object',
    properties: {
      targetGraphId: { type: 'string' },
      data: { type: 'object' },
      mode: {
        type: 'string',
        enum: ['merge', 'replace', 'create-new'],
        description:
          'Left out: merge when targetGraphId is given, else create-new (which reads no target). ' +
          'replace: the graph becomes the document (no conflicts; what the document does not name is deleted)',
      },
      conflictResolution: {
        type: 'string',
        enum: ['skip', 'overwrite', 'rename', 'manual'],
        description: 'How a merge settles an id the graph already holds; replace has no conflicts to settle',
      },
      manualResolutions: {
        type: 'object',
        additionalProperties: { type: 'string', enum: ['skip', 'overwrite', 'rename'] },
        description:
          'Under manual: the choice for each conflict the preview lists, by its id. A cause after its effect is not such a conflict: no choice makes it valid, and the import is refused (CAUSAL_PARADOX).',
      },
    },
    required: ['data'],
  },
  IngestUrlRequest: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      strategy: { type: 'string', enum: ['wikipedia', 'auto'] },
      options: {
        type: 'object',
        description: 'How far to read beyond the page.',
        properties: {
          followLinks: { type: 'boolean' },
          linkDepth: { type: 'number' },
          linkFilter: { type: 'string' },
          maxPages: { type: 'number' },
        },
      },
      context: INGEST_CONTEXT_SCHEMA,
    },
    required: ['url'],
  },
  IngestWikidataRequest: {
    type: 'object',
    properties: {
      queryType: { type: 'string', enum: ['historical-events', 'person-timeline', 'custom'] },
      parameters: { type: 'object', additionalProperties: { type: 'string' } },
      customQuery: { type: 'string' },
      limit: { type: 'integer' },
      context: INGEST_CONTEXT_SCHEMA,
    },
    required: ['queryType'],
  },
  IngestTextRequest: {
    type: 'object',
    properties: {
      text: { type: 'string' },
      useLLM: { type: 'boolean' },
      context: INGEST_CONTEXT_SCHEMA,
    },
    required: ['text'],
  },
  FeedbackConfig: {
    type: 'object',
    required: ['enabled', 'serverFiling', 'repo'],
    properties: {
      enabled: {
        type: 'boolean',
        description:
          'False when the operator turned feedback off (FEEDBACK_ENABLED=false): the app offers no feedback, and POST /api/feedback answers 404.',
      },
      serverFiling: {
        type: 'boolean',
        description:
          "Whether POST /api/feedback files reports. When false, the app opens GitHub's prefilled new-issue form.",
      },
      repo: {
        type: 'string',
        nullable: true,
        description: 'The `owner/name` reports go to (FEEDBACK_GITHUB_REPO), or null when unset.',
      },
    },
  },
  FeedbackReport: {
    type: 'object',
    required: ['kind', 'title'],
    properties: {
      kind: {
        type: 'string',
        enum: ['bug', 'idea', 'other'],
        description:
          '`bug` is labelled `bug`, `idea` `enhancement`; every report also gets FEEDBACK_LABELS (default `feedback`).',
      },
      title: { type: 'string', maxLength: 200, description: 'One line; whitespace is collapsed.' },
      body: {
        type: 'string',
        maxLength: 60000,
        description: 'Markdown. Every @mention and issue reference is neutralised before filing.',
      },
      screenshot: {
        type: 'string',
        description:
          'A `data:image/png|jpeg|webp;base64,` URL of at most 2 MB, committed to FEEDBACK_SCREENSHOT_BRANCH and linked from the issue.',
      },
    },
  },
  FiledFeedback: {
    type: 'object',
    required: ['number', 'url', 'screenshotStored'],
    properties: {
      number: { type: 'integer' },
      url: { type: 'string', description: 'The issue on GitHub.' },
      screenshotStored: {
        type: 'boolean',
        description: 'False when a screenshot was sent but could not be stored; the issue says so.',
      },
    },
  },
  StreamTokenRequest: {
    type: 'object',
    properties: {
      graphId: { type: 'string' },
      mode: {
        type: 'string',
        enum: ['write', 'feed'],
        description:
          '`write` (the default) opens a session that may write entities and needs `write:events`. ' +
          '`feed` opens a read-only session for the live change feed and needs `read:events`.',
      },
      channel: {
        type: 'string',
        enum: ['*'],
        description:
          'A feed token for the graph list alone, bound to no graph: send it with `mode: "feed"` and no ' +
          '`X-Graph-Id`. It needs `read:graphs` too. For a client whose key may no longer read the graph ' +
          'it had open.',
      },
    },
  },
  GenerateTimelineRequest: {
    type: 'object',
    description: 'An alternate history (`premise` and `divergencePoint`) or an invented world (`world`, never both).',
    properties: {
      premise: { type: 'string' },
      divergencePoint: { type: 'string' },
      world: { type: 'string' },
      calendar: {
        type: 'object',
        description:
          "A world's calendars (a set, or the simple `{ epochYear, eraLabel, name, monthNames }`). Only with `world`.",
      },
      startDate: { type: 'string' },
      endDate: { type: 'string' },
      eventCount: { type: 'integer', description: 'How many events to write; the app keeps it between 3 and 30.' },
      depth: { type: 'integer', description: 'How many levels of arcs.' },
      style: { type: 'string', enum: ['academic', 'narrative', 'concise'] },
      provider: { type: 'string', enum: ['openai', 'anthropic'] },
      model: { type: 'string' },
      temperature: {
        type: 'number',
        description:
          "The model's sampling temperature. Left out, it is 0 for OpenAI's chat models and the API's own default for its reasoning models (o1, o3, o4, gpt-5) and for Anthropic; Anthropic's default model (claude-haiku-5-5) accepts only 1, and refuses a request with another.",
      },
      graphName: { type: 'string' },
      dryRun: { type: 'boolean', description: 'Draft a preview and write nothing. The model is still called.' },
    },
  },
  GenerateBranchRequest: {
    type: 'object',
    properties: {
      sourceGraphId: { type: 'string', description: 'Optional; when given it must be the graph `X-Graph-Id` names.' },
      divergeAtEventId: { type: 'string' },
      counterfactualPrompt: { type: 'string' },
      keepLaterEvents: {
        type: 'boolean',
        description: "Keep the source's events after the point of divergence in the branch. Default false.",
      },
      branchName: { type: 'string' },
      eventCount: { type: 'integer' },
      provider: { type: 'string', enum: ['openai', 'anthropic'] },
      model: { type: 'string' },
      dryRun: { type: 'boolean' },
    },
    required: ['divergeAtEventId', 'counterfactualPrompt', 'branchName'],
  },
  GenerateExpandRequest: {
    type: 'object',
    properties: {
      graphId: { type: 'string', description: 'Optional; when given it must be the graph `X-Graph-Id` names.' },
      arcId: { type: 'string' },
      timeWindow: { type: 'string', description: '`start/end`, each read as the graph reads a date.' },
      eventCount: { type: 'integer' },
      provider: { type: 'string', enum: ['openai', 'anthropic'] },
      model: { type: 'string' },
      dryRun: { type: 'boolean' },
    },
  },
  HistoryCheck: {
    type: 'object',
    properties: {
      graphId: { type: 'string' },
      checked: {
        type: 'object',
        properties: {
          events: { type: 'integer' },
          arcs: { type: 'integer' },
          relationships: { type: 'integer' },
        },
      },
      totals: {
        type: 'object',
        description: 'How many findings there are at each level.',
        properties: { problem: { type: 'integer' }, thin: { type: 'integer' }, idea: { type: 'integer' } },
      },
      findings: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            kind: { type: 'string' },
            level: { type: 'string', enum: ['problem', 'thin', 'idea'] },
            total: { type: 'integer' },
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  entities: {
                    type: 'array',
                    description:
                      'The events and arcs it is about. `missing` marks one the graph names but does not hold.',
                    items: {
                      type: 'object',
                      properties: {
                        type: { type: 'string', enum: ['event', 'arc'] },
                        id: { type: 'string' },
                        name: { type: 'string', description: "An event's description, or an arc's name." },
                        timestamp: { type: 'string' },
                        metadata: { type: 'object' },
                        start_time: { type: 'string' },
                        end_time: { type: 'string' },
                        missing: { type: 'boolean' },
                      },
                      required: ['type', 'id'],
                    },
                  },
                  start: { type: 'string' },
                  end: { type: 'string' },
                  count: { type: 'integer' },
                  details: { type: 'object' },
                },
                required: ['message', 'entities'],
              },
            },
          },
          required: ['kind', 'level', 'total', 'items'],
        },
      },
      notJudged: {
        type: 'array',
        description: 'The checks there was too little to make: that they found nothing says nothing.',
        items: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['long_gap', 'arc_uneven'] },
            message: { type: 'string' },
            count: { type: 'integer', description: 'How many arcs, for `arc_uneven`.' },
          },
          required: ['kind', 'message'],
        },
      },
    },
    required: ['graphId', 'checked', 'totals', 'findings', 'notJudged'],
  },
  GenerationJob: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      kind: { type: 'string', enum: ['timeline', 'branch', 'expand'] },
      status: { type: 'string', enum: ['running', 'completed', 'failed', 'cancelled'] },
      progress: { type: 'integer', description: '0 to 100.' },
      phase: {
        type: 'string',
        description: 'planning, drafting, copying (a branch), graph, arcs, events, links or done.',
      },
      message: { type: 'string' },
      unwinding: {
        type: 'boolean',
        enum: [true],
        description:
          'Only on a cancelled job whose run has not stopped yet: `written`, `graphId` and `message` are final once it is gone, and it counts toward the limits until then.',
      },
      dryRun: { type: 'boolean' },
      graphId: { type: 'string', description: 'The graph being written, once it can be opened.' },
      source: {
        type: 'string',
        enum: ['model', 'template'],
        description:
          'Who wrote the events: a language model, or the template used without a model key. A template is a skeleton to rewrite.',
      },
      written: {
        type: 'object',
        properties: {
          events: { type: 'integer' },
          arcs: { type: 'integer' },
          relationships: { type: 'integer' },
        },
      },
      createdAt: { type: 'string' },
      updatedAt: { type: 'string' },
      completedAt: { type: 'string' },
      error: { type: 'string' },
      result: {
        type: 'object',
        description:
          'The generated graph, arcs, events and links; present when the job completed. Its `source` says who wrote the events, and `modelError`, when a model was configured but the template was used, says why.',
      },
    },
    required: ['id', 'kind', 'status', 'progress'],
  },
  GenerationJobList: {
    type: 'object',
    properties: { jobs: { type: 'array', items: { $ref: '#/components/schemas/GenerationJob' } } },
  },
  StreamToken: {
    type: 'object',
    properties: {
      token: { type: 'string', description: 'Single use: pass it as `?token=` when opening the WebSocket.' },
      expiresIn: { type: 'number', description: 'Seconds until the token expires unused.' },
      graphId: {
        type: 'string',
        description:
          'The graph the socket is bound to (X-Graph-Id), or `"*"` for a graph-list token (`mode: "feed"`, `channel: "*"`).',
      },
      permissions: { type: 'array', items: { type: 'string' } },
      mode: {
        type: 'string',
        enum: ['write', 'feed'],
        description:
          '`write`: a session that may write entities. `feed`: a read-only session for the live change feed.',
      },
      concurrentStreams: {
        type: 'number',
        nullable: true,
        description: "The key's cap on concurrent streams; null for the app's own key (ADMIN_API_KEY), which has none.",
      },
    },
    required: ['token', 'expiresIn', 'graphId', 'permissions', 'mode'],
  },
  BatchGraphId: {
    type: 'string',
    description:
      'Optional. The batch is scoped by `X-Graph-Id` (or the active graph); a `graphId` given here must name that same graph, ' +
      'or the batch is refused with a 400 and nothing is written.',
  },
  BatchEventsRequest: {
    type: 'object',
    properties: {
      graphId: { $ref: '#/components/schemas/BatchGraphId' },
      events: { type: 'array', items: { type: 'object' } },
      validation: { type: 'string', enum: ['strict', 'lenient', 'skip'] },
      onError: { type: 'string', enum: ['abort', 'skip', 'collect'] },
    },
    required: ['events'],
  },
  BatchArcsRequest: {
    type: 'object',
    properties: {
      graphId: { $ref: '#/components/schemas/BatchGraphId' },
      arcs: { type: 'array', items: { type: 'object' } },
      validation: { type: 'string', enum: ['strict', 'lenient', 'skip'] },
      onError: { type: 'string', enum: ['abort', 'skip', 'collect'] },
    },
    required: ['arcs'],
  },
  BatchRelationshipsRequest: {
    type: 'object',
    properties: {
      graphId: { $ref: '#/components/schemas/BatchGraphId' },
      relationships: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            cause_event_id: { type: 'string' },
            effect_event_id: { type: 'string' },
            weight: { type: 'number', minimum: 0, maximum: 1 },
            confidence: { type: 'number', minimum: 0, maximum: 1 },
            relationship_type: { type: 'string', enum: ['direct', 'indirect', 'contributory'] },
            evidence: {
              type: 'string',
              minLength: 1,
              pattern: '\\S',
              description:
                'Required. Why the link holds. If any relationship lacks it (missing, empty or whitespace-only) the whole batch is refused with a 400 and nothing is written.',
            },
          },
          required: ['cause_event_id', 'effect_event_id', 'evidence'],
        },
      },
      validation: { type: 'string', enum: ['strict', 'lenient', 'skip'] },
      onError: { type: 'string', enum: ['abort', 'skip', 'collect'] },
    },
    required: ['relationships'],
  },
  BatchTransactionRequest: {
    type: 'object',
    properties: {
      graphId: { $ref: '#/components/schemas/BatchGraphId' },
      operations: {
        type: 'array',
        description:
          'Each is `{ type, data }`. A `create_relationship` needs `data.evidence` (non-empty, not whitespace-only); a transaction with one that lacks it is refused with a 400 before any step runs. A `delete_relationship` names the link by `data.cause_event_id` and `data.effect_event_id` (the oldest between them), by `data.id`, or by all three.',
        items: { type: 'object' },
      },
      atomic: { type: 'boolean' },
    },
    required: ['operations'],
  },
  BatchTransactionResult: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      results: { type: 'array', items: { type: 'object' } },
      rollbackPerformed: {
        type: 'boolean',
        description:
          'Whether an atomic rollback put everything back: what the transaction created, changed, moved and deleted.',
      },
      rollbackFailures: {
        type: 'array',
        description: 'What an atomic rollback could not put back; it stays as it is in the graph and is versioned.',
        items: {
          type: 'object',
          properties: { type: { type: 'string' }, id: { type: 'string' }, error: { type: 'string' } },
        },
      },
    },
    required: ['success'],
  },
  ApiKeyUpdate: {
    type: 'object',
    description:
      'Only the fields that are given are changed; at least one must be. A malformed or unknown field is a 400, and nothing is changed.',
    properties: {
      name: { type: 'string', minLength: 1 },
      permissions: { $ref: '#/components/schemas/ApiKeyPermissions' },
      allowedGraphs: { $ref: '#/components/schemas/ApiKeyAllowedGraphs' },
      rateLimit: { $ref: '#/components/schemas/ApiKeyRateLimitRequest' },
      expiresAt: { $ref: '#/components/schemas/ApiKeyExpiry' },
      isActive: {
        type: 'boolean',
        description: 'false revokes the key, which is final: true on a revoked key is a 409 (KEY_REVOKED).',
      },
    },
    minProperties: 1,
    additionalProperties: false,
  },
  ServiceInfo: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      version: { type: 'string' },
      description: { type: 'string' },
      endpoints: { type: 'object' },
      features: { type: 'object' },
    },
  },
  Health: {
    type: 'object',
    properties: {
      status: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
      service: { type: 'string' },
      languageModel: {
        type: 'object',
        properties: { configured: { type: 'boolean' } },
        description:
          'Whether a language model is set up. Without one, ingestion and generation use rules and templates.',
      },
    },
    required: ['status'],
  },
};

/** The envelope the routes wrap their payload in. */
function envelopeSchema(itemSchema: string, isList: boolean, warnings: boolean): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      data: isList
        ? { type: 'array', items: { $ref: `#/components/schemas/${itemSchema}` } }
        : { $ref: `#/components/schemas/${itemSchema}` },
      message: { type: 'string' },
      ...(warnings
        ? {
            warnings: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Only when there is something to say: the stored record was damaged, the edit wrote it anew, and ' +
                'what only the version history held of it may be lost.',
            },
          }
        : {}),
      requestId: { type: 'string' },
    },
  };
}

/**
 * The tag an operation carries: the area of the API its path belongs to.
 *
 * The areas are the path prefixes, so the tag is derived rather than written
 * twice. The prefix is the first segment after `/api`, except for the two
 * groups that have a sub-prefix of their own.
 */
const AREA_TAGS: Array<{ prefix: string; tag: string }> = [
  { prefix: '/api/graphs', tag: 'graphs' },
  { prefix: '/api/events', tag: 'events' },
  { prefix: '/api/arcs', tag: 'arcs' },
  { prefix: '/api/causal', tag: 'causal' },
  { prefix: '/api/temporal', tag: 'temporal' },
  { prefix: '/api/inference', tag: 'inference' },
  { prefix: '/api/suggest', tag: 'suggest' },
  { prefix: '/api/validate', tag: 'validate' },
  { prefix: '/api/export', tag: 'export' },
  { prefix: '/api/import', tag: 'import' },
  { prefix: '/api/ingest', tag: 'ingest' },
  { prefix: '/api/keys', tag: 'keys' },
  { prefix: '/api/batch', tag: 'batch' },
  { prefix: '/api/stream', tag: 'stream' },
  { prefix: '/api/generate', tag: 'generate' },
  { prefix: '/api/feedback', tag: 'feedback' },
  { prefix: '/api', tag: 'service' },
];

function tagFor(path: string): string {
  let best = 'service';
  let bestLength = -1;

  for (const area of AREA_TAGS) {
    if (path.startsWith(area.prefix) && area.prefix.length > bestLength) {
      best = area.tag;
      bestLength = area.prefix.length;
    }
  }

  return best;
}

/**
 * A JSON response carrying the payload.
 *
 * `envelope` says whether the route wraps the payload in
 * `{ success, data, message, requestId }` or answers it directly. The routes
 * differ: the entity routes use the envelope, and the key, import, ingestion,
 * suggestion, validation and batch routes answer the payload itself.
 */
function jsonResponse(
  description: string,
  itemSchema?: string,
  isList = false,
  envelope: 'data' | 'bare' = 'data',
  warnings = false
): Record<string, unknown> {
  return {
    description,
    content: {
      'application/json': {
        schema: itemSchema
          ? envelope === 'data'
            ? envelopeSchema(itemSchema, isList, warnings)
            : isList
              ? { type: 'array', items: { $ref: `#/components/schemas/${itemSchema}` } }
              : { $ref: `#/components/schemas/${itemSchema}` }
          : { type: 'object', additionalProperties: true },
      },
    },
  };
}

/** An error response, with the shape the error handler sends. */
function errorResponse(description: string): Record<string, unknown> {
  return {
    description,
    content: {
      'application/json': { schema: { $ref: '#/components/schemas/Error' } },
    },
  };
}

/**
 * Build the OpenAPI document for the given routes.
 *
 * Throws when a route has no description: the description table is the
 * contract, and a route that is not in it is a route nobody has described.
 */
export function buildOpenApiDocument(routes: RouteEntry[]): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  const undescribed: string[] = [];

  for (const route of routes) {
    const key = `${route.method} ${route.path}`;
    const spec: OperationSpec | undefined = OPERATIONS[key];

    if (!spec) {
      undescribed.push(key);
      continue;
    }

    const parameters = pathParameters(route.path);
    if (spec.graphScoped) {
      parameters.push(GRAPH_HEADER_PARAMETER);
    }
    if (spec.givesDates) parameters.push(CALENDAR_HEADER_PARAMETER);
    if (spec.graphScoped && spec.headers?.some((header) => header.name.toLowerCase() === 'x-graph-id')) {
      throw new Error(`${key} declares X-Graph-Id twice: as graphScoped and in its headers`);
    }
    for (const header of spec.headers ?? []) {
      parameters.push({
        name: header.name,
        in: 'header',
        required: header.required ?? false,
        schema: { type: 'string' },
        description: header.description,
      });
    }

    const successStatus = String(spec.status ?? 200);
    const operation: Record<string, unknown> = {
      operationId: operationIdOf(route.method, route.path),
      summary: spec.summary,
      tags: [tagFor(route.path)],
      parameters: [
        ...parameters,
        ...(spec.query ?? []).map((parameter) => ({
          name: parameter.name,
          in: 'query',
          required: parameter.required ?? false,
          schema: { type: parameter.type ?? 'string', ...(parameter.enum ? { enum: [...parameter.enum] } : {}) },
          description: parameter.description ?? '',
        })),
      ],
      responses: {
        [successStatus]: jsonResponse(
          'The result.',
          spec.response,
          spec.responseIsList,
          spec.envelope ?? 'data',
          spec.warnings
        ),
        ...Object.fromEntries(
          Object.entries(ERROR_RESPONSES).map(([code, description]) => [code, errorResponse(description)])
        ),
        ...(spec.auth === 'required'
          ? Object.fromEntries(
              Object.entries(AUTH_ERROR_RESPONSES).map(([code, description]) => [code, errorResponse(description)])
            )
          : {}),
        ...((spec.graphScoped && route.method.toLowerCase() !== 'get') || spec.waitsForGraph
          ? { 503: errorResponse(GRAPH_BUSY_RESPONSE) }
          : {}),
        ...(spec.givesDates ? { 409: errorResponse(CALENDAR_CHANGED_RESPONSE) } : {}),
        ...Object.fromEntries(
          Object.entries(spec.responses ?? {}).map(([code, description]) => [code, { description }])
        ),
      },
      // A route that does not require a key says so: it mounts no `requireAuth`,
      // so a keyless request reaches its handler and only the routes that ask
      // for a permission refuse one.
      security: spec.auth === 'required' ? [{ apiKey: [] }, { bearer: [] }] : [],
    };

    if (spec.notImplemented) {
      // No success to describe: the route answers 501 whatever it is sent.
      const responses = { ...(operation.responses as Record<string, unknown>) };
      delete responses[successStatus];
      responses['501'] = errorResponse('Not implemented: the operation is listed but its work is not built.');
      operation.responses = responses;
      operation['x-not-implemented'] = true;
    }

    if (spec.request) {
      operation.requestBody = {
        // A body is not required unless the operation says so: the routes that
        // take an optional body (an update, a suggestion) would otherwise be
        // published as requiring one.
        required: spec.requestRequired ?? false,
        content: {
          'application/json': {
            schema: { $ref: `#/components/schemas/${spec.request}` },
          },
        },
      };
    }

    if (spec.producesFile) {
      operation.responses = {
        ...(operation.responses as Record<string, unknown>),
        [successStatus]: {
          description: 'The exported file.',
          content: {
            'application/json': { schema: { type: 'string' } },
            'text/markdown': { schema: { type: 'string' } },
            'text/html': { schema: { type: 'string' } },
          },
          headers: {
            'Content-Disposition': {
              description: 'The file name.',
              schema: { type: 'string' },
            },
          },
        },
      };
    }

    if ((spec.graphScoped || spec.namesCalendar) && route.method.toLowerCase() === 'get') {
      const responses = operation.responses as Record<string, Record<string, unknown>>;
      const answer = responses[successStatus];
      if (answer) answer.headers = { ...(answer.headers as object | undefined), ...CALENDAR_RESPONSE_HEADER };
    }

    const path = toOpenApiPath(route.path);
    const pathItem = (paths[path] ?? {}) as Record<string, unknown>;
    pathItem[route.method.toLowerCase()] = operation;
    paths[path] = pathItem;
  }

  if (undescribed.length > 0) {
    throw new Error(
      `These routes have no description in the OpenAPI document: ${undescribed.join(', ')}. ` +
        'Add them to src/api/openapi/operations.ts.'
    );
  }

  return {
    openapi: '3.0.3',
    info: {
      title: 'Althistory API',
      version: API_VERSION,
      description:
        'The HTTP API of Althistory: a versioned, multi-graph timeline of historical events, ' +
        'with narrative arcs, causal relationships, inferred pressures, and import/export between ' +
        'graphs.\n\n' +
        'The API key is presented in the `X-API-Key` header, and each operation ' +
        'states whether it needs one. The event, arc, causal, temporal, inference ' +
        'and service routes do not; the graph, suggestion, validation, export, ' +
        'import, ingestion, key, batch and stream routes do.',
      license: { name: 'MIT' },
    },
    // The paths already carry the `/api` prefix, so the server is the root.
    // The description covers the API under /api; the few routes registered on
    // the application itself (its own /health and /) are not part of it.
    servers: [{ url: '/', description: 'The API is mounted under /api.' }],
    tags: [
      { name: 'service', description: 'Service information and health.' },
      { name: 'graphs', description: 'Multi-graph management.' },
      { name: 'events', description: 'Historical events.' },
      { name: 'arcs', description: 'Narrative arcs and their hierarchy.' },
      { name: 'causal', description: 'Causal relationships between events.' },
      { name: 'temporal', description: 'Temporal analysis of the graph.' },
      { name: 'inference', description: 'Inference over the graph.' },
      { name: 'suggest', description: 'Suggestions over the graph.' },
      { name: 'validate', description: 'Validation of a graph.' },
      { name: 'export', description: 'Exporting graphs and export jobs.' },
      { name: 'import', description: 'Importing export files.' },
      { name: 'ingest', description: 'Extracting entities from the web.' },
      { name: 'keys', description: 'API key management.' },
      { name: 'batch', description: 'Batch operations.' },
      { name: 'stream', description: 'WebSocket sessions: writes, and the live change feed.' },
      { name: 'feedback', description: 'In-app feedback, filed as GitHub issues when the server has a token.' },
      { name: 'generate', description: 'Drafting timelines, branches and expansions as cancellable jobs.' },
    ],
    paths,
    components: {
      securitySchemes: {
        apiKey: {
          type: 'apiKey',
          in: 'header',
          name: 'X-API-Key',
          description: 'An API key with the permissions the operation needs.',
        },
        bearer: {
          type: 'http',
          scheme: 'bearer',
          description: 'The same key, presented as a bearer token.',
        },
      },
      schemas: SCHEMAS,
    },
  };
}

/** A stable, unique name for an operation, for generated clients. */
function operationIdOf(method: string, path: string): string {
  const parts = path
    .split('/')
    .filter(Boolean)
    .map((part) =>
      part.startsWith(':')
        ? `By${part.slice(1).replace(/^./, (c) => c.toUpperCase())}`
        : part.replace(/^./, (c) => c.toUpperCase())
    );

  // A client generator turns the operation id into a method name, so it has to
  // be an identifier: letters, digits and underscores only.
  const name = `${method.toLowerCase()}${parts.join('')}`;
  return name.replace(/[^A-Za-z0-9_]/g, '');
}
