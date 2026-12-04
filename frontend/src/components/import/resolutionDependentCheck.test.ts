import { describe, expect, it } from 'vitest'
import type { ImportValidationResult } from '@/types'
import { resolutionDependentCheck } from './resolutionDependentCheck'

const refused = (errors: ImportValidationResult['errors']): ImportValidationResult =>
  ({ valid: false, errors, warnings: [] }) as unknown as ImportValidationResult

describe('resolutionDependentCheck', () => {
  const span = {
    path: '$.data.arcs[0]',
    code: 'ARC_HIERARCHY_VIOLATION',
    message: 'Arc "K" (1850 to 1860) must lie within its parent "R" (1800 to 1820).',
    settleable: true,
  }

  it('in a merge, shows an arc outside the span the graph keeps as a warning, which a resolution may settle', () => {
    const shown = resolutionDependentCheck(refused([span]), 'merge')
    expect(shown.valid).toBe(true)
    expect(shown.errors).toEqual([])
    expect(shown.warnings).toEqual([
      expect.objectContaining({ path: span.path, code: span.code, message: expect.stringMatching(/as the graph keeps its arcs/) }),
    ])
  })

  it('still blocks a refusal no choice can settle: among new entities only (eighth review)', () => {
    // A new arc N (1000 to 1100) with a new event in it at 1500: no conflict, so no choice changes it.
    const unsettleable = { path: '$.data.events[0].timestamp', code: 'ARC_HIERARCHY_VIOLATION', message: 'Event "E" (1500-01-01T00:00:00.000Z) falls outside arc "N" (1000-01-01T00:00:00.000Z to 1100-01-01T00:00:00.000Z)' }
    const paradox = { path: '$.data.causalRelationships[0]', code: 'CAUSAL_PARADOX', message: 'Causal paradox: cause event (A) occurs after effect event (B)' }
    const shown = resolutionDependentCheck(refused([unsettleable, paradox]), 'merge')
    expect(shown.valid).toBe(false)
    expect(shown.errors).toEqual([unsettleable, paradox])
    const settled = resolutionDependentCheck(refused([{ ...paradox, settleable: true }]), 'merge')
    expect(settled.valid).toBe(true)
  })

  it('still blocks a fault within the document, and every fault outside a merge', () => {
    const level = { path: '$.data.arcs[1].level', code: 'ARC_HIERARCHY_VIOLATION', message: 'Arc level (2) should be parent level (0) + 1' }
    const cycle = { path: '$.data.arcs[0]', code: 'ARC_HIERARCHY_VIOLATION', message: 'Circular arc reference detected: A → B → A' }
    const shown = resolutionDependentCheck(refused([span, level, cycle]), 'merge')
    expect(shown.valid).toBe(false)
    expect(shown.errors).toEqual([level, cycle])
    expect(resolutionDependentCheck(refused([span]), 'replace')).toEqual(refused([span]))
  })
})
