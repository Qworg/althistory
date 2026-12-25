import { LoadFailed } from '@/components/ui/LoadFailed'
import React, { useRef, useEffect, useState, useCallback, useId, useMemo } from 'react'
import { shouldIgnoreAppShortcut } from '@/utils/keyboardShortcuts'
import cytoscape, { Core, NodeSingular, EdgeSingular, EventObject } from 'cytoscape'
import '@/utils/cytoscapeSetup' // Register layout extensions (dagre, cose-bilkent)
import { Event, CausalRelationship, CausalRelationshipData, CausalPath, CausalSuggestion, GraphCalendar } from '@/types'
import { useGlobalStore } from '@/stores/globalStore'
import { motionMs } from '@/utils/motion'
import { useAnnounceSettled } from '@/components/a11y/announcer'
import { useTouchScreen } from '@/hooks/useMediaQuery'
import { coveredOnCanvas, useNodeAboveSheet } from './nodeAboveSheet'
import { useKeyHint } from '@/hooks/useSingleKeyShortcuts'
import {
  toCytoscapeLayoutOptions,
  mergeLayoutOptions,
  canvasStretch,
  CANVAS_STRETCH_LAYOUTS,
  DEFAULT_CAUSAL_LAYOUT,
  FIT_PADDING,
  isPreviewLayout
} from '@/utils/layoutManagerUtils'
import { isCausalOrderValid, isTemporalInversion } from '@/utils/causalOrder'
import CausalPathHighlighter from './CausalPathHighlighter'
import { computeRipple, computeReach } from '@/components/timeline/timelineLinks'
import CausalChainNavigationControls from './CausalChainNavigationControls'
import CausalSuggestionManager from './CausalSuggestionManager'
import CausalSuggestionOverlay from './CausalSuggestionOverlay'
import { CausalGraphLayoutManager } from './CausalGraphLayoutManager'
import { CausalGraphOverview } from './CausalGraphOverview'
import { CausalGraphPerformanceManager } from './CausalGraphPerformanceManager'
import useCausalPathExploration from '@/hooks/useCausalPathExploration'
import useCausalSuggestions from '@/hooks/useCausalSuggestions'
import { CausalRelationshipModal } from '@/components/modals/CausalRelationshipModal'
import { formatEventDate } from '@/utils/historicalTime'
import { useLiveChangesStore } from '@/stores/liveChangesStore'
import {
  eventNodeLabel,
  eventNodeLabels,
  fitBeside,
  pickFullLabels,
  hoverReadoutPlacement,
  formatActorTarget,
  describeEvent,
  readGraphCanvasTheme,
  nodeLabelSizing,
  pickVisibleLabels,
  RELATIONSHIP_LINE_STYLES,
  type GraphCanvasTheme,
  type LabelBox
} from './causalGraphPresentation'
import { buildCausalGraphStylesheet, GRAPH_STYLESHEET_REPLACED_EVENT } from './causalGraphStylesheet'
import { syncGraphElements, placeNewNodes, eventPositions } from './causalGraphSync'
import { layoutKeyOf, layoutNameOf, savedLayoutOf, withPositions, withSavedLayout } from './causalGraphSavedLayouts'
import { useActiveGraphId } from '@/hooks/useGraphs'
import { useCreateCausalLink } from '@/hooks/useAPI'
import { linkName, useGraphEditHistory } from '@/hooks/useGraphEditHistory'
import { useKeyAccess } from '@/hooks/useKeyAccess'
import { DEMO_MODE, NOT_IN_DEMO } from '@/demo/flag'
import { toInstant } from '@althistory/calendar'

export interface CausalGraphComponentProps {
  className?: string
  /**
   * Sizing for the graph canvas itself. Defaults to filling its parent
   * (`h-full`); a page that is not height-constrained passes a viewport-based
   * height so the canvas neither collapses nor runs off the screen.
   */
  canvasClassName?: string
  /**
   * The canvas's least height (px). 400 by default; an embedding that sizes
   * the canvas itself (the comparison's tab) passes less, or the canvas ran
   * past its box and the fit put the lowest events below the visible edge.
   */
  canvasMinHeight?: number
  focusEventId?: string
  /** The selected link, where it is shown in a sheet over the canvas: kept in view above it. */
  focusLinkId?: string
  maxDepth?: number
  /**
   * The graph's events and links, as the caller read them (the open graph's
   * queries, or a branch's). The canvas holds no copy of its own (#95).
   */
  events: Event[]
  causalRelationships: CausalRelationship[]
  onNodeClick?: (event: Event) => void
  onNodeHover?: (event: Event | null) => void
  onEdgeClick?: (relationship: CausalRelationship) => void
  onEdgeHover?: (relationship: CausalRelationship | null) => void
  onPathSelect?: (path: CausalPath) => void
  /**
   * Told once a link drawn on the canvas is saved. The save itself (the
   * useCreateCausalLink mutation) has the graph's links read again.
   */
  onCausalLinkCreate?: (causeEvent: Event, effectEvent: Event) => void
  onRelationshipEdit?: (relationship: CausalRelationship) => void
  onRelationshipContextMenu?: (relationship: CausalRelationship, position: { x: number; y: number }) => void
  onNodeContextMenu?: (event: Event, position: { x: number; y: number }) => void
  enablePathExploration?: boolean
  showNavigationControls?: boolean
  enableSuggestions?: boolean
  showSuggestionManager?: boolean
  onSuggestionAccept?: (suggestion: CausalSuggestion) => void
  onSuggestionReject?: (suggestion: CausalSuggestion) => void
  showLayoutManager?: boolean
  showOverview?: boolean
  showPerformanceManager?: boolean
  enablePerformanceOptimizations?: boolean
  onLayoutChange?: (layoutName: string) => void
  divergenceEventIds?: string[]
  /**
   * Events and links (by id) that only the branch has, drawn in the
   * divergence amber: the comparison's causal tab is a diff, not a picture
   * of the branch alone.
   */
  branchAddedIds?: string[]
  /**
   * View-only graph (e.g. the Compare dialog): hides Draw Link, Explore
   * Paths and Suggest Links, ignores the D shortcut, and opens no edit
   * affordance (no right-click edit, no relationship form).
   */
  readOnly?: boolean
  /**
   * Whether the canvas reads and keeps its events' positions in the session
   * (the open graph's). A canvas of another graph (the Compare dialog's
   * branch) sets false: it shared the map, and its layouts overwrote the open
   * graph's positions.
   */
  persistPositions?: boolean
  /**
   * The world calendar the graph's dates read in, when it is not the open
   * graph (the Compare dialog shows a branch); left out, the open graph's.
   */
  calendar?: GraphCalendar | null
}

/** Past this many events or links the graph needs its level-of-detail controls. */
export const PERFORMANCE_PANEL_THRESHOLD = 500
/** Events at which the overview map starts to earn its place beside the canvas. */
export const OVERVIEW_THRESHOLD = 40

export interface CausalNodeData {
  id: string
  event: Event
  label: string
  /** The label with more of the event's name, drawn where there is room. */
  labelFull?: string
  /** 0–1: the node's reach relative to the graph's furthest-reaching event. Drawn as size. */
  weight: number
  /** How many events this one sets in motion (the timeline's reach). */
  reach?: number
  isSelected: boolean
  isHighlighted: boolean
  isForeign?: boolean
  isDivergencePoint?: boolean
}

export interface CausalEdgeData {
  id: string
  source: string
  target: string
  relationship: CausalRelationship
  /** The relationship type, which the stylesheet draws as colour and line style. */
  relationshipType: CausalRelationship['relationship_type']
  weight: number
  label: string
  isSelected: boolean
  isHighlighted: boolean
  isCrossGraph?: boolean
  crossGraphLabel?: string
}

