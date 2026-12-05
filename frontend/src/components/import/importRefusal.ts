import { APIError } from '@/services/api'

/** The most of a refused import's problems the wizard lists; the rest are counted. */
export const MAX_LISTED_IMPORT_ERRORS = 20

/**
 * The problems a refused import lists (`error.details.errors` of the server's
 * `IMPORT_REFUSED`), one line each: where, then what.
 */
export function refusalErrorsOf(error: unknown): string[] {
  const details = error instanceof APIError ? error.details : undefined
  return listedErrors(typeof details === 'object' && details !== null ? (details as { errors?: unknown }).errors : undefined)
}

/**
 * The problems an import job that failed lists (`job.result.errors`, the
 * same entries a refused import answers with), one line each.
 */
export function jobRefusalErrorsOf(job: { result?: unknown }): string[] {
  const result = job.result
  return listedErrors(typeof result === 'object' && result !== null ? (result as { errors?: unknown }).errors : undefined)
}

function listedErrors(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  return list.map((entry) => {
    if (typeof entry !== 'object' || entry === null) return String(entry)
    const { path, message, code } = entry as { path?: unknown; message?: unknown; code?: unknown }
    const what = typeof message === 'string' ? message : typeof code === 'string' ? code : JSON.stringify(entry)
    return typeof path === 'string' && path ? `${path}: ${what}` : what
  })
}
