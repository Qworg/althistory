import { useContext } from 'react'
import { ImportRecordNames, problemKinds, type ImportProblem } from './problemWords'

/** The most kinds, and records of one kind, listed; the rest are counted. */
const MAX_NAMED = 20

/** Problems or notes by kind: a sentence for each, and the records it is about folded under it. */
export function ProblemKinds({ problems, settleable, label }: { problems: readonly ImportProblem[]; settleable?: boolean; label?: string }) {
  const names = useContext(ImportRecordNames)
  const kinds = problemKinds(problems, names, settleable)
  return (
    <ul className="space-y-2" aria-label={label}>
      {kinds.slice(0, MAX_NAMED).map(({ said, records }, index) => (
        <li key={index} className="break-words">
          <p>{said}</p>
          {records.length > 0 && (
            <details className="mt-1 text-ink-secondary">
              <summary className="cursor-pointer [@media(pointer:coarse)]:py-3">{records.length === 1 ? 'Which one' : 'Which ones'}</summary>
              <ul className="mt-1 list-disc space-y-0.5 pl-5">
                {records.slice(0, MAX_NAMED).map((record, at) => (
                  <li key={at}>{record}</li>
                ))}
                {records.length > MAX_NAMED && <li>and {(records.length - MAX_NAMED).toLocaleString('en-US')} more</li>}
              </ul>
            </details>
          )}
        </li>
      ))}
      {kinds.length > MAX_NAMED && <li>and {(kinds.length - MAX_NAMED).toLocaleString('en-US')} more</li>}
    </ul>
  )
}

/** Why an import cannot go ahead. */
export function ImportErrors({ title, errors }: { title: string; errors: readonly ImportProblem[] }) {
  if (errors.length === 0) return null
  return (
    <section aria-label={title} className="rounded-lg border border-danger/40 bg-danger/10 p-4 text-sm text-ink">
      <h4 className="mb-2 font-medium">{title}</h4>
      <ProblemKinds problems={errors} />
    </section>
  )
}
