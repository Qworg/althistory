/**
 * Tool definitions and JSON schemas for Model Context Protocol (MCP) server.
 */

import { DEFAULT_PATH_DEPTH, MAX_PATH_DEPTH } from '../utils/causalPaths';

export interface McpToolProperty {
  type: string | string[];
  description: string;
  enum?: string[];
  default?: unknown;
  items?: { type: string };
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, McpToolProperty>;
    required?: string[];
    additionalProperties?: boolean;
  };
  /** Hints for the client: whether the tool only reads, or removes or replaces what is there. */
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

/** The timestamp note every authoring tool carries, so an agent working on an invented world dates correctly. */
export const STORED_DATE_NOTE =
  'ISO 8601 (1871-03-18, or 1871-03 for a month, 1871 for a year; a year beyond 0000-9999 is written with a sign and ' +
  'six digits or more, "+300000-01-01" or "-499999-01-01", and the timeline reaches about 285 million years either way). ' +
  'ISO years are astronomical: 0000 is 1 BCE, -000043 is 44 BCE, and -499999 is 500,000 BCE, so a source\'s "500,000 BCE" is ' +
  'written "-499999-01-01" (or, year first, "500000 BCE"). ' +
  'Every result also gives the moment as exact milliseconds on the timeline (timestampMs, startTimeMs, endTimeMs), a ' +
  'decimal string. In a graph with world calendars, also a date as the ' +
  'world writes it: "Thaw 4, 312 AR", "Thaw 312 AR" (a month), "312 AR" (a year), a time after a comma ' +
  '(althistory_export_context shows how its calendars write dates). A month or a year records that the day is not known.';

