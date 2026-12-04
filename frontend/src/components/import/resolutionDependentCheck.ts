import type { ImportMode, ImportValidationResult } from '@/types'

/**
 * The Validate step's check, as the wizard acts on it.
 *
 * The server checks a merge as the import with `skip`, its default, would run:
 * an event the graph already holds is judged at the date the graph keeps for
 * it. But the wizard asks for the resolution later, on the Conflicts step, and
 * overwriting or renaming such an event judges it at the document's date
 * instead. So in a merge, a cause after its effect does not block the
 * Validate step: it is shown as a warning, and the import judges it again with
 * the resolutions chosen. If it is still out of order there, the import is
 * refused and the wizard lists why. Every other problem still blocks.
 */
export function resolutionDependentCheck(validation: ImportValidationResult, mode: ImportMode): ImportValidationResult {
  if (mode !== 'merge' || validation.valid) return validation
  const paradoxes = validation.errors.filter((error) => error.code === 'CAUSAL_PARADOX')
  if (paradoxes.length === 0) return validation
  const errors = validation.errors.filter((error) => error.code !== 'CAUSAL_PARADOX')
  return {
    ...validation,
    valid: errors.length === 0,
    errors,
    warnings: [
      ...validation.warnings,
      ...paradoxes.map((paradox) => ({
        path: paradox.path,
        code: paradox.code,
        message: `${paradox.message}, at the dates the graph keeps. Overwriting or renaming the graph's events may put it in order: the import checks it again with the resolutions you choose.`,
      })),
    ],
  }
}
