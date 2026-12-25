import React, { useEffect, useCallback, useRef } from 'react'
import type { Core, Css } from 'cytoscape'
import { CausalPath } from '@/types'
import { motionMs } from '@/utils/motion'
import { panIntoView } from './nodeAboveSheet'
import { readGraphCanvasTheme, type GraphPalette } from './causalGraphPresentation'

export interface CausalPathHighlighterProps {
  cytoscapeInstance: Core | null
  highlightedPath: CausalPath | null
  currentStepIndex?: number
  showCumulativeStrength?: boolean
  animationDuration?: number
  onPathAnimationComplete?: () => void
}

// Only the style properties this component actually writes. Cytoscape models
// these as (already-optional) members of Css.Node / Css.Edge, so the style bags
// below stay assignable to Element#style() without a cast.
type NodeHighlightStyle = Pick<
  Css.Node,
  | 'background-color'
  | 'border-color'
  | 'border-width'
  | 'height'
  | 'opacity'
  | 'overlay-color'
  | 'overlay-opacity'
  | 'width'
  | 'z-index'
>

type EdgeHighlightStyle = Pick<
  Css.Edge,
  | 'line-color'
  | 'opacity'
  | 'overlay-color'
  | 'overlay-opacity'
  | 'target-arrow-color'
  | 'width'
  | 'z-index'
>

/**
 * Every style property the highlighter sets, and so the only ones it takes
 * off again. Removing every bypass (`removeStyle()`) also wiped the canvas's
 * zoom-scaled label sizing and the suggested links' styling.
 */
const PATH_STYLE_PROPERTIES = [
  'background-color',
  'border-color',
  'border-width',
  'height',
  'line-color',
  'opacity',
  'overlay-color',
  'overlay-opacity',
  'target-arrow-color',
  'width',
  'z-index'
].join(' ')

export interface PathHighlightStyle {
  node: {
    highlighted: NodeHighlightStyle
    current: NodeHighlightStyle
    visited: NodeHighlightStyle
    unvisited: NodeHighlightStyle
  }
  edge: {
    highlighted: EdgeHighlightStyle
    current: EdgeHighlightStyle
    visited: EdgeHighlightStyle
    unvisited: EdgeHighlightStyle
  }
}

/**
 * The path styles for a theme's palette. Built when a path is drawn (Cytoscape
 * cannot read CSS variables, so the colours are resolved then), from the same
 * palette as the rest of the graph: every state is at least 3:1 against the
 * canvas, and none is told apart by colour alone -- the current step is also
 * the largest and thickest, visited steps thicker than the ones ahead.
 */
function buildPathHighlightStyles(c: GraphPalette): PathHighlightStyle {
  return {
    node: {
      highlighted: {
        'background-color': c.highlightedFill,
        'border-color': c.highlightedBorder,
        'border-width': 4,
        'z-index': 100,
        'overlay-opacity': 0.2,
        'overlay-color': c.highlightedFill
      },
      current: {
        'background-color': c.pathCurrent,
        'border-color': c.highlightedBorder,
        'border-width': 5,
        'z-index': 150,
        'overlay-opacity': 0.3,
        'overlay-color': c.pathCurrent,
        'width': 'mapData(weight, 0, 1, 40, 80)',
        'height': 'mapData(weight, 0, 1, 40, 80)'
      },
      visited: {
        'background-color': c.pathVisited,
        'border-color': c.nodeBorder,
        'border-width': 3,
        'z-index': 80,
        'opacity': 1
      },
      unvisited: {
        'background-color': c.pathUnvisited,
        'border-color': c.nodeBorder,
        'border-width': 2,
        'z-index': 60,
        'opacity': 1
      }
    },
    edge: {
      highlighted: {
        'line-color': c.edgeHighlighted,
        'target-arrow-color': c.edgeHighlighted,
        'width': 'mapData(weight, 0, 1, 4, 12)',
        'opacity': 1,
        'z-index': 100,
        'overlay-opacity': 0.2,
        'overlay-color': c.edgeHighlighted
      },
      current: {
        'line-color': c.pathCurrent,
        'target-arrow-color': c.pathCurrent,
        'width': 'mapData(weight, 0, 1, 6, 16)',
        'opacity': 1,
        'z-index': 150,
        'overlay-opacity': 0.3,
        'overlay-color': c.pathCurrent
      },
      visited: {
        'line-color': c.pathVisited,
        'target-arrow-color': c.pathVisited,
        'width': 'mapData(weight, 0, 1, 3, 10)',
        'opacity': 1,
        'z-index': 80
      },
      unvisited: {
        'line-color': c.pathUnvisited,
        'target-arrow-color': c.pathUnvisited,
        'width': 'mapData(weight, 0, 1, 2, 6)',
        'opacity': 1,
        'z-index': 60
      }
    }
  }
}

