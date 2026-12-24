import { useState, useCallback, useRef, useEffect, useMemo } from 'react'
import { CausalSuggestion, CausalRelationship, CausalRelationshipData, Event } from '@/types'
import { useGlobalStore } from '@/stores/globalStore'
import { reportApiError } from '@/services/rateLimitNotice'
import { APIError, apiClient } from '@/services/api'
import { useActiveGraphId } from '@/hooks/useGraphs'
import { useCreateCausalLink } from '@/hooks/useAPI'
import { linkName, useGraphEditHistory } from '@/hooks/useGraphEditHistory'
import { isTemporalInversion } from '@/utils/causalOrder'
import { compareInstants, toInstant } from '@althistory/calendar'

export interface SuggestionFeedback {
  rating: 'helpful' | 'not_helpful' | 'needs_improvement'
  comment?: string
  improvementSuggestion?: string
}

export interface SuggestionWithState extends CausalSuggestion {
  isVisible: boolean
  isProcessing: boolean
  userFeedback?: SuggestionFeedback
  displayPosition?: { x: number; y: number }
  isAccepted?: boolean
  isRejected?: boolean
}

export interface SuggestionFilters {
  minConfidence: number
  maxSuggestions: number
  includeProcessed: boolean
  sortBy: 'confidence' | 'weight' | 'timestamp'
  sortOrder: 'asc' | 'desc'
}

export interface SuggestionStats {
  total: number
  visible: number
  hidden: number
  accepted: number
  rejected: number
  avgConfidence: number
  highConfidenceCount: number
}

/**
 * The graph the suggestions are about: its events and its links, as the view
 * that shows them already has them (its React Query data).
 *
 * Not a copy in the global store: the one it had was never filled from the
 * server, so the panel found no event to show and accepting failed with
 * "Referenced events not found". The store holds none now (#95).
 */
export interface SuggestionGraph {
  events: readonly Event[]
  causalRelationships: readonly CausalRelationship[]
}

/** The most suggestions one request asks the server for. */
const SUGGESTION_REQUEST_LIMIT = 50

const linkKey = (causeId: string, effectId: string) => `${causeId}\u0000${effectId}`

/**
 * The causal link suggestions for one event, and the one place that acts on
 * them: loading, accepting, rejecting and feedback all go through here. The
 * panel and the canvas overlay only show what this holds. (Accept used to
 * live in both the panel and this hook, so each accept created the link twice.)
 */
