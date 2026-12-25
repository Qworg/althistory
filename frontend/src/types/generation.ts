/** The generation jobs of `/api/generate`: see `timeline/src/services/GenerationJobService.ts`. */

import type { WorldCalendarSet } from '@althistory/calendar'

export type GenerationKind = 'timeline' | 'branch' | 'expand'

export interface GenerationCounts {
  events: number
  arcs: number
  relationships: number
}

export interface GenerationResult {
  graphId: string
  graphName: string
  source?: 'model' | 'template'
  /** A model is set up, but the template wrote the events: why. */
  modelError?: string
  eventCount: number
  arcCount: number
  relationshipCount: number
  arcs: { id: string; name: string }[]
  /** A branch's: how many of the original's later events it left out. */
  droppedLaterEvents?: number
}

export interface GenerationJob {
  id: string
  kind: GenerationKind
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  /** 0 to 100. */
  progress: number
  phase: string
  message: string
  /** A cancelled run that has not stopped yet: what it leaves is known once this is gone. */
  unwinding?: true
  dryRun: boolean
  graphId?: string
  source?: 'model' | 'template'
  written: GenerationCounts
  createdAt: string
  updatedAt: string
  completedAt?: string
  error?: string
  /** Left out of a list. */
  result?: GenerationResult
}

export interface GenerateTimelineRequest {
  premise?: string
  divergencePoint?: string
  world?: string
  calendar?: WorldCalendarSet
  startDate?: string
  endDate?: string
  eventCount: number
  depth: number
  style?: 'academic' | 'narrative' | 'concise'
  graphName?: string
}

export interface GenerateBranchRequest {
  divergeAtEventId: string
  counterfactualPrompt: string
  branchName: string
  eventCount: number
  keepLaterEvents: boolean
}

export interface GenerateExpandRequest {
  arcId?: string
  /** `start..end`, each an ISO 8601 instant. */
  timeWindow?: string
  eventCount: number
}

export type GenerationRequest =
  | { kind: 'timeline'; body: GenerateTimelineRequest }
  | { kind: 'branch'; graphId: string; body: GenerateBranchRequest }
  | { kind: 'expand'; graphId: string; body: GenerateExpandRequest }
