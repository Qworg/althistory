import React, { Suspense, useCallback, useEffect, useId, useRef, useState } from 'react'
import { shouldIgnoreAppShortcut } from '@/utils/keyboardShortcuts'
import { useGlobalStore } from '@/stores/globalStore'
import { useKeyHint, useSingleKeyShortcuts, withoutShortcut } from '@/hooks/useSingleKeyShortcuts'
import { useShallow } from 'zustand/react/shallow'
import { ViewMode, CreateEventRequest, CreateArcRequest } from '@/types'
import {
  GraphCopyModal,
  GraphCopyProgressPanel,
  CopyHistoryPanel,
  GraphComparisonModal,
  EventDetailModal,
  ArcDetailPanel
} from '@/components/modals'
import { PanelBase } from '@/components/modals/ModalBase'
import { OPEN_TOOLBAR_TOOL_EVENT, toolbarAccess, type ToolbarTool } from './toolbarTools'
import { sayWhyNot, useReadOnlyKey } from '@/hooks/useKeyAccess'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import { KeyStatusBadge } from '@/components/api-keys/KeyStatusBadge'
import { useBoundGraphId } from '@/components/modals/useBoundGraphId'
import { useCreateArc } from '@/hooks/useAPI'
import { useGraphEditHistory } from '@/hooks/useGraphEditHistory'
import { useArcs } from '@/hooks/useArcs'
import { useCreateEventWithCause } from '@/hooks/useCreateEventWithCause'
import { useActiveGraphId, useActiveGraph, useGraphHeadVersion, useSwitchGraph, useDeleteGraph } from '@/hooks/useGraphs'
import { StreamingStatusBadge, type LiveSyncBadgeStatus } from '@/components/streaming/StreamingStatusBadge'
import { useLiveChangesStore } from '@/stores/liveChangesStore'
import { DEMO_MODE } from '@/demo/flag'
import { MoreSheet } from '@/components/layout/MoreSheet'
import { FeedbackIcon } from '@/components/feedback/FeedbackButton'
import { useFeedbackStore } from '@/components/feedback/feedbackStore'
import { CalendarSwitcher } from '@/components/layout/CalendarSwitcher'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { useMoreSheetStore } from '@/components/layout/moreSheetStore'
import { lazyChunk } from '@/utils/lazyChunk'
import { ChunkLoadBoundary } from '@/components/notifications/ChunkLoadBoundary'

// The wizards and panels below are their own chunks, fetched when first
// opened (#103): most sessions never open them. Each sits in a
// ChunkLoadBoundary, so one that cannot be fetched says so where it opened.
const ImportWizard = lazyChunk(() => import('@/components/import/ImportWizard'), (m) => m.ImportWizard)
const IngestionWizard = lazyChunk(() => import('@/components/ingestion/IngestionWizard'), (m) => m.IngestionWizard)
const GraphCalendarDialog = lazyChunk(() => import('@/components/graphs/GraphCalendarDialog'), (m) => m.GraphCalendarDialog)
const ExportPanel = lazyChunk(() => import('@/components/graphs/ExportPanel'), (m) => m.ExportPanel)
const VersionHistoryPanel = lazyChunk(() => import('@/components/graphs/VersionHistoryPanel'), (m) => m.VersionHistoryPanel)
const SimulationLauncherPanel = lazyChunk(
  () => import('@/components/branch/SimulationLauncherPanel'),
  (m) => m.SimulationLauncherPanel
)
const GeneratePanel = lazyChunk(() => import('@/components/generate/GeneratePanel'), (m) => m.GeneratePanel)
const HistoryCheckPanel = lazyChunk(() => import('@/components/checks/HistoryCheckPanel'), (m) => m.HistoryCheckPanel)

/** In an open panel while its contents are fetched. */
function PanelChunkLoading() {
  return (
    <p role="status" className="py-6 text-center text-sm text-ink-secondary">
      Loading…
    </p>
  )
}

interface ViewToolbarProps {
  viewMode: ViewMode
  className?: string
  /**
   * The phone layout (below `lg`): only the view's primary actions and the
   * filter controls, as 44px icon buttons. Graph management and streaming move
   * to the MobileBottomBar's "More" sheet, which this toolbar draws. Every
   * keyboard shortcut keeps working either way.
   */
  compact?: boolean
}

interface ToolbarAction {
  id: string
  label: string
  icon: React.ReactNode
  onClick: () => void
  disabled?: boolean
  /** Disabled because this browser's key may not: `tooltip` says why, and so does pressing it. */
  withheld?: boolean
  tooltip?: string
  shortcut?: string
  /** A toggle's state: rendered as aria-pressed with the selected styling. */
  pressed?: boolean
  /** Keyboard-only: the control it stands for lives in the view itself. */
  hidden?: boolean
}

/**
 * Graph-management actions, collapsed into the toolbar's "Graph" menu. Their
 * keyboard shortcuts work whether or not the menu is open.
 */
/**
 * Actions that write to, or read from, the active graph. With no active graph
 * the server has nothing to scope them to, so they wait for one to be chosen.
 * (Import stays available: it can create a graph of its own.)
 */
const NEEDS_GRAPH_ACTION_IDS = new Set([
  'create-event',
  'create-arc',
  'ingest-data',
  'branch-divergence',
  'copy-graph',
  'export-data',
  'version-history',
  'simulate-forward',
  'graph-calendar',
  'check-history'
])

const GRAPH_MENU_ACTION_IDS = new Set([
  'copy-graph',
  'graph-calendar',
  'simulate-forward',
  'generate-history',
  'check-history',
  'copy-progress',
  'export-data',
  'version-history'
])

/**
 * The Graph menu's order: branching and its safety net first, copies last.
 * Copies is one item: its panel shows running and recent copies and opens the
 * full Copy history, which used to be a second menu item of its own.
 */
const GRAPH_MENU_ORDER = ['copy-graph', 'graph-calendar', 'simulate-forward', 'generate-history', 'check-history', 'version-history', 'export-data', 'copy-progress']

