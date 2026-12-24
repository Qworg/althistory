import { APIError } from '@/services/api'
import type { ImportProblem } from './importProblems'

/**
 * The problems a refused import lists (`error.details.errors` of the server's
 * `IMPORT_REFUSED`).
 */
export function refusalErrorsOf(error: unknown): ImportProblem[] {
  const details = error instanceof APIError ? error.details : undefined
  return listedErrors(typeof details === 'object' && details !== null ? (details as { errors?: unknown }).errors : undefined)
}

/**
 * The problems an import job that failed lists (`job.result.errors`, the
 * same entries a refused import answers with).
 */
export function jobRefusalErrorsOf(job: { result?: unknown }): ImportProblem[] {
  const result = job.result
  return listedErrors(typeof result === 'object' && result !== null ? (result as { errors?: unknown }).errors : undefined)
}

function listedErrors(list: unknown): ImportProblem[] {
  if (!Array.isArray(list)) return []
  return list.map((entry) => {
    if (typeof entry !== 'object' || entry === null) return { path: '', code: '', message: String(entry) }
    const { path, message, code } = entry as { path?: unknown; message?: unknown; code?: unknown }
    return {
      path: typeof path === 'string' ? path : '',
      code: typeof code === 'string' ? code : '',
      message: typeof message === 'string' ? message : typeof code === 'string' ? code : JSON.stringify(entry),
    }
  })
}