export const useCausalSuggestions = (graph: SuggestionGraph, initialFilters?: Partial<SuggestionFilters>) => {
  const [suggestions, setSuggestions] = useState<SuggestionWithState[]>([])
  const [filters, setFilters] = useState<SuggestionFilters>({
    minConfidence: 0.3,
    maxSuggestions: 10,
    includeProcessed: false,
    sortBy: 'confidence',
    sortOrder: 'desc',
    ...initialFilters
  })

  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lastFocusEventId, setLastFocusEventId] = useState<string | null>(null)
  // The suggestion rejected last, while it can still be taken back.
  const [recentlyRejected, setRecentlyRejected] = useState<SuggestionWithState | null>(null)

  const feedbackCache = useRef<Map<string, SuggestionFeedback>>(new Map())
  const addError = useGlobalStore(state => state.addError)
  // Accepting saves through the app's mutation, which has the links read again
  const { mutateAsync: createLink } = useCreateCausalLink()
  const { recordedIn } = useGraphEditHistory()
  const { events, causalRelationships } = graph

  // Everything held here is about one graph: the tab's open one. A request is
  // sent for the graph it was made in, and what comes back after the tab has
  // opened another graph is dropped (a branch has the same event ids, so a
  // stale answer would look like the new graph's).
  const graphId = useActiveGraphId()
  const graphIdRef = useRef(graphId)
  graphIdRef.current = graphId
  // Bumped when the graph changes: an action started before then no longer
  // touches what is shown.
  const generationRef = useRef(0)

  const eventsById = useMemo(() => {
    const index = new Map<string, Event>()
    for (const event of events) index.set(event.id, event)
    return index
  }, [events])

  // Read at the moment of an action, so the actions keep one identity.
  const graphRef = useRef({ eventsById, causalRelationships })
  graphRef.current = { eventsById, causalRelationships }
  const filtersRef = useRef(filters)
  filtersRef.current = filters

  // Calculate suggestion statistics
  const calculateStats = useCallback((): SuggestionStats => {
    const total = suggestions.length
    const visible = suggestions.filter(s => s.isVisible).length
    const hidden = suggestions.filter(s => !s.isVisible).length
    const accepted = suggestions.filter(s => s.isAccepted).length
    const rejected = suggestions.filter(s => s.isRejected).length
    const avgConfidence = suggestions.length > 0
      ? suggestions.reduce((sum, s) => sum + s.confidence, 0) / suggestions.length
      : 0
    const highConfidenceCount = suggestions.filter(s => s.confidence >= 0.8).length

    return {
      total,
      visible,
      hidden,
      accepted,
      rejected,
      avgConfidence,
      highConfidenceCount
    }
  }, [suggestions])

  // Filter and sort suggestions
  const getFilteredSuggestions = useCallback((): SuggestionWithState[] => {
    const filtered = suggestions.filter(suggestion => {
      // Confidence filter
      if (suggestion.confidence < filters.minConfidence) return false

      // Processed filter
      if (!filters.includeProcessed && (suggestion.isAccepted || suggestion.isRejected)) {
        return false
      }

      // Only a link between two events the view shows: one whose other end is
      // filtered out could be neither drawn nor described.
      if (!eventsById.has(suggestion.cause_event_id) || !eventsById.has(suggestion.effect_event_id)) {
        return false
      }

      return true
    })

    // Sort suggestions
    filtered.sort((a, b) => {
      let comparison = 0

      switch (filters.sortBy) {
        case 'confidence':
          comparison = a.confidence - b.confidence
          break
        case 'weight':
          comparison = a.suggested_weight - b.suggested_weight
          break
        case 'timestamp': {
          // Sort by cause event timestamp as proxy
          const aEvent = eventsById.get(a.cause_event_id)
          const bEvent = eventsById.get(b.cause_event_id)
          if (aEvent && bEvent) {
            comparison = compareInstants(toInstant(aEvent.timestamp), toInstant(bEvent.timestamp))
          }
          break
        }
      }

      return filters.sortOrder === 'desc' ? -comparison : comparison
    })

    // Limit results
    return filtered.slice(0, filters.maxSuggestions)
  }, [suggestions, filters, eventsById])

  // The graph and event the suggestions shown were loaded for.
  const loadedForRef = useRef<string | null>(null)
  const hasLoadedRef = useRef(false)
  // The request in flight: a newer one (another event) supersedes it.
  const requestRef = useRef<AbortController | null>(null)
  // The suggestions being accepted, and those accepted: each is sent to the
  // server once. Kept across loads (a reload while an accept is in flight
  // shows it still in flight, rather than offering it to be made again);
  // replaced only when the graph changes.
  const pendingRef = useRef<Set<string>>(new Set())
  const acceptedRef = useRef<Set<string>>(new Set())
  // Each rejection being saved, resolving to whether it was: an undo waits for
  // it, and a reload keeps the pair hidden meanwhile.
  const rejectionsRef = useRef<Map<string, Promise<boolean>>>(new Map())
  // The rejections being taken back.
  const undoingRef = useRef<Set<string>>(new Set())

  useEffect(() => () => requestRef.current?.abort(), [])

  // Another graph opened: nothing held is about it.
  const shownGraphRef = useRef(graphId)
  useEffect(() => {
    if (shownGraphRef.current === graphId) return
    shownGraphRef.current = graphId
    generationRef.current++
    requestRef.current?.abort()
    requestRef.current = null
    pendingRef.current = new Set()
    acceptedRef.current = new Set()
    rejectionsRef.current = new Map()
    feedbackCache.current = new Map()
    loadedForRef.current = null
    hasLoadedRef.current = false
    setSuggestions([])
    setLastFocusEventId(null)
    setRecentlyRejected(null)
    setError(null)
    setIsLoading(false)
  }, [graphId])

  /** The suggestions for an event, from the server, with the state this keeps for them. */
  const fetchSuggestions = useCallback(async (eventId: string, signal: AbortSignal): Promise<SuggestionWithState[]> => {
    const raw = await apiClient.causal.getSuggestions(eventId, signal, { graphId: graphIdRef.current }, {
      minConfidence: filtersRef.current.minConfidence,
      limit: SUGGESTION_REQUEST_LIMIT,
    })
    return raw.map(suggestion => {
      const accepted = acceptedRef.current.has(suggestion.id)
      // A rejection still on its way to the server (which would leave the
      // pair out once it has it) stays rejected here.
      const rejected = rejectionsRef.current.has(suggestion.id)
      return {
        ...suggestion,
        isVisible: (!accepted && !rejected) || filtersRef.current.includeProcessed,
        isProcessing: pendingRef.current.has(suggestion.id),
        userFeedback: feedbackCache.current.get(suggestion.id),
        isAccepted: accepted,
        isRejected: rejected
      }
    })
  }, [])

  // Load suggestions for a specific event
  const loadSuggestions = useCallback(async (eventId: string, force = false) => {
    const key = `${graphIdRef.current ?? ''}\u0000${eventId}`
    // Not again for the same event of the same graph, unless forced.
    if (!force && loadedForRef.current === key && hasLoadedRef.current) {
      return
    }

    requestRef.current?.abort()
    const request = new AbortController()
    requestRef.current = request

    setIsLoading(true)
    setError(null)
    setLastFocusEventId(eventId)
    if (loadedForRef.current !== key) setRecentlyRejected(null)

    try {
      const loaded = await fetchSuggestions(eventId, request.signal)
      if (request.signal.aborted) return
      setSuggestions(loaded)
      loadedForRef.current = key
      hasLoadedRef.current = true
    } catch (err) {
      if (request.signal.aborted) return
      const errorMessage = err instanceof Error ? err.message : 'Failed to load suggestions'
      setError(errorMessage)
      reportApiError(null, err, 'network', addError)
      hasLoadedRef.current = false
    } finally {
      if (requestRef.current === request) {
        requestRef.current = null
        setIsLoading(false)
      }
    }
  }, [addError, fetchSuggestions])

  // Accept a suggestion and create causal relationship
  const acceptSuggestion = useCallback(async (suggestion: CausalSuggestion) => {
    // One request per suggestion: a second click while it is saving, or after
    // it was made, does nothing.
    const pending = pendingRef.current
    const accepted = acceptedRef.current
    if (pending.has(suggestion.id) || accepted.has(suggestion.id)) return undefined
    pending.add(suggestion.id)
    const generation = generationRef.current
    // The graph the suggestion was made in: the link goes there.
    const madeIn = graphIdRef.current
    const stillShown = () => generation === generationRef.current
    setSuggestions(prev => prev.map(s =>
      s.id === suggestion.id ? { ...s, isProcessing: true } : s
    ))

    try {
      const { eventsById: known, causalRelationships: links } = graphRef.current
      // Check if relationship already exists
      const existing = new Set(links.map(rel => linkKey(rel.cause_event_id, rel.effect_event_id)))
      if (existing.has(linkKey(suggestion.cause_event_id, suggestion.effect_event_id))) {
        throw new Error('Causal relationship already exists between these events')
      }

      // Validate temporal ordering
      const causeEvent = known.get(suggestion.cause_event_id)
      const effectEvent = known.get(suggestion.effect_event_id)

      if (!causeEvent || !effectEvent) {
        throw new Error('Referenced events not found')
      }

      // The rule the whole project uses: a cause may not follow its effect,
      // but it may happen at the same moment.
      if (isTemporalInversion(toInstant(causeEvent.timestamp), toInstant(effectEvent.timestamp))) {
        throw new Error('Cause event must not occur after the effect event')
      }

      // The suggestion's own strength, confidence and type, and its reasoning
      // as the link's evidence (which the server requires).
      const relationshipData: CausalRelationshipData = {
        weight: suggestion.suggested_weight,
        evidence: suggestion.reasoning || 'Suggested from the timing and the actors of the two events',
        confidence: suggestion.confidence,
        relationship_type: suggestion.relationship_type
      }

      // Through the app's mutation, which has the graph's links read again
      const newRelationship = await createLink({
        causeId: suggestion.cause_event_id,
        effectId: suggestion.effect_event_id,
        relationship: relationshipData,
        ...(madeIn ? { graphId: madeIn } : {})
      })
      recordedIn(madeIn).linkCreated(newRelationship, linkName(causeEvent.description, effectEvent.description))

      pending.delete(suggestion.id)
      accepted.add(suggestion.id)
      // Mark suggestion as accepted
      if (stillShown()) {
        setSuggestions(prev => prev.map(s =>
          s.id === suggestion.id
            ? { ...s, isProcessing: false, isAccepted: true, isVisible: filtersRef.current.includeProcessed }
            : s
        ))
      }

      return newRelationship

    } catch (err) {
      pending.delete(suggestion.id)
      if (stillShown()) {
        const errorMessage = err instanceof Error ? err.message : 'Failed to accept suggestion'
        setError(errorMessage)
        // Remove processing state: it can be tried again.
        setSuggestions(prev => prev.map(s =>
          s.id === suggestion.id ? { ...s, isProcessing: false } : s
        ))
      }
      reportApiError(null, err, 'validation', addError)

      throw err
    }
  }, [addError, createLink, recordedIn])

  /**
   * Send what the person said to the server, to the graph it was said in.
   * Resolves to whether it was saved; a failure is reported, not thrown.
   */
  const sendFeedback = useCallback((suggestion: CausalSuggestion, feedback: { rejected?: boolean } & Partial<SuggestionFeedback>): Promise<boolean> => {
    return apiClient.causal
      .sendSuggestionFeedback({
        causeEventId: suggestion.cause_event_id,
        effectEventId: suggestion.effect_event_id,
        ...(feedback.rejected ? { rejected: true } : {}),
        ...(feedback.rating ? { rating: feedback.rating } : {}),
        ...(feedback.comment?.trim() ? { comment: feedback.comment.trim() } : {}),
        ...(feedback.improvementSuggestion?.trim() ? { improvementSuggestion: feedback.improvementSuggestion.trim() } : {}),
      }, { graphId: graphIdRef.current })
      .then(() => true, err => {
        reportApiError(
          feedback.rejected
            ? 'The rejection could not be saved, so this link may be suggested again'
            : 'Your feedback on the suggestion could not be saved',
          err,
          'network',
          addError
        )
        return false
      })
  }, [addError])

  // Reject a suggestion: it leaves the view, and the server is told, so it is
  // not suggested again for this graph (Req 12.4). Not one being accepted, or
  // accepted: the link is being made, and rejecting it then would hide a link
  // the graph has.
  const rejectSuggestion = useCallback((suggestion: CausalSuggestion, reason?: string) => {
    if (pendingRef.current.has(suggestion.id) || acceptedRef.current.has(suggestion.id)) return
    // The rating and comments given before stay as they were: the server keeps
    // them with the rejection (and after it is taken back), and the reason is
    // kept as the pair's comment, not as a rating nobody gave.
    setSuggestions(prev => prev.map(s =>
      s.id === suggestion.id
        ? { ...s, isRejected: true, isVisible: filtersRef.current.includeProcessed }
        : s
    ))
    setRecentlyRejected({ ...suggestion, isVisible: false, isProcessing: false, isRejected: true })
    rejectionsRef.current.set(
      suggestion.id,
      sendFeedback(suggestion, { rejected: true, ...(reason ? { comment: reason } : {}) })
    )
  }, [sendFeedback])

  /**
   * Take a rejection back: the suggestion is shown again, and the server
   * forgets the pair's feedback, so it can be suggested again. Resolves to
   * whether it was undone.
   */
  const undoRejection = useCallback(async (suggestion: CausalSuggestion): Promise<boolean> => {
    // One at a time: a second click while it is being taken back does nothing.
    if (undoingRef.current.has(suggestion.id)) return false
    undoingRef.current.add(suggestion.id)
    const generation = generationRef.current
    const scope = graphIdRef.current
    try {
      const saving = rejectionsRef.current.get(suggestion.id)
      // A rejection that was never saved has nothing to take back.
      if (await (saving ?? Promise.resolve(true))) {
        try {
          // The rejection only: a rating and comments on the pair stay.
          await apiClient.causal.removeSuggestionFeedback(suggestion.cause_event_id, suggestion.effect_event_id, { graphId: scope })
        } catch (err) {
          // Already taken back is what was asked for. Anything else leaves the
          // rejection, and the Undo, where they were, to be tried again.
          if (!(err instanceof APIError && err.status === 404)) {
            reportApiError('The rejection could not be undone', err, 'network', addError)
            return false
          }
        }
      }
      if (generation !== generationRef.current) return true
      rejectionsRef.current.delete(suggestion.id)
      setRecentlyRejected(current => (current?.id === suggestion.id ? null : current))
      setSuggestions(prev => prev.map(s =>
        s.id === suggestion.id ? { ...s, isRejected: false, isVisible: true } : s
      ))
      return true
    } finally {
      undoingRef.current.delete(suggestion.id)
    }
  }, [addError])

  // Hide a suggestion temporarily
  const hideSuggestion = useCallback((suggestion: CausalSuggestion) => {
    setSuggestions(prev => prev.map(s =>
      s.id === suggestion.id ? { ...s, isVisible: false } : s
    ))
  }, [])

  // Show a hidden suggestion
  const showSuggestion = useCallback((suggestion: CausalSuggestion) => {
    setSuggestions(prev => prev.map(s =>
      s.id === suggestion.id ? { ...s, isVisible: true } : s
    ))
  }, [])

  // Show all hidden suggestions
  const showAllSuggestions = useCallback(() => {
    setSuggestions(prev => prev.map(s => ({ ...s, isVisible: true })))
  }, [])

  // Hide all suggestions
  const hideAllSuggestions = useCallback(() => {
    setSuggestions(prev => prev.map(s => ({ ...s, isVisible: false })))
  }, [])

  // Add feedback to a suggestion, and send it to the server
  const addFeedback = useCallback((suggestion: CausalSuggestion, feedback: SuggestionFeedback) => {
    // Cache feedback
    feedbackCache.current.set(suggestion.id, feedback)

    // Update suggestion state
    setSuggestions(prev => prev.map(s =>
      s.id === suggestion.id ? { ...s, userFeedback: feedback } : s
    ))
    void sendFeedback(suggestion, feedback)
  }, [sendFeedback])

  // Clear all suggestions. An accept in flight stays in flight (it is not
  // offered again when the suggestions come back).
  const clearSuggestions = useCallback(() => {
    requestRef.current?.abort()
    requestRef.current = null
    setIsLoading(false)
    setSuggestions([])
    setLastFocusEventId(null)
    setRecentlyRejected(null)
    setError(null)
    loadedForRef.current = null
    hasLoadedRef.current = false
  }, [])

  // Update filters
  const updateFilters = useCallback((newFilters: Partial<SuggestionFilters>) => {
    setFilters(prev => ({ ...prev, ...newFilters }))
  }, [])

  // Bulk accept suggestions above confidence threshold
  const bulkAcceptByConfidence = useCallback(async (minConfidence: number) => {
    const toAccept = suggestions.filter(s =>
      s.confidence >= minConfidence &&
      s.isVisible &&
      !s.isAccepted &&
      !s.isRejected &&
      !s.isProcessing
    )

    const results = await Promise.allSettled(
      toAccept.map(suggestion => acceptSuggestion(suggestion))
    )

    const successful = results.filter(r => r.status === 'fulfilled').length
    const failed = results.filter(r => r.status === 'rejected').length

    return { successful, failed, total: toAccept.length }
  }, [suggestions, acceptSuggestion])

  // Bulk reject suggestions below confidence threshold
  const bulkRejectByConfidence = useCallback((maxConfidence: number, reason?: string) => {
    const toReject = suggestions.filter(s =>
      s.confidence <= maxConfidence &&
      s.isVisible &&
      !s.isAccepted &&
      !s.isRejected &&
      !s.isProcessing
    )

    toReject.forEach(suggestion => {
      rejectSuggestion(suggestion, reason)
    })

    return toReject.length
  }, [suggestions, rejectSuggestion])

  // Get suggestions for a specific event pair
  const getSuggestionsForEventPair = useCallback((causeEventId: string, effectEventId: string) => {
    return suggestions.filter(s =>
      s.cause_event_id === causeEventId && s.effect_event_id === effectEventId
    )
  }, [suggestions])

  // Check if a suggestion exists for an event pair
  const hasSuggestionForEventPair = useCallback((causeEventId: string, effectEventId: string) => {
    return suggestions.some(s =>
      s.cause_event_id === causeEventId && s.effect_event_id === effectEventId
    )
  }, [suggestions])

  // Track previous causalRelationships length to detect actual changes
  const prevRelationshipsLengthRef = useRef(causalRelationships.length)

  // Refresh quietly when the graph's links change (the server leaves out a
  // pair that is linked now), not on the first load or a change of event.
  useEffect(() => {
    const relationshipsChanged = prevRelationshipsLengthRef.current !== causalRelationships.length
    prevRelationshipsLengthRef.current = causalRelationships.length

    if (relationshipsChanged && lastFocusEventId && hasLoadedRef.current) {
      const refresh = new AbortController()
      const generation = generationRef.current
      const timeoutId = setTimeout(() => {
        fetchSuggestions(lastFocusEventId, refresh.signal)
          .then(loaded => {
            if (refresh.signal.aborted || generation !== generationRef.current) return
            // What was rejected or accepted meanwhile stays so.
            setSuggestions(prev => {
              const settled = new Map(prev.filter(s => s.isRejected || s.isAccepted).map(s => [s.id, s]))
              return loaded.map(s => settled.get(s.id) ?? s)
            })
          })
          .catch(err => {
            if (!refresh.signal.aborted) console.error('Failed to refresh suggestions:', err)
          })
      }, 1000)

      return () => {
        clearTimeout(timeoutId)
        refresh.abort()
      }
    }
  }, [causalRelationships.length, lastFocusEventId, fetchSuggestions])

  return {
    // State
    suggestions: getFilteredSuggestions(),
    allSuggestions: suggestions,
    filters,
    isLoading,
    error,
    stats: calculateStats(),
    recentlyRejected,

    // Actions
    loadSuggestions,
    acceptSuggestion,
    rejectSuggestion,
    undoRejection,
    hideSuggestion,
    showSuggestion,
    showAllSuggestions,
    hideAllSuggestions,
    addFeedback,
    clearSuggestions,
    updateFilters,

    // Bulk operations
    bulkAcceptByConfidence,
    bulkRejectByConfidence,

    // Utilities
    getSuggestionsForEventPair,
    hasSuggestionForEventPair
  }
}

export default useCausalSuggestions
