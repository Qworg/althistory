import { currentApiKey } from './currentApiKey'

/**
 * The branches this tab asked for whose outcome is not known yet, and the
 * Idempotency-Key each was sent with, so that asking again makes no second
 * one. Kept in `sessionStorage`: they outlive the dialog that asked and a
 * reload, as long as the tab.
 */
export interface UnansweredBranch {
  key: string
  /** The source's newest version when it was asked for; null while that is not known. */
  head: number | null
}

const STORAGE_NAME = 'althistory.unanswered-branches'
/** More than anyone waits for: the oldest is forgotten first. */
const MOST_KEPT = 20

type Kept = Record<string, UnansweredBranch>

/** What this tab knows, by storage name; also where nothing can be stored. */
const known = new Map<string, Kept>()

/**
 * The server knows an Idempotency-Key only from the API key that sent it, so
 * each has its own list. Named by a hash (FNV-1a, 32 bits: too short to say
 * anything of the key, which is never written here).
 */
function storageName(): string {
  let hash = 0x811c9dc5
  for (const char of currentApiKey() ?? '') hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0
  return `${STORAGE_NAME}.${hash.toString(16).padStart(8, '0')}`
}

function stored(name: string): Kept {
  try {
    const read: unknown = JSON.parse(sessionStorage.getItem(name) ?? '{}')
    if (typeof read !== 'object' || read === null) return {}
    return Object.fromEntries(
      Object.entries(read as Kept).filter(
        ([, one]) => typeof one?.key === 'string' && (one.head === null || typeof one.head === 'number')
      )
    )
  } catch {
    return {}
  }
}

function change(name: string, next: Kept): void {
  known.set(name, next)
  try {
    if (Object.keys(next).length === 0) sessionStorage.removeItem(name)
    else sessionStorage.setItem(name, JSON.stringify(next))
  } catch {
    // Not stored (private mode, quota): kept until the page is left.
  }
}

function all(name: string): Kept {
  return known.get(name) ?? stored(name)
}

function without(name: string, asked: string): Array<readonly [string, UnansweredBranch]> {
  return Object.entries(all(name)).filter(([one]) => one !== asked)
}

/** What is kept of a branch asked for before; `asked` names it. */
export function unansweredBranch(asked: string): UnansweredBranch | null {
  return all(storageName())[asked] ?? null
}

export function keepUnansweredBranch(asked: string, branch: UnansweredBranch): void {
  const name = storageName()
  change(name, Object.fromEntries([...without(name, asked), [asked, branch] as const].slice(-MOST_KEPT)))
}

/** Its outcome is known, or its key can no longer make it. */
export function forgetUnansweredBranch(asked: string): void {
  const name = storageName()
  change(name, Object.fromEntries(without(name, asked)))
}
