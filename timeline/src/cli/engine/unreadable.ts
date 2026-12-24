/**
 * `graph diff` with records nobody can read (a damaged or missing file). Such a
 * record is no difference: missing from one side's data, it would read as added
 * or deleted. It is left out of both sides, and named.
 */

import type { EntityType } from '@/models/Graph';

export interface UnreadableRecord {
  type: EntityType;
  id: string;
}

export interface UnreadableInDiff {
  source: UnreadableRecord[];
  target: UnreadableRecord[];
}

const KINDS = { event: 'events', arc: 'arcs', relationship: 'relationships', pressure: 'pressures' } as const;

/** Whether a record of a kind is one to compare: neither graph has it unreadable. */
export function comparable({ source, target }: UnreadableInDiff): (kind: string, id: unknown) => boolean {
  const lost = new Set([...source, ...target].map(({ type, id }) => `${KINDS[type]}:${id}`));
  return (kind, id) => !lost.has(`${kind}:${String(id)}`);
}

/** The field a diff names them in; nothing when every record was read. */
export function unreadableField(unreadable: UnreadableInDiff): { unreadable?: UnreadableInDiff } {
  return unreadable.source.length + unreadable.target.length > 0 ? { unreadable } : {};
}

/** What the CLI says of them on stderr, or nothing. */
export function unreadableNotice(diff: Record<string, unknown>): string {
  const { unreadable } = diff as { unreadable?: UnreadableInDiff };
  if (!unreadable) return '';
  const lines = (['source', 'target'] as const).flatMap((side) =>
    unreadable[side].length > 0
      ? [
          `  - ${unreadable[side].length} of the ${side} graph: ${unreadable[side]
            .slice(0, 5)
            .map(({ type, id }) => `${type === 'relationship' ? 'link' : type} ${id}`)
            .join(', ')}${unreadable[side].length > 5 ? ' and more' : ''}`,
        ]
      : []
  );
  return [
    'Warning: some records could not be read (a file is damaged or missing), so they were not compared:',
    ...lines,
    '',
  ].join('\n');
}
