import type { EntityCounts } from '@/types'
import { listed } from './importCounts'

/** What an import does, or did, to each kind of record: a line for each that is not none. */
export function CountRows({
  rows,
  none = 'No changes will be made with current settings',
}: {
  rows: ReadonlyArray<readonly [title: string, counts: EntityCounts | undefined]>
  /** Said when every row is empty. */
  none?: string
}) {
  const shown = rows.flatMap(([title, counts]) => {
    const said = counts && listed(counts)
    return said ? [[title, said] as const] : []
  })
  if (shown.length === 0) return <p className="py-2 text-sm text-ink-secondary">{none}</p>
  return (
    <dl className="divide-y divide-line text-sm">
      {shown.map(([title, said]) => (
        <div key={title} className="flex flex-wrap justify-between gap-x-4 gap-y-1 py-2">
          <dt className="text-ink-secondary">{title}</dt>
          <dd className="font-medium text-ink">{said}</dd>
        </div>
      ))}
    </dl>
  )
}
