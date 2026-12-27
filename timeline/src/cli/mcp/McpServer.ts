import * as readline from 'readline';
import { LINK_EVIDENCE_REQUIRED, readLinkEvidence } from '@/utils/linkEvidence';
import { IEngine } from '../engine/IEngine';
import { MCP_TOOLS } from './toolDefinitions';
import { MCP_PROMPTS, renderPrompt } from './prompts';
import type { SimulationDomain } from '@/services/SimulationService';
import { readArguments } from './validateArguments';
import { calendarFrom, partialCalendarFrom } from '../utils/calendarOptions';
import { ValidationErrorCLI } from '../utils/exitCodes';
import { storedCalendarSet } from '@althistory/calendar';
import { withAxisTimes, withWorldDates } from './worldDates';

/** An optional text argument, already checked against the tool's schema. */
function optionalString(value: unknown): string | undefined {
  return value as string | undefined;
}

/** An optional version, "v2" or 2, checked in the same way. */
function optionalVersion(value: unknown): string | undefined {
  return value === undefined || value === null ? undefined : String(value);
}

/** An update with nothing to change is a mistake to say, not a silent no-op. */
function requireChange(changes: Record<string, unknown>): void {
  if (Object.values(changes).every((value) => value === undefined)) {
    throw new ValidationErrorCLI(`Give at least one of ${Object.keys(changes).join(', ')} to change`);
  }
}

class MethodNotFoundError extends Error {}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export class McpServer {
  private rl?: readline.Interface;
  private isRunning = false;
  /** Requests still being answered; the input can close before they finish. */
  private readonly inFlight = new Set<Promise<void>>();
  /**
   * One controller per tool call still running, by its JSON-RPC id, so a
   * `notifications/cancelled` from the client can stop the call. A generation
   * call hands its signal to the engine, which cancels the app's job.
   */
  private readonly calls = new Map<string | number, AbortController>();

  constructor(private readonly engine: IEngine) {}

  /**
   * Handles a single raw JSON-RPC string message.
   * Returns response string or null if notification.
   */
  async handleMessage(rawMessage: string): Promise<string | null> {
    const trimmed = rawMessage.trim();
    if (!trimmed) return null;

    let request: JsonRpcRequest;
    try {
      request = JSON.parse(trimmed) as JsonRpcRequest;
    } catch (err) {
      const parseError: JsonRpcResponse = {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32700,
          message: `Parse error: ${(err as Error).message}`,
        },
      };
      return JSON.stringify(parseError);
    }

    // Ignore notifications without id
    const isNotification = request.id === undefined || request.id === null;

    // A client that gives up on a request (a timeout, a stop button) says so; the
    // call it names is asked to stop. There is no response to a notification.
    if (request.method === 'notifications/cancelled') {
      const requestId = request.params?.requestId;
      if (typeof requestId === 'string' || typeof requestId === 'number') {
        this.calls.get(requestId)?.abort();
      }
      return null;
    }

    const controller = new AbortController();
    const callId = !isNotification && request.method === 'tools/call' ? (request.id as string | number) : undefined;
    if (callId !== undefined) this.calls.set(callId, controller);

