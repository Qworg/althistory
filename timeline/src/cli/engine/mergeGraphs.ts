/**
 * `graph merge` and the agent's merge tool, the same in either engine: preview
 * first, then merge exactly what was previewed.
 *
 * Nothing is chosen for the caller. A conflict stops the merge unless a
 * `strategy` says which side wins them; two graphs with no version in common
 * are not combined unless `allowUnrelated` asks for that (the merge would pour
 * one whole graph into the other); and one whose history has versions missing
 * is not merged unless `allowIncompleteHistory` does (it may bring back or undo
 * what a lost merge settled).
 */

import type { MergeChange, MergeGraphRequest, MergeResult } from '../../models/Graph';
import { parseVersionArgument } from '../utils/argumentChecks';
import { CLIError, ExitCode, ValidationErrorCLI } from '../utils/exitCodes';

export interface MergeOptions {
  strategy?: string;
  dryRun?: boolean;
  allowUnrelated?: boolean;
  allowIncompleteHistory?: boolean;
  /** The versions an earlier preview reported (`v3`, `3` or `none`): the merge is refused if either graph has moved on. */
  expectedTargetVersion?: string;
  expectedSourceVersion?: string;
  /** Whose arguments a refusal names: the command's (default) or the agent tool's. */
  caller?: 'cli' | 'mcp';
}

export interface MergeOutcome {
  /** Merged, or for a preview: the merge would go through as asked. */
  success: boolean;
  dryRun?: boolean;
  /** For a preview: that nothing was merged, and what would stop the merge. */
  message?: string;
  /** The version the merge made (`v3`); none for a preview, or when there was nothing to merge. */
  version?: string;
  /** The versions compared, `none` for a graph with none: what `expectedTargetVersion` and `expectedSourceVersion` take. */
  targetVersion?: string;
  sourceVersion?: string;
  upToDate?: boolean;
  mode?: MergeResult['mode'];
  summary?: MergeResult['summary'];
  changes?: MergeChange[];
  conflicts: Array<{ entity: string; reason: string; name: string }>;
  anomalies: string[];
  warnings: string[];
}

/** How each caller gives what a refusal asks for. */
const ASKS = {
  cli: {
    strategy: '--strategy',
    settle: 'Give --strategy keep-source or keep-target to settle them all one way',
    unrelated: 'Give --allow-unrelated to combine them all the same.',
    incomplete: 'Give --allow-incomplete-history to merge all the same.',
    expectedTarget: '--expected-target-version',
    expectedSource: '--expected-source-version',
  },
  mcp: {
    strategy: 'strategy',
    settle:
      'Ask the author which side wins, and pass strategy "keep-source" or "keep-target" to settle them all one way',
    unrelated: 'Pass allowUnrelated: true to combine them all the same.',
    incomplete: 'Pass allowIncompleteHistory: true to merge all the same.',
    expectedTarget: 'expectedTargetVersion',
    expectedSource: 'expectedSourceVersion',
  },
} as const;

/** A merge refused because a new calendar moved the dates of one graph, with how this caller gives the other that calendar. */
function withCalendarWay(error: unknown, caller: 'cli' | 'mcp'): unknown {
  const { code, message, report, details } = (error ?? {}) as {
    code?: unknown;
    message?: string;
    report?: unknown;
    details?: unknown;
  };
  const said = (report ?? details) as
    | { calendarFrom?: string; giveCalendarTo?: string; keepDates?: string }
    | undefined;
  if (code !== 'MERGE_CALENDARS_DIFFER' || !said?.calendarFrom || !said.giveCalendarTo) return error;
  const written = said.keepDates !== 'moments';
  const how =
    caller === 'mcp'
      ? `Call althistory_set_calendar with graphId "${said.giveCalendarTo}", fromGraphId "${said.calendarFrom}" and ` +
        (written ? 'keepDates "written".' : 'confirmDateChanges: true.')
      : `Run: graph calendar ${said.giveCalendarTo} --from-graph ${said.calendarFrom} ` +
        (written ? '--keep-written-dates' : '--confirm-date-changes');
  return new CLIError(`${message} ${how}`, ExitCode.GENERAL_ERROR, code, said);
}

const shownVersion = (version: number | null | undefined): string | undefined =>
  version === undefined ? undefined : version === null ? 'none' : `v${version}`;

/** A version as a preview shows it; undefined when none was given. */
function readExpected(name: string, given: string | undefined): number | null | undefined {
  if (given === undefined) return undefined;
  if (given.trim().toLowerCase() === 'none') return null;
  try {
    return parseVersionArgument(given);
  } catch {
    throw new ValidationErrorCLI(`${name} must be a version a preview reported, such as v3 or none, not "${given}"`);
  }
}

function outcomeOf(result: MergeResult): MergeOutcome {
  const nameOf = (record: Record<string, unknown> | null): string | undefined =>
    record ? String(record.name ?? record.description ?? '') || undefined : undefined;
  return {
    success: result.success,
    version: result.newVersion !== undefined ? `v${result.newVersion}` : undefined,
    targetVersion: shownVersion(result.targetVersion),
    sourceVersion: shownVersion(result.sourceVersion),
    ...(result.upToDate ? { upToDate: true } : {}),
    mode: result.mode,
    summary: result.summary,
    changes: result.changes,
    conflicts: (result.conflicts ?? []).map((conflict) => ({
      entity: `${conflict.entityType}:${conflict.entityId}`,
      reason: conflict.reason,
      name: nameOf(conflict.targetVersion) ?? nameOf(conflict.sourceVersion) ?? conflict.entityId,
    })),
    anomalies: (result.anomalies ?? []).map((anomaly) => anomaly.message),
    warnings: (result.warnings ?? []).map((warning) => warning.message),
  };
}