export const CausalGraphComponent: React.FC<CausalGraphComponentProps> = ({
  className = '',
  canvasClassName = 'h-full',
  canvasMinHeight = 400,
  focusEventId,
  focusLinkId,
  maxDepth = 3,
  events,
  causalRelationships,
  onNodeClick,
  onNodeHover,
  onEdgeClick,
  onEdgeHover,
  onPathSelect,
  onCausalLinkCreate,
  onRelationshipEdit,
  onRelationshipContextMenu,
  onNodeContextMenu,
  enablePathExploration = true,
  showNavigationControls = true,
  enableSuggestions = true,
  showSuggestionManager = true,
  onSuggestionAccept,
  onSuggestionReject,
  showLayoutManager = true,
  showOverview = true,
  showPerformanceManager = true,
  enablePerformanceOptimizations = true,
  onLayoutChange,
  divergenceEventIds,
  branchAddedIds,
  readOnly = false,
  persistPositions = true,
  calendar
}) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const cyRef = useRef<Core | null>(null)
  const [isInitialized, setIsInitialized] = useState(false)
  const [isCreatingLink, setIsCreatingLink] = useState(false)
  const [linkCreationSource, setLinkCreationSource] = useState<Event | null>(null)

  // Refs to hold current state values for event handlers (fixes closure stale state bug)
  const isCreatingLinkRef = useRef(isCreatingLink)
  const linkCreationSourceRef = useRef(linkCreationSource)
  const readOnlyRef = useRef(readOnly)
  const handleKeyDownRef = useRef<(event: KeyboardEvent) => void>(() => {})
  const handleChainKeyDownRef = useRef<(event: KeyboardEvent) => void>(() => {})
  const persistPositionsRef = useRef(persistPositions)
  persistPositionsRef.current = persistPositions
  // The component's outer element: the chain keys act with the focus in it.
  const rootRef = useRef<HTMLDivElement>(null)

  // Suppresses background-tap cancellation for taps that arrive in the same task
  // as a link-mode transition or a graph rebuild. A tap delivered in that same
  // task cannot be a fresh, deliberate background tap (a real user tap is always
  // dispatched as a new task); it is gesture / re-render fallout, such as the tap
  // that selected a node being reprocessed after the graph is rebuilt. The guard
  // is cleared once the task queue next drains.
  const backgroundTapGuardRef = useRef(false)
  const backgroundTapGuardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [hoveredRelationship, setHoveredRelationship] = useState<CausalRelationship | null>(null)
  const [tooltipPosition, setTooltipPosition] = useState<{ x: number; y: number } | null>(null)
  const [hoveredNode, setHoveredNode] = useState<Event | null>(null)
  const [nodeTooltipPosition, setNodeTooltipPosition] = useState<{ x: number; y: number } | null>(null)

  const toolHintId = useId()
  // The event the Explore Paths / Suggest Links tools act on: the node tapped
  // (or keyboard-selected) last, else the focused event.
  const [toolTargetId, setToolTargetId] = useState<string | null>(null)
  // Which analysis overlay is open. Only one is open at a time.
  const [activeTool, setActiveTool] = useState<'paths' | 'suggestions' | null>(null)
  // A cause/effect pair drawn on the canvas, awaiting the relationship form.
  const [pendingLink, setPendingLink] = useState<{ cause: Event; effect: Event } | null>(null)
  // The resolved theme the canvas is drawn with (the legend draws its swatches from it)
  const [graphTheme, setGraphTheme] = useState<GraphCanvasTheme>(() => readGraphCanvasTheme())
  
  const selectedEvents = useGlobalStore(state => state.selectedEvents)
  // Read when the elements are built: the selection is applied to the drawn
  // graph by its own effect, so selecting does not rebuild the elements.
  const selectedEventsRef = useRef(selectedEvents)
  selectedEventsRef.current = selectedEvents
  const setSelectedEvents = useGlobalStore(state => state.setSelectedEvents)
  const updateSessionData = useGlobalStore(state => state.updateSessionData)

  // The open graph's arrangement is kept under its own key: another graph's
  // layout no longer touches it.
  const activeGraphId = useActiveGraphId()
  const layoutKey = layoutKeyOf(activeGraphId)
  const layoutKeyRef = useRef(layoutKey)
  layoutKeyRef.current = layoutKey

  // The saved positions and arrangement of the open graph, read when needed
  // (not subscribed: a save would redraw the graph); none for a canvas that
  // keeps no positions.
  const readSavedGraph = useCallback((): SavedArrangement => {
    const session = useGlobalStore.getState().sessionData.viewportState.causalGraph
    const key = layoutKeyRef.current
    // A canvas keeping nothing (the Compare dialog's branch) is drawn with the
    // open graph's layout, the one its panel shows, but none of its positions.
    if (!persistPositionsRef.current) return { layout: layoutNameOf(session, key), nodePositions: {}, userArranged: false }
    const record = savedLayoutOf(session, key)
    return { layout: layoutNameOf(session, key), nodePositions: record.positions, userArranged: record.userArranged }
  }, [])
  // Merge these events' positions into the graph's saved ones (an event
  // filtered off the canvas keeps its own), and with `userArranged` say
  // whether they were placed by hand. Called with nothing, marks the graph's
  // record used (the least recently used are let go).
  const savePositions = useCallback((positions: Record<string, { x: number; y: number }>, userArranged?: boolean) => {
    if (!persistPositionsRef.current) return
    const sessionData = useGlobalStore.getState().sessionData
    updateSessionData({
      viewportState: {
        ...sessionData.viewportState,
        causalGraph: withSavedLayout(sessionData.viewportState.causalGraph, layoutKeyRef.current,
          record => withPositions(record, positions, userArranged))
      }
    })
  }, [updateSessionData])
  // Record the layout a graph is drawn with, if none is recorded for it yet.
  const recordLayoutName = useCallback((layout: string) => {
    if (!persistPositionsRef.current) return
    const sessionData = useGlobalStore.getState().sessionData
    if (savedLayoutOf(sessionData.viewportState.causalGraph, layoutKeyRef.current).layout) return
    updateSessionData({
      viewportState: {
        ...sessionData.viewportState,
        causalGraph: withSavedLayout(sessionData.viewportState.causalGraph, layoutKeyRef.current,
          record => ({ ...record, layout }))
      }
    })
  }, [updateSessionData])
  const addError = useGlobalStore(state => state.addError)
  const { mutateAsync: createLink } = useCreateCausalLink()
  const { recorded } = useGraphEditHistory()
  const linking = useKeyAccess('write:relationships')

  // Path exploration hook
  const {
    availablePaths,
    currentHighlight,
    navigationState,
    isLoading: pathExplorationLoading,
    error: pathExplorationError,
    startExploration,
    stopExploration,
    navigateToPath,
    navigateToStep,
    nextStep,
    previousStep,
    nextPath,
    previousPath,
    toggleAutoAdvance,
    setAutoAdvanceInterval,
    explorationOptions,
    updateExplorationOptions
  } = useCausalPathExploration({ maxDepth })
  // How far Explore Paths follows a chain: `maxDepth` to start with, then the
  // reader's choice (Req 10.2).
  const chainDepth = explorationOptions.maxDepth
  const chainDepthId = useId()

  // Causal suggestions: the one owner of loading, accepting, rejecting and
  // feedback. It reads the graph this canvas draws, not the global store.
  const suggestionGraph = useMemo(() => ({ events, causalRelationships }), [events, causalRelationships])
  const {
    suggestions,
    isLoading: suggestionsLoading,
    error: suggestionsError,
    loadSuggestions,
    acceptSuggestion,
    rejectSuggestion,
    undoRejection,
    recentlyRejected,
    hideSuggestion,
    showAllSuggestions,
    addFeedback
  } = useCausalSuggestions(suggestionGraph, {
    maxSuggestions: 5,
    minConfidence: 0.3
  })
  // The suggested edges drawn on the canvas: the visible ones, while Suggest Links is open.
  const drawnSuggestions = useMemo(
    () => (activeTool === 'suggestions' ? suggestions.filter(s => s.isVisible) : NO_SUGGESTIONS),
    [activeTool, suggestions]
  )
  // The suggested edge under the pointer, for its reasoning (Req 12.2).
  const [hoveredSuggestion, setHoveredSuggestion] = useState<{ suggestion: CausalSuggestion; position: { x: number; y: number } } | null>(null)
  const handleSuggestionHover = useCallback((suggestion: CausalSuggestion | null, position?: { x: number; y: number }) => {
    setHoveredSuggestion(suggestion && position ? { suggestion, position } : null)
  }, [])
  // Gone with its edge: the tool closed, or the suggestion was accepted,
  // rejected or hidden (the overlay clears it on a pan, a zoom or a removed edge).
  useEffect(() => {
    if (activeTool !== 'suggestions') {
      setHoveredSuggestion(null)
      return
    }
    setHoveredSuggestion(current =>
      current && !drawnSuggestions.some(s => s.id === current.suggestion.id) ? null : current
    )
  }, [activeTool, drawnSuggestions])
  const handleSuggestionAccept = useCallback(async (suggestion: CausalSuggestion) => {
    const link = await acceptSuggestion(suggestion)
    if (link) onSuggestionAccept?.(suggestion)
  }, [acceptSuggestion, onSuggestionAccept])
  const handleSuggestionReject = useCallback((suggestion: CausalSuggestion) => {
    rejectSuggestion(suggestion)
    onSuggestionReject?.(suggestion)
  }, [rejectSuggestion, onSuggestionReject])

  // The live change feed's highlight comes and goes while the graph is drawn:
  // ring what just arrived and un-ring what has rested, without redrawing it.
  useEffect(() => {
    return useLiveChangesStore.subscribe((state, previous) => {
      const cy = cyRef.current
      if (!cy || state.fresh === previous.fresh) return
      cy.nodes().forEach((node) => {
        node.toggleClass('live-new', state.fresh.event[node.id()] !== undefined)
      })
      cy.edges().forEach((edge) => {
        edge.toggleClass('live-new', state.fresh.relationship[edge.id()] !== undefined)
      })
    })
  }, [])

  // Keep refs in sync with state (fixes closure stale state bug)
  useEffect(() => {
    isCreatingLinkRef.current = isCreatingLink
  }, [isCreatingLink])

  useEffect(() => {
    linkCreationSourceRef.current = linkCreationSource
  }, [linkCreationSource])

  useEffect(() => {
    readOnlyRef.current = readOnly
  }, [readOnly])

  // Arm the same-task background-tap guard. Anything delivered before the task
  // queue drains belongs to the programmatic transition / re-render that is
  // happening now, not to a new user gesture, so it must not cancel link creation.
  const armBackgroundTapGuard = useCallback(() => {
    backgroundTapGuardRef.current = true
    if (backgroundTapGuardTimerRef.current !== null) return
    backgroundTapGuardTimerRef.current = setTimeout(() => {
      backgroundTapGuardTimerRef.current = null
      backgroundTapGuardRef.current = false
    }, 0)
  }, [])

  // Clear any pending guard timer on unmount.
  useEffect(() => {
    return () => {
      if (backgroundTapGuardTimerRef.current !== null) {
        clearTimeout(backgroundTapGuardTimerRef.current)
        backgroundTapGuardTimerRef.current = null
      }
    }
  }, [])

  // Initialize Cytoscape instance
  // Validate temporal ordering for causal relationships
  const validateTemporalOrdering = useCallback((causeEvent: Event, effectEvent: Event): boolean => {
    const causeTime = toInstant(causeEvent.timestamp)
    const effectTime = toInstant(effectEvent.timestamp)
    return isCausalOrderValid(causeTime, effectTime)
  }, [])

  // Whether cause -> effect may be linked: the cause must not follow the
  // effect, and the pair must not already be linked. Reports why not.
  const linkProblem = useCallback((causeEvent: Event, effectEvent: Event): string | null => {
    if (!validateTemporalOrdering(causeEvent, effectEvent)) {
      return 'Cause event must occur before or at the same time as effect event'
    }
    const existingRelationship = causalRelationships.find(rel =>
      rel.cause_event_id === causeEvent.id && rel.effect_event_id === effectEvent.id
    )
    if (existingRelationship) {
      return 'Causal relationship already exists between these events'
    }
    return null
  }, [validateTemporalOrdering, causalRelationships])

  const checkLinkCandidate = useCallback((causeEvent: Event, effectEvent: Event): boolean => {
    const problem = linkProblem(causeEvent, effectEvent)
    if (problem) addError({ message: problem, type: 'validation' })
    return problem === null
  }, [linkProblem, addError])

  // The Cytoscape handlers are bound once, on mount; they reach the current
  // validation (and its current relationship list) through this ref.
  const checkLinkCandidateRef = useRef(checkLinkCandidate)
  useEffect(() => {
    checkLinkCandidateRef.current = checkLinkCandidate
  }, [checkLinkCandidate])

  // Create causal relationship with validation. A failure is thrown, not
  // swallowed: the relationship form closes only once its onCreate resolves,
  // so a failed save keeps it open with the evidence the user typed (the
  // form reports the failure). Swallowed here, the form closed and lost it.
  const createCausalRelationship = useCallback(async (
    causeEvent: Event,
    effectEvent: Event,
    relationshipData: CausalRelationshipData
  ) => {
    // Checked again on submit: the pair may have been linked meanwhile. The
    // form already says why and disables its button (cannotCreateReason);
    // this is the race past that, and the form says it.
    const problem = linkProblem(causeEvent, effectEvent)
    if (problem) throw new Error(problem)

    // Saved through the app's mutation, which has the graph's links read
    // again: the new one is drawn without the caller doing anything.
    const link = await createLink({ causeId: causeEvent.id, effectId: effectEvent.id, relationship: relationshipData, ...(activeGraphId ? { graphId: activeGraphId } : {}) })
    recorded.linkCreated(link, linkName(causeEvent.description, effectEvent.description))

    // Closed before the link is read back: the form must not flash "already
    // exists" for the link it has just made.
    setPendingLink(null)

    onCausalLinkCreate?.(causeEvent, effectEvent)
  }, [linkProblem, createLink, recorded, onCausalLinkCreate, activeGraphId])

  const initializeCytoscape = useCallback(() => {
    if (!containerRef.current || cyRef.current) return

    // Read session data from store (not from closure) to get current layout preference
    const savedLayout = readSavedGraph().layout || DEFAULT_CAUSAL_LAYOUT

    // Set initialized to true immediately for testing
    setIsInitialized(true)

    // Cytoscape draws on a canvas and cannot read CSS variables: resolve the
    // theme tokens now (and again whenever the theme changes, below).
    const theme = readGraphCanvasTheme()

    const cy = cytoscape({
      container: containerRef.current,

      style: buildCausalGraphStylesheet(theme),

      // The same tuned options the layout panel uses (layoutManagerUtils)
      layout: toCytoscapeLayoutOptions(mergeLayoutOptions(savedLayout, { animationDuration: 500 })),
      
      // Interaction options
      minZoom: 0.1,
      maxZoom: 3,
      motionBlur: true,
      selectionType: 'single',
      boxSelectionEnabled: false
    })

    // Event handlers - use refs to access current state (fixes closure stale state bug)
    cy.on('tap', 'node', (event: EventObject) => {
      const node = event.target as NodeSingular
      const nodeData = node.data() as CausalNodeData

      // Read from refs to get current state values
      const currentIsCreatingLink = isCreatingLinkRef.current
      const currentLinkCreationSource = linkCreationSourceRef.current

      if (currentIsCreatingLink) {
        if (currentLinkCreationSource) {
          // Check if target is a valid effect (must not occur before the cause).
          // Invalid targets are greyed out, so a click on one is ignored.
          if (node.hasClass('invalid-target')) {
            return
          }

          // Picking the effect does not save anything: it opens the
          // relationship form, prefilled with the cause and effect, so the
          // weight, type and evidence are the user's choice rather than
          // hardcoded defaults.
          if (
            currentLinkCreationSource.id !== nodeData.event.id &&
            checkLinkCandidateRef.current(currentLinkCreationSource, nodeData.event)
          ) {
            setPendingLink({ cause: currentLinkCreationSource, effect: nodeData.event })
          }

          // Reset link creation state
          setIsCreatingLink(false)
          setLinkCreationSource(null)
        } else {
          // Selecting the source re-renders the graph; guard against a tap the
          // re-render emits in this same task cancelling the interaction.
          armBackgroundTapGuard()
          setLinkCreationSource(nodeData.event)
        }
      } else {
        // A tap selects and inspects the node. Path exploration and link
        // suggestions are opt-in tools (the Explore Paths / Suggest Links
        // buttons), which act on the node tapped last.
        setToolTargetId(nodeData.event.id)
        onNodeClick?.(nodeData.event)
      }
    })

    // The edge handlers act on causal links only. Suggest Links draws its
    // suggestions as edges too (CausalSuggestionOverlay), which carry no
    // relationship: right-click → Delete on one threw while rendering.
    cy.on('tap', 'edge', (event: EventObject) => {
      const relationship = relationshipOf(event.target as EdgeSingular)
      if (relationship) onEdgeClick?.(relationship)
    })

    cy.on('mouseover', 'node', (event: EventObject) => {
      const node = event.target as NodeSingular
      const nodeData = node.data() as CausalNodeData
      const renderedPosition = node.renderedPosition()
      node.addClass('highlighted')
      setHoveredNode(nodeData.event)
      setNodeTooltipPosition({ x: renderedPosition.x, y: renderedPosition.y })
      onNodeHover?.(nodeData.event)
    })

    cy.on('mouseout', 'node', (event: EventObject) => {
      const node = event.target as NodeSingular
      node.removeClass('highlighted')
      setHoveredNode(null)
      setNodeTooltipPosition(null)
      onNodeHover?.(null)
    })

    cy.on('mouseover', 'edge', (event: EventObject) => {
      const edge = event.target as EdgeSingular
      const relationship = relationshipOf(edge)
      if (!relationship) return
      const renderedPosition = edge.renderedMidpoint()

      edge.addClass('highlighted show-label')
      setHoveredRelationship(relationship)
      setTooltipPosition({ x: renderedPosition.x, y: renderedPosition.y })
      onEdgeHover?.(relationship)
    })

    cy.on('mouseout', 'edge', (event: EventObject) => {
      const edge = event.target as EdgeSingular
      if (!relationshipOf(edge)) return
      edge.removeClass('highlighted show-label')
      setHoveredRelationship(null)
      setTooltipPosition(null)
      onEdgeHover?.(null)
    })

    // Handle right-click for context menu on edges
    cy.on('cxttap', 'edge', (event: EventObject) => {
      const relationship = relationshipOf(event.target as EdgeSingular)
      if (!relationship) return
      if (onRelationshipContextMenu) {
        // Use original DOM event coordinates for accurate positioning
        const originalEvent = event.originalEvent as MouseEvent
        const x = originalEvent.clientX
        const y = originalEvent.clientY
        onRelationshipContextMenu(relationship, { x, y })
      } else if (!readOnlyRef.current) {
        onRelationshipEdit?.(relationship)
      }
    })

    // Handle right-click for context menu on nodes
    cy.on('cxttap', 'node', (event: EventObject) => {
      const node = event.target as NodeSingular
      const nodeData = node.data() as CausalNodeData
      if (onNodeContextMenu) {
        // Use original DOM event coordinates for accurate positioning
        const originalEvent = event.originalEvent as MouseEvent
        const x = originalEvent.clientX
        const y = originalEvent.clientY
        onNodeContextMenu(nodeData.event, { x, y })
      }
    })

    // A deliberate background tap cancels link creation. Taps that arrive in the
    // same task as a link-mode transition or a graph rebuild are gesture / re-render
    // fallout rather than a new user gesture, so they are ignored. Escape and the
    // Cancel Link button remain the other cancellation paths.
    cy.on('tap', (event: EventObject) => {
      if (event.target !== cy || !isCreatingLinkRef.current) return
      if (backgroundTapGuardRef.current) return
      setIsCreatingLink(false)
      setLinkCreationSource(null)
    })

    // Keep node labels readable at the zoom the graph is actually viewed at
    // (see nodeLabelSizing). Coalesced to one restyle per frame.
    let labelPending = false
    const scheduleLabelSizing = () => {
      if (labelPending) return
      labelPending = true
      const run = () => {
        labelPending = false
        if (cy.destroyed?.()) return
        const zoom = cy.zoom()
        const sizing = nodeLabelSizing(zoom)
        cy.batch(() => {
          cy.nodes().style(sizing)
          cy.nodes().forEach(node => { node.removeClass?.('label-full') })
        })
        // Then hide labels that would overprint a more important one (see
        // pickVisibleLabels). Boxes are read after the sizing above applies.
        const boxes: LabelBox[] = []
        const bodies: Array<{ id: string; box: LabelBox['box'] }> = []
        const measured: NodeSingular[] = []
        cy.nodes().forEach(node => {
          if (typeof node.boundingBox !== 'function') return
          measured.push(node)
          const bb = node.boundingBox({ includeNodes: false, includeEdges: false, includeLabels: true })
          const body = node.boundingBox({ includeNodes: true, includeEdges: false, includeLabels: false })
          boxes.push({
            id: node.id(),
            // Selected first, then the traced ripple, then the further-reaching
            // events keep their names.
            priority:
              (node.selected() ? 10_000 : 0) +
              (node.hasClass?.('ripple') ? 5_000 : 0) +
              (node.hasClass?.('ripple-faded') ? -5_000 : 0) +
              (Number(node.data('reach')) || 0) * 10 +
              node.degree(false),
            box: { x1: bb.x1, y1: bb.y1, x2: bb.x2, y2: bb.y2 }
          })
          if (body && Number.isFinite(body.x1)) bodies.push({ id: node.id(), box: { x1: body.x1, y1: body.y1, x2: body.x2, y2: body.y2 } })
        })
        const gap = 3 / (zoom > 0 ? zoom : 1)
        const visible = pickVisibleLabels(boxes, gap, bodies)
        // The rest of a name goes on further lines, as wide as the ones it has.
        const fontPx = Number.parseFloat(sizing['font-size'])
        const lineChars = Number.parseFloat(sizing['text-max-width']) / (fontPx * 0.56)
        const lines = (text: unknown) => String(text ?? '').split('\n').reduce((n, line) => n + Math.ceil(line.length / (lineChars * 0.85)), 0)
        const full = pickFullLabels(
          boxes.flatMap(box => {
            if (!visible.has(box.id)) return []
            const data = cy.getElementById(box.id).data() as CausalNodeData
            const more = data.labelFull !== undefined && data.labelFull !== data.label
            return [{ ...box, extraHeight: more ? Math.max(1, lines(data.labelFull) - lines(data.label)) * fontPx * 1.2 : 0 }]
          }),
          gap,
          bodies
        )
        cy.batch(() => {
          measured.forEach(node => {
            if (visible.has(node.id())) node.removeClass('label-culled')
            else node.addClass('label-culled')
            if (full.has(node.id())) node.addClass('label-full')
          })
        })
      }
      if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(run)
      } else {
        run()
      }
    }
    // 'ripple': applyRipple changed which events are traced, and so whose label goes first
    cy.on('zoom ripple', scheduleLabelSizing)
    cy.on('add', 'node', scheduleLabelSizing)
    // Moving a node or changing the selection changes which labels collide
    cy.on('dragfree select unselect', 'node', scheduleLabelSizing)
    // A node the user moved is kept where they put it, and the graph counts
    // as arranged by hand: events added later are placed among it, not laid
    // out afresh over it.
    // Saved together once the drag is done: a drag of several selected nodes
    // ends with one dragfree for each, and so had as many saves.
    let dragged: Record<string, { x: number; y: number }> | null = null
    cy.on('dragfree', 'node', (event: EventObject) => {
      autoLaidOutRef.current = false
      // A placeholder moved is no arrangement of the graph's events
      const moved = eventPositions(event.target)
      if (Object.keys(moved).length === 0) return
      if (dragged === null) {
        dragged = {}
        queueMicrotask(() => {
          const positions = dragged ?? {}
          dragged = null
          savePositions(positions, true)
        })
      }
      Object.assign(dragged, moved)
    })
    // While a layout moves the graph (half a second or so), its nodes cannot
    // be taken hold of: a node dragged then was moved again by the layout,
    // and the layout's end saved over it. (Stopping the layout on a grab did
    // not work: a force layout settles once more after it is stopped, and a
    // mere click froze the others half-way.) Kept per layout, so one ending
    // while another still runs does not make the nodes grabbable early.
    const runningLayouts = new Set<unknown>()
    let grabbableBefore = false
    cy.on('layoutstart', (event?: EventObject) => {
      if (isPreviewLayout(event?.layout)) return
      if (runningLayouts.size === 0) {
        grabbableBefore = !cy.autoungrabify()
        cy.autoungrabify(true)
      }
      runningLayouts.add(event?.layout ?? null)
    })
    const layoutEnded = (layout: unknown) => {
      if (!runningLayouts.delete(layout ?? null)) return
      if (runningLayouts.size === 0 && grabbableBefore) cy.autoungrabify(false)
    }
    // The view the user moves (dragging the canvas, pinching, the wheel) is
    // theirs, and is not laid out again under them. The minimap and the
    // focusing of an event navigate too, and say so where they animate the
    // view; a fit after a layout does not.
    cy.on('dragpan pinchzoom scrollzoom', () => {
      autoLaidOutRef.current = false
    })
    scheduleLabelSizing()

    // Save layout positions when they change, then frame the result. An
    // animated layout can end with nodes outside the viewport it fitted at
    // its start (the container may have been resized meanwhile), so the graph
    // is refitted once it has settled.
    cy.on('layoutstop', (event?: EventObject) => {
      // A layout run only to preview a choice (hovering it in the layout
      // panel) is undone when the pointer leaves: its positions are neither
      // saved nor framed. Saved, they outlived the preview.
      if (isPreviewLayout(event?.layout)) {
        scheduleLabelSizing()
        return
      }
      // Another layout still moves the events (one run over the empty canvas
      // ends while the first real one runs): where they are now is neither
      // their place nor what to frame. That layout's own end does both.
      layoutEnded(event?.layout)
      if (runningLayouts.size > 0) return
      // A force layout settles into a round cloud; spread it to the canvas's
      // aspect first, so the fit below fills the canvas rather than its middle.
      const layoutName = (event?.layout as { options?: { name?: string } } | undefined)?.options?.name
        ?? readSavedGraph().layout
        ?? 'cose'
      if (CANVAS_STRETCH_LAYOUTS.includes(layoutName)) stretchToCanvas(cy)
      scheduleLabelSizing()
      // The events' positions, merged into the saved ones (an event filtered
      // off the canvas keeps its own). A full layout is no hand arrangement.
      savePositions(eventPositions(cy.nodes()), false)
      if (cy.nodes().length === 0) return
      // A pan to the selected event may still be running, begun when the event
      // stood where the layout had not yet moved it: it would undo the fit.
      cy.stop?.(true)
      // Over the selected event's sheet, on a phone: half of it would be behind.
      const over = coveredOnCanvas(containerRef.current)
      if (over.bottom > 0 && cy.height() - over.bottom - (over.top ?? 0) >= MIN_FIT_ROOM_PX) {
        cy.viewport(fitBeside(cy.nodes().boundingBox(), { width: cy.width(), height: cy.height() }, over, FIT_PADDING))
        return
      }
      cy.fit(undefined, FIT_PADDING)
    })

    cyRef.current = cy
  }, [
    onNodeClick, onNodeHover, onEdgeClick, onEdgeHover, savePositions,
    onNodeContextMenu, onRelationshipContextMenu, onRelationshipEdit, armBackgroundTapGuard, readSavedGraph
  ])


  // Transform data for Cytoscape
  // NOTE: linkCreationSource is intentionally NOT a dependency here to prevent
  // graph rebuilds when selecting link source (which causes spurious background taps)
  const transformDataForCytoscape = useCallback(() => {
    const eventMap = new Map(events.map(event => [event.id, event]))
    // Size by reach, as the timeline does, so the same events stand out in
    // both lenses before anything is selected.
    const reach = computeReach(
      causalRelationships.map(r => ({
        id: r.id,
        causeId: r.cause_event_id,
        effectId: r.effect_event_id,
        type: r.relationship_type,
        weight: r.weight,
      }))
    )
    const maxReach = Math.max(0, ...reach.values())
    const labels = eventNodeLabels(events, calendar)
    const nodes: CausalNodeData[] = events.map(event => ({
      id: event.id,
      event,
      label: labels.get(event.id)?.label ?? '',
      labelFull: labels.get(event.id)?.full ?? '',
      reach: reach.get(event.id) ?? 0,
      weight: maxReach > 0 ? Math.pow((reach.get(event.id) ?? 0) / maxReach, 0.75) : 0.5,
      isSelected: selectedEventsRef.current.includes(event.id),
      isHighlighted: false, // Highlighting handled separately via useEffect
      // Said, not left out: an update merges into a node's data, so a
      // placeholder whose event has arrived must be told it is one no more.
      isForeign: false,
      isDivergencePoint: Boolean(divergenceEventIds && divergenceEventIds.includes(event.id))
    }))

    // Synthesize placeholder nodes for foreign / missing event references
    causalRelationships.forEach(relationship => {
      const isCrossCause = Boolean(relationship.isCrossGraph || relationship.causeGraphId)
      const isCrossEffect = Boolean(relationship.isCrossGraph || relationship.effectGraphId)
      if (!eventMap.has(relationship.cause_event_id)) {
        const placeholderEvent: Event = {
          id: relationship.cause_event_id,
          actor: relationship.causeGraphId
            ? `[Graph: ${relationship.causeGraphId.slice(0, 8)}]`
            : (isCrossCause ? '[Foreign]' : '[Broken Reference]'),
          target: 'Event',
          description: isCrossCause
            ? 'Cross-graph referenced cause event'
            : 'Broken local reference (missing cause event)',
          timestamp: new Date().toISOString(),
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }
        eventMap.set(relationship.cause_event_id, placeholderEvent)
        nodes.push({
          id: relationship.cause_event_id,
          event: placeholderEvent,
          label: relationship.causeGraphId
            ? `⇥ ${relationship.causeGraphId.slice(0, 8)}: ${relationship.cause_event_id.slice(0, 6)}`
            : (isCrossCause
              ? `⇥ Foreign: ${relationship.cause_event_id.slice(0, 6)}`
              : `⚠ Missing: ${relationship.cause_event_id.slice(0, 6)}`),
          weight: 0.5,
          isSelected: selectedEventsRef.current.includes(relationship.cause_event_id),
          isHighlighted: false,
          isForeign: true
        })
      }
      if (!eventMap.has(relationship.effect_event_id)) {
        const placeholderEvent: Event = {
          id: relationship.effect_event_id,
          actor: relationship.effectGraphId
            ? `[Graph: ${relationship.effectGraphId.slice(0, 8)}]`
            : (isCrossEffect ? '[Foreign]' : '[Broken Reference]'),
          target: 'Event',
          description: isCrossEffect
            ? 'Cross-graph referenced effect event'
            : 'Broken local reference (missing effect event)',
          timestamp: new Date().toISOString(),
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }
        eventMap.set(relationship.effect_event_id, placeholderEvent)
        nodes.push({
          id: relationship.effect_event_id,
          event: placeholderEvent,
          label: relationship.effectGraphId
            ? `⇤ ${relationship.effectGraphId.slice(0, 8)}: ${relationship.effect_event_id.slice(0, 6)}`
            : (isCrossEffect
              ? `⇤ Foreign: ${relationship.effect_event_id.slice(0, 6)}`
              : `⚠ Missing: ${relationship.effect_event_id.slice(0, 6)}`),
          weight: 0.5,
          isSelected: selectedEventsRef.current.includes(relationship.effect_event_id),
          isHighlighted: false,
          isForeign: true
        })
      }
    })

    const edges: CausalEdgeData[] = causalRelationships.map(relationship => {
      const isCross = Boolean(relationship.isCrossGraph || relationship.causeGraphId || relationship.effectGraphId)
      const foreignGraph = relationship.effectGraphId || relationship.causeGraphId
      const crossGraphLabel = isCross && foreignGraph
        ? `⚡ [${foreignGraph.slice(0, 8)}]`
        : (isCross ? '⚡ Cross-Graph' : undefined)

      return {
        id: relationship.id,
        source: relationship.cause_event_id,
        target: relationship.effect_event_id,
        relationship,
        relationshipType: relationship.relationship_type,
        weight: relationship.weight,
        label: `weight ${relationship.weight.toFixed(2)} · confidence ${relationship.confidence.toFixed(2)}`,
        isSelected: false,
        isHighlighted: false,
        isCrossGraph: isCross,
        crossGraphLabel
      }
    })

    return { nodes, edges }
  }, [events, causalRelationships, divergenceEventIds, calendar]) // not the selection, nor linkCreationSource: neither redraws the graph

  // Place nodes that have no position yet beside what they are linked to
  // (see placeNewNodes), and keep the positions for the next visit.
  const placeUnpositionedNodes = useCallback((ids: readonly string[], edgeDefinitions: readonly { data: CausalEdgeData }[]) => {
    const cy = cyRef.current
    if (!cy || ids.length === 0) return
    const pending = new Set(ids)
    const placed = new Map<string, { x: number; y: number }>()
    cy.nodes().forEach(node => {
      if (!pending.has(node.id())) placed.set(node.id(), { ...node.position() })
    })
    const neighbours = new Map<string, string[]>()
    for (const { data } of edgeDefinitions) {
      neighbours.set(data.source, [...(neighbours.get(data.source) ?? []), data.target])
      neighbours.set(data.target, [...(neighbours.get(data.target) ?? []), data.source])
    }
    const positions = placeNewNodes(ids, neighbours, placed)
    cy.batch(() => {
      positions.forEach((position, id) => {
        cy.getElementById(id).position(position)
      })
    })
    // The events' positions are kept; a placeholder's is not (it may be an
    // event of a graph being loaded, which is laid out once it arrives).
    savePositions(Object.fromEntries([...positions].filter(([id]) => !cy.getElementById(id).data('isForeign'))))
  }, [savePositions])

  // Whether the elements have been drawn once. The first draw lays the graph
  // out (or restores its saved positions) and frames it; every later update
  // changes only what changed, and leaves the view where the user put it.
  const hasDrawnRef = useRef(false)
  // Whether the canvas's own automatic layout placed the graph and the user
  // has not moved anything (nor the view) since. A data set being replaced arrives in more
  // than one update (events and links are fetched apart): while this holds,
  // the layout is run again as the placeholders of the old set go.
  const autoLaidOutRef = useRef(false)
  // The user moved the view (from the minimap, say): not laid out again under them.
  const markUserNavigated = useCallback(() => {
    autoLaidOutRef.current = false
  }, [])

  // Update graph data
  const updateGraphData = useCallback(() => {
    const cy = cyRef.current
    if (!cy || !isInitialized) return

    // Rebuilding the graph can emit a background tap in this task; suppress it so
    // it is not mistaken for a deliberate background tap.
    armBackgroundTapGuard()

    const { nodes, edges } = transformDataForCytoscape()

    // Read session data directly from store to avoid dependency cycle
    // (layoutstop updates sessionData -> updateGraphData recreates -> effect runs -> loop)
    const causalGraphState = readSavedGraph()
    const savedPosition = (id: string) => causalGraphState.nodePositions[id]
    // Whether the user has placed events by hand since the last full layout:
    // then nothing is laid out over their arrangement but a new graph.
    const userArranged = causalGraphState.userArranged === true

    // What another writer just added (the live change feed), to ring as it is drawn.
    const liveFresh = useLiveChangesStore.getState().fresh

    const cyNodes = nodes.map(node => {
      const classes: string[] = []
      if (node.isForeign) classes.push('foreign-node')
      if (node.isDivergencePoint || (divergenceEventIds && divergenceEventIds.includes(node.id))) {
        classes.push('divergence-point')
      }
      if (branchAddedIds?.includes(node.id)) classes.push('branch-added')
      if (liveFresh.event[node.id] !== undefined) classes.push('live-new')
      return {
        data: node,
        classes: classes.length > 0 ? classes.join(' ') : undefined,
        position: savedPosition(node.id) || undefined
      }
    })

    const cyEdges = edges.map(edge => {
      const classes = [
        edge.isCrossGraph ? 'cross-graph' : '',
        branchAddedIds?.includes(edge.id) ? 'branch-added' : '',
        liveFresh.relationship[edge.id] !== undefined ? 'live-new' : '',
      ]
        .filter(Boolean)
        .join(' ')
      return { data: edge, classes: classes || undefined }
    })

    const runLayout = () => {
      autoLaidOutRef.current = true
      // The graph keeps the layout it was first laid out with, rather than
      // follow the session's default as another graph's choice changes it.
      recordLayoutName(causalGraphState.layout || DEFAULT_CAUSAL_LAYOUT)
      cy.layout(toCytoscapeLayoutOptions(
        mergeLayoutOptions(causalGraphState.layout || DEFAULT_CAUSAL_LAYOUT, { animationDuration: 500 })
      )).run()
    }

    // The graph's events, not the placeholders for missing or foreign ones.
    const eventIds = nodes.filter(node => !node.isForeign).map(node => node.id)

    if (!hasDrawnRef.current && nodes.length === 0) {
      // Nothing to draw yet (a filter that shows nothing, say): no layout of
      // nothing, whose end would mark the graph as no longer arranged by
      // hand. The first draw is the first with something in it.
      cy.elements().remove()
      cy.add([...cyNodes, ...cyEdges])
      return
    }
    if (!hasDrawnRef.current) {
      hasDrawnRef.current = true
      // This graph was used now (the least recently used are let go)
      savePositions({})
      cy.elements().remove()
      cy.add([...cyNodes, ...cyEdges])

      // Laid out when nothing has a saved position, or -- with nothing placed
      // by hand to lose -- when most events have none (a filter shown on the
      // first visit, since cleared). An arrangement the user made is kept,
      // and the events added since are placed among it.
      const unsaved = nodes.filter(node => !savedPosition(node.id)).map(node => node.id)
      const unsavedEvents = eventIds.filter(id => !savedPosition(id))
      if (unsaved.length === nodes.length || (!userArranged && unsavedEvents.length * 2 > eventIds.length)) {
        runLayout()
      } else {
        // Restore the saved positions, place the events added since, and frame it.
        placeUnpositionedNodes(unsaved, cyEdges)
        cy.fit(undefined, FIT_PADDING)
      }

      cy.nodes().forEach(node => {
        const nodeData = node.data() as CausalNodeData
        if (nodeData.isSelected) {
          node.select()
        }
      })
      return
    }

    // A later update: no element is redrawn and the view is not refitted.
    const wasEvent = new Set<string>()
    const wasPlaceholder = new Set<string>()
    cy.nodes().forEach(node => {
      (node.data('isForeign') ? wasPlaceholder : wasEvent).add(node.id())
    })
    const { addedNodeIds, removed } = syncGraphElements(cy, cyNodes, cyEdges)
    const added = new Set(addedNodeIds)
    const isEvent = (id: string) => cy.getElementById(id).length > 0 && !cy.getElementById(id).data('isForeign')
    // A placeholder whose event has arrived (its links came first) is an
    // event new to the canvas, as one just added is.
    const arrived = [...wasPlaceholder].filter(isEvent)
    const freshEvents = eventIds.filter(id => !wasEvent.has(id) && !savedPosition(id))
    // The data set was replaced -- another graph's, should this component
    // outlive a switch: none of the events drawn before is an event still
    // (each removed, or now a placeholder for an old link's end), and there
    // are events new to the canvas with nowhere saved to go.
    const replaced = freshEvents.length > 0 && ![...wasEvent].some(isEvent)
    // The other half of a replacement arriving after an automatic layout
    // (its links after its events): the old placeholders going.
    const placeholdersGone = arrived.length > 0 || [...wasPlaceholder].some(id => cy.getElementById(id).length === 0)
    // More than a few new events, and nothing placed by hand to lose.
    const manyNew = !userArranged && freshEvents.length > FEW_NEW_EVENTS
    if (replaced || (autoLaidOutRef.current && placeholdersGone) || manyNew) {
      runLayout()
      return
    }
    // Something changed and the layout was not run again: what is drawn is no
    // longer the one automatic arrangement.
    if (added.size > 0 || removed > 0) autoLaidOutRef.current = false
    // An arrived event with a saved position goes back to it (it stood where
    // its placeholder was put); one without is placed as a new one is.
    cy.batch(() => {
      for (const id of arrived) {
        const saved = savedPosition(id)
        if (saved) cy.getElementById(id).position({ ...saved })
      }
    })
    // Placed, the view is left where the user has it, even if they land out
    // of it: only the first draw frames the graph.
    const unplaced = [...addedNodeIds, ...arrived].filter(id => !savedPosition(id))
    const nodeRemoved = [...wasEvent, ...wasPlaceholder].some(id => cy.getElementById(id).length === 0)
    if (unplaced.length > 0) {
      placeUnpositionedNodes(unplaced, cyEdges)
    } else if (nodeRemoved && cy.nodes().length > 0 && !anyNodeInView(cy)) {
      // A filter (or a refetch) took away everything that was in view: frame
      // what is left rather than show an empty canvas.
      cy.fit(undefined, FIT_PADDING)
    }
  }, [isInitialized, transformDataForCytoscape, armBackgroundTapGuard, divergenceEventIds, branchAddedIds, placeUnpositionedNodes, readSavedGraph, savePositions, recordLayoutName]) // Removed sessionData dependency to break update cycle

  // The store's selection, applied to the drawn graph without rebuilding it.
  // The focused event stays selected (focusOnEvent selects it).
  useEffect(() => {
    const cy = cyRef.current
    if (!cy || !isInitialized || !hasDrawnRef.current) return
    const wanted = new Set(selectedEvents)
    cy.nodes().forEach(node => {
      if (wanted.has(node.id())) {
        if (!node.selected()) node.select()
      } else if (node.id() !== focusEventId && node.selected()) {
        node.unselect()
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedEvents, isInitialized]) // not focusEventId: a focus change selects through focusOnEvent

  // Focus on specific event
  const focusOnEvent = useCallback((eventId: string) => {
    if (!cyRef.current || !isInitialized) return

    const cy = cyRef.current
    const node = cy.getElementById(eventId)
    if (node.length > 0) {
      // The zoom is the user's: selecting an event keeps it, and pans only
      // when the event is out of view. (Jumping to a fixed zoom on every
      // click threw away the overview the user had framed.)
      const extent = cy.extent()
      const p = node.position()
      const margin = 40 / cy.zoom()
      const inView =
        p.x > extent.x1 + margin && p.x < extent.x2 - margin && p.y > extent.y1 + margin && p.y < extent.y2 - margin
      if (!inView) {
        // Navigation, as a pan is: the view is the user's from here
        autoLaidOutRef.current = false
        cy.animate({ center: { eles: node } }, { duration: motionMs(300) })
      }
      node.select()
    }
  }, [isInitialized])

  // The ripple of the focused event, as on the timeline: its direct causes
  // and what it sets in motion up to RIPPLE_DEPTH steps on stay at full
  // strength; everything else fades back.
  const applyRipple = useCallback((eventId: string | null) => {
    const cy = cyRef.current
    if (!cy || !isInitialized) return
    cy.batch(() => {
      cy.elements().removeClass('ripple ripple-faded')
      if (!eventId) return
      const links = cy.edges().map(edge => ({
        id: edge.id(),
        causeId: String(edge.data('source')),
        effectId: String(edge.data('target')),
        type: 'direct' as const,
        weight: 0,
      }))
      const ripple = computeRipple(eventId, links)
      if (ripple.links.size === 0) return
      const keep = new Set<string>([eventId, ...ripple.causes, ...ripple.effects.keys(), ...ripple.links.keys()])
      cy.elements().forEach(element => {
        element.addClass(keep.has(element.id()) ? 'ripple' : 'ripple-faded')
      })
    })
    cy.emit?.('ripple')
  }, [isInitialized])


  // The pair Draw Link links straight away when exactly two events of this
  // graph are selected: the earlier is the cause (on a tie, the one selected
  // first).
  const selectedPair = React.useMemo<{ cause: Event; effect: Event } | null>(() => {
    if (selectedEvents.length !== 2) return null
    const first = events.find(e => e.id === selectedEvents[0])
    const second = events.find(e => e.id === selectedEvents[1])
    if (!first || !second || first.id === second.id) return null
    return isTemporalInversion(toInstant(first.timestamp), toInstant(second.timestamp))
      ? { cause: second, effect: first }
      : { cause: first, effect: second }
  }, [selectedEvents, events])

  // Cancel link creation
  const cancelLinkCreation = useCallback(() => {
    setIsCreatingLink(false)
    setLinkCreationSource(null)
  }, [])

  // A graph made read-only mid-drawing leaves the drawing mode
  useEffect(() => {
    if (!readOnly) return
    setIsCreatingLink(false)
    setLinkCreationSource(null)
    setActiveTool(null)
  }, [readOnly])

  // The analysis tools act on a real event of this graph (not a foreign or
  // broken-reference placeholder).
  const toolTargetEvent = React.useMemo<Event | null>(() => {
    const id = toolTargetId ?? focusEventId ?? selectedEvents[0] ?? null
    if (!id) return null
    return events.find(e => e.id === id) ?? null
  }, [toolTargetId, focusEventId, selectedEvents, events])
  const toolTargetEventId = toolTargetEvent?.id ?? null

  // The open tool's panel. Opened by its button, the panel's heading takes the
  // focus once there is something in it; closed, the button has it again. (Not
  // when another event is picked on the canvas while a tool is open.)
  const toolPanelRef = useRef<HTMLDivElement>(null)
  const [focusToolPanel, setFocusToolPanel] = useState(false)
  const toolLoading = pathExplorationLoading || suggestionsLoading
  useEffect(() => {
    if (!focusToolPanel || toolLoading) return
    // A moment later: the load it waits for starts in this same commit.
    const timer = setTimeout(() => {
      const heading = toolPanelRef.current?.querySelector<HTMLElement>('[data-tool-heading]')
      if (!heading) return
      heading.focus({ preventScroll: true })
      setFocusToolPanel(false)
    }, 50)
    return () => clearTimeout(timer)
  }, [focusToolPanel, toolLoading, navigationState.isNavigating, suggestions.length])

  // Each step is said once it holds still, and so is what a tool found.
  const chainPath = navigationState.isNavigating ? availablePaths[navigationState.currentPathIndex] : undefined
  const chainStepId = chainPath?.events[navigationState.currentStepIndex]
  const chainStepEvent = chainStepId ? events.find((event) => event.id === chainStepId) : undefined
  const pathsLine = !chainPath
    ? ''
    : `Path ${navigationState.currentPathIndex + 1} of ${availablePaths.length}, step ${navigationState.currentStepIndex + 1} of ${chainPath.events.length}: ${chainStepEvent ? chainStepEvent.description || formatActorTarget(chainStepEvent) : 'an event not in this graph'}`
  useAnnounceSettled(
    activeTool === 'paths' ? `${toolTargetEventId}|${pathsLine}` : '',
    activeTool === 'paths' && pathExplorationLoading ? null : pathsLine,
    300
  )
  const suggested = drawnSuggestions.length
  useAnnounceSettled(
    activeTool === 'suggestions' ? toolTargetEventId ?? '' : '',
    activeTool !== 'suggestions' ? '' : suggestionsLoading || suggested === 0 ? null : `${suggested} suggested ${suggested === 1 ? 'link' : 'links'}`,
    300
  )

  const closeTool = useCallback(() => {
    if (activeTool && toolPanelRef.current?.contains(document.activeElement)) {
      rootRef.current?.querySelector<HTMLElement>(`[data-graph-tool="${activeTool}"]`)?.focus({ preventScroll: true })
    }
    setFocusToolPanel(false)
    if (activeTool === 'paths' || navigationState.isNavigating) {
      stopExploration()
    }
    setActiveTool(null)
  }, [activeTool, navigationState.isNavigating, stopExploration])

  // Draw Link: the single way to make a link. With two events selected it
  // opens the relationship form for that pair; otherwise it toggles the
  // click-the-cause-then-the-effect mode.
  const toggleLinkCreationMode = useCallback(() => {
    if (readOnly || !linking.allowed) return
    // Entering (or leaving) link mode re-renders; ignore a background tap emitted
    // in this same task so it cannot immediately cancel the mode just entered.
    armBackgroundTapGuard()
    if (!isCreatingLink && selectedPair) {
      if (checkLinkCandidate(selectedPair.cause, selectedPair.effect)) {
        setPendingLink(selectedPair)
      }
      return
    }
    // The events to click must be in sight: an open tool's panel lies over them.
    if (!isCreatingLink) {
      closeTool()
    }
    setIsCreatingLink(prev => !prev)
    setLinkCreationSource(null)
  }, [readOnly, linking.allowed, armBackgroundTapGuard, isCreatingLink, selectedPair, checkLinkCandidate, closeTool])

  const toggleTool = useCallback((tool: 'paths' | 'suggestions') => {
    if (activeTool === tool) {
      closeTool()
      return
    }
    if (!toolTargetEventId) return
    // Opening one tool closes the other, and stops a link being drawn.
    if (activeTool === 'paths') stopExploration()
    setIsCreatingLink(false)
    setLinkCreationSource(null)
    setActiveTool(tool)
    setFocusToolPanel(true)
  }, [activeTool, closeTool, toolTargetEventId, stopExploration])

  // Run the open tool against its target, and re-run it when the target
  // changes (tapping another node while a tool is open retargets it). The
  // hook functions are read through a ref so their identity does not re-run it.
  const toolRunnersRef = useRef({ startExploration, loadSuggestions })
  useEffect(() => {
    toolRunnersRef.current = { startExploration, loadSuggestions }
  }, [startExploration, loadSuggestions])
  useEffect(() => {
    if (!activeTool) return
    if (!toolTargetEventId) {
      // Its path goes with it, and the view goes back
      if (activeTool === 'paths') stopExploration()
      setActiveTool(null)
      return
    }
    if (activeTool === 'paths') {
      void toolRunnersRef.current.startExploration(toolTargetEventId)
    } else {
      void toolRunnersRef.current.loadSuggestions(toolTargetEventId)
    }
    // The chain depth is read by startExploration: a new depth explores again.
    // Another graph (a branch has the same event ids) runs it again for that graph.
  }, [activeTool, toolTargetEventId, chainDepth, activeGraphId, stopExploration])

  // Handle keyboard shortcuts
  const handleKeyDown = useCallback((event: KeyboardEvent) => {
    if (!isInitialized) return
    // Not while typing, composing, or with a modal dialog open (including the
    // relationship form Draw Link opens)
    if (shouldIgnoreAppShortcut(event)) return

    switch (event.key) {
      // D is Draw Link (a bare key; Ctrl+C is left to copy). Not on a
      // read-only graph.
      case 'd':
      case 'D':
        if (!readOnly && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
          event.preventDefault()
          toggleLinkCreationMode()
        }
        break
      case 'Escape':
        if (isCreatingLink) {
          event.preventDefault()
          cancelLinkCreation()
        } else if (activeTool || navigationState.isNavigating) {
          event.preventDefault()
          closeTool()
        }
        break
      // The chain's arrow keys and Space are not here: see handleChainKeyDown.
    }
  }, [isInitialized, readOnly, isCreatingLink, activeTool, navigationState.isNavigating, toggleLinkCreationMode, cancelLinkCreation, closeTool])

  // While a chain is explored, the arrow keys step along it and Space starts
  // or stops auto-advance. They used to act wherever the focus was, twice on
  // the canvas (it moved the selection too), and Space on a focused button
  // toggled auto-advance instead of pressing it.
  const handleChainKeyDown = useCallback((event: KeyboardEvent) => {
    if (!navigationState.isNavigating || event.defaultPrevented) return
    if (shouldIgnoreAppShortcut(event)) return
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    // With the focus on the graph -- its canvas, tools or chain panel -- or on
    // nothing in particular (the page). Clicking or panning the canvas leaves
    // the focus on the page (Cytoscape blurs on press), as does a step button
    // that turns disabled at the chain's end, and some browsers do not focus a
    // clicked button at all; the keys still step the chain then. Focus on any
    // other control keeps its keys.
    // A menu open (the canvas's context menu does not take the focus) has
    // the arrow keys.
    if (document.querySelector('[role="menu"]')) return
    const active = document.activeElement
    const onPage = !active || active === document.body || active === document.documentElement
    if (!onPage && !rootRef.current?.contains(active)) return
    switch (event.key) {
      case 'ArrowRight':
        event.preventDefault()
        nextStep()
        break
      case 'ArrowLeft':
        event.preventDefault()
        previousStep()
        break
      case 'ArrowUp':
        event.preventDefault()
        previousPath()
        break
      case 'ArrowDown':
        event.preventDefault()
        nextPath()
        break
      case ' ':
        // A focused control keeps its own Space.
        if (isKeyboardControl(event.target)) return
        event.preventDefault()
        toggleAutoAdvance()
        break
    }
  }, [navigationState.isNavigating, nextStep, previousStep, nextPath, previousPath, toggleAutoAdvance])
  useEffect(() => {
    handleChainKeyDownRef.current = handleChainKeyDown
  }, [handleChainKeyDown])

  // Keep keyboard handler ref in sync (fixes stale closure in event listener)
  useEffect(() => {
    handleKeyDownRef.current = handleKeyDown
  }, [handleKeyDown])

  // Initialize Cytoscape on mount (runs once)
  useEffect(() => {
    initializeCytoscape()

    return () => {
      if (cyRef.current) {
        cyRef.current.destroy()
        cyRef.current = null
        setIsInitialized(false)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []) // Only run on mount - initializeCytoscape is stable enough

  // Keep the canvas sized to its container, and the graph framed in it.
  // Cytoscape measures its container once; when the container changes size
  // (first paint, a window resize, the controls column appearing) it went on
  // drawing for the old size, so the fitted graph spilled off one edge and left
  // the other empty. jsdom has no real ResizeObserver, hence the guard.
  useEffect(() => {
    const container = containerRef.current
    if (!isInitialized || !container || typeof ResizeObserver === 'undefined') return

    let frame: number | null = null
    let lastSize: { width: number; height: number } | null = null

    const observer = new ResizeObserver(entries => {
      const rect = entries[0]?.contentRect
      if (!rect || rect.width === 0 || rect.height === 0) return // hidden
      if (lastSize && lastSize.width === rect.width && lastSize.height === rect.height) return
      lastSize = { width: rect.width, height: rect.height }

      if (frame !== null) cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = null
        const cy = cyRef.current
        if (!cy) return
        cy.resize()
        if (cy.nodes().length > 0) cy.fit(undefined, FIT_PADDING)
      })
    })
    observer.observe(container)

    return () => {
      observer.disconnect()
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [isInitialized])

  // Follow the theme. Every canvas colour is concrete, so a change of the
  // classes on <html> -- .dark, .high-contrast, or both -- re-reads the theme
  // and, when it changed, replaces the whole stylesheet: nodes, edges, states
  // and labels all follow, not only the label text.
  useEffect(() => {
    if (!isInitialized || typeof MutationObserver === 'undefined') return

    let applied = JSON.stringify(readGraphCanvasTheme())
    const observer = new MutationObserver(() => {
      const cy = cyRef.current
      if (!cy) return
      const theme = readGraphCanvasTheme()
      const key = JSON.stringify(theme)
      if (key === applied) return
      applied = key
      cy.style(buildCausalGraphStylesheet(theme))
      if (typeof cy.emit === 'function') cy.emit(GRAPH_STYLESHEET_REPLACED_EVENT)
      setGraphTheme(theme)
    })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [isInitialized])

  // Keyboard event listener (separate from initialization to avoid re-init loops)
  useEffect(() => {
    const keydownHandler = (event: KeyboardEvent) => {
      handleKeyDownRef.current(event)
      handleChainKeyDownRef.current(event)
    }

    document.addEventListener('keydown', keydownHandler)
    return () => {
      document.removeEventListener('keydown', keydownHandler)
    }
  }, []) // Stable - uses ref internally

  // Update data when events or relationships change
  useEffect(() => {
    updateGraphData()
  }, [updateGraphData])

  // Focus on event when focusEventId changes
  useEffect(() => {
    if (focusEventId && isInitialized) {
      // Focusing centres and selects the event; it does not open the path or
      // suggestion tools, which the user opens explicitly.
      focusOnEvent(focusEventId)
      setToolTargetId(focusEventId)
    } else if (!focusEventId && isInitialized) {
      // The view cleared its selection (Escape, a delete): drop the canvas's
      // selection ring too, so the two agree.
      cyRef.current?.$('node:selected').unselect()
      setToolTargetId(null)
    }
  }, [focusEventId, focusOnEvent, isInitialized])

  useNodeAboveSheet(cyRef, containerRef, isInitialized ? focusEventId ?? focusLinkId : undefined)

  // Re-applied when the graph's elements are rebuilt, so the trace survives
  // a data refresh.
  useEffect(() => {
    applyRipple(focusEventId ?? null)
  }, [focusEventId, applyRipple, events, causalRelationships])

  // Handle path selection callback
  useEffect(() => {
    if (currentHighlight?.path && onPathSelect) {
      onPathSelect(currentHighlight.path)
    }
  }, [currentHighlight, onPathSelect])

  // Highlight link source node and mark invalid targets without rebuilding graph
  // This uses Cytoscape's class system instead of recreating elements
  // Dependencies include events/causalRelationships to reapply after graph rebuilds
  useEffect(() => {
    if (!cyRef.current || !isInitialized) return

    const cy = cyRef.current
    const nodes = cy.nodes()

    // Guard against empty graph
    if (nodes.length === 0) return

    // Remove all link-related classes from nodes first
    nodes.removeClass('link-source invalid-target')

    // Add highlight to the source node if one is selected
    if (linkCreationSource) {
      const sourceNode = cy.getElementById(linkCreationSource.id)
      if (sourceNode.length > 0) {
        sourceNode.addClass('link-source')
      }

      // Mark nodes that can't be valid targets (events that occurred before
      // the source). The names say which is which, so that a comparison
      // between the two is recognisable as a causal-order comparison.
      const causeTimestamp = toInstant(linkCreationSource.timestamp)

      // Guard against invalid timestamp
      if (isNaN(causeTimestamp.getTime())) {
        console.warn('[CausalGraph] Invalid source timestamp:', linkCreationSource.timestamp)
        return
      }

      nodes.forEach(node => {
        const nodeData = node.data() as CausalNodeData
        // Skip if node data is missing or if this is the source node
        if (!nodeData?.event || nodeData.event.id === linkCreationSource.id) {
          return
        }

        const effectTimestamp = toInstant(nodeData.event.timestamp)

        // Skip if timestamp is invalid
        if (isNaN(effectTimestamp.getTime())) {
          console.warn('[CausalGraph] Invalid node timestamp:', nodeData.event.timestamp)
          return
        }

        // The rule the whole project uses: the cause may not follow the
        // effect, but it may happen at the same moment. A target at the
        // same moment is a valid effect.
        if (isTemporalInversion(causeTimestamp, effectTimestamp)) {
          node.addClass('invalid-target')
        }
      })
    }
  }, [linkCreationSource, isInitialized])

  // Dynamically update divergence point styling when divergenceEventIds prop changes
  useEffect(() => {
    if (!cyRef.current || !isInitialized) return
    const cy = cyRef.current
    cy.nodes().forEach(node => {
      if (divergenceEventIds && divergenceEventIds.includes(node.id())) {
        node.addClass('divergence-point')
      } else {
        node.removeClass('divergence-point')
      }
    })
  }, [divergenceEventIds, isInitialized])

  // Note: useImperativeHandle would be used with forwardRef for parent component access
  // For now, these methods can be accessed via ref if needed in the future

  // State for mobile sidebar visibility
  const [showMobileSidebar, setShowMobileSidebar] = useState(false)
  const layoutTriggerRef = useRef<HTMLButtonElement>(null)
  const layoutPanelRef = useRef<HTMLDivElement>(null)

  // The Layout panel behaves as a popover: focus moves into it when it opens
  // (to the chosen layout), Escape anywhere closes it and returns focus to
  // its button, and a press outside it closes it. It stayed open over a
  // quarter of the graph through canvas clicks and node selections.
  useEffect(() => {
    if (!showMobileSidebar) return
    const panel = layoutPanelRef.current
    const first =
      panel?.querySelector<HTMLElement>('[aria-pressed="true"], [aria-checked="true"]') ??
      panel?.querySelector<HTMLElement>('button:not([disabled])') ??
      panel
    first?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      setShowMobileSidebar(false)
      layoutTriggerRef.current?.focus()
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && (panel?.contains(target) || layoutTriggerRef.current?.contains(target))) return
      setShowMobileSidebar(false)
    }
    // Capture, so this runs before the canvas's own Escape and taps.
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [showMobileSidebar])

  const touch = useTouchScreen()
  const keyHint = useKeyHint()
  // Measured when a path is fitted.
  const covered = useCallback(() => coveredOnCanvas(containerRef.current), [])

  const nodeTooltipId = useId()
  const keysHintId = useId()

  // The event keyboard navigation last moved to, announced in full.
  const [keyboardEventId, setKeyboardEventId] = useState<string | null>(null)
  const keyboardEvent = React.useMemo(
    () => (keyboardEventId ? events.find(e => e.id === keyboardEventId) ?? null : null),
    [keyboardEventId, events]
  )

  // Keyboard navigation and selection for causal graph nodes
  const handleGraphKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (events.length === 0) return
    // While a chain is explored the arrow keys step along it (handleChainKeyDown)
    if (navigationState.isNavigating && event.key.startsWith('Arrow')) return

    const currentIndex = selectedEvents.length > 0
      ? events.findIndex(e => e.id === selectedEvents[0])
      : -1

    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault()
      const nextIndex = (currentIndex + 1) % events.length
      const nextEvent = events[nextIndex]
      if (nextEvent) {
        setToolTargetId(nextEvent.id)
        setKeyboardEventId(nextEvent.id)
        setSelectedEvents?.([nextEvent.id])
        onNodeClick?.(nextEvent)
      }
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault()
      const prevIndex = currentIndex <= 0 ? events.length - 1 : currentIndex - 1
      const prevEvent = events[prevIndex]
      if (prevEvent) {
        setToolTargetId(prevEvent.id)
        setKeyboardEventId(prevEvent.id)
        setSelectedEvents?.([prevEvent.id])
        onNodeClick?.(prevEvent)
      }
    } else if (event.key === 'Enter' && currentIndex >= 0) {
      event.preventDefault()
      const activeEvent = events[currentIndex]
      if (activeEvent) {
        onNodeClick?.(activeEvent)
      }
    }
  }, [events, selectedEvents, setSelectedEvents, onNodeClick, navigationState.isNavigating])

  // The pointer can leave the canvas (for a panel, the sidebar) without
  // leaving the node or link it was on, as Cytoscape sees it: what the hover
  // showed goes all the same.
  const clearHover = useCallback(() => {
    cyRef.current?.elements('.highlighted').removeClass('highlighted show-label')
    setHoveredNode(null)
    setNodeTooltipPosition(null)
    setHoveredRelationship(null)
    setTooltipPosition(null)
    setHoveredSuggestion(null)
    onNodeHover?.(null)
    onEdgeHover?.(null)
  }, [onNodeHover, onEdgeHover])

  // The canvas's size, for placing the hover readout (see hoverReadoutPlacement).
  const canvasSize = () => ({
    width: containerRef.current?.clientWidth ?? 0,
    height: containerRef.current?.clientHeight ?? 0,
  })

  return (
    <div ref={rootRef} className={`causal-graph-container relative flex flex-col ${className}`}>
      {/* The layout and overview controls open over the canvas from this
          button at every width. As a column of their own they took ~270px,
          and beside the inspector left the graph about 40% of the window. The
          panel stays mounted while closed so its layout keys (9, 1, 6) work. */}
      <button
        ref={layoutTriggerRef}
        type="button"
        onClick={() => setShowMobileSidebar(!showMobileSidebar)}
        className="self-start flex items-center justify-center gap-2 mb-2 px-3 py-1.5 bg-card rounded-md border border-line text-sm font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
        aria-expanded={showMobileSidebar}
        aria-controls="graph-sidebar"
      >
        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 6V4m0 2a2 2 0 100 4m0-4a2 2 0 110 4m-6 8a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4m6 6v10m6-2a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4" />
        </svg>
        Layout
        <svg className={`w-3.5 h-3.5 transition-transform ${showMobileSidebar ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      <div
        ref={layoutPanelRef}
        tabIndex={-1}
        id="graph-sidebar"
        role="group"
        aria-label="Graph layout"
        className={`absolute left-0 top-11 z-30 w-[min(20rem,calc(100%-1rem))] max-h-[min(36rem,calc(100%-3rem))] overflow-y-auto rounded-lg border border-line bg-card p-4 shadow-lg flex-col divide-y divide-line [&>*]:py-4 [&>*:first-child]:pt-0 [&>*:last-child]:pb-0 ${
          showMobileSidebar ? 'flex' : 'hidden'
        }`}
      >
        {/* Layout Manager */}
        {showLayoutManager && (
          <CausalGraphLayoutManager
            cytoscapeInstance={cyRef.current}
            // Closing the popover ends a preview still showing
            isVisible={showMobileSidebar}
            persistPositions={persistPositions}
            layoutKey={layoutKey}
            // The panel runs the layout and records it itself; the canvas
            // only passes the news on (running it again here ran every
            // chosen layout twice)
            onLayoutChange={onLayoutChange}
            showLayoutPreview={true}
          />
        )}

        {/* Overview. A small graph fits the canvas whole (and F refits it),
            so below OVERVIEW_THRESHOLD events a map of it only repeated the
            canvas beside it and took width the graph needed. */}
        {showOverview && events.length >= OVERVIEW_THRESHOLD && (
          <CausalGraphOverview
            mainCytoscapeInstance={cyRef.current}
            events={events}
            causalRelationships={causalRelationships}
            showMinimap={true}
            enableNavigation={true}
            // A click on the map moves the view: the user's from here
            onNavigate={markUserNavigated}
          />
        )}

        {/* Performance Manager. Its level-of-detail switches act only past
            PERFORMANCE_PANEL_THRESHOLD events or links, so below that it had
            nothing to offer and only took room from the graph. */}
        {showPerformanceManager &&
          (events.length > PERFORMANCE_PANEL_THRESHOLD ||
            causalRelationships.length > PERFORMANCE_PANEL_THRESHOLD) && (
          <CausalGraphPerformanceManager
            cytoscapeInstance={cyRef.current}
            // It measures only while it can be seen
            isVisible={showMobileSidebar}
            events={events}
            causalRelationships={causalRelationships}
            enableOptimizations={enablePerformanceOptimizations}
            maxNodes={1000}
            maxEdges={2000}
            levelOfDetailThreshold={PERFORMANCE_PANEL_THRESHOLD}
          />
        )}
      </div>

      {/* Main graph area. min-h-0: a flex item's minimum height is its
          content's, and the canvas sizes itself from this box, so without it
          the two grew each other (the comparison's preview reached 3700px). */}
      <div className="flex-1 min-h-0 relative">
        <div
          ref={containerRef}
          data-graph-canvas
          tabIndex={0}
          role="application"
          aria-label={`Causal graph with ${events.length} events and ${causalRelationships.length} causal relationships`}
          aria-describedby={hoveredNode ? `${keysHintId} ${nodeTooltipId}` : keysHintId}
          onKeyDown={handleGraphKeyDown}
          onMouseLeave={clearHover}
          className={`w-full ${canvasClassName} bg-canvas rounded-lg border border-line focus:outline-none focus:ring-2 focus:ring-selected`}
          style={{ minHeight: `${canvasMinHeight}px` }}
        />

        <p id={keysHintId} className="sr-only">
          Arrow keys step through the events. The selected event’s panel lists its links, with Add cause and Add effect.
        </p>

        {/* The canvas draws nodes, not DOM: announce the event the keyboard
            moves to, in full, the way the hover tooltip shows it. */}
        <p className="sr-only" aria-live="polite" aria-atomic="true">
          {keyboardEvent ? describeEvent(keyboardEvent, calendar) : ''}
        </p>

        {/* Path Highlighter */}
        {enablePathExploration && (
          <CausalPathHighlighter
            cytoscapeInstance={cyRef.current}
            highlightedPath={currentHighlight?.path || null}
            currentStepIndex={navigationState.currentStepIndex}
            showCumulativeStrength={true}
            animationDuration={500}
            covered={covered}
          />
        )}

        {/* Suggestion Overlay: suggested edges are drawn only while Suggest Links is open */}
        {enableSuggestions && (
          <CausalSuggestionOverlay
            cytoscapeInstance={cyRef.current}
            suggestions={drawnSuggestions}
            onSuggestionHover={handleSuggestionHover}
            showConfidenceLabels={true}
            animateSuggestions={true}
          />
        )}

        {/* Canvas controls, before the panels they open, so that Tab goes on
            from a button into its panel. */}
        <div className="pointer-events-none absolute inset-x-4 top-4 z-20 flex flex-col-reverse items-end gap-1.5 sm:flex-row sm:items-start">
        {/* Draw Link instructions, on the canvas for as long as the mode is on:
            left of the buttons, or under them where there is no room beside. */}
        {isCreatingLink && (
          <div
            className="pointer-events-auto bg-card border border-selected rounded-md px-3 py-2 text-sm shadow-sm sm:max-w-[50%]"
            role="status"
          >
            <p className="flex items-start gap-2 text-ink">
              <span className="mt-1.5 h-2 w-2 flex-shrink-0 rounded-full bg-selected" aria-hidden="true" />
              <span>
                <span className="font-semibold">
                  {linkCreationSource
                    ? `Cause: “${eventNodeLabel(linkCreationSource)}”. Now ${touch ? 'tap' : 'click'} the effect`
                    : `${touch ? 'Tap' : 'Click'} the cause, then the effect`}
                </span>
                <span className="text-ink-secondary"> · {touch ? 'Cancel Link stops' : 'Esc to cancel'}</span>
              </span>
            </p>
          </div>
        )}
        <div
          className="pointer-events-auto flex flex-wrap justify-end gap-1.5 sm:ml-auto"
          role="group"
          data-graph-tools
          aria-label="Graph tools"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          {/* Said on screen, not only in a tooltip: the two tools act on a
              selected event, and without one they look switched off. */}
          {!readOnly && !isCreatingLink && !toolTargetEvent && (enablePathExploration || enableSuggestions) && (
            // Plain text, not a pill: as a rounded chip beside the buttons it
            // read as one more button.
            <span id={toolHintId} className="self-center px-1 text-xs italic text-ink-muted">
              Select an event to use these
            </span>
          )}
          {!readOnly && enablePathExploration && (
            <CanvasToolButton
              label="Explore Paths"
              tool="paths"
              pressed={activeTool === 'paths'}
              unavailableReason={toolTargetEvent ? null : 'Select an event on the graph to explore the causal paths leading from it'}
              describedBy={toolTargetEvent ? undefined : toolHintId}
              title={toolTargetEvent
                ? `Explore the causal paths leading from “${eventNodeLabel(toolTargetEvent)}”`
                : ''}
              onClick={() => toggleTool('paths')}
            />
          )}
          {!readOnly && enableSuggestions && (
            <CanvasToolButton
              label={DEMO_MODE ? 'Suggest Links (not in the demo)' : 'Suggest Links'}
              tool="suggestions"
              pressed={activeTool === 'suggestions'}
              unavailableReason={DEMO_MODE ? NOT_IN_DEMO.reason : toolTargetEvent ? null : 'Select an event on the graph to see suggested causal links for it'}
              describedBy={DEMO_MODE || toolTargetEvent ? undefined : toolHintId}
              title={toolTargetEvent
                ? `Suggest causal links for “${eventNodeLabel(toolTargetEvent)}”`
                : ''}
              onClick={() => toggleTool('suggestions')}
            />
          )}
          {!readOnly && (
            <CanvasToolButton
              label={isCreatingLink ? 'Cancel Link' : 'Draw Link'}
              pressed={isCreatingLink}
              // The label already says which state it is in.
              exposePressed={false}
              unavailableReason={linking.reason ?? null}
              title={isCreatingLink
                ? 'Stop drawing a link (Esc)'
                : selectedPair
                  ? keyHint(`Link the two selected events: “${eventNodeLabel(selectedPair.cause)}” → “${eventNodeLabel(selectedPair.effect)}”, then set its weight, type and evidence (D)`)
                  : keyHint('Draw a causal link: click the cause, then the effect, then set its weight, type and evidence (D)')}
              onClick={toggleLinkCreationMode}
            />
          )}
        </div>
        </div>

        {/* Path Navigation panel (Explore Paths). On a phone it is a sheet over
            the inspector's, so its steps and the graph are both in view. */}
        {enablePathExploration && showNavigationControls && activeTool === 'paths' && (
          <div ref={toolPanelRef} data-tool-panel role="group" aria-label="Causal paths" tabIndex={0} className="absolute top-14 [@media(pointer:coarse)]:top-16 right-4 z-20 w-80 max-w-[calc(100%-2rem)] max-h-[calc(100%-6rem)] overflow-y-auto space-y-2 sheet:fixed sheet:inset-x-0 sheet:!top-auto sheet:bottom-[calc(3.5rem+env(safe-area-inset-bottom,0px))] sheet:z-[31] sheet:w-auto sheet:max-w-none sheet:max-h-[42dvh] sheet:rounded-t-lg sheet:border sheet:border-line sheet:bg-card sheet:p-2 sheet:shadow-xl">
            {/* Mounted while the paths load, so the choice keeps its focus. */}
            <div className="bg-card border border-line rounded-lg shadow-lg px-3 py-2 flex items-center justify-between gap-3 text-sm">
              <label htmlFor={chainDepthId} className="text-ink-secondary">
                Follow chains up to
              </label>
              <select
                id={chainDepthId}
                value={chainDepth}
                onChange={(e) => updateExplorationOptions({ maxDepth: Number(e.target.value) })}
                className="rounded border border-line bg-card px-2 py-1 text-ink max-lg:min-h-11 [@media(pointer:coarse)]:min-h-11 focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
              >
                {CHAIN_DEPTHS.map(depth => (
                  <option key={depth} value={depth}>
                    {depth} {depth === 1 ? 'link' : 'links'}
                  </option>
                ))}
              </select>
            </div>
            {pathExplorationLoading ? null : navigationState.isNavigating ? (
              <CausalChainNavigationControls
                events={events}
                availablePaths={availablePaths}
                currentPathIndex={navigationState.currentPathIndex}
                currentStepIndex={navigationState.currentStepIndex}
                isNavigating={navigationState.isNavigating}
                autoAdvance={navigationState.autoAdvance}
                autoAdvanceInterval={navigationState.autoAdvanceInterval}
                onPathSelect={navigateToPath}
                onStepNavigate={navigateToStep}
                onNextStep={nextStep}
                onPreviousStep={previousStep}
                onNextPath={nextPath}
                onPreviousPath={previousPath}
                onToggleAutoAdvance={toggleAutoAdvance}
                onSetAutoAdvanceInterval={setAutoAdvanceInterval}
                onStopNavigation={closeTool}
              />
            ) : (
              <ToolEmptyState
                onClose={closeTool}
                failed={pathExplorationError && toolTargetEventId ? { what: 'the paths from this event', error: pathExplorationError, onRetry: () => void startExploration(toolTargetEventId) } : null}
              >
                No causal paths lead on from this event within {chainDepth} {chainDepth === 1 ? 'link' : 'links'}.
              </ToolEmptyState>
            )}
          </div>
        )}

        {/* Suggestion Manager panel (Suggest Links) */}
        {enableSuggestions && showSuggestionManager && activeTool === 'suggestions' && toolTargetEventId && !suggestionsLoading && (
          <div ref={toolPanelRef} data-tool-panel role="group" aria-label="Suggestions for the selected event" tabIndex={0} className="absolute top-14 [@media(pointer:coarse)]:top-16 right-4 z-20 w-96 max-w-[calc(100%-2rem)] max-h-[calc(100%-4.5rem)] overflow-y-auto sheet:fixed sheet:inset-x-0 sheet:!top-auto sheet:bottom-[calc(3.5rem+env(safe-area-inset-bottom,0px))] sheet:z-[31] sheet:w-auto sheet:max-w-none sheet:max-h-[42dvh] sheet:rounded-t-lg sheet:border sheet:border-line sheet:bg-card sheet:p-2 sheet:shadow-xl">
            {suggestions.length > 0 || recentlyRejected ? (
              <CausalSuggestionManager
                suggestions={suggestions}
                events={events}
                recentlyRejected={recentlyRejected}
                onUndoReject={undoRejection}
                onSuggestionAccept={handleSuggestionAccept}
                onSuggestionReject={handleSuggestionReject}
                onSuggestionFeedback={addFeedback}
                onSuggestionHide={hideSuggestion}
                onShowAllSuggestions={showAllSuggestions}
              />
            ) : (
              <ToolEmptyState
                onClose={closeTool}
                failed={suggestionsError ? { what: 'the suggested links', error: suggestionsError, onRetry: () => void loadSuggestions(toolTargetEventId, true) } : null}
              >
                No suggested links for this event.
              </ToolEmptyState>
            )}
          </div>
        )}

        {/* Legend: the link type is drawn as a line style as well as a colour.
            A row under the canvas, not an overlay on it: overlaid, it covered
            the nodes the fit placed near the bottom edge. */}
        <div
          role="note"
          aria-label="Legend"
          className="mt-2 px-1 text-xs text-ink-secondary"
        >
          <ul className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {(Object.keys(RELATIONSHIP_LINE_STYLES) as (keyof typeof RELATIONSHIP_LINE_STYLES)[]).map(type => {
              const line = RELATIONSHIP_LINE_STYLES[type]
              return (
                <li key={type} className="flex items-center gap-1.5">
                  <svg width="26" height="8" viewBox="0 0 26 8" aria-hidden="true" className="flex-shrink-0">
                    <line
                      x1="2" y1="4" x2="24" y2="4"
                      stroke={graphTheme.colors[line.paletteKey]}
                      strokeWidth="2.5"
                      strokeLinecap={line.cap}
                      strokeDasharray={line.dash ? line.dash.map(n => n * 0.6).join(' ') : undefined}
                    />
                  </svg>
                  <span>{line.label.toLowerCase()} ({line.pattern})</span>
                </li>
              )
            })}
            <li>thicker = stronger</li>
            {divergenceEventIds && divergenceEventIds.length > 0 && (
              <li className="flex items-center gap-1.5">
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className="flex-shrink-0">
                  <path d="M5 0.5 9.5 5 5 9.5 0.5 5Z" fill={graphTheme.colors.divergenceFill} />
                </svg>
                <span>Point of divergence</span>
              </li>
            )}
          </ul>
        </div>

        {/* Node details tooltip: the full description the label shortens,
            who acted on whom, and when. */}
        {hoveredNode && nodeTooltipPosition && (
          <div
            id={nodeTooltipId}
            role="tooltip"
            className="absolute z-50 bg-card border border-line rounded-lg shadow-lg p-3 text-sm text-ink max-w-xs pointer-events-none"
            style={hoverReadoutPlacement(nodeTooltipPosition, canvasSize())}
          >
            <p className="font-semibold text-ink leading-snug">
              {hoveredNode.description || formatActorTarget(hoveredNode)}
            </p>
            {formatActorTarget(hoveredNode) && (
              <p className="mt-1 text-ink-secondary">{formatActorTarget(hoveredNode)}</p>
            )}
            <p className="mt-1 text-xs text-ink-secondary font-mono-code">
              {formatEventDate(hoveredNode, undefined, calendar)}
            </p>
            {isCreatingLink && (
              <div className={`text-xs mt-2 pt-2 border-t border-line font-medium ${
                linkCreationSource && isTemporalInversion(
                  toInstant(linkCreationSource.timestamp),
                  toInstant(hoveredNode.timestamp)
                )
                  ? 'text-ink-muted'
                  : 'text-selected'
              }`}>
                {linkCreationSource
                  ? (isTemporalInversion(
                      toInstant(linkCreationSource.timestamp),
                      toInstant(hoveredNode.timestamp)
                    )
                    ? 'Cannot link - this event occurs before the source'
                    : 'Click to make this the effect'
                  )
                  : 'Click to make this the cause'}
              </div>
            )}
          </div>
        )}

        {/* A suggested link's reasoning, on hover (Req 12.2). For the pointer
            only: a canvas edge cannot be focused, and the panel lists the same
            confidence, weight, type and reasoning as text. */}
        {hoveredSuggestion && activeTool === 'suggestions' && (
          <div
            className="absolute z-50 bg-card border border-line rounded-lg shadow-lg p-3 text-sm text-ink max-w-xs pointer-events-none"
            style={hoverReadoutPlacement(hoveredSuggestion.position, canvasSize())}
            aria-hidden="true"
            data-testid="suggestion-hover"
          >
            <div className="font-semibold text-ink mb-2">Suggested link</div>
            <div className="space-y-1">
              <div className="flex justify-between">
                <span className="text-ink-muted">Confidence:</span>
                <span className="font-medium font-mono-code">{Math.round(hoveredSuggestion.suggestion.confidence * 100)}%</span>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-muted">Weight:</span>
                <span className="font-medium font-mono-code">{hoveredSuggestion.suggestion.suggested_weight.toFixed(2)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-muted">Type:</span>
                <span className="font-medium capitalize">{hoveredSuggestion.suggestion.relationship_type}</span>
              </div>
              {hoveredSuggestion.suggestion.reasoning && (
                <div className="mt-2 pt-2 border-t border-line">
                  <div className="text-ink-muted text-xs mb-1">Why:</div>
                  <div className="text-ink-secondary text-xs">{hoveredSuggestion.suggestion.reasoning}</div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Relationship details tooltip */}
        {hoveredRelationship && tooltipPosition && (
          <div
            className="absolute z-50 bg-card border border-line rounded-lg shadow-lg p-3 text-sm text-ink max-w-xs pointer-events-none"
            style={hoverReadoutPlacement(tooltipPosition, canvasSize())}
          >
            <div className="font-semibold text-ink mb-2">Causal Relationship</div>
            {Boolean(hoveredRelationship.isCrossGraph || hoveredRelationship.effectGraphId || hoveredRelationship.causeGraphId) && (
              <div className="mb-2 px-2 py-0.5 rounded text-xs bg-purple-100 text-purple-800 font-medium inline-block">
                ⚡ Cross-Graph Reference {hoveredRelationship.effectGraphId ? `(${hoveredRelationship.effectGraphId.slice(0, 8)})` : ''}
              </div>
            )}
            <div className="space-y-1">
              <div className="flex justify-between">
                <span className="text-ink-muted">Weight:</span>
                <span className="font-medium font-mono-code">{hoveredRelationship.weight.toFixed(2)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-muted">Confidence:</span>
                <span className="font-medium font-mono-code">{hoveredRelationship.confidence.toFixed(2)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-muted">Type:</span>
                <span className="font-medium capitalize">{hoveredRelationship.relationship_type}</span>
              </div>
              {hoveredRelationship.evidence && (
                <div className="mt-2 pt-2 border-t border-line">
                  <div className="text-ink-muted text-xs mb-1">Evidence:</div>
                  <div className="text-ink-secondary text-xs">{hoveredRelationship.evidence}</div>
                </div>
              )}
            </div>
            {!readOnly && (
              <div className="text-xs text-ink-muted mt-2 pt-2 border-t border-line">
                Right-click to edit
              </div>
            )}
          </div>
        )}

        {(!isInitialized || pathExplorationLoading || suggestionsLoading) && (
          <div className="absolute inset-0 flex items-center justify-center bg-canvas/75 rounded-lg" role="status">
            <div className="text-center">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-baseline mx-auto mb-2" aria-hidden="true"></div>
              <p className="text-sm text-ink-secondary">
                {!isInitialized ? 'Initializing causal graph...' :
                 pathExplorationLoading ? 'Exploring causal paths...' :
                 'Looking for links…'}
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Relationship form for a link drawn on the canvas */}
      {!readOnly && <CausalRelationshipModal
        relationship={null}
        isOpen={pendingLink !== null}
        onClose={() => setPendingLink(null)}
        causeEventId={pendingLink?.cause.id}
        effectEventId={pendingLink?.effect.id}
        eventPool={events}
        // Said in the form, with its button disabled, if the pair can no
        // longer be linked (another writer linked it while it was open)
        cannotCreateReason={pendingLink ? linkProblem(pendingLink.cause, pendingLink.effect) : null}
        onCreate={async (_causeId, _effectId, data) => {
          if (pendingLink) {
            await createCausalRelationship(pendingLink.cause, pendingLink.effect, data)
          }
        }}
      />}
    </div>
  )
}

/**
 * Spread a force layout's node positions to the canvas's aspect (see
 * canvasStretch), about their centre, before the graph is fitted.
 */
function stretchToCanvas(cy: Core) {
  if (typeof cy.width !== 'function' || typeof cy.height !== 'function') return
  const nodes = cy.nodes()
  if (!(nodes.length >= 2)) return
  let x1 = Infinity
  let y1 = Infinity
  let x2 = -Infinity
  let y2 = -Infinity
  nodes.forEach(node => {
    const { x, y } = node.position()
    x1 = Math.min(x1, x)
    y1 = Math.min(y1, y)
    x2 = Math.max(x2, x)
    y2 = Math.max(y2, y)
  })
  const { sx, sy } = canvasStretch(
    { w: x2 - x1, h: y2 - y1 },
    { width: cy.width() - 2 * FIT_PADDING, height: cy.height() - 2 * FIT_PADDING }
  )
  if (sx === 1 && sy === 1) return
  const cx = (x1 + x2) / 2
  const cyMid = (y1 + y2) / 2
  cy.batch(() => {
    nodes.forEach(node => {
      const { x, y } = node.position()
      node.position({ x: cx + (x - cx) * sx, y: cyMid + (y - cyMid) * sy })
    })
  })
}

/**
 * The causal link an edge draws, or null for an edge that is not one (a
 * suggested link Suggest Links overlays on the graph).
 */
function relationshipOf(edge: EdgeSingular): CausalRelationship | null {
  const data = edge.data() as Partial<CausalEdgeData> | undefined
  return data?.relationship ?? null
}

/** More events new to a graph than this, none of them placed by hand, and it is laid out afresh. */
const FEW_NEW_EVENTS = 3

/** The least height (px) worth fitting a graph into, over a sheet: under it, the whole canvas is used. */
const MIN_FIT_ROOM_PX = 160

/** A graph's saved arrangement, as the canvas reads it. */
interface SavedArrangement {
  layout: string
  nodePositions: Record<string, { x: number; y: number }>
  userArranged: boolean
}

/** Whether any node lies within the visible part of the canvas. */
function anyNodeInView(cy: Core): boolean {
  if (typeof cy.extent !== 'function') return true
  const { x1, y1, x2, y2 } = cy.extent()
  let found = false
  cy.nodes().forEach(node => {
    if (found) return
    const { x, y } = node.position()
    found = x >= x1 && x <= x2 && y >= y1 && y <= y2
  })
  return found
}

/** Whether an element has a Space of its own (a button, link or the like). */
function isKeyboardControl(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest(
      'button, a[href], summary, [role="button"], [role="link"], [role="checkbox"], [role="switch"], [role="menuitem"], [role="tab"], [role="option"], [role="radio"]'
    ) !== null
  )
}

/** Stable empty list, so the overlay is not re-run by a fresh `[]` each render. */
const NO_SUGGESTIONS: CausalSuggestion[] = []

/** The chain depths Explore Paths offers: the server follows a chain at most 10 links. */
const CHAIN_DEPTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const

interface CanvasToolButtonProps {
  label: string
  /** Which tool's panel it opens: where the focus returns when that closes. */
  tool?: 'paths' | 'suggestions'
  pressed: boolean
  /** Report `pressed` as aria-pressed (false when the label itself changes). */
  exposePressed?: boolean
  /** Why the tool cannot be used now, or null when it can. */
  unavailableReason: string | null
  /** An on-screen note that explains why the tool is unavailable. */
  describedBy?: string
  title: string
  onClick: () => void
}

/**
 * A toggle on the graph canvas. An unavailable tool stays focusable and keeps
 * its explanatory title (a `disabled` button shows no tooltip in most
 * browsers), and is marked `aria-disabled`.
 */
function CanvasToolButton({ label, tool, pressed, exposePressed = true, unavailableReason, describedBy, title, onClick }: CanvasToolButtonProps) {
  const unavailable = unavailableReason !== null
  return (
    <button
      type="button"
      data-graph-tool={tool}
      aria-pressed={exposePressed ? pressed : undefined}
      aria-disabled={unavailable || undefined}
      aria-describedby={describedBy}
      title={unavailableReason ?? title}
      onClick={(e) => {
        e.stopPropagation()
        if (!unavailable) onClick()
      }}
      className={`px-3 py-1 text-xs font-medium rounded-md border shadow-sm transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-selected ${
        unavailable
          ? 'bg-card text-ink-muted border-line opacity-60 cursor-not-allowed'
          : pressed
            ? 'bg-selected text-on-accent border-selected'
            : 'bg-card text-ink-secondary border-line hover:bg-subtle hover:text-ink'
      }`}
    >
      {label}
    </button>
  )
}

/** The panel shown when an open tool has nothing to show. */
function ToolEmptyState({
  children,
  onClose,
  failed = null,
}: {
  children: React.ReactNode
  onClose: () => void
  /** Set when the answer could not be loaded: said instead of the empty text, which would be an answer. */
  failed?: { what: string; error: unknown; onRetry: () => void } | null
}) {
  return (
    <div className="bg-card border border-line rounded-lg shadow-lg p-3 text-sm text-ink-secondary flex items-start justify-between gap-3">
      {failed ? <LoadFailed {...failed} className="min-w-0 flex-1" /> : <p data-tool-heading tabIndex={-1} className="focus:outline-none">{children}</p>}
      <button
        type="button"
        onClick={onClose}
        // A failure is read by its alert; its panel is entered at Close.
        data-tool-heading={failed ? true : undefined}
        className="text-xs font-medium text-ink-muted hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected rounded"
      >
        Close
      </button>
    </div>
  )
}

export default CausalGraphComponent
