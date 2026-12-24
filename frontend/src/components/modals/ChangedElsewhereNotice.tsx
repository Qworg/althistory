import type { ElsewhereChange } from './changedElsewhere'

/** "a", "a and b", "a, b and c". */
function listOf(names: string[]): string {
  if (names.length < 2) return names.join('')
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** Said in an open edit form when what it edits was changed or deleted elsewhere. */
export function ChangedElsewhereNotice({ what, change }: { what: 'event' | 'arc' | 'link'; change: ElsewhereChange }) {
  if (!change.deleted && change.followed.length === 0 && change.kept.length === 0) return null
  return (
    <div
      role="status"
      data-testid="changed-elsewhere-notice"
      className="mb-4 rounded-md border border-line border-l-4 border-l-warning bg-subtle px-3 py-2 text-sm text-ink"
    >
      {change.deleted ? (
        <p>This {what} was deleted elsewhere, so it cannot be saved. Copy anything you want to keep.</p>
      ) : (
        <>
          <p>
            This {what} was changed elsewhere while the form was open.
            {change.followed.length > 0 && ` The form shows the new ${listOf(change.followed)}.`}
          </p>
          {change.kept.map(({ field, now }) => (
            <p key={field} className="mt-1 break-words">
              You edited the {field}, which is now {now ? `“${now}”` : 'empty'}. Saving replaces it with yours.
            </p>
          ))}
        </>
      )}
    </div>
  )
}
