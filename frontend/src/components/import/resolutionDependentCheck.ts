import type { ImportMode, ImportValidationResult } from '@/types'

/**
 * Whether a check's error is one the resolutions chosen later may settle.
 *
 * A cause after its effect, judged at the dates the graph keeps; and the arc
 * hierarchy as the import ends it -- an arc against the span its parent keeps,
 * an event against the span its arc keeps -- which overwriting or renaming the
 * graph's arcs may change. A fault within the document alone (an arc's level
 * against its parent's in it, or a cycle of parents) is not: no resolution
 * changes it.
 */
function dependsOnResolution(error: { path: string; code: string; message: string }): boolean {
  if (error.code === 'CAUSAL_PARADOX') return true
  if (error.code !== 'ARC_HIERARCHY_VIOLATION') return false
  return !error.path.endsWith('.level') && !error.message.startsWith('Circular arc reference')
}

/**
 * The Validate step's check, as the wizard acts on it.
 *
 * The server checks a merge as the import with `skip`, its default, would run:
 * an event or arc the graph already holds is judged as the graph keeps it. But
 * the wizard asks for the resolution later, on the Conflicts step, and
 * overwriting or renaming such an event judges it at the document's date
 * instead (and such an arc at the document's span). So in a merge, a cause
 * after its effect, or an arc or event outside the span that holds it, does
 * not block the Validate step: it is shown as a warning, and the import judges
 * it again with the resolutions chosen. If it is still wrong there, the import
 * is refused and the wizard lists why. Every other problem still blocks.
 */
export function resolutionDependentCheck(validation: ImportValidationResult, mode: ImportMode): ImportValidationResult {
  if (mode !== 'merge' || validation.valid) return validation
  const pending = validation.errors.filter(dependsOnResolution)
  if (pending.length === 0) return validation
  const errors = validation.errors.filter((error) => !dependsOnResolution(error))
  return {
    ...validation,
    valid: errors.length === 0,
    errors,
    warnings: [
      ...validation.warnings,
      ...pending.map((error) => ({
        path: error.path,
        code: error.code,
        message:
          error.code === 'CAUSAL_PARADOX'
            ? `${error.message}, at the dates the graph keeps. Overwriting or renaming the graph's events may put it in order: the import checks it again with the resolutions you choose.`
            : `${error.message}, as the graph keeps its arcs. Overwriting or renaming the graph's arcs or events may change that: the import checks it again with the resolutions you choose.`,
      })),
    ],
  }
}
