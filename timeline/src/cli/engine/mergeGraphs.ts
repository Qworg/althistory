/**
 * `graph merge`, the same in either engine: preview first, then merge exactly
 * what was previewed.
 *
 * Nothing is chosen for the caller. A conflict stops the merge unless a
 * `strategy` says which side wins them, and two graphs with no version in
 * common are not combined unless `allowUnrelated` asks for that: the merge
 * would pour one whole graph into the other.
 */

import type { MergeChange, MergeGraphRequest, MergeResult } from '../../models/Graph';
import { CLIError, ExitCode, ValidationErrorCLI } from '../utils/exitCodes';

export interface MergeOptions {
  strategy?: string;
  dryRun?: boolean;
  allowUnrelated?: boolean;
}

export interface MergeOutcome {
  success: boolean;
  dryRun?: boolean;
  /** The version the merge made (`v3`); none for a preview, or when there was nothing to merge. */
  version?: string;
  upToDate?: boolean;
  mode?: MergeResult['mode'];
  summary?: MergeResult['summary'];
  changes?: MergeChange[];
  conflicts: Array<{ entity: string; reason: string; name: string }>;
  anomalies: string[];
  warnings: string[];
}

function outcomeOf(result: MergeResult): MergeOutcome {
  const nameOf = (record: Record<string, unknown> | null): string | undefined =>
    record ? String(record.name ?? record.description ?? '') || undefined : undefined;
  return {
    success: result.success,
    version: result.newVersion !== undefined ? `v${result.newVersion}` : undefined,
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

function refused(code: string, message: string, outcome: MergeOutcome): CLIError {
  return new CLIError(message, ExitCode.GENERAL_ERROR, code, outcome);
}

function refuseConflicts(outcome: MergeOutcome): CLIError {
  const shown = outcome.conflicts.slice(0, 10).map((each) => `${each.entity} “${each.name}” (${REASON[each.reason]})`);
  const more = outcome.conflicts.length - shown.length;
  return refused(
    'MERGE_CONFLICTS',
    `Nothing was merged: ${outcome.conflicts.length === 1 ? '1 record is' : `${outcome.conflicts.length} records are`} ` +
      `in conflict. ${shown.join('; ')}${more > 0 ? `; and ${more} more` : ''}. Give --strategy keep-source or ` +
      'keep-target to settle them all one way, or choose record by record in the app.',
    outcome
  );
}

/** `merge` posts one request; it answers with the report whether or not the merge was refused. */
export async function mergeGraphs(
  merge: (request: MergeGraphRequest) => Promise<MergeResult>,
  sourceGraphId: string,
  { strategy, dryRun, allowUnrelated }: MergeOptions = {}
): Promise<MergeOutcome> {
  if (strategy !== undefined && strategy !== 'keep-source' && strategy !== 'keep-target') {
    throw new ValidationErrorCLI(`--strategy must be keep-source or keep-target, not "${strategy}"`);
  }
  // `manual` with no choices: a conflict refuses the merge.
  const request: MergeGraphRequest = { sourceGraphId, conflictResolution: strategy ?? 'manual' };
  const preview = await merge({ ...request, dryRun: true });
  const seen = outcomeOf(preview);
  if (dryRun) return { ...seen, success: true, dryRun: true };

  if (preview.mode === 'two-way' && !allowUnrelated) {
    throw refused(
      'MERGE_UNRELATED',
      `Nothing was merged. ${seen.warnings[0] ?? 'The two graphs have no version in common.'} ` +
        'Give --allow-unrelated to combine them all the same.',
      seen
    );
  }
  if (seen.anomalies.length === 0 && seen.conflicts.length > 0 && !strategy) throw refuseConflicts(seen);

  const result = await merge({
    ...request,
    expectedTargetVersion: preview.targetVersion,
    expectedSourceVersion: preview.sourceVersion,
  });
  const outcome = outcomeOf(result);
  if (result.success) return outcome;
  if (result.stale) {
    throw refused(
      'MERGE_STALE',
      'Nothing was merged: a graph changed while it was being merged. Run it again.',
      outcome
    );
  }
  if (outcome.anomalies.length > 0) {
    throw refused(
      'MERGE_CONFLICTS',
      `Nothing was merged: the result would not hold together. ${outcome.anomalies.join('; ')}`,
      outcome
    );
  }
  throw refuseConflicts(outcome);
}
