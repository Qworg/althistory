import { create } from 'zustand'
import { devtools } from 'zustand/middleware'
import {
  FilterState,
  ViewMode,
  ErrorState,
  UserPreferences,
  SessionData,
  UIState
} from '@/types'
import { userPreferencesPersistence, sessionDataPersistence } from '@/utils/persistence'
import { mergeSessionRecords, sameJson, SHARED_SESSION_PATHS, withPathsFrom } from '@/utils/sessionMerge'

interface GlobalState {
  // No graph data: a graph's events, arcs, causal links and inferred
  // pressures are the server's, read and kept by React Query (useEvents,
  // useArcs, useCausalRelationships, useInferredPressures), which the writes
  // refresh or patch (#95).

  // UI state
  selectedEvents: string[]
  selectedArcs: string[]
  activeFilters: FilterState
  viewMode: ViewMode
  uiState: UIState
  
  // User preferences and session data
  userPreferences: UserPreferences
  sessionData: SessionData
  
  // Loading states
  isLoading: boolean
  loadingOperations: Set<string>
  
  // Error handling
  errors: ErrorState[]

  // Offline connectivity (Req 14.2). `isOnline` mirrors the browser's
  // connectivity state; `pendingMutationCount` mirrors the durable offline
  // mutation queue. Neither is persisted by this store -- the queue module owns
  // its own storage.
  isOnline: boolean
  pendingMutationCount: number
  // How many of those predate graph recording (see offlineSync.ts); the
  // indicator asks what to do with them.
  unscopedMutationCount: number
  // Those made in a graph that is deleted, by graph: they wait for its restore
  // (see offlineSync.ts).
  deletedGraphMutations: Array<{ graphId: string; name: string; count: number }>
  // Those the server would not take from this browser's key, and why; null when
  // there are none. They wait for another key (see offlineSync.ts).
  heldMutations: { count: number; reason: string } | null
  // The graphs with queued writes dated in calendars they no longer have, and
  // how many each: the person says what their dates should be.
  // `dated` of them give a date; the rest only wait for their turn.
  datedMutations: { graphId: string; count: number; dated: number }[]
  // True while a replay pass is walking the queue. The indicator uses it to say
  // "Syncing" only when a pass is actually running.
  syncInProgress: boolean
  
  // Selection actions
  setSelectedEvents: (eventIds: string[]) => void
  setSelectedArcs: (arcIds: string[]) => void
  /** Drops an event from the selection (it was deleted). */
  deselectEvent: (eventId: string) => void
  /** Drops an arc from the selection (it was deleted). */
  deselectArc: (arcId: string) => void
  toggleEventSelection: (eventId: string) => void
  toggleArcSelection: (arcId: string) => void
  clearSelection: () => void
  
  // Filter and view actions
  setFilters: (filters: FilterState) => void
  updateFilters: (updates: Partial<FilterState>) => void
  clearFilters: () => void
  setViewMode: (mode: ViewMode) => void
  
  // UI state actions
  setUIState: (updates: Partial<UIState>) => void
  setSidebarCollapsed: (collapsed: boolean) => void
  setFilterPanelOpen: (open: boolean) => void
  setActiveModal: (modalId: string | null) => void
  setDragState: (dragState: Partial<UIState['dragState']>) => void
  setSelectionState: (selectionState: Partial<UIState['selectionState']>) => void
  
  // Preferences actions
  setUserPreferences: (preferences: Partial<UserPreferences>) => void
  updateSessionData: (updates: Partial<SessionData>) => void
  
  // Loading state actions
  setLoading: (loading: boolean) => void
  addLoadingOperation: (operation: string) => void
  removeLoadingOperation: (operation: string) => void
  
  // Error handling actions
  /** Adds a notice and returns its id, for a caller that will take it down itself. */
  addError: (error: Omit<ErrorState, 'id' | 'timestamp'>) => string
  updateError: (id: string, patch: Partial<Pick<ErrorState, 'message' | 'retryAt'>>) => void
  clearErrors: () => void
  removeError: (id: string) => void

