import { quoted } from './branchUi'
import type { BranchMade } from '@/hooks/useGraphs'
import type { BranchMadeBefore } from '@/services/failureText'

/** That a branch was made; or that it had been already, by a request whose answer was lost, and what it lacks. */
export function BranchCreated({ branch, source }: { branch: BranchMade; source: string }) {
  const name = <span className="font-medium">{branch.name}</span>
  if (branch.madeFrom === undefined) return <>Branch {name} created.</>
  return (
    <>
      Branch {name} had been made already, from version {branch.madeFrom} of {source}. What was changed in {source} since
      then is not in it; branch again to have that too.
    </>
  )
}

/** Beside why a branch was not made: the one that was, before it was renamed. */
export function OpenMadeBranch({ branch, onOpen, disabled }: { branch: BranchMadeBefore | null; onOpen: (id: string) => void; disabled?: boolean }) {
  if (!branch) return null
  return (
    <button
      type="button"
      onClick={() => onOpen(branch.id)}
      disabled={disabled}
      className="mt-2 block text-left font-medium underline underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-selected disabled:opacity-50"
    >
      Open {quoted(branch.name)}
    </button>
  )
}