/** Left out of the in-browser demo: the server does the work, and there is none. */
const NEEDS_SERVER_ACTION_IDS = new Set(['generate-history', 'check-history'])

/** Graph-level actions shown beside the Graph menu on desktop. */
const GRAPH_TOOL_ACTION_IDS = new Set(['branch-divergence'])

/**
 * Ways of bringing history into the graph, under one "Bring in history" menu:
 * extraction (Ingest) first, as the usual way in, then an export file.
 */
const BRING_IN_ACTION_IDS = ['ingest-data', 'import-data'] as const

/** The toolbar action each dialog opened from elsewhere belongs to. */
const TOOL_ACTION_IDS: Record<ToolbarTool, string> = { 'create-event': 'create-event', ingest: 'ingest-data', import: 'import-data' }

/** Shown only when they would do something (their shortcuts still apply). */
const CONDITIONAL_ACTION_IDS = new Set(['clear-selection', 'clear-filters'])

export function ViewToolbar({ viewMode, className = '', compact = false }: ViewToolbarProps) {
  const keyHint = useKeyHint()
  const { 
    selectedEvents, 
    selectedArcs, 
    activeFilters,
    clearSelection,
    setSelectedArcs,
    setSelectedEvents,
    clearFilters,
    sessionData,
    updateSessionData,
    setFilterPanelOpen,
    uiState
  } = useGlobalStore(useShallow((state) => ({ selectedEvents: state.selectedEvents, selectedArcs: state.selectedArcs, activeFilters: state.activeFilters, clearSelection: state.clearSelection, setSelectedArcs: state.setSelectedArcs, setSelectedEvents: state.setSelectedEvents, clearFilters: state.clearFilters, sessionData: state.sessionData, updateSessionData: state.updateSessionData, setFilterPanelOpen: state.setFilterPanelOpen, uiState: state.uiState })))

  // Modal states
  const [showCopyModal, setShowCopyModal] = useState(false)
  const [showProgressPanel, setShowProgressPanel] = useState(false)
  const [showHistoryPanel, setShowHistoryPanel] = useState(false)
  const [showComparisonModal, setShowComparisonModal] = useState(false)
  const [showCreateEventModal, setShowCreateEventModal] = useState(false)
  const [showCreateArcPanel, setShowCreateArcPanel] = useState(false)
  const [showImportWizard, setShowImportWizard] = useState(false)
  const [showIngestionWizard, setShowIngestionWizard] = useState(false)
  const [showExportPanel, setShowExportPanel] = useState(false)
  const [showCalendar, setShowCalendar] = useState(false)
  const [showVersionHistory, setShowVersionHistory] = useState(false)
  const [showSimulation, setShowSimulation] = useState(false)
  const [showGenerate, setShowGenerate] = useState(false)
  const [showCheck, setShowCheck] = useState(false)
  const [comparisonData, setComparisonData] = useState<{
    originalName: string
    copiedName: string
    /** The copy's graph id: the graph the comparison is against. */
    copiedGraphId: string
    /** The graph it was copied from, when the copy recorded it. */
    sourceGraphId?: string
  } | null>(null)

  const moreSheetOpen = useMoreSheetStore((state) => state.isOpen)
  // Feedback is in the More sheet unless this install turned it off.
  const feedbackAvailable = useFeedbackStore((state) => state.available)

  const calendarCount = useWorldCalendarStore((state) => state.set?.calendars.length ?? 0)
  const setMoreSheetOpen = useMoreSheetStore((state) => state.setOpen)

  // Widening past lg puts the tools back on the toolbar: the sheet must not
  // reopen by itself on the way back down.
  useEffect(() => {
    if (!compact && moreSheetOpen) setMoreSheetOpen(false)
  }, [compact, moreSheetOpen, setMoreSheetOpen])

  // Mutations
  const createEventWithCause = useCreateEventWithCause()
  const createArcMutation = useCreateArc()
  const { recordedIn } = useGraphEditHistory()

  // Graph-level operations (copy switching/deletion and the import/export tools)
  // all act on the active graph, so they share the same hooks as GraphSelector.
  const activeGraphId = useActiveGraphId()
  const { data: activeGraph } = useActiveGraph()
  const headVersion = useGraphHeadVersion(showImportWizard ? activeGraphId : null, activeGraph?.version)
  // The graph each writing dialog was opened on: its writes name it, whatever
  // the tab has open by the time they are sent (#156).
  const createEventGraphId = useBoundGraphId(showCreateEventModal)
  const createArcGraphId = useBoundGraphId(showCreateArcPanel)
  const importGraphId = useBoundGraphId(showImportWizard) ?? activeGraphId
  const ingestGraphId = useBoundGraphId(showIngestionWizard) ?? activeGraphId
  const simulationGraphId = useBoundGraphId(showSimulation) ?? activeGraphId
  const generateGraphId = useBoundGraphId(showGenerate)
  const checkGraphId = useBoundGraphId(showCheck)
  const switchGraphMutation = useSwitchGraph()
  const deleteGraphMutation = useDeleteGraph()

  // A copy's id is the id of the graph the copy created, so the id is all
  // that is needed to switch to it. Resolving a name against the graph list
  // would fail right after a copy: the list has not been refreshed, and the
  // copy is not in it.
  const handleSwitchToGraph = useCallback((graphId: string) => {
    switchGraphMutation.mutate(graphId)
  }, [switchGraphMutation])

  // A copy's id is the id of the graph the copy created (see POST /graphs/copy),
  // so deleting a copy is deleting that graph.
  const handleDeleteCopy = useCallback((copyId: string) => {
    deleteGraphMutation.mutate(copyId)
  }, [deleteGraphMutation])

  // Live sync: the app hears what other writers do to the open graph. It is
  // on unless the person turned it off, and the layout holds the connection.
  const liveEnabled = useLiveChangesStore((state) => state.enabled)
  const liveStatus = useLiveChangesStore((state) => state.status)
  const liveDetail = useLiveChangesStore((state) => state.detail)
  const liveRevokedReason = useLiveChangesStore((state) => state.revokedReason)
  const setLiveEnabled = useLiveChangesStore((state) => state.setEnabled)
  const retryLive = useLiveChangesStore((state) => state.retry)
  const streamStatus: LiveSyncBadgeStatus = !liveEnabled
    ? 'disconnected'
    : liveStatus === 'live'
      ? 'connected'
      : liveStatus === 'off'
        ? // Wanted, and not started: the first moment, or no graph is open (a
          // connection is made for a graph, so there is nothing to wait on).
          activeGraphId
          ? 'connecting'
          : 'waiting'
        : liveStatus
  // Turning it on, or (when it is on and gave up) trying again.
  const connectStream = useCallback(() => (liveEnabled ? retryLive() : setLiveEnabled(true)), [liveEnabled, retryLive, setLiveEnabled])
  const disconnectStream = useCallback(() => setLiveEnabled(false), [setLiveEnabled])

  // Timeline-specific actions
  const getTimelineActions = useCallback((): ToolbarAction[] => {
    return [
      {
        id: 'zoom-fit',
        label: 'Fit to View',
        icon: (
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5l-5-5m5 5v-4m0 4h-4" />
          </svg>
        ),
        onClick: () => {
          // Trigger fit to view in Timeline component
          updateSessionData({
            viewportState: {
              ...sessionData.viewportState,
              timeline: {
                ...sessionData.viewportState.timeline,
                zoomLevel: 1,
                centerTime: null,
                fitToViewTrigger: (sessionData.viewportState.timeline.fitToViewTrigger || 0) + 1
              }
            }
          })
        },
        tooltip: 'Zoom to fit all events (F)',
        shortcut: 'F'
      },
      {
        id: 'create-event',
        label: 'Create Event',
        icon: (
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 6v6m0 0v6m0-6h6m-6 0H6" />
          </svg>
        ),
        onClick: () => {
          setShowCreateEventModal(true)
        },
        tooltip: 'Create new event (E)',
        shortcut: 'E'
      },
      {
        id: 'create-arc',
        label: 'Create Arc',
        // A period bar with its end ticks, as an arc is drawn on the timeline
        // (it was a document, which on the phone's icon-only toolbar read as
        // "notes" or "export").
        icon: (
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M4 7v10M20 7v10" />
            <rect x="6.5" y="10" width="11" height="4" rx="1.5" />
          </svg>
        ),
        onClick: () => {
          setShowCreateArcPanel(true)
        },
        tooltip: 'Create new arc (A)',
        shortcut: 'A'
      }
    ]
  }, [sessionData, updateSessionData])

  // Causal graph view: no toolbar actions of its own. The canvas's layout
  // panel is the one layout control (its keys 1-8, F and R are its own), and
  // its Draw Link (D) is the one way to link events.

  // Actor perspective-specific actions. The layout is chosen in the view's own
  // segmented control; C and T stay bound here, writing the same session state
  // that control reads, so there is one layout switch and it has keys.
  const getActorPerspectiveActions = useCallback((): ToolbarAction[] => {
    const actorState = sessionData?.viewportState?.actorPerspective
    const currentLayout = actorState?.layout ?? 'chronological'
    const currentShowStats = actorState?.showStats ?? true

    const writeActorState = (next: Partial<{ layout: 'chronological' | 'thematic'; showStats: boolean }>) => {
      updateSessionData({
        viewportState: {
          ...sessionData.viewportState,
          actorPerspective: {
            layout: currentLayout,
            showStats: currentShowStats,
            ...next
          }
        }
      })
    }

    return [
      {
        id: 'actor-stats',
        label: 'Statistics',
        icon: (
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
          </svg>
        ),
        onClick: () => writeActorState({ showStats: !currentShowStats }),
        pressed: currentShowStats,
        tooltip: 'Show or hide actor statistics, once an actor is picked (S)',
        shortcut: 'S'
      },
      {
        id: 'layout-chronological',
        label: 'Chronological layout',
        icon: null,
        hidden: true,
        onClick: () => writeActorState({ layout: 'chronological' }),
        shortcut: 'C'
      },
      {
        id: 'layout-thematic',
        label: 'Thematic layout',
        icon: null,
        hidden: true,
        onClick: () => writeActorState({ layout: 'thematic' }),
        shortcut: 'T'
      }
    ]
  }, [sessionData, updateSessionData])

  // Common actions available in all views
  const getCommonActions = useCallback((): ToolbarAction[] => {
    const hasSelection = selectedEvents.length > 0 || selectedArcs.length > 0
    const hasFilters = Object.entries(activeFilters).some(([key, value]) => {
      if (key === 'causalWeightRange') {
        return Array.isArray(value) && (value[0] !== 0 || value[1] !== 1)
      }
      return Array.isArray(value) ? value.length > 0 : value !== null && value !== '' && value !== 0
    })

    return [
      {
        id: 'copy-graph',
        label: 'Branch or copy…',
        icon: (
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <circle cx="6" cy="6" r="2" />
            <circle cx="6" cy="18" r="2" />
            <circle cx="18" cy="9" r="2" />
            <path strokeLinecap="round" strokeLinejoin="round" d="M6 8v8M6 12c0-2 1.5-3 4-3h6" />
          </svg>
        ),
        onClick: () => setShowCopyModal(true),
        tooltip: 'Fork a what-if branch, or make a plain copy (Shift+B)',
        shortcut: 'Shift+B'
      },
      {
        id: 'copy-progress',
        // "Copies" beside "Branch or copy…" read as a second way to copy.
        label: 'Recent copies',
        icon: (
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
          </svg>
        ),
        onClick: () => setShowProgressPanel(true),
        tooltip: 'Copies running and recent, with the full list a click away'
      },
      {
        id: 'branch-divergence',
        label: 'Compare branches',
        icon: (
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7v8a2 2 0 002 2h6M8 7V5a2 2 0 012-2h4.586a1 1 0 01.707.293l4.414 4.414a1 1 0 01.293.707V15a2 2 0 01-2 2h-2M8 7H6a2 2 0 00-2 2v10a2 2 0 002 2h8a2 2 0 002-2v-2" />
          </svg>
        ),
        onClick: () => setShowComparisonModal(true),
        tooltip: 'Compare this graph with a counterfactual branch: where they diverge and what changed'
      },
      {
        id: 'import-data',
        label: 'Import an export file…',
        icon: (
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
          </svg>
        ),
        onClick: () => setShowImportWizard(true),
        tooltip: 'Load an althistory export file (.json) into this graph'
      },
      {
        id: 'ingest-data',
        label: 'Extract from text or Wikipedia…',
        icon: (
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9" />
          </svg>
        ),
        onClick: () => setShowIngestionWizard(true),
        tooltip: 'Pull dated events out of pasted text, a Wikipedia article or a Wikidata query, and review them before they are added'
      },
      {
        id: 'export-data',
        label: 'Export',
        icon: (
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
          </svg>
        ),
        onClick: () => setShowExportPanel(true),
        tooltip: 'Export active graph archive'
      },
      {
        id: 'graph-calendar',
        label: 'Calendar…',
        icon: (
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M8 3v4m8-4v4M4 10h16M5 5h14a1 1 0 011 1v13a1 1 0 01-1 1H5a1 1 0 01-1-1V6a1 1 0 011-1z" />
          </svg>
        ),
        onClick: () => setShowCalendar(true),
        tooltip: 'Give this graph an invented world’s calendars, or change them'
      },
      {
        // Writes (it extends the graph), so it is here with the graph, not
        // in the comparison dialog, which only compares.
        id: 'simulate-forward',
        label: 'Simulate forward…',
        icon: (
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z" />
          </svg>
        ),
        onClick: () => setShowSimulation(true),
        tooltip: 'Extend this graph forward in steps, driven by its inferred pressures; preview before keeping'
      },
      {
        id: 'generate-history',
        label: 'Generate…',
        // A pen with a spark: text written for you.
        icon: (
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M4 20l1-4L15.5 5.5a2.1 2.1 0 013 3L8 19l-4 1z" />
            <path strokeLinecap="round" strokeLinejoin="round" d="M19 14v5M16.5 16.5h5" />
          </svg>
        ),
        onClick: () => setShowGenerate(true),
        tooltip: 'Draft a new history, a branch from an event, or events to fill a stretch'
      },
      {
        id: 'check-history',
        label: 'Check this history…',
        icon: (
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h10M4 12h6M4 18h6M13 16l3 3 5-6" />
          </svg>
        ),
        onClick: () => setShowCheck(true),
        tooltip: 'Find contradictions, loops of causes, long silences, and events or arcs left on their own'
      },
      {
        id: 'version-history',
        label: 'Versions',
        // Stacked snapshots, so it does not share Copy history's clock.
        icon: (
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 3l9 4.5-9 4.5-9-4.5L12 3z" />
            <path strokeLinecap="round" strokeLinejoin="round" d="M3 12l9 4.5 9-4.5M3 16.5L12 21l9-4.5" />
          </svg>
        ),
        onClick: () => setShowVersionHistory(true),
        tooltip: 'View version history and restore snapshots'
      },
      {
        id: 'toggle-filters',
        label: uiState.filterPanelOpen ? 'Hide Filters' : 'Show Filters',
        icon: (
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.207A1 1 0 013 6.5V4z" />
          </svg>
        ),
        onClick: () => setFilterPanelOpen(!uiState.filterPanelOpen),
        tooltip: 'Toggle filter panel (Shift+F)',
        shortcut: 'Shift+F'
      },
      {
        id: 'clear-selection',
        label: 'Clear Selection',
        icon: (
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
          </svg>
        ),
        onClick: clearSelection,
        disabled: !hasSelection,
        tooltip: 'Clear all selections (Escape)',
        shortcut: 'Escape'
      },
      {
        id: 'clear-filters',
        label: 'Clear Filters',
        icon: (
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
          </svg>
        ),
        onClick: clearFilters,
        disabled: !hasFilters,
        tooltip: 'Clear all filters (Shift+R)',
        shortcut: 'Shift+R'
      }
    ]
  }, [selectedEvents.length, selectedArcs.length, activeFilters, uiState.filterPanelOpen, clearSelection, clearFilters, setFilterPanelOpen])

  // Get actions based on current view mode
  const getViewSpecificActions = useCallback((): ToolbarAction[] => {
    switch (viewMode) {
      case 'timeline':
        return getTimelineActions()
      case 'causal':
        return []
      case 'actor-perspective':
        return getActorPerspectiveActions()
      default:
        return []
    }
  }, [viewMode, getTimelineActions, getActorPerspectiveActions])

  // What this browser's key may not do is not offered, and says why.
  const keyInfo = useBrowserKeyStore((state) => state.info)
  const readOnlyKey = useReadOnlyKey()
  const requireGraph = useCallback(
    (actions: ToolbarAction[]): ToolbarAction[] =>
      actions.map(action => {
        const access = toolbarAccess(keyInfo, action.id, Boolean(activeGraphId))
        if (!access.allowed) return { ...action, disabled: true, withheld: true, tooltip: access.reason }
        return !activeGraphId && NEEDS_GRAPH_ACTION_IDS.has(action.id)
          ? { ...action, disabled: true, tooltip: 'Choose a graph first, from the graph menu at the top right' }
          : action
      }),
    [activeGraphId, keyInfo]
  )

  const viewSpecificActions = requireGraph(getViewSpecificActions()).filter(action => !action.hidden)
  const commonActions = requireGraph(getCommonActions()).filter(action => !DEMO_MODE || !NEEDS_SERVER_ACTION_IDS.has(action.id))
  const graphMenuActions = commonActions
    .filter(action => GRAPH_MENU_ACTION_IDS.has(action.id))
    .sort((a, b) => GRAPH_MENU_ORDER.indexOf(a.id) - GRAPH_MENU_ORDER.indexOf(b.id))
  const graphToolActions = commonActions.filter(action => GRAPH_TOOL_ACTION_IDS.has(action.id))
  const bringInActions = BRING_IN_ACTION_IDS
    .map(id => commonActions.find(action => action.id === id))
    .filter((action): action is ToolbarAction => action !== undefined)
  const BRING_IN = new Set<string>(BRING_IN_ACTION_IDS)
  // Filters and the conditional clears: on the toolbar at every width.
  // Clearing filters is not drawn here: the filter chips under the header
  // carry "Clear all" whenever a filter is on, and a second button for it
  // (plus the panel's, the chips' ×s and the empty state's) was one too many.
  // Shift+R still clears them (the shortcut effect reads every action).
  const viewStateActions = commonActions.filter(action =>
    !GRAPH_MENU_ACTION_IDS.has(action.id) &&
    !GRAPH_TOOL_ACTION_IDS.has(action.id) &&
    !BRING_IN.has(action.id) &&
    action.id !== 'clear-filters' &&
    !(CONDITIONAL_ACTION_IDS.has(action.id) && action.disabled)
  )

  // Memoised so the keyboard-shortcut effect below is not re-subscribed on every
  // render; both builders are themselves useCallback'd and rebuild exactly when
  // the state their actions depend on changes.
  const allActions = React.useMemo<Array<ToolbarAction>>(
    () => requireGraph([...getViewSpecificActions(), ...getCommonActions()]),
    [getViewSpecificActions, getCommonActions, requireGraph]
  )

  // Empty views ask for these dialogs (see toolbarTools.ts).
  React.useEffect(() => {
    const handleOpenTool = (event: Event) => {
      const tool = (event as CustomEvent<ToolbarTool>).detail
      const access = toolbarAccess(useBrowserKeyStore.getState().info, TOOL_ACTION_IDS[tool], Boolean(activeGraphId))
      if (!access.allowed) return sayWhyNot(access)
      if (tool === 'create-event') setShowCreateEventModal(true)
      else if (tool === 'ingest') setShowIngestionWizard(true)
      else if (tool === 'import') setShowImportWizard(true)
    }
    window.addEventListener(OPEN_TOOLBAR_TOOL_EVENT, handleOpenTool)
    return () => window.removeEventListener(OPEN_TOOLBAR_TOOL_EVENT, handleOpenTool)
  }, [activeGraphId])

  // Handle keyboard shortcuts
  React.useEffect(() => {
    const handleKeyPress = (event: KeyboardEvent) => {
      // Not while typing, composing, or with a modal dialog open; nor for a
      // key already marked handled when it reaches this listener. That is
      // guaranteed for a handler in the capture phase (the context menu's
      // Escape, which must not also clear the selection); a bubble-phase
      // document handler that marks a key is seen only if it was registered
      // before this one, which re-registers whenever the actions change.
      if (event.defaultPrevented || shouldIgnoreAppShortcut(event)) {
        return
      }

      // Find matching action by shortcut
      const action = allActions.find(action => {
        if (!action.shortcut) return false
        
        const shortcuts = action.shortcut.toLowerCase().split('|')
        const key = event.key.toLowerCase()
        
        return shortcuts.some(shortcut => {
          // Modifiers must match exactly, not merely be present: otherwise the
          // plain "F" (fit) also fired on Ctrl+F and "C" (chronological)
          // swallowed Ctrl+C copy.
          //
          // Toolbar shortcuts are bare keys or Shift+key, the convention web
          // apps use (Gmail, GitHub, Google Calendar's "c", Linear): Ctrl/⌘
          // combinations belong to the browser and OS. Ctrl+N, Ctrl+Shift+N
          // and Ctrl+T never reach the page; Ctrl+F/R/H would hijack find,
          // reload and history; and ⌘H hides the app on macOS. So no toolbar
          // shortcut uses Ctrl, nothing fires with Meta held, and there is no
          // Ctrl-vs-⌘ variant to maintain.
          if (shortcut.includes('ctrl+') !== event.ctrlKey) return false
          if (shortcut.includes('shift+') !== event.shiftKey) return false
          if (shortcut.includes('alt+') !== event.altKey) return false
          if (event.metaKey) return false

          const keyPart = shortcut.split('+').pop()
          return keyPart === key
        })
      })

      if (action && !action.disabled) {
        event.preventDefault()
        action.onClick()
      }
    }

    document.addEventListener('keydown', handleKeyPress)
    return () => document.removeEventListener('keydown', handleKeyPress)
  }, [allActions])

  if (allActions.length === 0) {
    return null
  }


  const streamingBadge = (
    <StreamingStatusBadge
      status={DEMO_MODE ? 'disconnected' : streamStatus}
      readOnly={readOnlyKey}
      error={liveDetail}
      revokedReason={liveRevokedReason}
      // The in-browser demo has no server to hear from.
      onConnect={DEMO_MODE ? undefined : connectStream}
      onDisconnect={DEMO_MODE ? undefined : disconnectStream}
    />
  )

  const renderButton = (action: ToolbarAction) => {
    // One primary action per toolbar: adding an event is what the timeline is for.
    const isPrimaryCreate = action.id === 'create-event'
    const isDivergenceExplorer = action.id === 'branch-divergence'
    const isActiveFilterToggle = action.id === 'toggle-filters' && uiState.filterPanelOpen
    const isSelected = action.pressed === true || isActiveFilterToggle
    // Clear actions are icon-only until wide screens: they come and go with state.
    const labelClass = CONDITIONAL_ACTION_IDS.has(action.id) ? 'lg:inline' : 'sm:inline'
    return (
      <button
        key={action.id}
        type="button"
        onClick={action.withheld ? () => sayWhyNot({ allowed: false, reason: action.tooltip }) : action.onClick}
        disabled={action.disabled && !action.withheld}
        aria-disabled={action.withheld || undefined}
        aria-pressed={action.pressed}
        className={`
          inline-flex items-center rounded-md text-xs sm:text-sm font-medium
          transition-colors duration-200 ease-out
          focus:outline-none focus-visible:ring-2 focus-visible:ring-selected focus-visible:ring-offset-1
          ${compact ? 'h-11 min-w-11 justify-center px-2.5' : 'px-2.5 py-1'}
          ${action.disabled
            ? 'text-ink-muted opacity-60 cursor-not-allowed'
            : isPrimaryCreate
              ? 'bg-baseline/10 text-baseline border border-baseline/25 hover:bg-baseline/15'
              : isSelected
                  ? 'bg-subtle text-ink border border-line'
                  : 'text-ink-secondary hover:text-ink hover:bg-subtle border border-transparent'
          }
        `}
        title={keyHint(action.tooltip)}
        aria-label={action.label}
      >
        {/* Compare branches keeps the divergence amber in its icon only: a
            tinted button beside the primary one made two calls to action. */}
        {isDivergenceExplorer ? <span className="text-divergence">{action.icon}</span> : action.icon}
        {!compact && <span className={`ml-1 hidden ${labelClass}`}>{action.label}</span>}
      </button>
    )
  }

  const divider = <div className="w-px h-5 bg-line" aria-hidden="true" />

  return (
    <>
      {compact ? (
        // Phone: the view's primary actions and the filter controls, one row.
        <div className={`flex items-center gap-1 ${className}`} role="toolbar" aria-label="View toolbar">
          {viewSpecificActions.map(renderButton)}
          {viewSpecificActions.length > 0 && divider}
          {viewStateActions.map(renderButton)}
          <KeyStatusBadge className="ml-auto" />
        </div>
      ) : (
        <div className={`flex flex-wrap items-center gap-x-2 gap-y-1.5 ${className}`} role="toolbar" aria-label="View toolbar">
          {viewSpecificActions.length > 0 && (
            <>
              <div className="flex flex-wrap items-center gap-1">
                {viewSpecificActions.map(renderButton)}
              </div>
              {divider}
            </>
          )}

          {/* Graph management: the Graph menu, then the graph-level tools */}
          <div className="flex flex-wrap items-center gap-1">
            {graphMenuActions.length > 0 && <GraphMenu actions={graphMenuActions} />}
            {graphToolActions.map(renderButton)}
            {bringInActions.length > 0 && (
              <GraphMenu
                actions={bringInActions}
                label="Bring in history"
                title="Extract events from text or Wikipedia, or import an export file"
                icon={BRING_IN_ICON}
              />
            )}
          </div>
          {divider}

          {/* What the views show: filters and selection */}
          <div className="flex flex-wrap items-center gap-1">
            {viewStateActions.map(renderButton)}
          </div>

          {divider}
          <KeyStatusBadge />
          {streamingBadge}
        </div>
      )}

      {/* Phone overflow, opened from the MobileBottomBar's "More" button */}
      {compact && (
        <MoreSheet
          isOpen={moreSheetOpen}
          onClose={() => setMoreSheetOpen(false)}
          groups={[
            {
              label: 'Graph',
              items: [...graphMenuActions, ...graphToolActions.filter(a => a.id === 'branch-divergence')].map(action => ({
                id: action.id,
                label: action.label,
                icon: action.icon,
                description: action.disabled ? action.tooltip : withoutShortcut(action.tooltip),
                disabled: action.disabled,
                onClick: action.onClick
              }))
            },
            {
              label: 'Bring in history',
              items: bringInActions.map(action => ({
                id: action.id,
                label: action.label,
                icon: action.icon,
                description: action.disabled ? action.tooltip : withoutShortcut(action.tooltip),
                disabled: action.disabled,
                onClick: action.onClick
              }))
            },
            {
              // Feedback (issue #49): the header has no room for it on a phone.
              label: 'Help',
              items: feedbackAvailable ? [{
                id: 'feedback',
                label: 'Send feedback',
                icon: <FeedbackIcon />,
                description: 'Report a problem or suggest an idea, with a picture of this screen',
                onClick: () => void useFeedbackStore.getState().openFeedback()
              }] : []
            }
          ]}
          footer={
            <div className="space-y-3">
              {/* A world with several calendars: which its dates are shown in (in the header on wider screens). */}
              {calendarCount > 1 && <CalendarSwitcher />}
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium text-ink-muted">Live streaming</span>
                {streamingBadge}
              </div>
            </div>
          }
        />
      )}

      {/* Graph Copy Modal */}
      <GraphCopyModal
        isOpen={showCopyModal}
        onClose={() => setShowCopyModal(false)}
      />

      {/* Graph Copy Progress Panel */}
      <GraphCopyProgressPanel
        isOpen={showProgressPanel}
        onClose={() => setShowProgressPanel(false)}
        onShowAll={() => {
          setShowProgressPanel(false)
          setShowHistoryPanel(true)
        }}
        onSwitchToGraph={(graphName) => {
          handleSwitchToGraph(graphName)
          setShowProgressPanel(false)
        }}
      />

      {/* Copy History Panel */}
      <CopyHistoryPanel
        isOpen={showHistoryPanel}
        onClose={() => setShowHistoryPanel(false)}
        onSwitchToGraph={(graphName) => {
          handleSwitchToGraph(graphName)
          setShowHistoryPanel(false)
        }}
        onCompareGraphs={(originalName, copiedName, copiedGraphId, sourceGraphId) => {
          // The copy's id is passed all the way through: without it the
          // comparison falls back to "the first graph that is not the active
          // one", which is not necessarily the copy that was clicked.
          setComparisonData({ originalName, copiedName, copiedGraphId, sourceGraphId })
          setShowComparisonModal(true)
          setShowHistoryPanel(false)
        }}
        onDeleteCopy={handleDeleteCopy}
      />

      {/* Compare branches (BranchComparisonModal via GraphComparisonModal) */}
      <GraphComparisonModal
        isOpen={showComparisonModal}
        onClose={() => {
          setShowComparisonModal(false)
          setComparisonData(null)
        }}
        // The original is the graph copied, not the one open now (#111);
        // a copy recorded before its source was kept falls back to the open one.
        // Opened from the toolbar, the dialog picks: a branch against its parent (#155).
        initialBaselineGraphId={comparisonData ? (comparisonData.sourceGraphId ?? activeGraphId ?? undefined) : undefined}
        initialCounterfactualGraphId={comparisonData?.copiedGraphId}
        originalGraphName={comparisonData?.originalName || ''}
        copiedGraphName={comparisonData?.copiedName || ''}
      />

      {/* Import Wizard (Req 18) */}
      {showImportWizard && (
        <ChunkLoadBoundary what="the import wizard" placement="floating" onClose={() => setShowImportWizard(false)}>
          <Suspense fallback={null}>
            <ImportWizard
              isOpen
              onClose={() => setShowImportWizard(false)}
              targetGraphId={importGraphId ?? undefined}
              targetGraphName={activeGraph?.name}
              targetGraphVersion={headVersion}
            />
          </Suspense>
        </ChunkLoadBoundary>
      )}

      {/* Ingestion Wizard (Req 19) */}
      {showIngestionWizard && (
        <ChunkLoadBoundary what="the ingestion wizard" placement="floating" onClose={() => setShowIngestionWizard(false)}>
          <Suspense fallback={null}>
            <IngestionWizard
              isOpen
              onClose={() => setShowIngestionWizard(false)}
              targetGraphId={ingestGraphId ?? undefined}
            />
          </Suspense>
        </ChunkLoadBoundary>
      )}

      {showCalendar && activeGraph && (
        <ChunkLoadBoundary what="the calendar form">
          <Suspense fallback={null}>
            <GraphCalendarDialog graph={activeGraph} onClose={() => setShowCalendar(false)} />
          </Suspense>
        </ChunkLoadBoundary>
      )}

      {/* Export Panel (Req 5) */}
      <PanelBase
        isOpen={showExportPanel}
        onClose={() => setShowExportPanel(false)}
        title={activeGraph ? `Export “${activeGraph.name}”` : 'Export graph'}
        width="28rem"
      >
        <ChunkLoadBoundary what="the export panel">
          <Suspense fallback={<PanelChunkLoading />}>
            <ExportPanel collapsible={false} />
          </Suspense>
        </ChunkLoadBoundary>
      </PanelBase>

      {/* Simulate forward, for the open graph (moved out of Compare branches). */}
      <PanelBase
        isOpen={showSimulation}
        onClose={() => setShowSimulation(false)}
        title="Simulate forward"
        width="34rem"
      >
        <ChunkLoadBoundary what="the simulation panel">
          <Suspense fallback={<PanelChunkLoading />}>
            <SimulationLauncherPanel
              graphId={simulationGraphId ?? ''}
              graphName={activeGraph?.name ?? 'this graph'}
            />
          </Suspense>
        </ChunkLoadBoundary>
      </PanelBase>

      {/* Generation: a run goes on with the panel closed, and is found here again. */}
      <PanelBase isOpen={showGenerate} onClose={() => setShowGenerate(false)} title="Generate" width="34rem" graphId={generateGraphId}>
        <ChunkLoadBoundary what="the generation panel">
          <Suspense fallback={<PanelChunkLoading />}>
            <GeneratePanel
              graphId={generateGraphId}
              graphName={activeGraph?.name ?? 'this graph'}
              onLeave={() => setShowGenerate(false)}
            />
          </Suspense>
        </ChunkLoadBoundary>
      </PanelBase>

      <PanelBase isOpen={showCheck} onClose={() => setShowCheck(false)} title="Check this history" width="34rem" graphId={checkGraphId}>
        <ChunkLoadBoundary what="the history check">
          <Suspense fallback={<PanelChunkLoading />}>
            {checkGraphId && (
              <HistoryCheckPanel
                graphId={checkGraphId}
                graphName={activeGraph?.name ?? 'this graph'}
                onLeave={() => setShowCheck(false)}
              />
            )}
          </Suspense>
        </ChunkLoadBoundary>
      </PanelBase>

      {/* Version History Panel (Req 17.5). The panel titles it, so the
          component's own header is hidden. */}
      <PanelBase
        isOpen={showVersionHistory}
        onClose={() => setShowVersionHistory(false)}
        title="Version history"
        width="28rem"
      >
        <ChunkLoadBoundary what="the version history">
          <Suspense fallback={<PanelChunkLoading />}>
            <VersionHistoryPanel hideHeader maxVersions={100} />
          </Suspense>
        </ChunkLoadBoundary>
      </PanelBase>

      {/* Create Event Modal */}
      <EventDetailModal
        event={null}
        isOpen={showCreateEventModal}
        graphId={createEventGraphId}
        onClose={() => setShowCreateEventModal(false)}
        onSave={async (eventData, extras) => {
          const createData: CreateEventRequest = {
            description: eventData.description || '',
            actor: eventData.actor || '',
            target: eventData.target || '',
            timestamp: eventData.timestamp || new Date().toISOString(),
            ...(eventData.metadata && Object.keys(eventData.metadata).length > 0 ? { metadata: eventData.metadata } : {}),
          }
          // An offline create that had to drop its cause link says so itself; a
          // failure is the form's to say, which stays open.
          const outcome = await createEventWithCause(createData, extras, createEventGraphId)
          // Select the new event: each view brings what is selected into view.
          if (outcome.status === 'created') {
            setSelectedArcs([])
            setSelectedEvents([outcome.event.id])
          }
        }}
      />

      {/* Create Arc Panel */}
      {showCreateArcPanel && (
        <CreateArcPanel
          graphId={createArcGraphId}
          onClose={() => setShowCreateArcPanel(false)}
          onCreate={async (arcData: CreateArcRequest) => {
            const recorded = recordedIn(createArcGraphId)
            const outcome = await createArcMutation.mutateAsync(
              createArcGraphId ? { ...arcData, graphId: createArcGraphId } : arcData
            )
            // Select the new arc (the timeline then opens the arcs above a
            // sub-arc, rather than leave it folded under its parent).
            if (outcome.delivery === 'sent') {
              setSelectedEvents([])
              setSelectedArcs([outcome.value.id])
              recorded.arcCreated(outcome.value)
            } else recorded.queued(`create the arc "${arcData.name}"`, outcome)
          }}
        />
      )}

    </>
  )
}

