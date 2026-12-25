/**
 * Opening a toolbar dialog from elsewhere in the app.
 *
 * The toolbar owns the Create Event, Ingest and Import dialogs. An empty view
 * that offers "Create the first event" or "Extract from text" asks it to open
 * them, rather than mounting a second copy of each dialog of its own.
 */

import { DEMO_MODE, NOT_IN_DEMO } from '@/demo/flag'
import { anyGenerationAccess, keyAccess, newGraphAccess, type KeyAccess } from '@/hooks/useKeyAccess'
import type { ApiKey, Permission } from '@/types'

/** What the key needs for each toolbar action that needs more than reading events. */
export const TOOLBAR_NEEDS: Record<string, readonly Permission[]> = {
  'create-event': ['write:events'],
  'create-arc': ['write:arcs'],
  'copy-graph': ['write:graphs'],
  'import-data': ['import'],
  'ingest-data': ['ingest'],
  'export-data': ['export'],
  'simulate-forward': ['write:events', 'write:relationships'],
  'check-history': ['read:events', 'read:arcs', 'read:relationships'],
}

/**
 * Toolbar actions the demo cannot carry out. Extracting from text is not here:
 * its form opens, to be looked at, and says at the top that it goes no further.
 */
const NOT_IN_DEMO_ACTIONS = new Set([
  'import-data',
  'export-data',
  'graph-calendar',
  'simulate-forward',
  'generate-history',
  'check-history',
])

/**
 * Whether the key may use a toolbar action. A copy is a new graph, and so is
 * an import with no graph open to import into.
 */
export function toolbarAccess(info: ApiKey | null, actionId: string, hasGraph: boolean): KeyAccess {
  if (DEMO_MODE && NOT_IN_DEMO_ACTIONS.has(actionId)) return NOT_IN_DEMO
  if (actionId === 'generate-history') return anyGenerationAccess(info)
  const needs = TOOLBAR_NEEDS[actionId] ?? []
  const makesGraph = actionId === 'copy-graph' || (actionId === 'import-data' && !hasGraph)
  return makesGraph ? newGraphAccess(info, ...needs) : keyAccess(info, ...needs)
}

export type ToolbarTool = 'create-event' | 'ingest' | 'import'

export const OPEN_TOOLBAR_TOOL_EVENT = 'althistory:open-toolbar-tool'

export function openToolbarTool(tool: ToolbarTool): void {
  window.dispatchEvent(new CustomEvent<ToolbarTool>(OPEN_TOOLBAR_TOOL_EVENT, { detail: tool }))
}
