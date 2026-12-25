import { nothingChanged } from './keyRefusals'

/**
 * What a failed request is said to be. A failure reads differently when the
 * server never answered, when it answered with an error, and when it refused
 * for load: "the server didn't answer" over a 500 or a 429 sends the person to
 * check a connection that is fine.
 */

import { refusalStem } from './rateLimitNotice'

/** The server's (or axios's) words for a 5xx that say nothing. */
const BARE_FAILURE = /^(internal server error|request failed with status code \d+|network error)\.?$/i

/** A 5xx in words: the server's own when it gave a reason, else what happened and what to do. */
export function serverErrorText(status: number, message: string | undefined): string {
  const said = message?.trim() ?? ''
  if (said && !BARE_FAILURE.test(said)) return said
  return `The server reported an error (${status}). Try again; if it keeps failing, check the server log.`
}

/**
 * A 408 in words. The server cancels the work before it answers one, so
 * nothing was saved, whatever was asked for.
 */
export function outOfTimeText(limitMs: unknown): string {
  const limit = typeof limitMs === 'number' && limitMs > 0 ? ` of ${limitMs / 1000} seconds` : ''
  return `The server stopped this because it took longer than its limit${limit}. Nothing was changed.`
}

/**
 * Whether a request that failed may have done its work all the same: no answer
 * came (a lost connection, a client that stopped waiting), or a proxy gave up
 * on the server. Nobody may then say that nothing was changed.
 */
export function outcomeUnknown(error: unknown): boolean {
  // The API client's status for a request that got no answer is 0.
  const status = typeof error === 'object' && error !== null ? (error as { status?: unknown }).status : undefined
  return status === 0 || status === 502 || status === 504
}

/** Whether a request that failed may have done its work: `outcomeUnknown`, or an error of the server's own, which can come after it. */
export function mayBeDone(error: unknown): boolean {
  const status = statusOf(error)
  return outcomeUnknown(error) || (status !== undefined && status >= 500)
}

/** The branch an earlier request with the same Idempotency-Key made, as it is now. */
export interface BranchMadeBefore {
  id: string
  name: string
}

function madeBefore(error: unknown): (BranchMadeBefore & { deleted: boolean }) | null {
  const { code, details } = (error ?? {}) as { code?: unknown; details?: { branch?: Partial<BranchMadeBefore> & { deleted?: unknown } } }
  const branch = code === 'IDEMPOTENCY_KEY_REUSED' ? details?.branch : undefined
  if (typeof branch?.id !== 'string' || typeof branch.name !== 'string') return null
  return { id: branch.id, name: branch.name, deleted: branch.deleted === true }
}

/** The branch that can be opened instead of the one that was refused, because it is that one under another name. */
export function branchToOpen(error: unknown): BranchMadeBefore | null {
  const branch = madeBefore(error)
  return branch && !branch.deleted ? { id: branch.id, name: branch.name } : null
}

/**
 * Why the branch `name` was not made, or that nobody knows whether it was. Its
 * request carries an Idempotency-Key (`useBranchGraph`), so sending it again
 * makes no second one, unless the graph has changed since: that is another branch.
 */
export function branchFailureText(error: unknown, name: string): string {
  const before = madeBefore(error)
  if (before?.deleted) return 'It was made, and deleted since. Create it again to make a new one.'
  if (before) {
    const since = before.name === name.trim() ? 'It was made and has been changed since.' : `It was made and has been renamed since, to “${before.name}”.`
    return `${since} Open that one, or create it again to make another.`
  }
  if (outcomeUnknown(error)) {
    return (
      'The server didn’t answer, so it is not known yet whether the branch was made: it may still be working on it. ' +
      'Create it again as it is: if it was made you get that one, and no second unless the graph has changed since.'
    )
  }
  if ((error as { code?: unknown } | null)?.code === 'BRANCH_IN_PROGRESS') {
    return 'The branch is still being made. Create it again as it is in a moment: you get that one, and no second unless the graph has changed since.'
  }
  const message = error instanceof Error ? error.message.trim() : ''
  const reason = !message ? 'The server did not say why.' : /[.!?]$/.test(message) ? message : `${message}.`
  // A damaged record stays damaged, and the server says that no branch was made.
  if ((error as { code?: unknown } | null)?.code === 'DATA_CORRUPTION') return `Couldn't create the branch: ${reason}`
  // An error of the server's own can come after the branch was made.
  const after =
    mayBeDone(error)
      ? 'Create it again as it is: if it was made you get that one, and no second unless the graph has changed since.'
      : reason.endsWith('Nothing was changed.')
      ? 'Try again.'
      : nothingChanged(error)
  return `Couldn't create the branch: ${reason} ${after}`
}

/** Whether what the server refused for load was a read, by what the API client says of it. */
const isRefusedRead = (error: unknown): boolean =>
  (error as { refusal?: unknown }).refusal === refusalStem({ method: 'GET' })

export type FailureKind = 'refused' | 'answered' | 'unanswered'

function statusOf(error: unknown): number | undefined {
  const status = typeof error === 'object' && error !== null ? (error as { status?: unknown }).status : undefined
  return typeof status === 'number' && status > 0 ? status : undefined
}

/** Whether the server refused for load (429), answered with an error, or did not answer. */
export function failureKind(error: unknown): FailureKind {
  const status = statusOf(error)
  if (status === undefined) return 'unanswered'
  return status === 429 ? 'refused' : 'answered'
}

/**
 * Why a write failed, in whole sentences, for the form that made it. Empty for
 * a 429: the API client's own notice is in the form already, counting the wait
 * down, and saying it here too would say it twice. Except when what was refused
 * is the reading before the write: that notice speaks of loading data, and not
 * of what was not saved.
 */
export function describeWriteFailure(error: unknown): string {
  const kind = failureKind(error)
  if (kind === 'refused') return isRefusedRead(error) ? 'Too many requests were sent in a short time.' : ''
  const message = error instanceof Error ? error.message.trim() : ''
  const status = statusOf(error)
  const said =
    status !== undefined && status >= 500
      ? serverErrorText(status, message)
      : message === '' || BARE_FAILURE.test(message)
        ? kind === 'unanswered'
          ? 'The server didn’t answer.'
          : `The server refused it (${status}).`
        : message
  return /[.!?…]["”’)]?$/.test(said) ? said : `${said}.`
}

/** One sentence for why something could not be loaded, for a place too small for the whole notice. */
export function describeLoadFailure(error: unknown): string {
  // A hook that keeps only the message has said it already.
  if (typeof error === 'string') return error
  const kind = failureKind(error)
  if (kind === 'refused') return 'Too many requests were sent in a short time. Wait a moment, then try again.'
  if (kind === 'unanswered') return 'The server didn’t answer.'
  // "Request timeout": the server gave up, as it does with any read that takes too long.
  if (statusOf(error) === 408) return 'It took longer than the server allows, so the server stopped. Try again in a moment, when it may have less to do.'
  const message = error instanceof Error ? error.message.trim() : ''
  return serverErrorText(statusOf(error)!, message)
}
