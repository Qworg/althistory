import type { VersionChange, VersionRef } from '../models/Graph';

const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

/** "19 events, 4 arcs and 26 links", leaving out what there is none of. */
function listCounts(events: number, arcs: number, links: number): string {
  const parts = [
    ...(events > 0 ? [plural(events, 'event')] : []),
    ...(arcs > 0 ? [plural(arcs, 'arc')] : []),
    ...(links > 0 ? [plural(links, 'link')] : []),
  ];
  if (parts.length < 2) return parts[0] ?? 'nothing';
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

const countOf = (changes: readonly VersionChange[], type: string): number =>
  changes.filter((change) => change.type === type).length;

/** "2 links added", in the words Version history shows. */
function countWords(changes: readonly VersionChange[], done: string): string {
  return (
    [
      ['event', 'event'],
      ['arc', 'arc'],
      ['relationship', 'link'],
    ] as const
  )
    .map(([type, one]) => [countOf(changes, type), one] as const)
    .filter(([count]) => count > 0)
    .map(([count, one]) => `${plural(count, one)} ${done}`)
    .join(' ');
}

const IMPORTED = /^Imported (\d+) events, (\d+) arcs, (\d+) relationships(?: \(deleted (\d+) entities\))?$/;
const ROLLBACK = /^Rollback to version (\d+)$/;
const MERGE = /^Merged from (.+)$/;
const WRITE = /^(create|update|delete) (event|arc|relationship|pressure) \S+$/;
const DONE: Record<string, string> = { create: 'Added', update: 'Edited', delete: 'Deleted' };
const THING: Record<string, string> = {
  event: 'an event',
  arc: 'an arc',
  relationship: 'a link',
  pressure: 'a pressure',
};
/** Said of a version that has no text of its own. */
const UNTOLD: Partial<Record<string, string>> = {
  import: 'Imported history',
  merge: 'Merged a branch',
  rollback: 'Restored an earlier version',
  branch: 'Branched',
};

/**
 * What the app's Version history says a version did, where that is not its
 * description as recorded (`summarizeVersion` in the frontend's
 * `versionSummary.ts`, whose sentences these are): what a person sees is what
 * they search for. The names of what older versions changed are not in their
 * records, so those are found by "Added a link" and not by the link's events.
 */
function shownAs(version: VersionRef): string {
  const text = version.description?.trim() ?? '';
  const imported = IMPORTED.exec(text);
  if (imported) {
    const [events, arcs, links, removed] = imported.slice(1).map((n) => Number(n ?? 0));
    const taken = listCounts(events, arcs, links);
    if (removed === 0) return `Imported ${taken} from a file`;
    const deleted = version.changes?.deleted ?? [];
    const gone = [countOf(deleted, 'event'), countOf(deleted, 'arc'), countOf(deleted, 'relationship')] as const;
    const said = gone.some((count) => count > 0) ? listCounts(...gone) : plural(removed, 'item');
    return `Replaced from a file: ${taken} in it; ${said} removed`;
  }
  const rollback = ROLLBACK.exec(text);
  if (rollback) return `Restored version ${rollback[1]}`;
  const merge = MERGE.exec(text);
  if (merge) return `Merged “${merge[1]}”`;
  const write = WRITE.exec(text);
  if (write) return `${DONE[write[1]]} ${THING[write[2]]}`;
  if (text) return '';
  return UNTOLD[version.operation] ?? (version.version <= 1 ? 'Created the graph' : '');
}

/**
 * Whether a version is one `query` looks for: by its number ("12", "v12",
 * "version 12"), its name, what it says it did, or its counts ("2 links
 * added"). Case and the space around it do not matter.
 */
export function versionMatches(version: VersionRef, query: string): boolean {
  const { added = [], modified = [], deleted = [] } = version.changes ?? {};
  return [
    `version ${version.version}`,
    `v${version.version}`,
    version.label ?? '',
    version.description ?? '',
    shownAs(version),
    countWords(added, 'added'),
    countWords(modified, 'changed'),
    countWords(deleted, 'deleted'),
  ]
    .join(' ')
    .toLowerCase()
    .includes(query.trim().toLowerCase());
}
