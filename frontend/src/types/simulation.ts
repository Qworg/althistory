/**
 * Types for the autonomous historical simulation engine.
 *
 * Mirrors the payloads returned by `POST /inference/simulate`; the backend
 * serialises dates to ISO strings and flattens the pressure records, so the UI
 * never has to reach into domain classes.
 */

export type SimulationDomain =
  | 'political'
  | 'military'
  | 'economic'
  | 'scientific'
  | 'social'
  | 'environmental'

export const SIMULATION_DOMAINS: readonly SimulationDomain[] = [
  'political',
  'military',
  'economic',
  'scientific',
  'social',
  'environmental',
]

export interface SimulationRequestOptions {
  /** Number of forward hops (1-10). */
  steps?: number
  /** A fixed span of each hop, in milliseconds. */
  stepDurationMs?: number
  /**
   * Each hop as a whole number of the graph's own months, stepped in its
   * calendar (a world's, when it has one). With neither, a hop is one year of
   * that calendar.
   */
  timeAdvanceMonths?: number
  /** Point of divergence; defaults to the latest event in the graph. */
  anchorEventId?: string
  /** Domain to evolve; defaults to the strongest inferred pressure. */
  domain?: SimulationDomain
  /** 0..1 bias applied to causal weights and event importance. */
  aggressiveness?: number
  /** Optional premise recorded on every generated event. */
  seedContext?: string
  /** Plan the run without persisting anything. */
  dryRun?: boolean
}

export interface SimulatedEventPayload {
  id: string
  description: string
  actor: string
  target: string
  timestamp: string
  metadata: Record<string, unknown>
}

export interface SimulatedPressurePayload {
  id: string
  description: string
  confidence_score: number
  pressure_type: string
  evidence: string[]
}

export interface SimulatedRelationshipPayload {
  id: string
  cause_event_id: string
  effect_event_id: string
  weight: number
  evidence: string
  confidence: number
  relationship_type: 'direct' | 'indirect' | 'contributory'
}

export interface SimulationResult {
  graphId: string
  anchorEventId?: string
  domain: SimulationDomain
  steps: number
  /** The first hop's span in milliseconds (a calendar step's hops can differ). */
  stepDurationMs: number
  /** The calendar step each hop took, when the hops were stepped in the graph's calendar. */
  step?: { unit: 'year' | 'month'; count: number }
  aggressiveness: number
  dryRun: boolean
  events: SimulatedEventPayload[]
  relationships: SimulatedRelationshipPayload[]
  pressures: SimulatedPressurePayload[]
}