/**
 * The toolbar's Create Arc panel, with the graph's arcs as the parents it can
 * be put under. Mounted only while open, so the arcs are read only then.
 */
function CreateArcPanel({
  graphId,
  onClose,
  onCreate,
}: {
  graphId: string | null
  onClose: () => void
  onCreate: (data: CreateArcRequest) => Promise<void>
}) {
  const { data: arcs = [] } = useArcs()
  return <ArcDetailPanel arc={null} isOpen={true} graphId={graphId} onClose={onClose} onSave={async () => {}} onCreate={onCreate} arcs={arcs} />
}

interface GraphMenuProps {
  actions: ToolbarAction[]
  /** The trigger's text and the menu's accessible name. */
  label?: string
  /** The trigger's tooltip. */
  title?: string
  /** The trigger's icon (a 16px stroke icon). */
  icon?: React.ReactNode
}

const BRING_IN_ICON = (
  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
  </svg>
)

const DATABASE_ICON = (
  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 7v10c0 2.21 3.582 4 8 4s8-1.79 8-4V7M4 7c0 2.21 3.582 4 8 4s8-1.79 8-4M4 7c0-2.21 3.582-4 8-4s8 1.79 8 4" />
  </svg>
)

/**
 * The "Graph" disclosure menu: copy, copy status/history, export, versions.
 * Follows the WAI-ARIA menu button pattern: the trigger opens the menu with
 * click, Enter, Space or ArrowDown (ArrowUp focuses the last item); arrow keys,
 * Home and End move between items; Escape closes it and returns focus to the
 * trigger, as does choosing an item; Tab or a click outside closes it.
 */
