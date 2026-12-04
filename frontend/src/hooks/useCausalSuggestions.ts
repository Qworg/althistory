import { useState, useCallback, useRef, useEffect, useMemo } from 'react'
import { CausalSuggestion, CausalRelationship, CausalRelationshipData, Event } from '@/types'
import { useGlobalStore } from '@/stores/globalStore'
import { reportApiError } from '@/services/rateLimitNotice'
import { apiClient } from '@/services/api'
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
 * Not the global store's `events` and `causalRelationships`: nothing fills
 * those from the server, so the panel found no event to show and accepting
 * failed with "Referenced events not found" (#95).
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

  const feedbackCache = useRef<Map<string, SuggestionFeedback>>(new Map())
  const addError = useGlobalStore(state => state.addError)
  const { events, causalRelationships } = graph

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

  // Ref to track if suggestions have been loaded (avoids dependency on suggestions.length)
  const hasLoadedRef = useRef(false)
  // The request in flight: a newer one (another event) supersedes it.
  const requestRef = useRef<AbortController | null>(null)
  // The suggestions being accepted, or accepted: each is sent to the server once.
  const settlingRef = useRef<Set<string>>(new Set())

  useEffect(() => () => requestRef.current?.abort(), [])

  /** The suggestions for an event, from the server, with the state this keeps for them. */
  const fetchSuggestions = useCallback(async (eventId: string, signal: AbortSignal): Promise<SuggestionWithState[]> => {
    const raw = await apiClient.causal.getSuggestions(eventId, signal, undefined, {
      minConfidence: filtersRef.current.minConfidence,
      limit: SUGGESTION_REQUEST_LIMIT,
    })
    return raw.map(suggestion => ({
      ...suggestion,
      isVisible: true,
      isProcessing: false,
      userFeedback: feedbackCache.current.get(suggestion.id),
      isAccepted: false,
      isRejected: false
    }))
  }, [])

  // Load suggestions for a specific event
  const loadSuggestions = useCallback(async (eventId: string, force = false) => {
    // Don't reload if same event and not forced (use ref to avoid dependency cycle)
    if (!force && lastFocusEventId === eventId && hasLoadedRef.current) {
      return
    }

    requestRef.current?.abort()
    const request = new AbortController()
    requestRef.current = request

    setIsLoading(true)
    setError(null)
    setLastFocusEventId(eventId)

    try {
      const loaded = await fetchSuggestions(eventId, request.signal)
      if (request.signal.aborted) return
      settlingRef.current = new Set()
      setSuggestions(loaded)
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
  }, [lastFocusEventId, addError, fetchSuggestions])

  // Accept a suggestion and create causal relationship
  const acceptSuggestion = useCallback(async (suggestion: CausalSuggestion) => {
    // One request per suggestion: a second click while it is saving, or after
    // it was made, does nothing.
    if (settlingRef.current.has(suggestion.id)) return undefined
    settlingRef.current.add(suggestion.id)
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

      const newRelationship = await apiClient.causal.createLink(
        suggestion.cause_event_id,
        suggestion.effect_event_id,
        relationshipData
      )

      // Mark suggestion as accepted
      setSuggestions(prev => prev.map(s =>
        s.id === suggestion.id
          ? { ...s, isProcessing: false, isAccepted: true, isVisible: filtersRef.current.includeProcessed }
          : s
      ))

      return newRelationship

    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Failed to accept suggestion'
      setError(errorMessage)
      reportApiError(null, err, 'validation', addError)

      // Remove processing state
      settlingRef.current.delete(suggestion.id)
      setSuggestions(prev => prev.map(s =>
        s.id === suggestion.id ? { ...s, isProcessing: false } : s
      ))

      throw err
    }
  }, [addError])

  /** Send what the person said to the server; a failure is reported, not thrown. */
  const sendFeedback = useCallback((suggestion: CausalSuggestion, feedback: { rejected?: boolean } & Partial<SuggestionFeedback>) => {
    apiClient.causal
      .sendSuggestionFeedback({
        causeEventId: suggestion.cause_event_id,
        effectEventId: suggestion.effect_event_id,
        ...(feedback.rejected ? { rejected: true } : {}),
        ...(feedback.rating ? { rating: feedback.rating } : {}),
        ...(feedback.comment?.trim() ? { comment: feedback.comment.trim() } : {}),
        ...(feedback.improvementSuggestion?.trim() ? { improvementSuggestion: feedback.improvementSuggestion.trim() } : {}),
      })
      .catch(err => {
        reportApiError(
          feedback.rejected
            ? 'The rejection could not be saved, so this link may be suggested again'
            : 'Your feedback on the suggestion could not be saved',
          err,
          'network',
          addError
        )
      })
  }, [addError])

  // Reject a suggestion: it leaves the view, and the server is told, so it is
  // not suggested again for this graph (Req 12.4).
  const rejectSuggestion = useCallback((suggestion: CausalSuggestion, reason?: string) => {
    setSuggestions(prev => prev.map(s =>
      s.id === suggestion.id
        ? {
            ...s,
            isRejected: true,
            isVisible: filtersRef.current.includeProcessed,
            userFeedback: reason ? {
              rating: 'not_helpful' as const,
              comment: reason
            } : s.userFeedback
          }
        : s
    ))
    sendFeedback(suggestion, { rejected: true, ...(reason ? { comment: reason } : {}) })
  }, [sendFeedback])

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
    sendFeedback(suggestion, feedback)
  }, [sendFeedback])

  // Clear all suggestions
  const clearSuggestions = useCallback(() => {
    settlingRef.current = new Set()
    requestRef.current?.abort()
    requestRef.current = null
    setIsLoading(false)
    setSuggestions([])
    setLastFocusEventId(null)
    setError(null)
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
      !s.isRejected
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
      const timeoutId = setTimeout(() => {
        fetchSuggestions(lastFocusEventId, refresh.signal)
          .then(loaded => {
            if (refresh.signal.aborted) return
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

    // Actions
    loadSuggestions,
    acceptSuggestion,
    rejectSuggestion,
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
