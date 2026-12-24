import type { VersionChange, VersionRef } from '../models/Graph';

/** What a person calls the operations the records name otherwise. */
const OPERATION_WORDS: Partial<Record<string, string>> = {
  rollback: 'restored',
  merge: 'merged',
  import: 'imported',
};

/** "2 links added", in the words Version history shows. */
function countWords(changes: readonly VersionChange[], done: string): string {
  const count = (type: string, one: string) => {
    const n = changes.filter((change) => change.type === type).length;
    return n === 0 ? [] : [`${n} ${n === 1 ? one : `${one}s`} ${done}`];
  };
  return [...count('event', 'event'), ...count('arc', 'arc'), ...count('relationship', 'link')].join(' ');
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
    OPERATION_WORDS[version.operation] ?? '',
    countWords(added, 'added'),
    countWords(modified, 'changed'),
    countWords(deleted, 'deleted'),
  ]
    .join(' ')
    .toLowerCase()
    .includes(query.trim().toLowerCase());
}