const REASON: Record<string, string> = {
  'both-changed': 'changed in both',
  'both-added': 'added to both, differently',
  'source-deleted': 'deleted in the source, changed in the target',
  'target-deleted': 'deleted in the target, changed in the source',
  differs: 'differs',
};

interface Refusal {
  code: string;
  why: string;
}

function conflictsRefusal(outcome: MergeOutcome, asks: (typeof ASKS)[keyof typeof ASKS]): Refusal {
  const shown = outcome.conflicts.slice(0, 10).map((each) => `${each.entity} “${each.name}” (${REASON[each.reason]})`);
  const more = outcome.conflicts.length - shown.length;
  return {
    code: 'MERGE_CONFLICTS',
    why:
      `${outcome.conflicts.length === 1 ? '1 record is' : `${outcome.conflicts.length} records are`} in conflict. ` +
      `${shown.join('; ')}${more > 0 ? `; and ${more} more` : ''}. ${asks.settle}, or choose record by record in the app.`,
  };
}

const anomaliesRefusal = ({ anomalies }: MergeOutcome): Refusal => ({
  code: 'MERGE_CONFLICTS',
  why: `the result would not hold together. ${anomalies.join('; ')}`,
});

/** What stops the merge that was previewed, or null when it may go ahead. */
function refusalOf(preview: MergeResult, seen: MergeOutcome, options: MergeOptions): Refusal | null {
  const asks = ASKS[options.caller ?? 'cli'];
  const warned = (code: string): string | undefined =>
    preview.warnings?.find((warning) => warning.code === code)?.message;
  if (preview.mode === 'two-way' && !options.allowUnrelated) {
    const why = warned('UNRELATED_HISTORIES') ?? 'The two graphs have no version in common.';
    return { code: 'MERGE_UNRELATED', why: `${why} ${asks.unrelated}` };
  }
  const incomplete = warned('HISTORY_INCOMPLETE');
  if (incomplete && !options.allowIncompleteHistory) {
    return { code: 'MERGE_HISTORY_INCOMPLETE', why: `${incomplete} ${asks.incomplete}` };
  }
  if (seen.anomalies.length > 0) return anomaliesRefusal(seen);
  if (seen.conflicts.length > 0 && !options.strategy) return conflictsRefusal(seen, asks);
  return null;
}

const refuse = ({ code, why }: Refusal, outcome: MergeOutcome): CLIError =>
  new CLIError(`Nothing was merged: ${why}`, ExitCode.GENERAL_ERROR, code, outcome);

/** `merge` posts one request; it answers with the report whether or not the merge was refused. */
export async function mergeGraphs(
  ask: (request: MergeGraphRequest) => Promise<MergeResult>,
  sourceGraphId: string,
  options: MergeOptions = {}
): Promise<MergeOutcome> {
  const { strategy, dryRun, caller = 'cli' } = options;
  const asks = ASKS[caller];
  const merge = (request: MergeGraphRequest): Promise<MergeResult> =>
    ask(request).catch((error: unknown) => {
      throw withCalendarWay(error, caller);
    });
  if (strategy !== undefined && strategy !== 'keep-source' && strategy !== 'keep-target') {
    throw new ValidationErrorCLI(`${asks.strategy} must be keep-source or keep-target, not "${strategy}"`);
  }
  const expectedTargetVersion = readExpected(asks.expectedTarget, options.expectedTargetVersion);
  const expectedSourceVersion = readExpected(asks.expectedSource, options.expectedSourceVersion);

  // `manual` with no choices: a conflict refuses the merge.
  const request: MergeGraphRequest = { sourceGraphId, conflictResolution: strategy ?? 'manual' };
  const preview = await merge({
    ...request,
    dryRun: true,
    ...(expectedTargetVersion !== undefined ? { expectedTargetVersion } : {}),
    ...(expectedSourceVersion !== undefined ? { expectedSourceVersion } : {}),
  }).catch((error: unknown) => {
    if (dryRun && error instanceof CLIError && error.code === 'MERGE_CALENDARS_DIFFER') return error;
    throw error;
  });
  if (preview instanceof CLIError) {
    const message = `This is a preview: nothing was merged, and as it is the merge would be refused: ${preview.message}`;
    return { success: false, dryRun: true, message, conflicts: [], anomalies: [], warnings: [] };
  }
  const seen = outcomeOf(preview);
  if (preview.stale) {
    throw refuse(
      {
        code: 'MERGE_STALE',
        why:
          'a graph has changed since the preview those versions are from. The target is now at ' +
          `${seen.targetVersion} and the source at ${seen.sourceVersion}. Preview the merge again.`,
      },
      seen
    );
  }
  const refusal = refusalOf(preview, seen, options);
  if (dryRun) {
    const message = refusal
      ? `This is a preview: nothing was merged, and as it is the merge would be refused: ${refusal.why}`
      : 'This is a preview: nothing was merged yet.';
    return { ...seen, success: refusal === null, dryRun: true, message };
  }
  if (refusal) throw refuse(refusal, seen);

  const result = await merge({
    ...request,
    expectedTargetVersion: preview.targetVersion,
    expectedSourceVersion: preview.sourceVersion,
  });
  const outcome = outcomeOf(result);
  if (result.success) return outcome;
  if (result.stale) {
    throw refuse({ code: 'MERGE_STALE', why: 'a graph changed while it was being merged. Run it again.' }, outcome);
  }
  throw refuse(outcome.anomalies.length > 0 ? anomaliesRefusal(outcome) : conflictsRefusal(outcome, asks), outcome);
}