/** The calendar set a tool takes, told whole: an MCP client cannot read the spec file. */
const CALENDAR_SET_NOTE =
  "{ version: 2, dayLength (seconds in the world's day, 86400 for Earth's), calendars: [{ id, name, " +
  'parts: [{ name, days, intercalary? }] (months, and festival days that belong to no month, in order; names hold no digit), ' +
  'leapRules?: [{ every, offset?, part (0-based index into parts), days }], ' +
  'epoch (the day year 1 begins on, counted in whole days of dayLength from 1970-01-01, NOT a year: 0 is 1970-01-01, ' +
  '-354285 is 1000-01-01 with 86400-second days), eras?: [{ label, from (year) }], beforeEra? (at most 16 characters), ' +
  'week?: { days: [names], epochWeekday?, skipsIntercalary? }, time?: { hoursPerDay, minutesPerHour, secondsPerMinute }, ' +
  'notation?: { date, month, year, festival, time } (templates such as "{month} {day}, {year}", "{month} {year}", ' +
  '"{year}", "{month}, {year}", "{hour}:{minute}") }], primary (the id shown by default) }. ' +
  'Example: {"version":2,"dayLength":86400,"primary":"reckoning","calendars":[{"id":"reckoning","name":"The Reckoning",' +
  '"parts":[{"name":"Thaw","days":180},{"name":"Midyear","days":5,"intercalary":true},{"name":"Frost","days":180}],' +
  '"epoch":-354285,"eras":[{"label":"AR","from":1}]}]} reads "Thaw 4, 312 AR".';

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'althistory_list_graphs',
    description:
      'List the history graphs in the store (real, alternate and invented), with their calendars. A deleted graph is left out, and no other tool finds it until it is restored',
    inputSchema: {
      type: 'object',
      properties: {
        deleted: {
          type: 'boolean',
          description: 'true to list the deleted graphs instead: those althistory_restore_graph can bring back',
        },
      },
    },
  },
  {
    name: 'althistory_create_graph',
    description:
      "Create an empty history graph to write into, optionally with an invented world's calendar: either a simple one (the Gregorian calendar with the world's own year count and month names), or calendars of any shape (`calendar`)",
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Name of the graph, e.g. the world or the history',
        },
        description: {
          type: 'string',
          description: 'What the history is about',
        },
        epochYear: {
          type: 'number',
          description:
            "For an invented world: the stored year that is the world's year 1 (e.g. 1000, or -199999 for 200,000 BCE: years are astronomical, so 0 is 1 BCE). Any year the timeline holds, about 285 million either way. The world's year N is then stored as year N + epochYear - 1.",
        },
        eraLabel: {
          type: 'string',
          description:
            'Written after a world year, as in "312 AR". Without one, years read "Year 312". Needs epochYear.',
        },
        calendarName: {
          type: 'string',
          description: 'What the world\'s calendar is called, e.g. "the Reckoning of the Rising". Needs epochYear.',
        },
        monthNames: {
          type: 'array',
          items: { type: 'string' },
          minItems: 12,
          maxItems: 12,
          description:
            'The world\'s twelve month names, January\'s first, so March 4 reads e.g. "Thaw 4". The months keep their stored lengths. Needs epochYear.',
        },
        calendar: {
          type: 'object',
          description: `An invented world's own calendars, of any shape, instead of the simple fields above: ${CALENDAR_SET_NOTE}`,
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'althistory_set_calendar',
    description:
      "Give a graph an invented world's calendars, or remove them with clear. Either the simple fields (the Gregorian calendar with the world's year count and month names), or `calendar`: calendars of any shape (any months and lengths, festival days, leap rules, weeks, hours, eras; several at once). Positions on the timeline do not move; the calendars name them, so in a graph that has events the dates may read differently (see keepDates). It replaces the graph's whole calendar.",
    inputSchema: {
      type: 'object',
      properties: {
        graphId: {
          type: 'string',
          description: 'The graph to change',
        },
        epochYear: {
          type: 'number',
          description:
            "For an invented world: the stored year that is the world's year 1 (e.g. 1000, or -199999 for 200,000 BCE: years are astronomical, so 0 is 1 BCE). Any year the timeline holds, about 285 million either way. The world's year N is then stored as year N + epochYear - 1.",
        },
        eraLabel: {
          type: 'string',
          description:
            'Written after a world year, as in "312 AR". Without one, years read "Year 312". Needs epochYear.',
        },
        calendarName: {
          type: 'string',
          description: 'What the world\'s calendar is called, e.g. "the Reckoning of the Rising". Needs epochYear.',
        },
        monthNames: {
          type: 'array',
          items: { type: 'string' },
          minItems: 12,
          maxItems: 12,
          description:
            'The world\'s twelve month names, January\'s first, so March 4 reads e.g. "Thaw 4". The months keep their stored lengths. Needs epochYear.',
        },
        calendar: {
          type: 'object',
          description: `An invented world's own calendars, of any shape, instead of the simple fields above: ${CALENDAR_SET_NOTE}`,
        },
        fromGraphId: {
          type: 'string',
          description:
            'Give it the calendars this other graph has, instead of any of the above (with keepDates "written", what lets two graphs merge again after one was given a new calendar)',
        },
        clear: {
          type: 'boolean',
          description: 'Remove the calendar, so years show as stored',
          default: false,
        },
        dryRun: {
          type: 'boolean',
          description:
            "Say how many of the graph's dates would read differently, with examples of each before and after (calendarChange), and change nothing",
          default: false,
        },
        keepDates: {
          type: 'string',
          enum: ['moments', 'written'],
          description:
            "What to keep in a graph that has dates: 'moments' leaves events where they are on the timeline, so their dates may read differently (needs confirmDateChanges when any does); 'written' keeps the dates as they read and moves the events, and is refused with the reasons where the new calendar cannot",
        },
        confirmDateChanges: {
          type: 'boolean',
          description:
            'That dates may read differently. Without it such a change is refused, with examples: show them to the author and ask first',
          default: false,
        },
      },
      required: ['graphId'],
    },
  },
  {
    name: 'althistory_create_event',
    description:
      'Add an event to a graph: what happened, when, who did it and to whom, and optionally the arc (age or period) it belongs to',
    inputSchema: {
      type: 'object',
      properties: {
        graphId: {
          type: 'string',
          description: 'Target timeline graph ID',
        },
        description: {
          type: 'string',
          description: 'What happened',
        },
        timestamp: {
          type: 'string',
          description: `When it happened (e.g. 1914-06-28T10:45:00Z). ${STORED_DATE_NOTE}`,
        },
        actor: {
          type: 'string',
          description: 'Primary entity, nation, or figure initiating the event',
        },
        target: {
          type: 'string',
          description: 'Entity, nation, or figure targeted or affected by the event',
        },
        arcId: {
          type: 'string',
          description: 'The arc to put the event in (from althistory_create_arc)',
        },
      },
      required: ['graphId', 'description', 'timestamp'],
    },
  },
  {
    name: 'althistory_create_arc',
    description:
      'Add an arc to a graph: an age, era, reign or campaign that holds events. An arc can sit inside another.',
    inputSchema: {
      type: 'object',
      properties: {
        graphId: {
          type: 'string',
          description: 'Target timeline graph ID',
        },
        name: {
          type: 'string',
          description: 'Name of the arc, e.g. "The Age of Salt"',
        },
        startTime: {
          type: 'string',
          description: `When the arc begins. ${STORED_DATE_NOTE}`,
        },
        endTime: {
          type: 'string',
          description: `When the arc ends. ${STORED_DATE_NOTE}`,
        },
        description: {
          type: 'string',
          description: 'What the arc is about',
        },
        parentArcId: {
          type: 'string',
          description: 'The arc this one sits inside (a reign inside an age)',
        },
      },
      required: ['graphId', 'name', 'startTime', 'endTime'],
    },
  },
  {
    name: 'althistory_assign_to_arc',
    description: 'Put an existing event inside an arc',
    inputSchema: {
      type: 'object',
      properties: {
        graphId: {
          type: 'string',
          description: 'Target timeline graph ID',
        },
        eventId: {
          type: 'string',
          description: 'The event to place',
        },
        arcId: {
          type: 'string',
          description: 'The arc to put it in',
        },
      },
      required: ['graphId', 'eventId', 'arcId'],
    },
  },
  {
    name: 'althistory_link_events',
    description:
      'Record that one event caused another. The cause may not come after the effect; a link that would go back in time is refused.',
    inputSchema: {
      type: 'object',
      properties: {
        graphId: {
          type: 'string',
          description: 'Target timeline graph ID',
        },
        causeId: {
          type: 'string',
          description: 'The event that brought the other about',
        },
        effectId: {
          type: 'string',
          description: 'The event it brought about',
        },
        type: {
          type: 'string',
          enum: ['direct', 'indirect', 'contributory'],
          description: 'How the cause worked: directly, through intermediate events, or as one factor among several',
          default: 'direct',
        },
        weight: {
          type: 'number',
          minimum: 0,
          maximum: 1,
          description: 'How strong the link is, from 0 to 1',
          default: 1,
        },
        evidence: {
          type: 'string',
          description:
            'Why the cause led to the effect, in a sentence. Required: give `evidence` or its older name `reasoning`; a link with neither, or with only blank text, is refused.',
        },
        reasoning: {
          type: 'string',
          description: 'The older name for `evidence`. Give one of the two.',
        },
      },
      required: ['graphId', 'causeId', 'effectId'],
    },
  },
  {
    name: 'althistory_ingest_text',
    description:
      'Extract historical events, chronological narrative arcs, and causal connections from unstructured text. ' +
      'Without the app running this writes to the graph at once. With the app running it writes NOTHING: the result ' +
      'has pendingReview with a jobId, to check with althistory_review_ingestion and write with althistory_approve_ingestion. ' +
      'Then groupArcs and inferCauses must be left out (the app does not take them).',
    inputSchema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Source historical text to parse and extract',
        },
        graphId: {
          type: 'string',
          description: 'Target graph ID (creates a new timeline if omitted)',
        },
        mode: {
          type: 'string',
          enum: ['pattern', 'llm', 'hybrid'],
          description: 'Extraction strategy (pattern-based regex, neural LLM, or hybrid)',
          default: 'hybrid',
        },
        groupArcs: {
          type: 'boolean',
          description:
            'Automatically cluster extracted events into hierarchical narrative arcs (on when left out, without the app)',
        },
        inferCauses: {
          type: 'boolean',
          description:
            'Automatically infer cause-and-effect relationships among events (on when left out, without the app)',
        },
        includeAssumedEra: {
          type: 'boolean',
          description:
            'Without the app: also write events whose year has no BC or AD (they are left out and counted otherwise). Ask the author which era they are first',
        },
        dryRun: {
          type: 'boolean',
          description: 'Preview extracted entities without persisting to graph storage',
          default: false,
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'althistory_generate_timeline',
    description:
      'Draft a new graph whole-cloth: an alternate history from a premise and point of divergence, or the chronicle of an invented world from a description of it. ' +
      'A model writes it when ANTHROPIC_API_KEY or OPENAI_API_KEY is set where it runs (in the app, when the app is running; otherwise in this server); otherwise it is a template to rewrite.',
    inputSchema: {
      type: 'object',
      properties: {
        premise: {
          type: 'string',
          description:
            'For an alternate history: the what-if (e.g., "The Spanish Armada conquers England in 1588"). Needs divergencePoint.',
        },
        divergencePoint: {
          type: 'string',
          description:
            'For an alternate history: the historical pivot where history diverges from what really happened. Needs premise.',
        },
        world: {
          type: 'string',
          description:
            'For an invented world, instead of premise and divergencePoint: the world in a few sentences. The graph gets a calendar (epochYear defaults to the start year, or 1000).',
        },
        epochYear: {
          type: 'number',
          description:
            "For an invented world: the stored year that is the world's year 1 (e.g. 1000, or -199999 for 200,000 BCE: years are astronomical, so 0 is 1 BCE). Any year the timeline holds, about 285 million either way. The world's year N is then stored as year N + epochYear - 1.",
        },
        eraLabel: {
          type: 'string',
          description: 'Written after a world year, as in "312 AR". Without one, years read "Year 312". With world.',
        },
        calendarName: {
          type: 'string',
          description: 'What the world\'s calendar is called, e.g. "the Reckoning of the Rising". With world.',
        },
        monthNames: {
          type: 'array',
          items: { type: 'string' },
          minItems: 12,
          maxItems: 12,
          description:
            'The world\'s twelve month names, January\'s first, so March 4 reads e.g. "Thaw 4". The months keep their stored lengths. With world.',
        },
        calendar: {
          type: 'object',
          description: `An invented world's own calendars, of any shape, instead of the simple fields above. With world. ${CALENDAR_SET_NOTE}`,
        },
        startDate: {
          type: 'string',
          description:
            'Where the timeline starts: ISO 8601 (or year first for an alternate history: "44 BCE"), or for an invented world a date in its calendar ("Thaw 1, 300 AR")',
        },
        endDate: {
          type: 'string',
          description:
            'Where the timeline ends, the last moment of the day, month or year it names: ISO 8601 (or year first for an alternate history), or for an invented world a date in its calendar (an invented world defaults to 300 years after the start)',
        },
        eventCount: {
          type: 'integer',
          minimum: 1,
          description: 'Target count of milestone events to generate',
          default: 8,
        },
        style: {
          type: 'string',
          enum: ['academic', 'narrative', 'concise'],
          description: 'Prose style for generated descriptions',
          default: 'academic',
        },
        dryRun: {
          type: 'boolean',
          description: 'Preview generation without persisting to the database',
          default: false,
        },
      },
    },
  },
  {
    name: 'althistory_branch_timeline',
    description:
      'Branch a graph at one of its events and draft a different course from there. The branch keeps the history up to that event; what came after it is left out of the branch (the source graph is not changed) unless keepLaterEvents is true. A branch of an invented world stays in that world and its calendar.',
    inputSchema: {
      type: 'object',
      properties: {
        sourceGraphId: {
          type: 'string',
          description: 'ID of the parent timeline graph to fork from',
        },
        divergeAtEventId: {
          type: 'string',
          description: 'ID of the pivot event where reality branches',
        },
        counterfactualPrompt: {
          type: 'string',
          description: 'Description of the divergent historical turn',
        },
        branchName: {
          type: 'string',
          description: 'Name for the newly created branch timeline',
        },
        eventCount: {
          type: 'integer',
          minimum: 1,
          description: 'Number of events to generate after the branch point',
          default: 6,
        },
        keepLaterEvents: {
          type: 'boolean',
          description: "Keep the source's events after the divergence in the branch, beside the new ones",
          default: false,
        },
        dryRun: {
          type: 'boolean',
          description: 'Preview the branch without persisting',
          default: false,
        },
      },
      required: ['sourceGraphId', 'divergeAtEventId', 'counterfactualPrompt', 'branchName'],
    },
  },
  {
    name: 'althistory_simulate_timeline',
    description:
      'Autonomously evolve a timeline forward from a point of divergence, synthesising pressure-driven milestone events and causal links',
    inputSchema: {
      type: 'object',
      properties: {
        graphId: {
          type: 'string',
          description: 'Timeline graph ID to evolve forward',
        },
        steps: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: 'Number of forward hops to simulate: a whole number from 1 to 10 (anything else is refused)',
          default: 3,
        },
        timeAdvanceMonths: {
          type: 'integer',
          minimum: 1,
          description:
            "Whole months advanced per hop, in the graph's own calendar (a world's months when it has world calendars). Default: one year of that calendar",
        },
        anchorEventId: {
          type: 'string',
          description: 'Point of divergence event ID (defaults to the latest event)',
        },
        domain: {
          type: 'string',
          enum: ['political', 'military', 'economic', 'scientific', 'social', 'environmental'],
          description: 'Dominant domain to evolve (defaults to the strongest inferred pressure)',
        },
        aggressiveness: {
          type: 'number',
          minimum: 0,
          maximum: 1,
          description: 'Causal pressure bias between 0 and 1',
          default: 0.5,
        },
        seedContext: {
          type: 'string',
          description: 'Optional premise recorded on every generated event',
        },
        dryRun: {
          type: 'boolean',
          description: 'Preview the simulation without persisting',
          default: false,
        },
      },
      required: ['graphId'],
    },
  },
  {
    name: 'althistory_query_causal_path',
    description:
      'Trace the causal pathways connecting a cause event to an effect event. The result says truncated: true (with a note) when the search stopped early, so an empty list then does not mean there is no connection.',
    inputSchema: {
      type: 'object',
      properties: {
        graphId: {
          type: 'string',
          description: 'Timeline graph ID to search',
        },
        fromEventId: {
          type: 'string',
          description: 'ID of starting root cause event',
        },
        toEventId: {
          type: 'string',
          description: 'ID of target downstream effect event',
        },
        maxDepth: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_PATH_DEPTH,
          default: DEFAULT_PATH_DEPTH,
          description: 'Longest path to follow, in links',
        },
      },
      required: ['graphId', 'fromEventId', 'toEventId'],
    },
  },
  {
    name: 'althistory_validate_graph',
    description:
      'Validate temporal boundaries, arc containment, causal consistency, and cycle-free DAG rules, with self-healing auto-repair',
    inputSchema: {
      type: 'object',
      properties: {
        graphId: {
          type: 'string',
          description: 'Timeline graph ID to validate',
        },
        strict: {
          type: 'boolean',
          description: 'Treat structural warnings as validation failures',
          default: false,
        },
        autoRepair: {
          type: 'boolean',
          description: 'Automatically repair inverted arcs, boundary containment, paradoxes, and cycles',
          default: false,
        },
      },
      required: ['graphId'],
    },
  },
  {
    name: 'althistory_export_context',
    description:
      "Read a whole graph back: Markdown tables of arcs, events and causal links with their ids (dated in the world's calendar when the graph has one), JSON, or Graphviz DOT",
    inputSchema: {
      type: 'object',
      properties: {
        graphId: {
          type: 'string',
          description: 'Timeline graph ID to export',
        },
        format: {
          type: 'string',
          enum: ['markdown', 'json', 'dot'],
          description: 'Output format (markdown is optimized for LLM context injection)',
          default: 'markdown',
        },
      },
      required: ['graphId'],
    },
  },
  {
    name: 'althistory_list_events',
    description: "List a graph's events, with their ids, optionally filtered",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        graphId: { type: 'string', description: 'The graph to read' },
        actor: { type: 'string', description: 'Only the events whose actor is exactly this name' },
        search: { type: 'string', description: 'Only the events whose description, actor or target holds this text' },
        from: { type: 'string', description: `On or after this date. ${STORED_DATE_NOTE}` },
        to: { type: 'string', description: 'On or before this date (a day, month or year means its end)' },
      },
      required: ['graphId'],
    },
  },
  {
    name: 'althistory_get_event',
    description: 'Read one event by id',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        graphId: { type: 'string', description: 'The graph it is in' },
        eventId: { type: 'string', description: 'The event' },
      },
      required: ['graphId', 'eventId'],
    },
  },
  {
    name: 'althistory_update_event',
    description:
      'Correct an event in place: give only the fields to change. Use this to fix a wrong date or name instead of creating a second event. Its causal links stay.',
    annotations: { destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        graphId: { type: 'string', description: 'The graph it is in' },
        eventId: { type: 'string', description: 'The event to change' },
        description: { type: 'string', description: 'New description' },
        timestamp: { type: 'string', description: `New date. ${STORED_DATE_NOTE}` },
        actor: { type: 'string', description: 'New actor' },
        target: { type: 'string', description: 'New target' },
      },
      required: ['graphId', 'eventId'],
    },
  },
  {
    name: 'althistory_delete_event',
    description:
      'Delete an event and every causal link to or from it. Destructive: say what will go and have the author agree first. althistory_rollback_graph can restore it.',
    annotations: { destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        graphId: { type: 'string', description: 'The graph it is in' },
        eventId: { type: 'string', description: 'The event to delete' },
      },
      required: ['graphId', 'eventId'],
    },
  },
  {
    name: 'althistory_unlink_events',
    description:
      'Remove the causal link from one event to another; both events stay. Destructive: the link and its evidence are removed.',
    annotations: { destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        graphId: { type: 'string', description: 'The graph they are in' },
        causeId: { type: 'string', description: 'The cause of the link' },
        effectId: { type: 'string', description: 'The effect of the link' },
        linkId: {
          type: 'string',
          description:
            'The id of the link: instead of the two events, or with them when several links join them (without it the oldest is removed)',
        },
      },
      required: ['graphId'],
    },
  },
  {
    name: 'althistory_list_arcs',
    description: "List a graph's arcs (ages, periods), with their ids, dates and parents",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { graphId: { type: 'string', description: 'The graph to read' } },
      required: ['graphId'],
    },
  },
  {
    name: 'althistory_update_arc',
    description: 'Correct an arc in place: give only the fields to change',
    annotations: { destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        graphId: { type: 'string', description: 'The graph it is in' },
        arcId: { type: 'string', description: 'The arc to change' },
        name: { type: 'string', description: 'New name' },
        description: { type: 'string', description: 'New description' },
        startTime: { type: 'string', description: `New start. ${STORED_DATE_NOTE}` },
        endTime: { type: 'string', description: `New end. ${STORED_DATE_NOTE}` },
        parentArcId: { type: 'string', description: 'The arc it now sits inside' },
        removeParent: { type: 'boolean', description: 'Take it out of its parent, to the top level' },
      },
      required: ['graphId', 'arcId'],
    },
  },
  {
    name: 'althistory_delete_arc',
    description:
      'Delete an arc. Its events stay (in no arc) and its child arcs move up. Destructive: have the author agree first.',
    annotations: { destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        graphId: { type: 'string', description: 'The graph it is in' },
        arcId: { type: 'string', description: 'The arc to delete' },
      },
      required: ['graphId', 'arcId'],
    },
  },
  {
    name: 'althistory_delete_graph',
    description:
      'Delete a whole graph and everything in it, such as a rejected draft. Only when the author has asked for it, naming the graph. althistory_restore_graph brings it back, until the author removes it for good.',
    annotations: { destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: { graphId: { type: 'string', description: 'The graph to delete' } },
      required: ['graphId'],
    },
  },
  {
    name: 'althistory_restore_graph',
    description:
      'Bring a deleted graph back as it was, with its versions and its links to its branches (althistory_list_graphs with deleted: true lists them)',
    inputSchema: {
      type: 'object',
      properties: { graphId: { type: 'string', description: 'The deleted graph' } },
      required: ['graphId'],
    },
  },
  {
    name: 'althistory_list_versions',
    description: "List a graph's versions, newest first: what each write did, to choose one for rollback",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        graphId: { type: 'string', description: 'The graph' },
        limit: { type: 'integer', minimum: 1, maximum: 1000, default: 50, description: 'Most versions to list' },
      },
      required: ['graphId'],
    },
  },
  {
    name: 'althistory_rollback_graph',
    description:
      'Put a graph back as it was at an earlier version. Everything written since leaves the graph (the history keeps it, as the rollback is a new version). Destructive: have the author agree first.',
    annotations: { destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        graphId: { type: 'string', description: 'The graph' },
        version: { type: ['string', 'integer'], description: 'A version from althistory_list_versions, as "v2" or 2' },
      },
      required: ['graphId', 'version'],
    },
  },
  {
    name: 'althistory_merge_graphs',
    description:
      'Bring what one graph changed (usually a branch) into another (usually the graph it was made from). Without apply it only reports what would be added, changed and deleted, and the conflicts: show the author that first. With apply it merges; pass the targetVersion and sourceVersion of the preview, so that exactly what was shown is merged. A conflict stops it unless strategy settles them all one way. Rollback undoes it.',
    annotations: { destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        sourceGraphId: { type: 'string', description: 'The graph whose changes are brought in' },
        targetGraphId: { type: 'string', description: 'The graph that receives them' },
        apply: { type: 'boolean', description: 'true to merge; otherwise nothing is written (default false)' },
        strategy: {
          type: 'string',
          enum: ['keep-source', 'keep-target'],
          description: 'Which side wins every conflict. Ask the author; without it a conflict stops the merge',
        },
        allowUnrelated: {
          type: 'boolean',
          description:
            'Merge graphs with no version in common: everything in the source is added, nothing is deleted (default false)',
        },
        allowIncompleteHistory: {
          type: 'boolean',
          description:
            'Merge although versions of the history are missing, so the merge may bring back or undo what one of them settled (default false)',
        },
        expectedTargetVersion: {
          type: ['string', 'integer'],
          description:
            'The targetVersion the preview reported, as "v3", 3 or "none". If the graph has changed since, nothing is merged',
        },
        expectedSourceVersion: {
          type: ['string', 'integer'],
          description: 'The sourceVersion the preview reported, in the same way',
        },
      },
      required: ['sourceGraphId', 'targetGraphId'],
    },
  },
  {
    name: 'althistory_list_ingestions',
    description: 'List the extractions waiting in the running app for review (none without it: ingest writes at once)',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'althistory_review_ingestion',
    description: 'Show what a staged extraction holds (events, arcs, links, problems) before approving it',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string', description: 'The job from pendingReview or the list' } },
      required: ['jobId'],
    },
  },
  {
    name: 'althistory_approve_ingestion',
    description:
      'Write a staged extraction into a graph. Review it first, and show the author what it holds. Give graphId, or graphName for a new graph.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'The job to write' },
        graphId: { type: 'string', description: 'The graph to write into' },
        graphName: { type: 'string', description: 'Or the name of a new graph to create for it' },
        eventIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Only these events from the review (default: those it shows as selected)',
        },
        confirmReimport: {
          type: 'boolean',
          description:
            'Only after an approval was refused because a restart cut off an earlier import: write it anyway, once the author has checked the graph',
        },
      },
      required: ['jobId'],
    },
  },
];

// No tool takes an argument its schema does not name.
for (const tool of MCP_TOOLS) tool.inputSchema.additionalProperties = false;
