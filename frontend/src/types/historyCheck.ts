/** What `GET /api/validate/graph` answers: see `timeline/src/services/historyCheck.ts`. */

export type FindingLevel = 'problem' | 'thin' | 'idea'

/** An event or arc a finding is about. */
export interface FindingRef {
  type: 'event' | 'arc'
  id: string
  name?: string
  timestamp?: string
  metadata?: Record<string, unknown>
  start_time?: string
  end_time?: string
  /** The graph names it but does not hold it: there is nothing to open. */
  missing?: boolean
}

export interface FindingItem {
  message: string
  entities: FindingRef[]
  start?: string
  end?: string
  count?: number
  details?: Record<string, unknown>
}

export interface Finding {
  kind: string
  level: FindingLevel
  total: number
  items: FindingItem[]
}

export interface HistoryCheck {
  graphId: string
  checked: { events: number; arcs: number; relationships: number }
  totals: Record<FindingLevel, number>
  findings: Finding[]
  /** What there was too little of to check: finding none of it says nothing. */
  notJudged: { kind: string; message: string; count?: number }[]
}
