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