    try {
      const result = await this.dispatch(request.method, request.params, controller.signal);
      // The only thing that aborts the signal is the client's own cancellation,
      // and a receiver SHOULD NOT answer a request the sender cancelled.
      if (isNotification || controller.signal.aborted) {
        return null;
      }
      const response: JsonRpcResponse = {
        jsonrpc: '2.0',
        id: request.id ?? null,
        result,
      };
      return JSON.stringify(response);
    } catch (err) {
      if (isNotification || controller.signal.aborted) {
        return null;
      }
      const response: JsonRpcResponse = {
        jsonrpc: '2.0',
        id: request.id ?? null,
        error: {
          // A request the server understood but whose parameters are wrong
          // (an unknown prompt, a missing argument) is the caller's to fix.
          code: err instanceof MethodNotFoundError ? -32601 : err instanceof ValidationErrorCLI ? -32602 : -32603,
          message: (err as Error).message,
        },
      };
      return JSON.stringify(response);
    } finally {
      if (callId !== undefined && this.calls.get(callId) === controller) this.calls.delete(callId);
    }
  }

  /**
   * Dispatches incoming JSON-RPC methods.
   */
  private async dispatch(method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: '2024-11-05',
          capabilities: {
            tools: {},
            prompts: {},
          },
          serverInfo: {
            name: 'althistory-mcp',
            version: '1.0.0',
          },
        };

      case 'notifications/initialized':
        return {};

      case 'ping':
        return {};

      case 'tools/list':
        return {
          tools: MCP_TOOLS,
        };

      case 'tools/call':
        return this.callTool(params, signal);

      case 'prompts/list':
        return {
          prompts: MCP_PROMPTS,
        };

      case 'prompts/get': {
        const name = String(params?.name ?? '');
        const args = (params?.arguments as Record<string, unknown> | undefined) || {};
        const prompt = renderPrompt(name, args);
        return {
          description: prompt.description,
          messages: [{ role: 'user', content: { type: 'text', text: prompt.text } }],
        };
      }

      default:
        throw new MethodNotFoundError(`Method not found: ${method}`);
    }
  }

  /**
   * Executes an MCP tool call against the engine.
   */
  private async callTool(params?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const name = String(params?.name || '');

    try {
      const definition = MCP_TOOLS.find((tool) => tool.name === name);
      if (!definition) {
        return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
      }
      // Checked against the tool's schema before anything runs.
      const args = readArguments(definition, params?.arguments);

      let toolOutput: unknown;

      switch (name) {
        case 'althistory_list_graphs': {
          toolOutput = await this.engine.listGraphs({ deleted: args.deleted === true });
          break;
        }

        case 'althistory_create_graph': {
          toolOutput = await this.engine.createGraph(
            String(args.name),
            optionalString(args.description),
            calendarFrom(args)
          );
          break;
        }

        case 'althistory_set_calendar': {
          const calendar = calendarFrom(args);
          const fromGraphId = optionalString(args.fromGraphId);
          if ([args.clear === true, calendar, fromGraphId].filter(Boolean).length > 1) {
            throw new Error('Give either clear, fromGraphId or a calendar, not both');
          }
          if (args.clear !== true && !calendar && !fromGraphId) {
            throw new Error(
              'Give calendar (calendars of any shape), or epochYear (with eraLabel, calendarName and monthNames if wanted), or fromGraphId, or clear: true'
            );
          }
          const given = fromGraphId ? (await this.engine.getGraph(fromGraphId)).calendar : calendar;
          toolOutput = await this.engine.setGraphCalendar(String(args.graphId), given ?? null, {
            ...(args.dryRun === true ? { dryRun: true } : {}),
            ...(args.keepDates === undefined ? {} : { keepDates: args.keepDates as 'moments' | 'written' }),
            ...(args.confirmDateChanges === true ? { confirmDateChanges: true } : {}),
          });
          break;
        }

        case 'althistory_create_event': {
          const graphId = String(args.graphId);
          const arcId = optionalString(args.arcId);
          let event = await this.engine.createEvent(graphId, {
            description: String(args.description),
            timestamp: String(args.timestamp),
            actor: optionalString(args.actor),
            target: optionalString(args.target),
          });
          if (arcId) {
            try {
              event = await this.engine.assignEventToArc(graphId, event.id, arcId);
            } catch (err) {
              // The event exists; say so, so the agent does not create it twice.
              throw new Error(
                `Created event ${event.id}, but could not put it in arc ${arcId}: ${(err as Error).message}`
              );
            }
          }
          toolOutput = event;
          break;
        }

        case 'althistory_create_arc': {
          toolOutput = await this.engine.createArc(String(args.graphId), {
            name: String(args.name),
            startTime: String(args.startTime),
            endTime: String(args.endTime),
            description: optionalString(args.description),
            parentArcId: optionalString(args.parentArcId),
          });
          break;
        }

        case 'althistory_assign_to_arc': {
          toolOutput = await this.engine.assignEventToArc(
            String(args.graphId),
            String(args.eventId),
            String(args.arcId)
          );
          break;
        }

        case 'althistory_link_events': {
          // `reasoning` is the older name for `evidence`; one of the two must have something in it.
          const evidence = readLinkEvidence(args.evidence) ?? readLinkEvidence(args.reasoning);
          if (evidence === undefined) {
            throw new Error(LINK_EVIDENCE_REQUIRED);
          }
          toolOutput = await this.engine.createCausalLink(String(args.graphId), {
            causeId: String(args.causeId),
            effectId: String(args.effectId),
            type: optionalString(args.type) ?? 'direct',
            weight: args.weight as number | undefined,
            reasoning: evidence,
          });
          break;
        }

        case 'althistory_ingest_text': {
          toolOutput = await this.engine.ingestText(optionalString(args.graphId), String(args.text), {
            mode: (args.mode as 'pattern' | 'llm' | 'hybrid' | undefined) ?? 'hybrid',
            // Left to the engine that runs the call: the mode can change between here
            // and there, and the app refuses these two.
            groupArcs: args.groupArcs as boolean | undefined,
            inferCauses: args.inferCauses as boolean | undefined,
            enrichByDefault: true,
            ...(args.includeAssumedEra === true ? { includeAssumedEra: true } : {}),
            dryRun: Boolean(args.dryRun),
          });
          break;
        }

        case 'althistory_generate_timeline': {
          toolOutput = await this.engine.generateTimeline(
            {
              premise: optionalString(args.premise),
              divergencePoint: optionalString(args.divergencePoint),
              world: optionalString(args.world),
              calendar: partialCalendarFrom(args),
              startDate: args.startDate ? String(args.startDate) : undefined,
              endDate: args.endDate ? String(args.endDate) : undefined,
              eventCount: typeof args.eventCount === 'number' ? args.eventCount : undefined,
              style: args.style as 'academic' | 'narrative' | 'concise' | undefined,
              dryRun: Boolean(args.dryRun),
            },
            { signal }
          );
          break;
        }

        case 'althistory_branch_timeline': {
          toolOutput = await this.engine.generateBranch(
            {
              sourceGraphId: String(args.sourceGraphId),
              divergeAtEventId: String(args.divergeAtEventId),
              counterfactualPrompt: String(args.counterfactualPrompt),
              branchName: String(args.branchName),
              eventCount: typeof args.eventCount === 'number' ? args.eventCount : undefined,
              dryRun: Boolean(args.dryRun),
              keepLaterEvents: Boolean(args.keepLaterEvents),
            },
            { signal }
          );
          break;
        }

        case 'althistory_simulate_timeline': {
          const domain = args.domain as SimulationDomain | undefined;
          toolOutput = await this.engine.generateSimulate({
            graphId: String(args.graphId),
            steps: typeof args.steps === 'number' ? args.steps : undefined,
            timeAdvanceMonths: typeof args.timeAdvanceMonths === 'number' ? args.timeAdvanceMonths : undefined,
            anchorEventId: args.anchorEventId ? String(args.anchorEventId) : undefined,
            domain,
            aggressiveness: typeof args.aggressiveness === 'number' ? args.aggressiveness : undefined,
            seedContext: args.seedContext ? String(args.seedContext) : undefined,
            dryRun: Boolean(args.dryRun),
          });
          break;
        }

        case 'althistory_query_causal_path': {
          toolOutput = await this.engine.findCausalPaths(
            String(args.graphId),
            String(args.fromEventId),
            String(args.toEventId),
            args.maxDepth as number | undefined
          );
          break;
        }

        case 'althistory_validate_graph': {
          toolOutput = await this.engine.validateGraph(
            String(args.graphId),
            Boolean(args.strict),
            Boolean(args.autoRepair)
          );
          break;
        }

        case 'althistory_export_context': {
          const format = (args.format as 'markdown' | 'json' | 'dot' | undefined) ?? 'markdown';

          const exported = await this.engine.exportGraph(String(args.graphId), format);
          toolOutput = exported.content;
          break;
        }

        case 'althistory_list_events': {
          toolOutput = await this.engine.listEvents(String(args.graphId), {
            actor: optionalString(args.actor),
            search: optionalString(args.search),
            from: optionalString(args.from),
            to: optionalString(args.to),
          });
          break;
        }

        case 'althistory_get_event': {
          toolOutput = await this.engine.getEvent(String(args.graphId), String(args.eventId));
          break;
        }

        case 'althistory_update_event': {
          const changes = {
            description: optionalString(args.description),
            timestamp: optionalString(args.timestamp),
            actor: optionalString(args.actor),
            target: optionalString(args.target),
          };
          requireChange(changes);
          toolOutput = await this.engine.updateEvent(String(args.graphId), String(args.eventId), changes);
          break;
        }

        case 'althistory_delete_event': {
          await this.engine.deleteEvent(String(args.graphId), String(args.eventId));
          toolOutput = { success: true, deleted: args.eventId };
          break;
        }

        case 'althistory_unlink_events': {
          const [cause, effect, id] = [args.causeId, args.effectId, args.linkId].map(optionalString);
          if (!(cause && effect) && !(id && !cause && !effect)) {
            throw new ValidationErrorCLI('Name the link by causeId and effectId, by linkId, or by all three');
          }
          await this.engine.deleteCausalLink(String(args.graphId), cause, effect, id);
          toolOutput = { success: true, unlinked: { cause, effect, id } };
          break;
        }

        case 'althistory_list_arcs': {
          toolOutput = await this.engine.listArcs(String(args.graphId));
          break;
        }

        case 'althistory_update_arc': {
          const changes = {
            name: optionalString(args.name),
            description: optionalString(args.description),
            startTime: optionalString(args.startTime),
            endTime: optionalString(args.endTime),
            parentArcId: args.removeParent === true ? null : optionalString(args.parentArcId),
          };
          if (args.removeParent === true && args.parentArcId !== undefined) {
            throw new ValidationErrorCLI('Give either parentArcId or removeParent, not both');
          }
          requireChange(changes);
          toolOutput = await this.engine.updateArc(String(args.graphId), String(args.arcId), changes);
          break;
        }

        case 'althistory_delete_arc': {
          await this.engine.deleteArc(String(args.graphId), String(args.arcId));
          toolOutput = { success: true, deleted: args.arcId };
          break;
        }

        case 'althistory_delete_graph': {
          await this.engine.deleteGraph(String(args.graphId));
          // Returned here: there is no graph left to read a calendar from.
          return { content: [{ type: 'text', text: JSON.stringify({ success: true, deleted: args.graphId }) }] };
        }

        case 'althistory_restore_graph': {
          toolOutput = await this.engine.restoreGraph(String(args.graphId));
          break;
        }

        case 'althistory_list_versions': {
          toolOutput = await this.engine.listVersions(String(args.graphId), args.limit as number | undefined);
          break;
        }

        case 'althistory_rollback_graph': {
          toolOutput = await this.engine.rollbackGraph(String(args.graphId), String(args.version));
          break;
        }

        case 'althistory_merge_graphs': {
          // An empty argument is left out; one of these left out would drop the guard it was given for.
          for (const field of ['expectedTargetVersion', 'expectedSourceVersion']) {
            if ((params?.arguments as Record<string, unknown> | undefined)?.[field] !== '') continue;
            throw new ValidationErrorCLI(`${field} must be a version a preview reported, such as v3 or none, not ""`);
          }
          toolOutput = await this.engine.mergeGraph(String(args.sourceGraphId), String(args.targetGraphId), {
            strategy: optionalString(args.strategy),
            dryRun: args.apply !== true,
            allowUnrelated: args.allowUnrelated === true,
            allowIncompleteHistory: args.allowIncompleteHistory === true,
            expectedTargetVersion: optionalVersion(args.expectedTargetVersion),
            expectedSourceVersion: optionalVersion(args.expectedSourceVersion),
            caller: 'mcp',
          });
          break;
        }

        case 'althistory_list_ingestions': {
          toolOutput = await this.engine.listIngestionJobs();
          break;
        }

        case 'althistory_review_ingestion': {
          toolOutput = await this.engine.getIngestionReview(String(args.jobId));
          break;
        }

        case 'althistory_approve_ingestion': {
          toolOutput = await this.engine.approveIngestion(String(args.jobId), {
            graphId: optionalString(args.graphId),
            graphName: optionalString(args.graphName),
            eventIds: args.eventIds as string[] | undefined,
            confirmReimport: args.confirmReimport === true,
          });
          break;
        }

        default:
          return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
      }

      // In a world, every date in the result also as the world writes it.
      if (typeof toolOutput === 'object' && toolOutput !== null) {
        const outputRecord = toolOutput as { graphId?: unknown; calendar?: unknown };
        const graphId =
          typeof args.graphId === 'string'
            ? args.graphId
            : typeof outputRecord.graphId === 'string'
              ? outputRecord.graphId
              : undefined;
        const calendar =
          storedCalendarSet(outputRecord.calendar) ??
          (graphId ? storedCalendarSet((await this.engine.getGraph(graphId).catch(() => undefined))?.calendar) : null);
        if (calendar) toolOutput = withWorldDates(toolOutput, calendar);
        toolOutput = withAxisTimes(toolOutput);
      }

      return {
        content: [
          {
            type: 'text',
            text: typeof toolOutput === 'string' ? toolOutput : JSON.stringify(toolOutput, null, 2),
          },
        ],
      };
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: (err as Error).message,
          },
        ],
      };
    }
  }

  /**
   * Starts listening on stdio.
   */
  start(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): void {
    if (this.isRunning) return;
    this.isRunning = true;

    this.rl = readline.createInterface({
      input,
      terminal: false,
    });

    this.rl.on('line', (line) => {
      const handled = this.handleMessage(line).then((response) => {
        if (response) {
          output.write(response + '\n');
        }
      });
      this.inFlight.add(handled);
      void handled.finally(() => this.inFlight.delete(handled));
    });

    this.rl.on('close', () => {
      this.isRunning = false;
    });
  }

  /**
   * Resolves once every request received so far has been answered. A client
   * that writes its requests and closes its end of the pipe still gets every
   * answer, because the caller waits for this before shutting the engine down.
   */
  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  /**
   * Stops the stdio listener.
   */
  stop(): void {
    if (this.rl) {
      this.rl.close();
      this.rl = undefined;
    }
    this.isRunning = false;
  }
}
