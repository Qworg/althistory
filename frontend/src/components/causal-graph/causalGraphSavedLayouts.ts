/**
 * Each graph's arrangement on the causal graph canvas, kept in the session.
 *
 * The positions and the "arranged by hand" mark were once one map for the
 * whole session: drawing one graph (its automatic layout ending the mark)
 * undid another's hand arrangement, and the map grew with every graph seen.
 * Each graph now has its own record, and only the few most recently used are
 * kept.
 */
import type { CausalGraphSavedLayout, SessionData } from '@/types'

type Point = { x: number; y: number }
export type CausalGraphSession = SessionData['viewportState']['causalGraph']

/** The record of a canvas with no graph open (the demo, say). */
export const NO_GRAPH_KEY = '(no graph)'

/** How many graphs' arrangements are kept; the least recently used goes first. */
export const MAX_SAVED_LAYOUTS = 8

const EMPTY: CausalGraphSavedLayout = { positions: {}, userArranged: false, usedAt: 0 }

/** The key a graph's record is kept under. */
export function layoutKeyOf(graphId: string | null | undefined): string {
  return graphId || NO_GRAPH_KEY
}

/** The graph's record, or an empty one. */
export function savedLayoutOf(session: CausalGraphSession, key: string): CausalGraphSavedLayout {
  return session.causalLayouts?.[key] ?? EMPTY
}

/** The layout the graph is drawn with: its own choice, else the session's default. */
export function layoutNameOf(session: CausalGraphSession, key: string): string {
  return savedLayoutOf(session, key).layout ?? session.layout
}

/**
 * The session with the graph's record changed (and marked used now). Past
 * MAX_SAVED_LAYOUTS graphs, the least recently used are let go. The flat map
 * of older sessions is dropped, not carried over.
 */
export function withSavedLayout(
  session: CausalGraphSession,
  key: string,
  change: (current: CausalGraphSavedLayout) => CausalGraphSavedLayout,
  now: number = Date.now()
): CausalGraphSession {
  const layouts: Record<string, CausalGraphSavedLayout> = {
    ...session.causalLayouts,
    [key]: { ...change(savedLayoutOf(session, key)), usedAt: now }
  }
  const keys = Object.keys(layouts)
  if (keys.length > MAX_SAVED_LAYOUTS) {
    keys
      .filter(other => other !== key)
      .sort((a, b) => layouts[a]!.usedAt - layouts[b]!.usedAt)
      .slice(0, keys.length - MAX_SAVED_LAYOUTS)
      .forEach(other => {
        delete layouts[other]
      })
  }
  return { layout: session.layout, causalLayouts: layouts }
}

/**
 * The record with these positions merged in (an event filtered off the
 * canvas keeps its own) and, given, whether the graph is arranged by hand.
 */
export function withPositions(
  record: CausalGraphSavedLayout,
  positions: Record<string, Point>,
  userArranged?: boolean
): CausalGraphSavedLayout {
  return {
    ...record,
    positions: { ...record.positions, ...positions },
    ...(userArranged === undefined ? {} : { userArranged })
  }
}
