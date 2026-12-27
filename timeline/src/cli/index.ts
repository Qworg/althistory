import { Command, CommanderError, Option } from 'commander';
import { LINK_EVIDENCE_REQUIRED, readLinkEvidence } from '@/utils/linkEvidence';
import { ExecutionContext, type ExecutionContextOptions } from './engine/ExecutionContext';
import type { IEngine } from './engine/IEngine';
import { cliGenerationHooks } from './utils/generationHooks';
import { formatOutput, formatErrorJson } from './formatters';
import { GlobalCLIOptions, OutputFormat, ExportFormat } from './types';
import { CLIError, ExitCode, NotFoundErrorCLI, ValidationErrorCLI } from './utils/exitCodes';
import {
  AppError,
  CausalParadoxError,
  ErrorHandler,
  NotFoundError,
  TemporalConstraintError,
  ValidationError,
  errorCodeOf,
} from '@/utils/errors';
import { MAX_SIMULATION_STEPS, isSimulationDomain } from '@/services/SimulationService';
import { logger } from './utils/logger';
import { McpServer } from './mcp/McpServer';
import { MCP_TOOLS } from './mcp/toolDefinitions';
import { MCP_PROMPTS, renderPrompt } from './mcp/prompts';
import { buildCommandJsonSchema } from './schema/commandSchema';
import { readInputText } from './utils/inputText';
import { calendarFrom, partialCalendarFrom } from './utils/calendarOptions';
import { readUserFileSync } from './utils/userPath';
import { DEFAULT_PATH_DEPTH, MAX_PATH_DEPTH } from './utils/causalPaths';
import { numberArgument } from './utils/argumentChecks';
import { unreadableNotice } from './engine/unreadable';
import { adjustmentNotice } from './export/GraphExporter';

/** The flags with --calendar-file read: its text is the whole calendar set ("File not found", exit 4, for a path that names none). */
function withCalendarFile<T extends { calendarFile?: unknown }>(cmdOpts: T): T & { calendar?: string } {
  if (typeof cmdOpts.calendarFile !== 'string') return cmdOpts;
  return { ...cmdOpts, calendar: readUserFileSync(cmdOpts.calendarFile) };
}

/** The refusal of a calendar that changes dates, with the flags that answer it in place of the API's fields. */
function withCalendarFlags(error: unknown): unknown {
  const refused = asCLIError(error);
  if (refused.code !== 'CALENDAR_CHANGES_DATES') return error;
  const report = refused.details as CalendarChangeReport | undefined;
  if (!report?.writtenDates) return error;
  return new CLIError(
    refused.message.replace(/(?<=Nothing was changed\.).*$/s, '') +
      ` ${howToAnswer(report, 'Give --confirm-date-changes', '--keep-written-dates')} --dry-run shows what would change.`,
    refused.exitCode,
    refused.code,
    refused.details
  );
}
import { type CalendarChangeReport, howToAnswer } from '../services/calendarChange';
import { formatSuccessJson } from './formatters/jsonFormatter';
import { type WorldCalendarSet, storedCalendarSet } from '@althistory/calendar';

/** What an edit has to say, on stderr too: the answer on stdout has it in its `warnings`. */
function noticeEditWarnings({ warnings }: { warnings?: string[] }): void {
  for (const warning of warnings ?? []) process.stderr.write(`Warning: ${warning}\n`);
}

/** The world calendars a result carries itself (a generated world's), if any. */
function worldOf(result: unknown): WorldCalendarSet | undefined {
  return storedCalendarSet((result as { calendar?: unknown } | null)?.calendar) ?? undefined;
}

