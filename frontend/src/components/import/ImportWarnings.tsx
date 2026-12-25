import type { ImportWarning } from '@/types'

/** How many warnings of one kind are listed under its count. */
const FIRST_OF_A_KIND = 5

/** What each kind of warning is about; a kind not named here is shown by its code. */
const KINDS: Record<string, string> = {
  FUTURE_DATE: 'Dates in the future',
  MISSING_PROVENANCE: 'No record of where the data came from',
  LOW_CONFIDENCE: 'Links with low confidence',
  MISSING_EVIDENCE: 'Links without evidence',
  RENAMED_ID: 'Links given a new id',
  DEPRECATED_FIELD: 'Notes the import may overwrite',
  EMPTY_COLLECTION: 'Empty sections',
  INVALID_VALUE: 'Values that were adjusted',
  CALENDAR_MISMATCH: 'Another calendar',
  MISSING_CHECKSUM: 'No checksum',
  LINK_LEFT_OUT: 'Links left out',
  PRESSURE_LEFT_OUT: 'Pressures left out',
  ARC_LEFT_OUT: 'Arcs left out',
  ALREADY_IN_GRAPH: 'Already in the graph',
  LIVE_STORE_NOT_REBUILT: 'Not finished yet',
}

const count = (n: number) => n.toLocaleString('en-US')

/**
 * An import's warnings by kind: how many of each, and the first few. A file
 * of thousands of records can have one for each, and a list of them all hid
 * the one that mattered (#171).
 */
export function ImportWarnings({ warnings }: { warnings: readonly ImportWarning[] }) {
  if (warnings.length === 0) return null
  const kinds = new Map<string, ImportWarning[]>()
  for (const warning of warnings) {
    const same = kinds.get(warning.code)
    if (same) same.push(warning)
    else kinds.set(warning.code, [warning])
  }

  return (
    <section aria-label="Warnings" className="rounded-lg border border-warning/40 bg-warning/10 p-4 text-sm text-ink">
      <h4 className="mb-2 font-medium">Warnings ({count(warnings.length)})</h4>
      <ul className="space-y-3">
        {[...kinds].map(([code, same]) => (
          <li key={code}>
            <p className="font-medium">
              {KINDS[code] ?? code}
              {same.length > 1 && <span className="font-normal text-ink-secondary"> ({count(same.length)})</span>}
            </p>
            <ul className="mt-1 space-y-1 text-ink-secondary">
              {same.slice(0, FIRST_OF_A_KIND).map((warning, index) => (
                <li key={index} className="break-words">
                  {warning.message} <span className="font-mono-code text-xs text-ink-muted">{warning.path}</span>
                </li>
              ))}
              {same.length > FIRST_OF_A_KIND && <li>and {count(same.length - FIRST_OF_A_KIND)} more like these</li>}
            </ul>
          </li>
        ))}
      </ul>
    </section>
  )
}