  // Offline connectivity actions
  setOnline: (online: boolean) => void
  setPendingMutationCount: (count: number) => void
  setUnscopedMutationCount: (count: number) => void
  setDeletedGraphMutations: (waiting: Array<{ graphId: string; name: string; count: number }>) => void
  setHeldMutations: (held: { count: number; reason: string } | null) => void
  setDatedMutations: (dated: { graphId: string; count: number; dated: number }[]) => void
  setSyncInProgress: (inProgress: boolean) => void
  
  // Persistence actions
  savePreferences: () => void
  loadPreferences: () => void
  saveSessionData: () => void
  loadSessionData: () => void
  /** Take in what another tab saved to the session, keeping this tab's unsaved changes (#126). */
  syncSessionFromStorage: () => void
  clearPersistedData: () => void
}

const initialFilters: FilterState = {
  dateRange: null,
  actors: [],
  targets: [],
  eventTypes: [],
  arcLevels: [],
  causalWeightRange: [0, 1],
  confidenceThreshold: 0,
  searchQuery: '',
}

const initialUserPreferences: UserPreferences = {
  theme: 'system',
  layoutMode: 'sidebar',
  defaultViewMode: 'timeline',
  timelineHeight: 600,
  showEventLabels: true,
  autoSaveFilters: true,
  notificationSettings: {
    showSuccess: true,
    showErrors: true,
    showWarnings: true,
  },
  accessibility: {
    highContrast: false,
    reducedMotion: false,
    screenReaderOptimized: false,
    singleKeyShortcuts: true,
  },
}

const initialSessionData: SessionData = {
  lastActiveFilters: initialFilters,
  lastViewMode: 'timeline',
  lastSelectedEvents: [],
  lastSelectedArcs: [],
  recentSearches: [],
  viewportState: {
    timeline: {
      zoomLevel: 1,
      centerTime: null,
      fitToViewTrigger: 0,
    },
    causalGraph: {
      // Time order: the same picture on every load (see timeOrderLayout.ts)
      layout: 'time',
      nodePositions: {},
    },
  },
}

/**
 * The session record as this tab last read it from storage or wrote it there:
 * the base of the three-way merge that keeps another tab's changes (#126,
 * utils/sessionMerge.ts).
 */
let sessionBase: SessionData = initialSessionData

/**
 * The session's fields this tab has set since its last write. A field set
 * is this tab's to write, even to the value it last read: tab A switching
 * back to the timeline after tab B chose the causal view is A's latest
 * choice, though it equals A's base. (The viewport is left to the merge,
 * field by field, so one graph's layout does not carry another tab's away.)
 */
const claimedFields = new Set<keyof SessionData>()

/** A stored record, filled out as `loadSessionData` fills it. */
const storedSession = (): SessionData | null => {
  const saved = sessionDataPersistence.load<SessionData>()
  return saved ? { ...initialSessionData, ...saved } : null
}

const initialUIState: UIState = {
  sidebarCollapsed: false,
  // The filter rail starts closed so the view gets the full width; the
  // ActiveFiltersBar above every view still shows what is filtering it, and
  // Shift+F or the toolbar's Show Filters opens the rail.
  filterPanelOpen: false,
  activeModal: null,
  dragState: {
    isDragging: false,
    dragType: null,
    draggedItemId: null,
  },
  selectionState: {
    isSelecting: false,
    selectionType: 'single',
    selectionBox: null,
  },
}

