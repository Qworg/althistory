import React, { useEffect, useCallback, useRef } from 'react'
import { Core } from 'cytoscape'
import { CausalSuggestion } from '@/types'
import { readGraphCanvasTheme } from './causalGraphPresentation'

/** Minimum time between restyles of the pulsing suggestion edges. */
const PULSE_FRAME_MS = 250
/** Length of one full pulse. */
const PULSE_PERIOD_MS = 2400

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

export interface CausalSuggestionOverlayProps {
  cytoscapeInstance: Core | null
  suggestions: CausalSuggestion[]
  onSuggestionClick?: (suggestion: CausalSuggestion) => void
  /**
   * The suggestion the pointer is over, with the middle of its edge on the
   * canvas (rendered coordinates), or null when it leaves.
   */
  onSuggestionHover?: (suggestion: CausalSuggestion | null, position?: { x: number; y: number }) => void
  showConfidenceLabels?: boolean
  animateSuggestions?: boolean
}

export interface SuggestionEdgeData {
  id: string
  source: string
  target: string
  suggestion: CausalSuggestion
  weight: number
  confidence: number
  isSuggestion: true
}

export const CausalSuggestionOverlay: React.FC<CausalSuggestionOverlayProps> = ({
  cytoscapeInstance,
  suggestions,
  onSuggestionClick,
  onSuggestionHover,
  showConfidenceLabels = true,
  animateSuggestions = true
}) => {
  const suggestionEdgeIds = useRef<Set<string>>(new Set())
  const animationRef = useRef<number | null>(null)
  // The suggestion edge under the pointer, so its readout can be taken down
  // when the edge goes or moves under it.
  const hoveredEdgeIdRef = useRef<string | null>(null)

  // The edges are redrawn when what they show changes, not whenever the
  // parent renders: the suggestions arrive as a new array on every render
  // (the hook filters them each time), and the handlers as new functions.
  const suggestionsRef = useRef(suggestions)
  suggestionsRef.current = suggestions
  const onSuggestionClickRef = useRef(onSuggestionClick)
  onSuggestionClickRef.current = onSuggestionClick
  const onSuggestionHoverRef = useRef(onSuggestionHover)
  onSuggestionHoverRef.current = onSuggestionHover
  const suggestionsKey = suggestions
    .map(s => `${s.id}:${s.cause_event_id}>${s.effect_event_id}:${s.confidence}:${s.suggested_weight}`)
    .join('|')

  // Define suggestion edge styles
  const getSuggestionEdgeStyle = useCallback((confidence: number) => {
    // Kept opaque enough that the line still meets 3:1 against the canvas;
    // width and the percentage label carry the confidence too.
    const opacity = Math.max(0.85, confidence)
    const width = 2 + (confidence * 4) // 2-6px range

    // Colour by confidence, from the graph palette (Cytoscape cannot read CSS variables)
    const palette = readGraphCanvasTheme().colors
    let color = palette.suggestionMinimal
    if (confidence >= 0.8) {
      color = palette.suggestionHigh
    } else if (confidence >= 0.6) {
      color = palette.suggestionMedium
    } else if (confidence >= 0.4) {
      color = palette.suggestionLow
    }

    return {
      'line-color': color,
      'target-arrow-color': color,
      'target-arrow-shape': 'triangle',
      'curve-style': 'bezier',
      'line-style': 'dashed',
      'line-dash-pattern': [6, 3],
      'width': width,
      'opacity': opacity,
      'z-index': 50,
      'overlay-opacity': 0.1,
      'overlay-color': color,
      'arrow-scale': 1.0
    }
  }, [])

  // Add suggestion edges to the graph
  const addSuggestionEdges = useCallback(() => {
    if (!cytoscapeInstance) return

    // Remove existing suggestion edges
    removeSuggestionEdges()

    // Add new suggestion edges
    suggestionsRef.current.forEach(suggestion => {
      const edgeId = `suggestion-${suggestion.id}`

      // Cytoscape throws on a second element with an id it already has, and
      // nothing above would catch it: a suggestion named twice is drawn once.
      if (suggestionEdgeIds.current.has(edgeId) || cytoscapeInstance.getElementById(edgeId).length > 0) {
        return
      }

      
      // Check if both nodes exist
      const sourceNode = cytoscapeInstance.getElementById(suggestion.cause_event_id)
      const targetNode = cytoscapeInstance.getElementById(suggestion.effect_event_id)
      
      if (sourceNode.length === 0 || targetNode.length === 0) {
        return // Skip if nodes don't exist
      }

      // Check if a real relationship already exists
      const existingEdge = cytoscapeInstance.edges().filter(edge => {
        const data = edge.data()
        return data.source === suggestion.cause_event_id && 
               data.target === suggestion.effect_event_id &&
               !data.isSuggestion
      })

      if (existingEdge.length > 0) {
        return // Skip if real relationship exists
      }

      // Create suggestion edge data
      const edgeData: SuggestionEdgeData = {
        id: edgeId,
        source: suggestion.cause_event_id,
        target: suggestion.effect_event_id,
        suggestion,
        weight: suggestion.suggested_weight,
        confidence: suggestion.confidence,
        isSuggestion: true
      }

      // Add edge to graph
      const edge = cytoscapeInstance.add({
        group: 'edges',
        data: edgeData
      })

      // Apply suggestion styling
      edge.style(getSuggestionEdgeStyle(suggestion.confidence))

      // Add confidence label if enabled
      if (showConfidenceLabels) {
        const theme = readGraphCanvasTheme()
        edge.style({
          'label': `${(suggestion.confidence * 100).toFixed(0)}%`,
          'font-size': '11px',
          'color': theme.inkSecondary,
          'text-background-color': theme.surface,
          'text-background-opacity': 0.9,
          'text-background-padding': '2px',
          'text-border-color': theme.line,
          'text-border-width': 1,
          'text-border-opacity': 0.5
        })
      }

      // Add to tracking set
      suggestionEdgeIds.current.add(edgeId)

      // Add event handlers
      edge.on('tap', () => {
        onSuggestionClickRef.current?.(suggestion)
      })

      edge.on('mouseover', () => {
        edge.style({
          'opacity': Math.min(1, suggestion.confidence + 0.3),
          'width': getSuggestionEdgeStyle(suggestion.confidence).width + 2,
          'z-index': 100
        })
        const middle = edge.renderedMidpoint()
        hoveredEdgeIdRef.current = edgeId
        onSuggestionHoverRef.current?.(suggestion, { x: middle.x, y: middle.y })
      })

      edge.on('mouseout', () => {
        edge.style(getSuggestionEdgeStyle(suggestion.confidence))
        hoveredEdgeIdRef.current = null
        onSuggestionHoverRef.current?.(null)
      })
    })

    // Animate suggestions if enabled
    if (animateSuggestions) {
      animateSuggestionEdges()
    }
  }, [cytoscapeInstance, suggestionsKey, getSuggestionEdgeStyle, showConfidenceLabels, animateSuggestions]) // eslint-disable-line react-hooks/exhaustive-deps

  // Remove suggestion edges from the graph
  const removeSuggestionEdges = useCallback(() => {
    if (!cytoscapeInstance) return

    // The edge under the pointer is going: so is what it showed.
    if (hoveredEdgeIdRef.current !== null) {
      hoveredEdgeIdRef.current = null
      onSuggestionHoverRef.current?.(null)
    }

    // Remove all suggestion edges
    suggestionEdgeIds.current.forEach(edgeId => {
      const edge = cytoscapeInstance.getElementById(edgeId)
      if (edge.length > 0) {
        edge.remove()
      }
    })

    // Clear tracking set
    suggestionEdgeIds.current.clear()

    // Stop animation
    if (animationRef.current !== null) {
      cancelAnimationFrame(animationRef.current)
      animationRef.current = null
    }
  }, [cytoscapeInstance])

  // Animate suggestion edges with a slow pulse. The animation is skipped for
  // viewers who ask for reduced motion, runs on requestAnimationFrame (so it
  // pauses in a background tab) at a coarse cadence rather than restyling
  // every frame, and stops itself once there are no suggestion edges left.
  const animateSuggestionEdges = useCallback(() => {
    if (!cytoscapeInstance || animationRef.current !== null) return
    if (prefersReducedMotion()) return
    if (suggestionEdgeIds.current.size === 0) return
    if (typeof requestAnimationFrame !== 'function') return

    let lastFrame = -Infinity
    const tick = (now: number) => {
      if (suggestionEdgeIds.current.size === 0) {
        animationRef.current = null
        return
      }
      if (now - lastFrame >= PULSE_FRAME_MS) {
        lastFrame = now
        const phase = (now / PULSE_PERIOD_MS) * 2 * Math.PI
        const restyle = () => {
          suggestionEdgeIds.current.forEach(edgeId => {
            const edge = cytoscapeInstance.getElementById(edgeId)
            if (edge.length > 0) {
              const data = edge.data() as SuggestionEdgeData
              const baseOpacity = Math.max(0.4, data.confidence)
              const pulseOpacity = baseOpacity + (Math.sin(phase) * 0.2)
              edge.style({
                'opacity': Math.max(0.2, Math.min(1, pulseOpacity))
              })
            }
          })
        }
        if (typeof cytoscapeInstance.batch === 'function') {
          cytoscapeInstance.batch(restyle)
        } else {
          restyle()
        }
      }
      animationRef.current = requestAnimationFrame(tick)
    }
    animationRef.current = requestAnimationFrame(tick)
  }, [cytoscapeInstance])

  // Stop animation
  const stopAnimation = useCallback(() => {
    if (animationRef.current !== null) {
      cancelAnimationFrame(animationRef.current)
      animationRef.current = null
    }
  }, [])

  // Update suggestions when they change
  useEffect(() => {
    if (cytoscapeInstance) {
      addSuggestionEdges()
    }

    return () => {
      removeSuggestionEdges()
    }
  }, [cytoscapeInstance, addSuggestionEdges, removeSuggestionEdges])

  // A suggestion edge goes with its end when that node is removed (a filter,
  // a refetch); when the node comes back, so does the edge. Checked once
  // after a run of additions, and redrawn only if one is missing.
  useEffect(() => {
    const cy = cytoscapeInstance
    if (!cy || typeof cy.on !== 'function') return
    let pending: ReturnType<typeof setTimeout> | null = null
    const restore = () => {
      pending = null
      const missing = suggestionsRef.current.some(suggestion =>
        cy.getElementById(`suggestion-${suggestion.id}`).length === 0 &&
        cy.getElementById(suggestion.cause_event_id).length > 0 &&
        cy.getElementById(suggestion.effect_event_id).length > 0 &&
        // Not one a real link has since replaced (never drawn, by design)
        !cy.getElementById(suggestion.cause_event_id).edgesTo(cy.getElementById(suggestion.effect_event_id))
          .some(edge => !edge.data('isSuggestion'))
      )
      if (missing) addSuggestionEdges()
    }
    const onNodeAdded = () => {
      if (pending === null) pending = setTimeout(restore, 0)
    }
    cy.on('add', 'node', onNodeAdded)
    return () => {
      if (pending !== null) clearTimeout(pending)
      cy.off('add', 'node', onNodeAdded)
    }
  }, [cytoscapeInstance, addSuggestionEdges])

  // The readout sits where the edge was: a pan or a zoom moves the edge from
  // under it, and an edge removed with its node (a filter, a refetch) leaves it
  // pointing at nothing. Either takes it down.
  useEffect(() => {
    const cy = cytoscapeInstance
    if (!cy || typeof cy.on !== 'function') return
    const clear = () => {
      if (hoveredEdgeIdRef.current === null) return
      hoveredEdgeIdRef.current = null
      onSuggestionHoverRef.current?.(null)
    }
    const onEdgeRemoved = (event: { target: { id: () => string } }) => {
      if (event.target.id() === hoveredEdgeIdRef.current) clear()
    }
    cy.on('viewport', clear)
    cy.on('remove', 'edge', onEdgeRemoved)
    return () => {
      cy.off('viewport', clear)
      cy.off('remove', 'edge', onEdgeRemoved)
    }
  }, [cytoscapeInstance])

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      stopAnimation()
      if (cytoscapeInstance) {
        removeSuggestionEdges()
      }
    }
  }, [cytoscapeInstance, stopAnimation, removeSuggestionEdges])

  // This component doesn't render anything - it only manages Cytoscape styling
  return null
}

export default CausalSuggestionOverlay