function GraphMenu({
  actions,
  label = 'Graph',
  title = 'Branch, copy, export and version this graph',
  icon = DATABASE_ICON,
}: GraphMenuProps) {
  const singleKeys = useSingleKeyShortcuts()
  const keyHint = useKeyHint()
  const [open, setOpen] = useState(false)
  const [initialFocus, setInitialFocus] = useState<'first' | 'last'>('first')
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const menuId = useId()

  const openMenu = (focus: 'first' | 'last') => {
    setInitialFocus(focus)
    setOpen(true)
  }

  const closeMenu = useCallback((returnFocus: boolean) => {
    setOpen(false)
    if (returnFocus) triggerRef.current?.focus()
  }, [])

  // Move focus into the menu when it opens.
  useEffect(() => {
    if (!open) return
    const items = itemRefs.current.filter((el): el is HTMLButtonElement => el !== null)
    const target = initialFocus === 'last' ? items[items.length - 1] : items[0]
    target?.focus()
  }, [open, initialFocus])

  // A press outside the trigger and the menu closes it, leaving focus where
  // the press put it.
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('touchstart', onPointerDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('touchstart', onPointerDown)
    }
  }, [open])

  const focusItem = (index: number) => {
    const items = itemRefs.current.filter((el): el is HTMLButtonElement => el !== null)
    if (items.length === 0) return
    const wrapped = (index + items.length) % items.length
    items[wrapped]?.focus()
  }

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      openMenu('first')
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      openMenu('last')
    } else if (event.key === 'Escape' && open) {
      // Keep the toolbar's Escape (clear selection) from also firing.
      event.preventDefault()
      event.stopPropagation()
      closeMenu(true)
    }
  }

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = itemRefs.current.filter((el): el is HTMLButtonElement => el !== null)
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        focusItem(current + 1)
        break
      case 'ArrowUp':
        event.preventDefault()
        focusItem(current - 1)
        break
      case 'Home':
        event.preventDefault()
        focusItem(0)
        break
      case 'End':
        event.preventDefault()
        focusItem(items.length - 1)
        break
      case 'Escape':
        // Keep the toolbar's Escape (clear selection) from also firing.
        event.preventDefault()
        event.stopPropagation()
        closeMenu(true)
        break
      case 'Tab':
        closeMenu(false)
        break
    }
  }

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => (open ? closeMenu(false) : openMenu('first'))}
        onKeyDown={handleTriggerKeyDown}
        title={title}
        className={`
          inline-flex items-center px-2 py-1 rounded-md text-xs sm:text-sm font-medium
          transition-all duration-200 ease-in-out
          focus:outline-none focus:ring-2 focus:ring-selected focus:ring-offset-1
          ${open ? 'bg-subtle text-ink' : 'text-ink-secondary hover:text-ink hover:bg-subtle'}
        `}
      >
        {icon}
        <span className="ml-1">{label}</span>
        <svg
          className={`w-3 h-3 ml-0.5 transition-transform ${open ? 'rotate-180' : ''}`}
          fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={label}
          onKeyDown={handleMenuKeyDown}
          data-overlay-open className="absolute left-0 top-full mt-1 z-40 w-max min-w-[14rem] py-1 bg-card border border-line rounded-md shadow-lg"
        >
          {actions.map((action, index) => (
            <button
              key={action.id}
              ref={(el) => { itemRefs.current[index] = el }}
              type="button"
              role="menuitem"
              tabIndex={-1}
              aria-label={action.label}
              aria-disabled={action.disabled || undefined}
              title={action.disabled ? action.tooltip : keyHint(action.tooltip)}
              onClick={() => {
                if (action.withheld) sayWhyNot({ allowed: false, reason: action.tooltip })
                if (action.disabled) return
                closeMenu(true)
                action.onClick()
              }}
              className={`
                w-full flex items-center gap-2 px-3 py-1.5 text-left text-sm
                focus:outline-none focus:bg-subtle
                ${action.disabled ? 'text-ink-muted opacity-60 cursor-not-allowed' : 'text-ink-secondary hover:bg-subtle hover:text-ink'}
              `}
            >
              <span aria-hidden="true">{action.icon}</span>
              {/* One line per item: the menu grows to its longest label. */}
              <span className="flex-1 whitespace-nowrap">{action.label}</span>
              {action.shortcut && singleKeys && (
                <kbd className="ml-4 font-mono-code text-xs text-ink-muted" aria-hidden="true">
                  {action.shortcut}
                </kbd>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