export const CausalPathHighlighter: React.FC<CausalPathHighlighterProps> = ({
  cytoscapeInstance,
  highlightedPath,
  currentStepIndex = 0,
  showCumulativeStrength = true,
  animationDuration = 500,
  onPathAnimationComplete
}) => {
  const animationRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const previousPathRef = useRef<CausalPath | null>(null)
  // The elements the highlighter has styled, so that clearing touches only them.
  const styledIdsRef = useRef<Set<string>>(new Set())

  /**
   * The drawn edge from one event to another, if the graph has one.
   *
   * A path names its events by id and carries the link between each pair, but
   * not an edge id: the id belongs to the drawing, not to the path. The edge
   * is therefore found by its endpoints, comparing `data` values rather than
   * building a selector out of them (an id may contain selector syntax).
   */
  const findEdge = useCallback(
    (fromEventId: string, toEventId: string) => {
      if (!cytoscapeInstance) return null
      const match = cytoscapeInstance
        .edges()
        .filter(
          (edge) =>
            edge.data('source') === fromEventId && edge.data('target') === toEventId
        )
      return match.length > 0 ? match[0] ?? null : null
    },
    [cytoscapeInstance]
  )

  // Clear all path highlights: the classes and style properties this sets,
  // on the elements it set them on, and nothing else.
  const clearHighlights = useCallback(() => {
    if (!cytoscapeInstance || styledIdsRef.current.size === 0) return
    if (cytoscapeInstance.destroyed?.()) {
      styledIdsRef.current.clear()
      return
    }
    const ids = [...styledIdsRef.current]
    styledIdsRef.current.clear()
    cytoscapeInstance.batch(() => {
      for (const id of ids) {
        const element = cytoscapeInstance.getElementById(id)
        if (element.length === 0) continue
        element.removeClass([
          'path-highlighted',
          'path-current',
          'path-visited',
          'path-unvisited',
          'path-strength-indicator'
        ])
        element.removeStyle(PATH_STYLE_PROPERTIES)
      }
    })
  }, [cytoscapeInstance])

  // Record that an element was styled, so clearHighlights takes it off again.
  const track = useCallback((id: string) => {
    styledIdsRef.current.add(id)
  }, [])

  // Apply cumulative strength visualization
  const applyCumulativeStrength = useCallback((path: CausalPath) => {
    if (!cytoscapeInstance || !showCumulativeStrength) return

    let cumulativeStrength = 1.0

    path.events.forEach((eventId, index) => {
      const node = cytoscapeInstance.getElementById(eventId)
      if (node.length === 0) return

      // Calculate cumulative strength up to this point
      if (index > 0) {
        const relationship = path.relationships[index - 1]
        if (relationship) {
          cumulativeStrength *= relationship.weight * relationship.confidence
        }
      }

      // Apply strength-based styling
      const strengthOpacity = Math.max(0.3, cumulativeStrength)
      const strengthSize = 30 + (cumulativeStrength * 30) // 30-60px range

      track(eventId)
      node.style({
        'opacity': strengthOpacity,
        'width': strengthSize,
        'height': strengthSize
      })

      // Add strength indicator class
      node.addClass('path-strength-indicator')
    })

    // Apply strength-based edge styling
    path.relationships.forEach((relationship, index) => {
      const fromEventId = path.events[index]
      const toEventId = path.events[index + 1]
      if (!fromEventId || !toEventId) return

      const edge = findEdge(fromEventId, toEventId)
      if (!edge) return

      const strength = relationship.weight * relationship.confidence
      const strengthWidth = 2 + (strength * 8) // 2-10px range
      const strengthOpacity = Math.max(0.4, strength)

      track(edge.id())
      edge.style({
        'width': strengthWidth,
        'opacity': strengthOpacity
      })
    })
  }, [cytoscapeInstance, showCumulativeStrength, findEdge, track])

  // Highlight entire path
  const highlightPath = useCallback((path: CausalPath) => {
    if (!cytoscapeInstance) return
    const highlightStyles = buildPathHighlightStyles(readGraphCanvasTheme().colors)

    // Clear previous highlights
    clearHighlights()

    // Highlight all nodes in path
    path.events.forEach(eventId => {
      const node = cytoscapeInstance.getElementById(eventId)
      if (node.length > 0) {
        track(eventId)
        node.addClass('path-highlighted')
        node.style(highlightStyles.node.highlighted)
      }
    })

    // Highlight all edges in path
    path.relationships.forEach((_relationship, index) => {
      const fromEventId = path.events[index]
      const toEventId = path.events[index + 1]
      if (!fromEventId || !toEventId) return

      const edge = findEdge(fromEventId, toEventId)
      if (edge) {
        track(edge.id())
        edge.addClass('path-highlighted')
        edge.style(highlightStyles.edge.highlighted)
      }
    })

    // Apply cumulative strength visualization
    applyCumulativeStrength(path)

    // Fit view to show entire path
    const pathElements = cytoscapeInstance.elements().filter(ele => 
      ele.hasClass('path-highlighted')
    )
    
    if (pathElements.length > 0) {
      cytoscapeInstance.animate({
        fit: {
          eles: pathElements,
          padding: 50
        }
      }, {
        duration: motionMs(animationDuration)
      })
    }
  }, [cytoscapeInstance, clearHighlights, applyCumulativeStrength, animationDuration, findEdge, track])

  // Highlight path with step progression
  const highlightPathWithSteps = useCallback((path: CausalPath, stepIndex: number) => {
    if (!cytoscapeInstance) return
    const highlightStyles = buildPathHighlightStyles(readGraphCanvasTheme().colors)

    // Clear previous highlights
    clearHighlights()

    // Apply step-based highlighting
    path.events.forEach((eventId, index) => {
      const node = cytoscapeInstance.getElementById(eventId)
      if (node.length === 0) return
      track(eventId)

      if (index === stepIndex) {
        // Current step
        node.addClass('path-current')
        node.style(highlightStyles.node.current)
      } else if (index < stepIndex) {
        // Visited steps
        node.addClass('path-visited')
        node.style(highlightStyles.node.visited)
      } else {
        // Unvisited steps
        node.addClass('path-unvisited')
        node.style(highlightStyles.node.unvisited)
      }
    })

    // Apply step-based edge highlighting
    path.relationships.forEach((_relationship, index) => {
      const fromEventId = path.events[index]
      const toEventId = path.events[index + 1]
      if (!fromEventId || !toEventId) return

      const edge = findEdge(fromEventId, toEventId)
      if (!edge) return
      track(edge.id())

      if (index === stepIndex - 1 && stepIndex > 0) {
        // Current relationship (leading to current step)
        edge.addClass('path-current')
        edge.style(highlightStyles.edge.current)
      } else if (index < stepIndex - 1) {
        // Visited relationships
        edge.addClass('path-visited')
        edge.style(highlightStyles.edge.visited)
      } else {
        // Unvisited relationships
        edge.addClass('path-unvisited')
        edge.style(highlightStyles.edge.unvisited)
      }
    })

    // Apply cumulative strength visualization
    applyCumulativeStrength(path)

    // Focus on current step
    if (stepIndex < path.events.length) {
      const currentEventId = path.events[stepIndex]
      if (!currentEventId) return
      
      const currentNode = cytoscapeInstance.getElementById(currentEventId)
      
      if (currentNode.length > 0) {
        const zoom = Math.min(cytoscapeInstance.zoom() * 1.2, 2.0)
        // On a phone the panel is a sheet over the canvas, or lies over its middle: the middle of what it leaves.
        const pan = panIntoView(cytoscapeInstance, currentNode.position(), zoom)
        cytoscapeInstance.animate(pan ? { pan, zoom } : { center: { eles: currentNode }, zoom }, {
          duration: motionMs(animationDuration),
          complete: onPathAnimationComplete
        })
      }
    }
  }, [cytoscapeInstance, clearHighlights, applyCumulativeStrength, animationDuration, onPathAnimationComplete, findEdge, track])

  // Stop any ongoing animation
  const stopAnimation = useCallback(() => {
    if (animationRef.current) {
      clearTimeout(animationRef.current)
      animationRef.current = null
    }
  }, [])

  // Main effect to handle path highlighting
  useEffect(() => {
    if (!cytoscapeInstance) return

    // Stop any ongoing animation
    stopAnimation()

    if (!highlightedPath) {
      clearHighlights()
      return
    }

    // Check if this is a new path or step change
    const isNewPath = previousPathRef.current?.events[0] !== highlightedPath.events[0]
    
    if (isNewPath) {
      // New path - highlight entire path first, then focus on current step.
      // The timer is kept so that closing the explorer (or a newer path or
      // step) cancels it: untracked, it styled the graph again after the
      // highlighter had cleared it.
      highlightPath(highlightedPath)
      animationRef.current = setTimeout(() => {
        animationRef.current = null
        highlightPathWithSteps(highlightedPath, currentStepIndex)
      }, animationDuration)
    } else {
      // Same path, different step - animate transition
      highlightPathWithSteps(highlightedPath, currentStepIndex)
    }

    // Update previous path reference
    previousPathRef.current = highlightedPath

  }, [cytoscapeInstance, highlightedPath, currentStepIndex, highlightPath, highlightPathWithSteps, clearHighlights, stopAnimation, animationDuration])

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      stopAnimation()
      if (cytoscapeInstance) {
        clearHighlights()
      }
    }
  }, [cytoscapeInstance, clearHighlights, stopAnimation])

  // This component doesn't render anything - it only manages Cytoscape styling
  return null
}

export default CausalPathHighlighter
