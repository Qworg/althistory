import { useContext } from 'react'
import type { ImportWarning } from '@/types'
import { ImportRecordNames, problemKinds } from './importProblems'
import { ProblemKinds } from './ImportProblems'

/**
 * An import's warnings by kind, each with how many records it is about. A file
 * of thousands of records can have one for each, and a list of them all hid
 * the one that mattered (#171).
 */
export function ImportWarnings({ warnings, settleable }: { warnings: readonly ImportWarning[]; settleable?: boolean }) {
  const names = useContext(ImportRecordNames)
  const kinds = problemKinds(warnings, names).length
  if (kinds === 0) return null
  return (
    <section aria-label="Warnings" className="rounded-lg border border-warning/40 bg-warning/10 p-4 text-sm text-ink">
      <h4 className="mb-2 font-medium">Warnings ({kinds})</h4>
      <ProblemKinds problems={warnings} settleable={settleable} />
    </section>
  )
}