export const useGlobalStore = create<GlobalState>()(
  devtools(
    (set, get) => ({
      // Initial state
      selectedEvents: [],
      selectedArcs: [],
      activeFilters: initialFilters,
      viewMode: 'timeline',
      uiState: initialUIState,
      userPreferences: initialUserPreferences,
      sessionData: initialSessionData,
      isLoading: false,
      loadingOperations: new Set(),
      errors: [],
      isOnline: true,
      pendingMutationCount: 0,
      unscopedMutationCount: 0,
      deletedGraphMutations: [],
      heldMutations: null,
      datedMutations: [],
      syncInProgress: false,

      // Selection actions
      setSelectedEvents: (eventIds) => set({ selectedEvents: eventIds }),
      setSelectedArcs: (arcIds) => set({ selectedArcs: arcIds }),

      deselectEvent: (eventId) => set((state) =>
        state.selectedEvents.includes(eventId)
          ? { selectedEvents: state.selectedEvents.filter(id => id !== eventId) }
          : state
      ),

      deselectArc: (arcId) => set((state) =>
        state.selectedArcs.includes(arcId)
          ? { selectedArcs: state.selectedArcs.filter(id => id !== arcId) }
          : state
      ),
      
      toggleEventSelection: (eventId) => set((state) => ({
        selectedEvents: state.selectedEvents.includes(eventId)
          ? state.selectedEvents.filter(id => id !== eventId)
          : [...state.selectedEvents, eventId]
      })),
      
      toggleArcSelection: (arcId) => set((state) => ({
        selectedArcs: state.selectedArcs.includes(arcId)
          ? state.selectedArcs.filter(id => id !== arcId)
          : [...state.selectedArcs, arcId]
      })),
      
      clearSelection: () => set({ selectedEvents: [], selectedArcs: [] }),
      
      // Filter and view actions
      setFilters: (filters) => {
        set({ activeFilters: filters })
        // Auto-save filters if enabled. Persist after `set` so the committed
        // state (not the value being replaced) is written.
        if (get().userPreferences.autoSaveFilters) {
          get().updateSessionData({ lastActiveFilters: filters })
        }
      },
      
      updateFilters: (updates) => {
        set((state) => ({ activeFilters: { ...state.activeFilters, ...updates } }))
        // Auto-save filters if enabled, using the committed filter state.
        if (get().userPreferences.autoSaveFilters) {
          get().updateSessionData({ lastActiveFilters: get().activeFilters })
        }
      },
      
      clearFilters: () => set({ activeFilters: initialFilters }),
      
      setViewMode: (mode) => {
        set({ viewMode: mode })
        get().updateSessionData({ lastViewMode: mode })
      },
      
      // UI state actions
      setUIState: (updates) => set((state) => ({
        uiState: { ...state.uiState, ...updates }
      })),
      
      // The collapsed sidebar is a preference the user expects to keep, so it
      // is persisted with the user preferences; `uiState.sidebarCollapsed` is
      // the live value the layout reads.
      setSidebarCollapsed: (collapsed) => {
        set((state) => ({
          uiState: { ...state.uiState, sidebarCollapsed: collapsed },
          userPreferences: { ...state.userPreferences, sidebarCollapsed: collapsed }
        }))
        get().savePreferences()
      },
      
      setFilterPanelOpen: (open) => set((state) => ({
        uiState: { ...state.uiState, filterPanelOpen: open }
      })),
      
      setActiveModal: (modalId) => set((state) => ({
        uiState: { ...state.uiState, activeModal: modalId }
      })),
      
      setDragState: (dragState) => set((state) => ({
        uiState: { 
          ...state.uiState, 
          dragState: { ...state.uiState.dragState, ...dragState }
        }
      })),
      
      setSelectionState: (selectionState) => set((state) => ({
        uiState: { 
          ...state.uiState, 
          selectionState: { ...state.uiState.selectionState, ...selectionState }
        }
      })),
      
      // Preferences actions
      setUserPreferences: (preferences) => {
        set((state) => ({
          userPreferences: { ...state.userPreferences, ...preferences }
        }))
        // Persist AFTER `set`: zustand commits synchronously, so
        // `savePreferences` reads the value just written, not the previous one.
        get().savePreferences()
      },
      
      updateSessionData: (updates) => {
        for (const field of Object.keys(updates) as (keyof SessionData)[]) {
          if (field !== 'viewportState') claimedFields.add(field)
        }
        set((state) => ({
          sessionData: { ...state.sessionData, ...updates }
        }))
        // Persist AFTER `set` so the committed session data is written.
        get().saveSessionData()
      },
      
      // Loading state actions
      setLoading: (loading) => set({ isLoading: loading }),
      
      addLoadingOperation: (operation) => set((state) => ({
        loadingOperations: new Set([...state.loadingOperations, operation])
      })),
      
      removeLoadingOperation: (operation) => set((state) => {
        const newOperations = new Set(state.loadingOperations)
        newOperations.delete(operation)
        return { loadingOperations: newOperations }
      }),
      
      // Error handling actions
      addError: (error) => {
        const id = crypto.randomUUID()
        set((state) => ({
          errors: [...state.errors, {
            ...error,
            id,
            timestamp: new Date()
          }]
        }))
        return id
      },
      updateError: (id, patch) => set((state) => ({
        errors: state.errors.map((e) => (e.id === id ? { ...e, ...patch, timestamp: new Date() } : e))
      })),
      
      clearErrors: () => set({ errors: [] }),
      
      removeError: (id) => set((state) => ({
        errors: state.errors.filter(error => error.id !== id)
      })),

      // Offline connectivity actions
      setOnline: (online) => set({ isOnline: online }),
      setPendingMutationCount: (count) => set({ pendingMutationCount: count }),
      setUnscopedMutationCount: (count) => set({ unscopedMutationCount: count }),
      setDeletedGraphMutations: (waiting) => set({ deletedGraphMutations: waiting }),
      setHeldMutations: (held) => set({ heldMutations: held }),
      setDatedMutations: (dated) => set({ datedMutations: dated }),
      setSyncInProgress: (inProgress) => set({ syncInProgress: inProgress }),
      
      // Persistence actions
      savePreferences: () => {
        const { userPreferences } = get()
        userPreferencesPersistence.save(userPreferences)
      },
      
      loadPreferences: () => {
        const savedPreferences = userPreferencesPersistence.load<UserPreferences>()
        if (savedPreferences) {
          set((state) => ({
            userPreferences: { ...initialUserPreferences, ...savedPreferences },
            uiState: {
              ...state.uiState,
              sidebarCollapsed: Boolean(savedPreferences.sidebarCollapsed)
            }
          }))
        }
      },
      
      saveSessionData: () => {
        // Another tab may have saved since this one read the record: merge,
        // so its changes are kept rather than written over (#126).
        const ours = get().sessionData
        const theirs = storedSession()
        const merged: SessionData = theirs ? { ...mergeSessionRecords(sessionBase, ours, theirs) } : ours
        // What this tab set is its own, whatever the merge made of it.
        for (const field of claimedFields) (merged as unknown as Record<string, unknown>)[field] = ours[field]
        // Nothing to write when storage already holds it (as after taking in
        // another tab's save), so two tabs do not answer each other's writes.
        const written = (theirs !== null && sameJson(merged, theirs)) || sessionDataPersistence.save(merged)
        // A write that failed (storage full) changes nothing here: the next
        // save tries this tab's changes again.
        if (!written) return
        claimedFields.clear()
        // This tab keeps its own filters, view and viewport, and takes the
        // shared part (the causal arrangements) as merged; what it holds is
        // then the base of its next merge.
        const kept = withPathsFrom(ours, merged, SHARED_SESSION_PATHS)
        sessionBase = kept
        if (!sameJson(kept, ours)) set({ sessionData: kept })
      },

      syncSessionFromStorage: () => {
        const theirs = storedSession()
        if (!theirs) return
        const ours = get().sessionData
        // Only the shared part comes in (SHARED_SESSION_PATHS): another tab's
        // filters, view or "fit to view" are not this tab's.
        const kept = withPathsFrom(ours, mergeSessionRecords(sessionBase, ours, theirs), SHARED_SESSION_PATHS)
        sessionBase = withPathsFrom(sessionBase, theirs, SHARED_SESSION_PATHS)
        if (!sameJson(kept, ours)) set({ sessionData: kept })
      },
      
      loadSessionData: () => {
        const savedSessionData = sessionDataPersistence.load<SessionData>()
        claimedFields.clear()
        if (savedSessionData) {
          sessionBase = { ...initialSessionData, ...savedSessionData }
          // The selection is not restored: the record is shared by every
          // tab, so a stored selection may be another tab's, of another
          // graph's events, and nothing says which graph it was made in.
          set({ 
            sessionData: sessionBase,
            activeFilters: savedSessionData.lastActiveFilters || initialFilters,
            viewMode: savedSessionData.lastViewMode || 'timeline',
          })
        }
      },
      
      clearPersistedData: () => {
        userPreferencesPersistence.clear()
        sessionDataPersistence.clear()
        sessionBase = initialSessionData
        claimedFields.clear()
        set((state) => ({
          userPreferences: initialUserPreferences,
          sessionData: initialSessionData,
          uiState: { ...state.uiState, sidebarCollapsed: false }
        }))
      },
    }),
    {
      name: 'global-store',
    }
  )
)