/** A graph's world calendars, to show its dates in; none for a graph without (or one that cannot be read). */
async function graphCalendar(
  engine: { getGraph(id: string): Promise<{ calendar?: unknown }> },
  graphId: string
): Promise<WorldCalendarSet | undefined> {
  try {
    return storedCalendarSet((await engine.getGraph(graphId)).calendar) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * The graph a command names: with `-g`, as every graph-scoped command takes
 * it, or as its argument (the older form `validate` and `export` kept).
 */
function graphIdArgument(positional: string | undefined, cmdOpts: Record<string, unknown> | undefined): string {
  const flag = typeof cmdOpts?.graphId === 'string' ? cmdOpts.graphId : undefined;
  if (positional && flag && positional !== flag) {
    throw new ValidationErrorCLI(`Two graphs were named: "${positional}" and -g "${flag}"; name one`);
  }
  const graphId = flag ?? positional;
  if (!graphId) throw new ValidationErrorCLI('A graph id is required: -g <id>');
  return graphId;
}

/**
 * How the CLI's commands look for the running app. `appAddresses` replaces
 * the default probe (`DEFAULT_APP_ADDRESSES`); a test gives an address no app
 * answers, so an app the developer has running on port 3000 cannot change
 * which engine a command runs on.
 */
export type CLIOptions = Pick<ExecutionContextOptions, 'appAddresses'>;

export function createProgram(cliOptions: CLIOptions = {}): Command {
  const program = new Command();
  const context = (opts: GlobalCLIOptions, extra: ExecutionContextOptions = {}): ExecutionContext =>
    new ExecutionContext(opts, { ...cliOptions, ...extra });

  program
    .name('althistory')
    .description('Althistory CLI: Agent-First temporal and causal history manipulation')
    .version('1.0.0')
    // A usage error is thrown, not exited on, so it is answered like any other
    // error; and a word the command does not take is one. Set before the
    // commands are made, which inherit both.
    .exitOverride()
    .allowExcessArguments(false);

  // Global options
  program
    .option('-j, --json', 'Output machine-readable JSON envelope to stdout')
    .option('--ndjson', 'Output newline-delimited JSON for stream processing')
    .option('--markdown', 'Output formatted Markdown where applicable')
    .option('--plain', 'Output simple plain text')
    .option('--direct', 'Execute in-process directly against local storage (bypass daemon)')
    .option('--url <url>', 'Backend daemon URL (default: http://localhost:3000)')
    .option('--api-key <key>', 'API key for authenticating with remote daemon')
    .option('-q, --quiet', 'Suppress advisory logs and progress on stderr')
    .option('-v, --verbose', 'Print debug traces to stderr');

  function getFormat(opts: GlobalCLIOptions): OutputFormat {
    if (opts.ndjson) return 'ndjson';
    if (opts.plain) return 'plain';
    if (opts.markdown) return 'markdown';
    return 'json'; // Default to JSON for agents
  }

  // --- Health / Info Command ---
  program
    .command('status')
    .alias('health')
    .alias('ping')
    .description('Check system health and execution mode')
    .action(async () => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const health = await engine.getHealth();
        const output = formatOutput(health, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  // --- Graph Commands ---
  const graphCmd = program.command('graph').description('Manage historical timeline graphs');

  graphCmd
    .command('list')
    .description('List the graphs')
    .option('--deleted', 'List the deleted graphs instead: those "graph restore" can bring back')
    .action(async (cmdOpts: { deleted?: boolean }) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const graphs = await engine.listGraphs({ deleted: cmdOpts.deleted === true });
        const output = formatOutput(graphs, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  graphCmd
    .command('create <name>')
    .description('Create a new historical graph')
    .option('-d, --description <desc>', 'Graph description')
    .option('--epoch-year <year>', "For an invented world: the stored year that is the world's year 1 (e.g. 1000)")
    .option('--era-label <label>', 'Written after a world year, as in "312 AR" (needs --epoch-year)')
    .option('--calendar-name <name>', "What the world's calendar is called (needs --epoch-year)")
    .option(
      '--month-names <names>',
      "The world's twelve month names, January's first, separated by commas or one per line, or as a JSON list (needs --epoch-year)"
    )
    .option(
      '--calendar-file <path>',
      "An invented world's calendars of any shape, as a JSON file ({ version: 2, dayLength, calendars, primary }; see docs/specs/world-calendars.md), instead of the simple flags"
    )
    .action(
      async (
        name: string,
        cmdOpts: {
          description?: string;
          epochYear?: string;
          eraLabel?: string;
          calendarName?: string;
          monthNames?: string;
          calendarFile?: string;
        }
      ) => {
        const opts = program.opts<GlobalCLIOptions>();
        const ctx = context(opts);
        const start = Date.now();
        try {
          const calendar = calendarFrom(withCalendarFile(cmdOpts));
          const engine = await ctx.getEngine();
          const graph = await engine.createGraph(name, cmdOpts.description, calendar);
          const output = formatOutput(graph, getFormat(opts), engine.mode, {
            durationMs: Date.now() - start,
            graphId: graph.id,
          });
          process.stdout.write(output + '\n');
        } finally {
          await ctx.shutdown();
        }
      }
    );

  graphCmd
    .command('info <id>')
    .alias('get')
    .description('Get metadata and statistics for a graph')
    .action(async (id: string) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const graph = await engine.getGraph(id);
        const output = formatOutput(graph, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: graph.id,
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  graphCmd
    .command('branch <id> <name>')
    .description('Branch an existing history graph, as it is now or as it was at an earlier version')
    .option(
      '--from-version <version>',
      'The version the branch starts from ("2" or "v2"; see "graph versions"); the newest without it'
    )
    .action(async (id: string, name: string, cmdOpts: { fromVersion?: string }) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const branched = await engine.branchGraph(id, name, cmdOpts.fromVersion);
        const output = formatOutput(branched, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: branched.id,
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  graphCmd
    .command('merge <sourceId> <targetId>')
    .description(
      'Merge what the source graph changed, added and deleted since the two last had the same history into the target graph. What only one of them changed needs no choice; a record both changed is a conflict, which stops the merge unless --strategy settles it'
    )
    .addOption(
      new Option(
        '--strategy <strategy>',
        'Which side wins every conflict; without it a conflict stops the merge'
      ).choices(['keep-source', 'keep-target'])
    )
    .option('--dry-run', 'Report what the merge would change, and its conflicts, and write nothing')
    .option(
      '--allow-unrelated',
      'Merge graphs that have no version in common: everything in the source is added, and nothing is deleted'
    )
    .option(
      '--allow-incomplete-history',
      'Merge although versions of the history are missing: the merge may bring back or undo what one of them settled'
    )
    .option(
      '--expected-target-version <version>',
      'Merge only if the target is still at this version, as a preview reported it (v3, or none)'
    )
    .option('--expected-source-version <version>', 'Merge only if the source is still at this version')
    .action(async (sourceId: string, targetId: string, cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const res = await engine.mergeGraph(sourceId, targetId, {
          strategy: cmdOpts?.strategy as string | undefined,
          dryRun: cmdOpts?.dryRun === true,
          allowUnrelated: cmdOpts?.allowUnrelated === true,
          allowIncompleteHistory: cmdOpts?.allowIncompleteHistory === true,
          expectedTargetVersion: cmdOpts?.expectedTargetVersion as string | undefined,
          expectedSourceVersion: cmdOpts?.expectedSourceVersion as string | undefined,
        });
        const output = formatOutput(res, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: targetId,
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  graphCmd
    .command('diff <sourceId> <targetId>')
    .description('Compute entity diff between two history graphs')
    .action(async (sourceId: string, targetId: string) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const diff = await engine.diffGraph(sourceId, targetId);
        // On stderr, as an export's: the answer on stdout names them too.
        process.stderr.write(unreadableNotice(diff));
        const output = formatOutput(diff, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  graphCmd
    .command('versions <id>')
    .description("List a graph's versions, newest first")
    .addOption(
      numberArgument('--limit <limit>', 'Most versions to list', { min: 1, max: 1000, integer: true }).default('50')
    )
    .action(async (id: string, cmdOpts: { limit: string }) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const res = await engine.listVersions(id, Number(cmdOpts.limit));
        const output = formatOutput(opts.plain || opts.ndjson ? res.versions : res, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: id,
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  graphCmd
    .command('storage <id>')
    .description('Show what a graph takes on disk, in bytes: its records, its version history and its live store')
    .action(async (id: string) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const res = await engine.getGraphStorage(id);
        const output = formatOutput(res, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: id,
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  graphCmd
    .command('rollback <id> <version>')
    .description('Roll a graph back to a version ("2" or "v2"; see "graph versions"), as a new version')
    .action(async (id: string, version: string) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const res = await engine.rollbackGraph(id, version);
        const output = formatOutput(res, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: id,
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  graphCmd
    .command('calendar <id>')
    .description(
      "Give a graph an invented world's calendar, or remove it. It replaces the whole calendar, so give every flag to keep. Where the graph's dates would read differently it asks for --confirm-date-changes or --keep-written-dates; --dry-run shows them"
    )
    .option('--epoch-year <year>', "The stored year that is the world's year 1 (e.g. 1000)")
    .option('--era-label <label>', 'Written after a world year, as in "312 AR"; without one a year reads "Year 312"')
    .option('--calendar-name <name>', "What the world's calendar is called")
    .option(
      '--month-names <names>',
      "The world's twelve month names, January's first, separated by commas or one per line, or as a JSON list"
    )
    .option(
      '--calendar-file <path>',
      "An invented world's calendars of any shape, as a JSON file ({ version: 2, dayLength, calendars, primary }; see docs/specs/world-calendars.md), instead of the simple flags"
    )
    .option('--from-graph <id>', 'Give it the calendar another graph has, instead of the flags above')
    .option('--clear', 'Remove the calendar, so years show as stored')
    .option('--dry-run', 'Show how many dates would read differently, with examples, and change nothing')
    .option(
      '--confirm-date-changes',
      'Keep every event where it is on the timeline, though its date reads differently in the new calendar'
    )
    .option(
      '--keep-written-dates',
      'Keep the dates as they are written, moving the events to where the new calendar puts them'
    )
    .action(
      async (
        id: string,
        cmdOpts: {
          epochYear?: string;
          eraLabel?: string;
          calendarName?: string;
          monthNames?: string;
          calendarFile?: string;
          fromGraph?: string;
          clear?: boolean;
          dryRun?: boolean;
          confirmDateChanges?: boolean;
          keepWrittenDates?: boolean;
        }
      ) => {
        const opts = program.opts<GlobalCLIOptions>();
        const ctx = context(opts);
        const start = Date.now();
        try {
          const calendar = calendarFrom(withCalendarFile(cmdOpts));
          if ([cmdOpts.clear, calendar, cmdOpts.fromGraph !== undefined].filter(Boolean).length > 1) {
            throw new ValidationErrorCLI('Give either --clear, --from-graph or a calendar, not both');
          }
          if (!cmdOpts.clear && !calendar && cmdOpts.fromGraph === undefined) {
            throw new ValidationErrorCLI(
              'Give --epoch-year (with --era-label, --calendar-name and --month-names if wanted), --calendar-file, --from-graph, or --clear'
            );
          }
          if (cmdOpts.confirmDateChanges && cmdOpts.keepWrittenDates) {
            throw new ValidationErrorCLI('Give either --confirm-date-changes or --keep-written-dates, not both');
          }
          const engine = await ctx.getEngine();
          const given =
            cmdOpts.fromGraph === undefined ? calendar : (await engine.getGraph(cmdOpts.fromGraph)).calendar;
          const graph = await engine
            .setGraphCalendar(id, given ?? null, {
              ...(cmdOpts.dryRun ? { dryRun: true } : {}),
              ...(cmdOpts.keepWrittenDates ? { keepDates: 'written' as const } : {}),
              ...(cmdOpts.confirmDateChanges ? { confirmDateChanges: true } : {}),
            })
            .catch((error) => {
              throw withCalendarFlags(error);
            });
          const output = formatOutput(graph, getFormat(opts), engine.mode, {
            durationMs: Date.now() - start,
            graphId: graph.id,
          });
          process.stdout.write(output + '\n');
        } finally {
          await ctx.shutdown();
        }
      }
    );

  graphCmd
    .command('delete <id>')
    .description(
      'Delete a graph with its events, arcs, links and versions. "graph restore" brings it back, until "graph purge" removes it for good'
    )
    .action(async (id: string) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        await engine.deleteGraph(id);
        const output = formatOutput({ success: true, deleted: id }, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: id,
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  graphCmd
    .command('restore <id>')
    .description('Bring a deleted graph back as it was, with its versions (see "graph list --deleted")')
    .action(async (id: string) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const graph = await engine.restoreGraph(id);
        const output = formatOutput(graph, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: graph.id,
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  graphCmd
    .command('purge <id>')
    .description('Remove a deleted graph, its contents and its versions for good. This cannot be undone')
    .requiredOption('--confirm-name <name>', "The graph's name, as it is written, to confirm it is the right one")
    .action(async (id: string, cmdOpts: { confirmName: string }) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const { complete } = await engine.deleteGraphPermanently(id, cmdOpts.confirmName);
        const result = {
          success: true,
          permanentlyDeleted: id,
          complete,
          ...(complete
            ? {}
            : {
                message: 'Some of its files could not be removed. Run the same command again, or start the server.',
              }),
        };
        const output = formatOutput(result, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: id,
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  // --- Event Commands (Phase 4) ---
  const eventCmd = program.command('event').description('Manage historical events within a timeline graph');

  eventCmd
    .command('add [description]')
    .description('Add a new historical event to a graph')
    .requiredOption('-g, --graph-id <id>', 'Target graph ID')
    .requiredOption(
      '-t, --timestamp <date>',
      'When it happened: ISO-8601, or in a graph with world calendars a date as the world writes it ("Thaw 4, 312 AR")'
    )
    .option('-a, --actor <actor>', 'Primary actor or entity (default: Unknown)')
    .option('--target <target>', 'Target actor or entity (default: None)')
    .option('-d, --description <description>', 'Event description (as event update takes it)')
    .option('--desc <description>', 'The older spelling of --description')
    .addOption(numberArgument('--importance <val>', 'Significance weighting (0 to 1)', { min: 0, max: 1 }).default('1'))
    .action(async (inlineDesc?: string, cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const desc = inlineDesc || (cmdOpts?.description as string) || (cmdOpts?.desc as string) || '';
        if (!desc.trim()) {
          throw new CLIError('Description is required', ExitCode.VALIDATION_FAILED);
        }
        const event = await engine.createEvent(String(cmdOpts?.graphId), {
          description: desc,
          timestamp: String(cmdOpts?.timestamp),
          actor: cmdOpts?.actor as string | undefined,
          target: cmdOpts?.target as string | undefined,
          importance: cmdOpts?.importance ? Number(cmdOpts.importance) : 1,
        });
        const output = formatOutput(event, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: String(cmdOpts?.graphId),
          // Each date also as the world writes it (worldDate, worldStart, worldEnd).
          calendar: await graphCalendar(engine, String(cmdOpts?.graphId)),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  eventCmd
    .command('list')
    .description('List events in a graph with optional filtering')
    .requiredOption('-g, --graph-id <id>', 'Target graph ID')
    .option('-a, --actor <actor>', 'Only the events whose actor is exactly this name')
    .option('-s, --search <text>', 'Only the events whose description, actor or target holds this text (any case)')
    .option('--from <date>', "Filter events on or after a date (ISO 8601, a year first, or the world's notation)")
    .option('--to <date>', 'Filter events on or before a date (its last moment, without a time)')
    .action(async (cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const events = await engine.listEvents(String(cmdOpts?.graphId), {
          actor: cmdOpts?.actor as string | undefined,
          search: cmdOpts?.search as string | undefined,
          from: cmdOpts?.from as string | undefined,
          to: cmdOpts?.to as string | undefined,
        });
        const output = formatOutput(events, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: String(cmdOpts?.graphId),
          // Each date also as the world writes it (worldDate, worldStart, worldEnd).
          calendar: await graphCalendar(engine, String(cmdOpts?.graphId)),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  eventCmd
    .command('get <id>')
    .description('Get an event by ID')
    .requiredOption('-g, --graph-id <id>', 'Target graph ID')
    .action(async (id: string, cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const event = await engine.getEvent(String(cmdOpts?.graphId), id);
        const output = formatOutput(event, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: String(cmdOpts?.graphId),
          // Each date also as the world writes it (worldDate, worldStart, worldEnd).
          calendar: await graphCalendar(engine, String(cmdOpts?.graphId)),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  eventCmd
    .command('update <id>')
    .description('Update an existing event')
    .requiredOption('-g, --graph-id <id>', 'Target graph ID')
    .option('-d, --description <desc>', 'New description')
    .option(
      '-t, --timestamp <date>',
      'When it happened: ISO-8601, or in a graph with world calendars a date as the world writes it ("Thaw 4, 312 AR")'
    )
    .option('-a, --actor <actor>', 'New actor')
    .option('--target <target>', 'New target')
    .action(async (id: string, cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const updated = await engine.updateEvent(String(cmdOpts?.graphId), id, {
          description: cmdOpts?.description as string | undefined,
          timestamp: cmdOpts?.timestamp as string | undefined,
          actor: cmdOpts?.actor as string | undefined,
          target: cmdOpts?.target as string | undefined,
        });
        noticeEditWarnings(updated);
        const output = formatOutput(updated, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: String(cmdOpts?.graphId),
          // Each date also as the world writes it (worldDate, worldStart, worldEnd).
          calendar: await graphCalendar(engine, String(cmdOpts?.graphId)),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  eventCmd
    .command('delete <id>')
    .description('Delete an event from a graph')
    .requiredOption('-g, --graph-id <id>', 'Target graph ID')
    .action(async (id: string, cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        await engine.deleteEvent(String(cmdOpts?.graphId), id);
        const output = formatOutput({ success: true, deleted: id }, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: String(cmdOpts?.graphId),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  // --- Arc Commands (Phase 4) ---
  const arcCmd = program.command('arc').description('Manage narrative and thematic arcs');

  arcCmd
    .command('create <name>')
    .description('Create a new narrative arc in a graph')
    .requiredOption('-g, --graph-id <id>', 'Target graph ID')
    .requiredOption(
      '-s, --start <date>',
      'When the arc begins: ISO-8601, or in a graph with world calendars a date as the world writes it ("Thaw 4, 312 AR")'
    )
    .requiredOption(
      '-e, --end <date>',
      'When the arc ends: ISO-8601, or in a graph with world calendars a date as the world writes it ("Thaw 4, 312 AR"); a day, month or year without a time ends at its last moment'
    )
    .option('-d, --description <desc>', 'Arc narrative description')
    .option('-p, --parent <parentArcId>', 'Parent arc ID for hierarchical nesting')
    .action(async (name: string, cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const arc = await engine.createArc(String(cmdOpts?.graphId), {
          name,
          startTime: String(cmdOpts?.start),
          endTime: String(cmdOpts?.end),
          description: cmdOpts?.description as string | undefined,
          parentArcId: cmdOpts?.parent as string | undefined,
        });
        const output = formatOutput(arc, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: String(cmdOpts?.graphId),
          // Each date also as the world writes it (worldDate, worldStart, worldEnd).
          calendar: await graphCalendar(engine, String(cmdOpts?.graphId)),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  arcCmd
    .command('list')
    .description('List all arcs in a graph')
    .requiredOption('-g, --graph-id <id>', 'Target graph ID')
    .action(async (cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const arcs = await engine.listArcs(String(cmdOpts?.graphId));
        const output = formatOutput(arcs, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: String(cmdOpts?.graphId),
          // Each date also as the world writes it (worldDate, worldStart, worldEnd).
          calendar: await graphCalendar(engine, String(cmdOpts?.graphId)),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  arcCmd
    .command('get <id>')
    .description('Get an arc by ID')
    .requiredOption('-g, --graph-id <id>', 'Target graph ID')
    .action(async (id: string, cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const arc = await engine.getArc(String(cmdOpts?.graphId), id);
        const output = formatOutput(arc, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: String(cmdOpts?.graphId),
          // Each date also as the world writes it (worldDate, worldStart, worldEnd).
          calendar: await graphCalendar(engine, String(cmdOpts?.graphId)),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  arcCmd
    .command('update <id>')
    .description('Update an arc: its name, description, dates or parent')
    .requiredOption('-g, --graph-id <id>', 'Target graph ID')
    .option('-n, --name <name>', 'New name')
    .option('-d, --description <desc>', 'New description')
    .option('-s, --start <date>', "New start: ISO-8601, or in a graph with world calendars the world's notation")
    .option('-e, --end <date>', 'New end; a day, month or year without a time ends at its last moment')
    .option('-p, --parent <parentArcId>', 'New parent arc ID')
    .option('--no-parent', 'Take the arc out of its parent, to the top level')
    .action(async (id: string, cmdOpts: Record<string, string | undefined> & { parent?: string | false }) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const data = {
          name: cmdOpts.name,
          description: cmdOpts.description,
          startTime: cmdOpts.start,
          endTime: cmdOpts.end,
          parentArcId: cmdOpts.parent === false ? null : cmdOpts.parent,
        };
        if (Object.values(data).every((value) => value === undefined)) {
          throw new ValidationErrorCLI(
            'Give at least one of --name, --description, --start, --end, --parent or --no-parent'
          );
        }
        const engine = await ctx.getEngine();
        const arc = await engine.updateArc(String(cmdOpts.graphId), id, data);
        noticeEditWarnings(arc);
        const output = formatOutput(arc, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: String(cmdOpts.graphId),
          calendar: await graphCalendar(engine, String(cmdOpts.graphId)),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  arcCmd
    .command('delete <id>')
    .description('Delete an arc from a graph')
    .requiredOption('-g, --graph-id <id>', 'Target graph ID')
    .action(async (id: string, cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        await engine.deleteArc(String(cmdOpts?.graphId), id);
        const output = formatOutput({ success: true, deleted: id }, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: String(cmdOpts?.graphId),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  arcCmd
    .command('assign <eventId>')
    .description('Place an event inside an arc')
    .requiredOption('-g, --graph-id <id>', 'Target graph ID')
    .requiredOption('-a, --arc <arcId>', 'Arc the event belongs to')
    .action(async (eventId: string, cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const event = await engine.assignEventToArc(String(cmdOpts?.graphId), eventId, String(cmdOpts?.arc));
        noticeEditWarnings(event);
        const output = formatOutput(
          { success: true, event, arcId: String(cmdOpts?.arc) },
          getFormat(opts),
          engine.mode,
          {
            durationMs: Date.now() - start,
            graphId: String(cmdOpts?.graphId),
            calendar: await graphCalendar(engine, String(cmdOpts?.graphId)),
          }
        );
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  // --- Causal Commands (Phase 4) ---
  const causalCmd = program.command('causal').description('Manage cause-and-effect relationships');

  causalCmd
    .command('link')
    .description('Create a causal link between two events')
    .requiredOption('-g, --graph-id <id>', 'Target graph ID')
    .requiredOption('-c, --cause <eventId>', 'Cause event ID')
    .requiredOption('-e, --effect <eventId>', 'Effect event ID')
    .addOption(numberArgument('-w, --weight <weight>', 'Causal weight (0 to 1)', { min: 0, max: 1 }).default('1'))
    .addOption(
      new Option('-t, --type <type>', 'Relationship type')
        .choices(['direct', 'indirect', 'contributory'])
        .default('direct')
    )
    .option('--evidence <text>', 'Why the cause led to the effect (required)')
    .option('-r, --reasoning <text>', 'The same as --evidence')
    .action(async (cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const evidence = readLinkEvidence(cmdOpts?.evidence) ?? readLinkEvidence(cmdOpts?.reasoning);
        if (evidence === undefined) {
          throw new ValidationErrorCLI(`--evidence is required: ${LINK_EVIDENCE_REQUIRED}`);
        }
        const engine = await ctx.getEngine();
        const link = await engine.createCausalLink(String(cmdOpts?.graphId), {
          causeId: String(cmdOpts?.cause),
          effectId: String(cmdOpts?.effect),
          weight: cmdOpts?.weight ? Number(cmdOpts.weight) : 1.0,
          type: (cmdOpts?.type as string) || 'direct',
          reasoning: evidence,
        });
        const output = formatOutput(link, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: String(cmdOpts?.graphId),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  causalCmd
    .command('unlink')
    .description('Remove a causal link, named by its two events, by its id, or by both')
    .requiredOption('-g, --graph-id <id>', 'Target graph ID')
    .option('-c, --cause <eventId>', 'Cause event ID')
    .option('-e, --effect <eventId>', 'Effect event ID')
    .option('--id <linkId>', 'The id of the link; without it, the oldest link between the two events is removed')
    .action(async (cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const { cause, effect, id } = (cmdOpts ?? {}) as Record<'cause' | 'effect' | 'id', string | undefined>;
        if (!(cause && effect) && !(id && !cause && !effect)) {
          throw new ValidationErrorCLI('Name the link by --cause and --effect, by --id, or by all three');
        }
        const engine = await ctx.getEngine();
        await engine.deleteCausalLink(String(cmdOpts?.graphId), cause, effect, id);
        const output = formatOutput({ success: true, unlinked: { cause, effect, id } }, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: String(cmdOpts?.graphId),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  causalCmd
    .command('list')
    .description('List all causal relationships in a graph')
    .requiredOption('-g, --graph-id <id>', 'Target graph ID')
    .action(async (cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const rels = await engine.listCausalLinks(String(cmdOpts?.graphId));
        const output = formatOutput(rels, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: String(cmdOpts?.graphId),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  causalCmd
    .command('paths')
    .description('Find all causal pathways between two events')
    .requiredOption('-g, --graph-id <id>', 'Target graph ID')
    .requiredOption('--from <eventId>', 'Starting cause event ID')
    .requiredOption('--to <eventId>', 'Target effect event ID')
    .addOption(
      numberArgument(
        '--max-depth <links>',
        `Longest path to follow, in links (1 to ${MAX_PATH_DEPTH}); "truncated" says when a search stopped early`,
        { min: 1, max: MAX_PATH_DEPTH, integer: true }
      ).default(String(DEFAULT_PATH_DEPTH))
    )
    .action(async (cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const res = await engine.findCausalPaths(
          String(cmdOpts?.graphId),
          String(cmdOpts?.from),
          String(cmdOpts?.to),
          Number(cmdOpts?.maxDepth)
        );
        const output = formatOutput(res, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: String(cmdOpts?.graphId),
          calendar: await graphCalendar(engine, String(cmdOpts?.graphId)),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  // --- Ingestion Commands ---
  const ingestCmd = program.command('ingest').description('Ingest historical events from text or web sources');

  ingestCmd
    .command('text [inlineText]')
    .description('Ingest history from text, a file, or stdin pipe')
    .option('-f, --file <path>', 'Path to file containing source text')
    .option('-g, --graph-id <id>', 'Target graph ID (creates new if omitted)')
    .option('--graph-name <name>', 'Name for new graph if creating')
    .addOption(
      new Option('-m, --mode <mode>', 'Extraction mode').choices(['pattern', 'llm', 'hybrid']).default('hybrid')
    )
    .addOption(providerOption())
    .option('--model <model>', 'LLM model name')
    .addOption(temperatureOption())
    .option('--group-arcs', 'Automatically cluster extracted events into narrative arcs')
    .option('--infer-causes', 'Automatically infer cause-and-effect links')
    .addOption(
      numberArgument('--min-confidence <threshold>', 'Minimum confidence threshold (0 to 1)', { min: 0, max: 1 })
    )
    .option('--dry-run', 'Preview extraction without saving to graph')
    .option('--include-assumed-era', 'Also write years given with no BC or AD (without the app)')
    .action(async (inlineText?: string, cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const text = await readInputText({
          inlineText,
          file: typeof cmdOpts?.file === 'string' ? cmdOpts.file : undefined,
          stdin: process.stdin,
          stdinIsTerminal: Boolean(process.stdin.isTTY),
        });

        if (!text || text.trim().length === 0) {
          throw new CLIError(
            'No text provided. Specify text argument, --file, or pipe input via stdin.',
            ExitCode.GENERAL_ERROR
          );
        }

        const mode = cmdOpts?.mode as 'pattern' | 'llm' | 'hybrid';
        const provider = cmdOpts?.provider as 'openai' | 'anthropic' | undefined;

        const engine = await ctx.getEngine();
        const result = await engine.ingestText(cmdOpts?.graphId as string | undefined, text, {
          mode,
          provider,
          model: cmdOpts?.model as string | undefined,
          temperature: cmdOpts?.temperature ? Number(cmdOpts.temperature) : undefined,
          groupArcs: Boolean(cmdOpts?.groupArcs),
          inferCauses: Boolean(cmdOpts?.inferCauses),
          minConfidence: cmdOpts?.minConfidence ? Number(cmdOpts.minConfidence) : undefined,
          dryRun: Boolean(cmdOpts?.dryRun),
          ...(cmdOpts?.includeAssumedEra ? { includeAssumedEra: true } : {}),
          graphName: cmdOpts?.graphName as string | undefined,
        });

        const output = formatOutput(result, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: result.graphId,
          // Its dates as the world writes them: a generated world's own calendars, or the graph's.
          calendar: worldOf(result) ?? (await graphCalendar(engine, result.graphId)),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  ingestCmd
    .command('url <url>')
    .description('Ingest history from a Wikipedia or web document URL')
    .option('-g, --graph-id <id>', 'Target graph ID (creates new if omitted)')
    .option('--graph-name <name>', 'Name for new graph if creating')
    .option('--follow-links', 'Follow internal hyperlinks to related articles')
    .addOption(
      numberArgument('--depth <depth>', 'Link following traversal depth (1 to 3)', { min: 1, max: 3, integer: true })
    )
    .addOption(numberArgument('--max-pages <max>', 'Maximum pages to fetch', { min: 1, integer: true }))
    .option('--filter <filter>', 'Regex filter for followed URLs')
    .addOption(providerOption())
    .option('--model <model>', 'LLM model name')
    .addOption(temperatureOption())
    .option('--group-arcs', 'Automatically cluster extracted events into narrative arcs')
    .option('--infer-causes', 'Automatically infer cause-and-effect links')
    .addOption(
      numberArgument('--min-confidence <threshold>', 'Minimum confidence threshold (0 to 1)', { min: 0, max: 1 })
    )
    .option('--dry-run', 'Preview extraction without saving to graph')
    .option('--include-assumed-era', 'Also write years given with no BC or AD (without the app)')
    .action(async (url: string, cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const result = await engine.ingestUrl(cmdOpts?.graphId as string | undefined, url, {
          followLinks: Boolean(cmdOpts?.followLinks),
          depth: cmdOpts?.depth ? Number(cmdOpts.depth) : undefined,
          maxPages: cmdOpts?.maxPages ? Number(cmdOpts.maxPages) : undefined,
          filter: cmdOpts?.filter as string | undefined,
          provider: cmdOpts?.provider as 'openai' | 'anthropic' | undefined,
          model: cmdOpts?.model as string | undefined,
          temperature: cmdOpts?.temperature ? Number(cmdOpts.temperature) : undefined,
          groupArcs: Boolean(cmdOpts?.groupArcs),
          inferCauses: Boolean(cmdOpts?.inferCauses),
          minConfidence: cmdOpts?.minConfidence ? Number(cmdOpts.minConfidence) : undefined,
          dryRun: Boolean(cmdOpts?.dryRun),
          ...(cmdOpts?.includeAssumedEra ? { includeAssumedEra: true } : {}),
          graphName: cmdOpts?.graphName as string | undefined,
        });

        const output = formatOutput(result, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: result.graphId,
          // Its dates as the world writes them: a generated world's own calendars, or the graph's.
          calendar: worldOf(result) ?? (await graphCalendar(engine, result.graphId)),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  ingestCmd
    .command('wikidata')
    .description('Ingest history from Wikidata SPARQL query or preset')
    .option('-g, --graph-id <id>', 'Target graph ID (creates new if omitted)')
    .option('--graph-name <name>', 'Name for new graph if creating')
    .addOption(
      new Option('--preset <preset>', 'Preset query')
        .choices(['historical-events', 'person-timeline'])
        .default('historical-events')
    )
    .option('--sparql <query>', 'Custom SPARQL query to execute')
    .addOption(numberArgument('--limit <limit>', 'Maximum entities to fetch', { min: 1, integer: true }))
    .option('--group-arcs', 'Automatically cluster extracted events into narrative arcs')
    .option('--infer-causes', 'Automatically infer cause-and-effect links')
    .addOption(
      numberArgument('--min-confidence <threshold>', 'Minimum confidence threshold (0 to 1)', { min: 0, max: 1 })
    )
    .option('--dry-run', 'Preview extraction without saving to graph')
    .action(async (cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const result = await engine.ingestWikidata(cmdOpts?.graphId as string | undefined, {
          preset: cmdOpts?.preset as string | undefined,
          sparql: cmdOpts?.sparql as string | undefined,
          limit: cmdOpts?.limit ? Number(cmdOpts.limit) : undefined,
          groupArcs: Boolean(cmdOpts?.groupArcs),
          inferCauses: Boolean(cmdOpts?.inferCauses),
          minConfidence: cmdOpts?.minConfidence ? Number(cmdOpts.minConfidence) : undefined,
          dryRun: Boolean(cmdOpts?.dryRun),
          graphName: cmdOpts?.graphName as string | undefined,
        });

        const output = formatOutput(result, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: result.graphId,
          // Its dates as the world writes them: a generated world's own calendars, or the graph's.
          calendar: worldOf(result) ?? (await graphCalendar(engine, result.graphId)),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  // With the app running, ingest stages an extraction for review; these read and write it.
  const inEngine = async (run: (engine: IEngine) => Promise<{ data: unknown; graphId?: string }>): Promise<void> => {
    const opts = program.opts<GlobalCLIOptions>();
    const ctx = context(opts);
    const start = Date.now();
    try {
      const engine = await ctx.getEngine();
      const { data, graphId } = await run(engine);
      const output = formatOutput(data, getFormat(opts), engine.mode, {
        durationMs: Date.now() - start,
        ...(graphId ? { graphId } : {}),
      });
      process.stdout.write(output + '\n');
    } finally {
      await ctx.shutdown();
    }
  };

  ingestCmd
    .command('jobs')
    .description('List the extractions waiting in the running app for review (without it, ingest writes at once)')
    .action(() => inEngine(async (engine) => ({ data: await engine.listIngestionJobs() })));

  ingestCmd
    .command('review <jobId>')
    .description('Show what a staged extraction holds, with the ids "ingest approve --events" takes')
    .action((jobId: string) => inEngine(async (engine) => ({ data: await engine.getIngestionReview(jobId) })));

  ingestCmd
    .command('approve <jobId>')
    .description('Write a staged extraction into a graph')
    .option('-g, --graph-id <id>', 'The graph to write into')
    .option('--graph-name <name>', 'Or the name of a new graph to create for it')
    .option('--events <ids>', 'Only these events, by id, separated by commas (default: those the review has selected)')
    .option('--confirm-reimport', 'Approve although an import cut off by a restart may already be in the graph')
    .action(
      (jobId: string, cmdOpts: { graphId?: string; graphName?: string; events?: string; confirmReimport?: boolean }) =>
        inEngine(async (engine) => {
          const eventIds = cmdOpts.events
            ?.split(',')
            .map((id) => id.trim())
            .filter(Boolean);
          if (eventIds && eventIds.length === 0) throw new ValidationErrorCLI('--events names no event');
          const result = await engine.approveIngestion(jobId, {
            graphId: cmdOpts.graphId,
            graphName: cmdOpts.graphName,
            ...(eventIds ? { eventIds } : {}),
            ...(cmdOpts.confirmReimport ? { confirmReimport: true } : {}),
          });
          return { data: result, graphId: result.graphId };
        })
    );

  // --- Generation Commands (Phase 3) ---
  const generate = program
    .command('generate')
    .description('Whole-cloth and counterfactual alternate history generator');

  generate
    .command('timeline')
    .description(
      'Generate a timeline whole-cloth: an alternate history from --premise and --divergence-point, or an invented world from --world'
    )
    .option('-p, --premise <text>', 'Counterfactual premise or what-if hypothesis (with --divergence-point)')
    .option('-d, --divergence-point <text>', 'Point of divergence anchor event (with --premise)')
    .option(
      '-w, --world <text>',
      'An invented world to chronicle from its founding, instead of --premise and --divergence-point'
    )
    .option(
      '--epoch-year <year>',
      "With --world: the stored year that is the world's year 1 (default: the start date's year, or 1000)"
    )
    .option('--era-label <label>', 'With --world: written after a world year, as in "312 AR"')
    .option('--calendar-name <name>', "With --world: what the world's calendar is called")
    .option(
      '--month-names <names>',
      "With --world: the world's twelve month names, January's first, separated by commas or one per line, or as a JSON list"
    )
    .option(
      '--calendar-file <path>',
      "With --world: the world's calendars of any shape, as a JSON file (see docs/specs/world-calendars.md), instead of the simple flags"
    )
    .option(
      '--start-date <date>',
      "Earliest timeline date boundary (ISO-8601, or with --world a date in the world's calendar)"
    )
    .option(
      '--end-date <date>',
      "Latest timeline date boundary (ISO-8601, or with --world a date in the world's calendar)"
    )
    .addOption(
      numberArgument('-n, --event-count <count>', 'Number of pivotal events to synthesize', {
        min: 1,
        integer: true,
      }).default('8')
    )
    .addOption(numberArgument('--depth <levels>', 'Arc hierarchy depth', { min: 1, integer: true }).default('1'))
    .addOption(
      new Option('--style <style>', 'Narrative style').choices(['academic', 'narrative', 'concise']).default('academic')
    )
    .addOption(providerOption())
    .option('--model <model>', 'LLM model name')
    .addOption(temperatureOption())
    .option('--graph-name <name>', 'Name for generated graph')
    .option('--dry-run', 'Preview generated timeline without persisting')
    .action(async (cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const style = cmdOpts?.style as 'academic' | 'narrative' | 'concise';
        const provider = cmdOpts?.provider as 'openai' | 'anthropic' | undefined;

        const run = cliGenerationHooks();
        const result = await engine
          .generateTimeline(
            {
              premise: cmdOpts?.premise as string | undefined,
              divergencePoint: cmdOpts?.divergencePoint as string | undefined,
              world: cmdOpts?.world as string | undefined,
              calendar: partialCalendarFrom(withCalendarFile(cmdOpts ?? {})),
              startDate: cmdOpts?.startDate as string | undefined,
              endDate: cmdOpts?.endDate as string | undefined,
              eventCount: cmdOpts?.eventCount ? Number(cmdOpts.eventCount) : 8,
              depth: cmdOpts?.depth ? Number(cmdOpts.depth) : 1,
              style,
              provider,
              model: cmdOpts?.model as string | undefined,
              temperature: cmdOpts?.temperature ? Number(cmdOpts.temperature) : undefined,
              graphName: cmdOpts?.graphName as string | undefined,
              dryRun: Boolean(cmdOpts?.dryRun),
            },
            run.hooks
          )
          .finally(run.dispose);

        const output = formatOutput(result, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: result.graphId,
          // Its dates as the world writes them: a generated world's own calendars, or the graph's.
          calendar: worldOf(result) ?? (await graphCalendar(engine, result.graphId)),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  generate
    .command('branch')
    .description('Fork an existing history graph at a pivot event with a counterfactual prompt')
    .requiredOption('-g, --source-graph-id <id>', 'Source graph ID to branch from')
    .requiredOption('-e, --diverge-at-event <id>', 'Event ID where history diverges')
    .requiredOption('-p, --counterfactual-prompt <prompt>', 'What-if divergence prompt')
    .requiredOption('-b, --branch-name <name>', 'Name for the new divergent branch')
    .addOption(
      numberArgument('-n, --event-count <count>', 'Number of divergent events to synthesize', {
        min: 1,
        integer: true,
      }).default('6')
    )
    .option(
      '--keep-later-events',
      "Keep the source's events after the point of divergence in the branch (left out by default)"
    )
    .addOption(providerOption())
    .option('--model <model>', 'LLM model name')
    .option('--dry-run', 'Preview divergent branch without persisting')
    .action(async (cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const provider = cmdOpts?.provider as 'openai' | 'anthropic' | undefined;

        const run = cliGenerationHooks();
        const result = await engine
          .generateBranch(
            {
              sourceGraphId: String(cmdOpts?.sourceGraphId || ''),
              divergeAtEventId: String(cmdOpts?.divergeAtEvent || ''),
              counterfactualPrompt: String(cmdOpts?.counterfactualPrompt || ''),
              branchName: String(cmdOpts?.branchName || ''),
              eventCount: cmdOpts?.eventCount ? Number(cmdOpts.eventCount) : 6,
              provider,
              model: cmdOpts?.model as string | undefined,
              dryRun: Boolean(cmdOpts?.dryRun),
              keepLaterEvents: Boolean(cmdOpts?.keepLaterEvents),
            },
            run.hooks
          )
          .finally(run.dispose);

        const output = formatOutput(result, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: result.graphId,
          // Its dates as the world writes them: a generated world's own calendars, or the graph's.
          calendar: worldOf(result) ?? (await graphCalendar(engine, result.graphId)),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  generate
    .command('expand')
    .description('Interpolate granular sub-events within an arc or time window')
    .requiredOption('-g, --graph-id <id>', 'Target graph ID')
    .option('-a, --arc <id>', 'Arc ID to expand')
    .option(
      '-w, --time-window <window>',
      "Time window: two dates, start/end (ISO 8601, a year first, or the world's notation)"
    )
    .addOption(
      numberArgument('-n, --event-count <count>', 'Number of sub-events to generate', {
        min: 1,
        integer: true,
      }).default('3')
    )
    .addOption(providerOption())
    .option('--model <model>', 'LLM model name')
    .option('--dry-run', 'Preview expansion without persisting')
    .action(async (cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const provider = cmdOpts?.provider as 'openai' | 'anthropic' | undefined;

        const run = cliGenerationHooks();
        const result = await engine
          .generateExpand(
            {
              graphId: String(cmdOpts?.graphId || ''),
              arcId: cmdOpts?.arc as string | undefined,
              timeWindow: cmdOpts?.timeWindow as string | undefined,
              eventCount: cmdOpts?.eventCount ? Number(cmdOpts.eventCount) : 3,
              provider,
              model: cmdOpts?.model as string | undefined,
              dryRun: Boolean(cmdOpts?.dryRun),
            },
            run.hooks
          )
          .finally(run.dispose);

        const output = formatOutput(result, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: result.graphId,
          // Its dates as the world writes them: a generated world's own calendars, or the graph's.
          calendar: worldOf(result) ?? (await graphCalendar(engine, result.graphId)),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  generate
    .command('simulate')
    .description('Advance timeline sequentially into the future based on causal pressures')
    .requiredOption('-g, --graph-id <id>', 'Target graph ID')
    .option('-s, --steps <steps>', 'Simulation steps, 1 to 10 (default: 3)', '3')
    .option(
      '-m, --months <months>',
      "Months of the graph's own calendar to advance per step, a whole number (default: one year of that calendar, a world's when it has one)"
    )
    .option('-d, --domain <domain>', 'Domain to evolve: political|military|economic|scientific|social|environmental')
    .option('-a, --anchor <eventId>', 'Point of divergence event ID (default: latest event)')
    .option('--aggressiveness <value>', 'Causal pressure bias between 0 and 1 (default: 0.5)')
    .option('--seed <text>', 'Premise recorded on every generated event')
    .option('--dry-run', 'Preview simulation without persisting')
    .action(async (cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        // Whole numbers, at least 1, refused here in either engine ("abc" or
        // 1.5 used to run as something else: remote mode sent null, and the
        // daemon ran its default). Without --months a hop is a year of the
        // graph's calendar, which is not 12 months in a world of 13.
        const wholeOption = (name: string, value: unknown, what: string, most?: number): number | undefined => {
          if (value === undefined) return undefined;
          const text = String(value).trim();
          if (
            !/^\d+$/.test(text) ||
            !Number.isSafeInteger(Number(text)) ||
            Number(text) < 1 ||
            (most !== undefined && Number(text) > most)
          ) {
            const range = most === undefined ? 'at least 1' : `from 1 to ${most}`;
            throw new CLIError(
              `--${name} must be a whole number of ${what}, ${range} (got '${text}')`,
              ExitCode.VALIDATION_FAILED
            );
          }
          return Number(text);
        };
        const steps = wholeOption('steps', cmdOpts?.steps, 'steps', MAX_SIMULATION_STEPS);
        const months = wholeOption('months', cmdOpts?.months, 'months');

        const engine = await ctx.getEngine();
        const domainValue = typeof cmdOpts?.domain === 'string' ? cmdOpts.domain : undefined;
        if (domainValue !== undefined && !isSimulationDomain(domainValue)) {
          throw new CLIError(
            `Invalid domain '${domainValue}'. Expected one of: political, military, economic, scientific, social, environmental`,
            ExitCode.VALIDATION_FAILED
          );
        }

        const aggressivenessValue =
          cmdOpts?.aggressiveness !== undefined
            ? String(cmdOpts.aggressiveness).trim() === ''
              ? NaN
              : Number(cmdOpts.aggressiveness)
            : undefined;
        if (
          aggressivenessValue !== undefined &&
          (isNaN(aggressivenessValue) || aggressivenessValue < 0 || aggressivenessValue > 1)
        ) {
          throw new CLIError('aggressiveness must be a number between 0 and 1', ExitCode.VALIDATION_FAILED);
        }

        const result = await engine.generateSimulate({
          graphId: String(cmdOpts?.graphId || ''),
          steps: steps ?? 3,
          ...(months !== undefined ? { timeAdvanceMonths: months } : {}),
          domain: domainValue,
          anchorEventId: cmdOpts?.anchor as string | undefined,
          aggressiveness: aggressivenessValue,
          seedContext: cmdOpts?.seed as string | undefined,
          dryRun: Boolean(cmdOpts?.dryRun),
        });

        const output = formatOutput(result, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: result.graphId,
          // Its dates as the world writes them: a generated world's own calendars, or the graph's.
          calendar: worldOf(result) ?? (await graphCalendar(engine, result.graphId)),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  // --- Validation Command ---
  program
    .command('validate [graphId]')
    .description('Validate graph temporal, containment, and causal integrity')
    .option('-g, --graph-id <id>', 'The graph to validate (or give it as the argument)')
    .option('--strict', 'Treat warnings as validation failures')
    .option('--auto-repair', 'Automatically repair detected issues')
    .action(async (positional: string | undefined, cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const graphId = graphIdArgument(positional, cmdOpts);
        const engine = await ctx.getEngine();
        const report = await engine.validateGraph(graphId, Boolean(cmdOpts?.strict), Boolean(cmdOpts?.autoRepair));

        const output = formatOutput(report, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId,
        });
        process.stdout.write(output + '\n');

        if (!report.valid) {
          process.exitCode = ExitCode.VALIDATION_FAILED;
        }
      } finally {
        await ctx.shutdown();
      }
    });

  // --- Export Command ---
  program
    .command('export [graphId]')
    .description('Export graph data to JSON, Markdown, Graphviz DOT or GraphML')
    .option('-g, --graph-id <id>', 'The graph to export (or give it as the argument)')
    .addOption(
      new Option(
        '-f, --format <format>',
        'Export format; naming one prints the document itself (without it, or with --json, the JSON envelope)'
      )
        .choices(['json', 'markdown', 'readable', 'html', 'dot', 'graphml'])
        .default('json')
    )
    .option('-o, --output <path>', 'Output file path')
    .action(async (positional: string | undefined, cmdOpts: Record<string, unknown>, command: Command) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const graphId = graphIdArgument(positional, cmdOpts);
        const engine = await ctx.getEngine();
        const requestedFormat = cmdOpts?.format as ExportFormat;

        const result = await engine.exportGraph(graphId, requestedFormat, cmdOpts?.output as string | undefined);
        // On stderr, so the export on stdout stays the document.
        if (result.adjustments) process.stderr.write(adjustmentNotice(result.adjustments, result.format));

        if (cmdOpts?.output) {
          const output = formatOutput(
            {
              graphId,
              format: result.format,
              outputPath: result.outputPath,
              bytesWritten: result.bytesWritten,
              ...(result.adjustments ? { adjustments: result.adjustments } : {}),
            },
            getFormat(opts),
            engine.mode,
            { durationMs: Date.now() - start, graphId }
          );
          process.stdout.write(output + '\n');
        } else if (getFormat(opts) === 'json' && (opts.json || command.getOptionValueSource('format') !== 'cli')) {
          const output = formatOutput(result, 'json', engine.mode, {
            durationMs: Date.now() - start,
            graphId,
          });
          process.stdout.write(output + '\n');
        } else {
          process.stdout.write((result.content || '') + '\n');
        }
      } finally {
        await ctx.shutdown();
      }
    });

  // --- Import Command ---
  program
    .command('import <source>')
    .description('Import graph data from JSON file or string')
    .addOption(
      new Option('-s, --strategy <strategy>', 'What to do with an id the graph already holds')
        .choices(['skip', 'overwrite', 'rename'])
        .default('skip')
    )
    .option('-g, --graph-id <id>', 'Target graph ID')
    .action(async (source: string, cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const ctx = context(opts);
      const start = Date.now();
      try {
        const engine = await ctx.getEngine();
        const strategy = cmdOpts?.strategy as 'skip' | 'overwrite' | 'rename';

        const result = await engine.importGraph(source, {
          strategy,
          graphId: cmdOpts?.graphId as string | undefined,
        });

        const output = formatOutput(result, getFormat(opts), engine.mode, {
          durationMs: Date.now() - start,
          graphId: result.graphId,
          // Its dates as the world writes them: a generated world's own calendars, or the graph's.
          calendar: worldOf(result) ?? (await graphCalendar(engine, result.graphId)),
        });
        process.stdout.write(output + '\n');
      } finally {
        await ctx.shutdown();
      }
    });

  // --- Model Context Protocol (MCP) Server Command ---
  program
    .command('mcp')
    .description('Run stdio JSON-RPC 2.0 Model Context Protocol (MCP) server')
    .action(async () => {
      const opts = program.opts<GlobalCLIOptions>();
      // An agent working through the app: its changes are announced as an agent's.
      const ctx = context(opts, { client: 'mcp' });
      // Decided again at each call: the client often starts this server before the app.
      const engine = await ctx.getFollowingEngine();
      const server = new McpServer(engine);
      server.start(process.stdin, process.stdout);

      await new Promise<void>((resolve) => {
        process.stdin.on('end', () => {
          server.stop();
          resolve();
        });
        process.stdin.on('close', () => {
          server.stop();
          resolve();
        });
      });

      await server.whenIdle();
      await ctx.shutdown();
    });

  // --- Prompt Command ---
  program
    .command('prompt [name] [args...]')
    .description(
      'Print an agent prompt for working with Althistory (worldbuild, alternate_history, grow_history), with its arguments as key=value; without a name, list them. The MCP server offers the same prompts.'
    )
    .action(async (name: string | undefined, rawArgs: string[] = []) => {
      const opts = program.opts<GlobalCLIOptions>();
      if (!name) {
        if (opts.plain) {
          const lines = MCP_PROMPTS.map(
            (prompt) =>
              `${prompt.name}: ${prompt.description}\n  ${prompt.arguments
                .map((argument) => `${argument.name}${argument.required ? '' : ' (optional)'}`)
                .join(', ')}`
          );
          process.stdout.write(lines.join('\n') + '\n');
        } else {
          process.stdout.write(formatSuccessJson({ prompts: MCP_PROMPTS }, 'direct') + '\n');
        }
        return;
      }

      const args: Record<string, string> = {};
      for (const pair of rawArgs) {
        const separator = pair.indexOf('=');
        if (separator <= 0) {
          throw new ValidationErrorCLI(`Expected key=value, got "${pair}" (for example world="A drowned archipelago")`);
        }
        args[pair.slice(0, separator)] = pair.slice(separator + 1);
      }
      const prompt = renderPrompt(name, args);
      if (opts.plain) {
        process.stdout.write(prompt.text + '\n');
      } else {
        process.stdout.write(
          formatSuccessJson({ name, description: prompt.description, text: prompt.text }, 'direct') + '\n'
        );
      }
    });

  // --- Schema Command ---
  program
    .command('schema')
    .description('Output the JSON Schema of the CLI commands, or of the MCP tools')
    .option('--tool <name>', 'Filter by specific MCP tool name')
    .option('--mcp', 'Output the schemas of the MCP tools instead of the commands')
    .action(async (cmdOpts?: Record<string, unknown>) => {
      const opts = program.opts<GlobalCLIOptions>();
      const toolName = cmdOpts?.tool as string | undefined;

      if (toolName) {
        const found = MCP_TOOLS.find((t) => t.name === toolName);
        if (!found) {
          throw new CLIError(`Tool schema not found: ${toolName}`, ExitCode.NOT_FOUND);
        }
        if (opts.plain) {
          process.stdout.write(JSON.stringify(found, null, 2) + '\n');
        } else {
          process.stdout.write(formatSuccessJson(found, 'direct') + '\n');
        }
        return;
      }

      const document = cmdOpts?.mcp
        ? { protocolVersion: '2024-11-05', tools: MCP_TOOLS }
        : buildCommandJsonSchema(program);

      if (opts.plain) {
        process.stdout.write(JSON.stringify(document, null, 2) + '\n');
      } else {
        process.stdout.write(formatSuccessJson(document, 'direct') + '\n');
      }
    });

  describeUsage(program);
  return program;
}

/** Examples shown by `--help`, by command path. */
const EXAMPLES: Record<string, string[]> = {
  '': [
    'althistory graph create "Alt 1914" --plain',
    'althistory event list -g <graphId> --json   # {"success":true,"data":[...],"meta":{"mode":"direct",...}}',
    'althistory graph list --bogus               # {"success":false,"error":{"code":"VALIDATION_FAILED",...}}, exit 2',
  ],
  'graph rollback': ['althistory graph versions <graphId>', 'althistory graph rollback <graphId> v2'],
  'event add': [
    'althistory event add -g <graphId> -t 1914-06-28 -a "Gavrilo Princip" --target "Franz Ferdinand" "Shot in Sarajevo"',
    '# data: {"id":"...","graphId":"...","description":"...","timestamp":"1914-06-28T00:00:00.000Z",...}',
  ],
  'causal link': ['althistory causal link -g <graphId> -c <causeId> -e <effectId> --evidence "The ultimatum followed"'],
  'causal paths': [
    'althistory causal paths -g <graphId> --from <eventId> --to <eventId>',
    '# data: {"paths":[["a","b","c"]],"count":1,"truncated":false,"maxDepth":100}',
  ],
  'ingest approve': ['althistory ingest jobs', 'althistory ingest approve <jobId> --graph-name "Rome"'],
};

/** Mark required options in the help, and give the commands their examples. */
function describeUsage(command: Command, path = ''): void {
  for (const option of command.options) {
    if (option.mandatory) option.description = `${option.description} (required)`;
  }
  const examples = EXAMPLES[path];
  if (examples) command.addHelpText('after', `\nExamples:\n${examples.map((line) => `  ${line}`).join('\n')}`);
  for (const sub of command.commands) describeUsage(sub, path ? `${path} ${sub.name()}` : sub.name());
}

/** An LLM provider, refused when it is not one. */
function providerOption(): Option {
  return new Option('--provider <provider>', 'LLM provider').choices(['openai', 'anthropic']);
}

function temperatureOption(): Option {
  return numberArgument(
    '--temperature <val>',
    "LLM sampling temperature (left out: 0 for OpenAI's chat models; the API's own default for its reasoning models and for Anthropic, whose default model claude-haiku-5-5 accepts only 1)",
    { min: 0, max: 2 }
  );
}

/**
 * Keep stdout for the answer, and stderr for what matters: what the services
 * log (start-up, shutdown, each step) is shown only with --verbose, on stderr;
 * their warnings unless --quiet. Returns what puts the console back.
 */
function quietConsole(args: string[]): () => void {
  const verbose = args.includes('-v') || args.includes('--verbose');
  const quiet = args.includes('-q') || args.includes('--quiet');
  const original = { log: console.log, info: console.info, debug: console.debug, warn: console.warn };
  const toStderr = (...values: unknown[]): void => {
    process.stderr.write(values.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ') + '\n');
  };
  const drop = (): void => undefined;
  console.log = verbose ? toStderr : drop;
  console.info = verbose ? toStderr : drop;
  console.debug = verbose ? toStderr : drop;
  if (quiet && !verbose) console.warn = drop;
  return () => Object.assign(console, original);
}

/**
 * An error as the CLI reports it. A service's own refusal keeps its meaning
 * in direct mode, as the daemon's HTTP status keeps it in remote mode: a
 * validation, a temporal constraint or a paradox exits 2, a missing entity 4.
 */
export function asCLIError(err: unknown): CLIError {
  if (err instanceof CLIError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof ValidationError || err instanceof TemporalConstraintError || err instanceof CausalParadoxError) {
    return new ValidationErrorCLI(message);
  }
  if (err instanceof NotFoundError) return new NotFoundErrorCLI(message);
  // Any other error of the app's own exits 1 with the code and details the
  // daemon's envelope would carry (#116): a class's own code where it names
  // one (SIMULATION_NOT_RECORDED), else its name's (GRAPH_BEING_COPIED), as
  // remote mode reads them from the envelope.
  if (err instanceof AppError) {
    return new CLIError(
      message,
      ExitCode.GENERAL_ERROR,
      errorCodeOf(err),
      ErrorHandler.formatErrorResponse(err).details
    );
  }
  return new CLIError(message, ExitCode.GENERAL_ERROR);
}

/** The mode an error happened in: the engine's, or the one the command would have run in. */
async function modeOfError(program: Command, cliOptions: CLIOptions): Promise<'direct' | 'remote'> {
  if (ExecutionContext.lastMode) return ExecutionContext.lastMode;
  try {
    return await new ExecutionContext(program.opts<GlobalCLIOptions>(), cliOptions).plannedMode();
  } catch {
    return 'direct';
  }
}

export async function runCLI(args: string[] = process.argv, cliOptions: CLIOptions = {}): Promise<number> {
  const program = createProgram(cliOptions);
  ExecutionContext.lastMode = undefined;
  const isJson =
    args.includes('-j') || args.includes('--json') || (!args.includes('--plain') && !args.includes('--markdown'));
  // In JSON output a usage error is the envelope alone; otherwise commander's own text.
  if (isJson) silenceUsageErrors(program);
  const restoreConsole = quietConsole(args);

  try {
    process.exitCode = undefined;
    await program.parseAsync(args);
    return process.exitCode || ExitCode.SUCCESS;
  } catch (err: unknown) {
    let cliErr: CLIError;
    if (err instanceof CommanderError) {
      // --help and --version have printed what was asked for.
      if (err.exitCode === 0) return ExitCode.SUCCESS;
      // Commander has already written its own message to stderr.
      if (!isJson) return ExitCode.VALIDATION_FAILED;
      cliErr = new ValidationErrorCLI(
        err.code === 'commander.help'
          ? 'No command was given; run with --help to list them'
          : err.message.replace(/^error: /, '')
      );
    } else {
      cliErr = asCLIError(err);
    }

    if (isJson) {
      const formatted = formatErrorJson(
        cliErr.message,
        cliErr.code,
        await modeOfError(program, cliOptions),
        cliErr.details
      );
      process.stdout.write(formatted + '\n');
    } else {
      logger.error(`${cliErr.code}: ${cliErr.message}`);
    }

    return cliErr.exitCode;
  } finally {
    restoreConsole();
  }
}

function silenceUsageErrors(command: Command): void {
  command.configureOutput({ writeErr: () => undefined });
  command.commands.forEach(silenceUsageErrors);
}

// When executed directly as entrypoint
if (require.main === module || process.argv[1]?.endsWith('index.ts') || process.argv[1]?.endsWith('althistory')) {
  // A reader that has gone (`| head`) is not an error: what is left is dropped.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') throw error;
    });
  }
  runCLI().then((code) => {
    // A pipe takes stdout in pieces, and exiting drops what is still queued
    // (output was cut at 64 KB): each stream is drained first.
    process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
  });
}
