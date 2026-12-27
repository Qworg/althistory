import React, { useEffect, useCallback, useRef } from 'react'
import type { Core, Css, EventObject } from 'cytoscape'
import { CausalPath } from '@/types'
import { motionMs } from '@/utils/motion'
import type { Covered } from './nodeAboveSheet'
import { isPreviewLayout } from '@/utils/layoutManagerUtils'
import { fitBeside, readGraphCanvasTheme, type GraphPalette } from './causalGraphPresentation'

export interface CausalPathHighlighterProps {
  cytoscapeInstance: Core | null
  highlightedPath: CausalPath | null
  currentStepIndex?: number
  showCumulativeStrength?: boolean
  animationDuration?: number
  onPathAnimationComplete?: () => void
  /** The pixels of the canvas something covers from its edges: the path is fitted into the rest. */
  covered?: () => Covered
}

const NOTHING_COVERED = (): Covered => ({ right: 0, bottom: 0 })
/** Space left around a fitted path (px): its labels hang under the nodes. */
const PATH_FIT_PADDING = 60
/** Where a panel or a sheet leaves less than this (px), a path that would be drawn smaller than... */
const SMALL_ROOM_PX = 280
/** ...this has its current step shown instead, at this size. */
const STEP_ZOOM = 0.5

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
  onPathAnimationComplete,
  covered = NOTHING_COVERED
}) => {
  // The view as it was when the first path was shown, to go back to.
  const viewBeforeRef = useRef<{ zoom: number; pan: { x: number; y: number } } | null>(null)
  const animationRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const previousPathRef = useRef<CausalPath | null>(null)
  const stepRef = useRef(currentStepIndex)
  stepRef.current = currentStepIndex
  // Whether the view follows the steps, the path being too long for the room there is.
  const followsStepsRef = useRef(false)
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

  /**
   * Bring the whole path into view, clear of the panel that lists it. On a
   * small screen little is left of the canvas: a path too long for that is
   * followed step by step, as whole it would be a row of dots.
   */
  const fitPath = useCallback((path: CausalPath) => {
    if (!cytoscapeInstance) return
    const onPath = new Set(path.events)
    const nodes = cytoscapeInstance.nodes().filter((node) => onPath.has(node.id()))
    if (nodes.length === 0) return
    const size = { width: cytoscapeInstance.width(), height: cytoscapeInstance.height() }
    const over = covered()
    let view = fitBeside(nodes.boundingBox({ includeLabels: false }), size, over, PATH_FIT_PADDING)
    const isCovered = over.right > 0 || over.bottom > 0
    const room = Math.min(size.width - over.right, size.height - over.bottom - (over.top ?? 0))
    const step = cytoscapeInstance.getElementById(path.events[stepRef.current] ?? '')
    followsStepsRef.current = isCovered && room < SMALL_ROOM_PX && view.zoom < STEP_ZOOM && step.length > 0
    if (followsStepsRef.current) {
      const { x, y } = step.position()
      view = fitBeside({ x1: x, y1: y, x2: x, y2: y }, size, over, 0, STEP_ZOOM)
    }
    cytoscapeInstance.stop()
    cytoscapeInstance.animate(view, { duration: motionMs(animationDuration) })
  }, [cytoscapeInstance, covered, animationDuration])

  /** Whether an event is in the part of the canvas that can be seen. */
  const inSight = useCallback((eventId: string): boolean => {
    const node = cytoscapeInstance?.getElementById(eventId)
    if (!cytoscapeInstance || !node || node.length === 0) return true
    const { x, y } = node.renderedPosition()
    const { top = 0, right, bottom } = covered()
    return x >= 0 && y >= top && x <= cytoscapeInstance.width() - right && y <= cytoscapeInstance.height() - bottom
  }, [cytoscapeInstance, covered])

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

    fitPath(path)
  }, [cytoscapeInstance, clearHighlights, applyCumulativeStrength, fitPath, findEdge, track])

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

    onPathAnimationComplete?.()
  }, [cytoscapeInstance, clearHighlights, applyCumulativeStrength, onPathAnimationComplete, findEdge, track])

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
      previousPathRef.current = null
      // Closed: the view goes back to what it was before the first path.
      const before = viewBeforeRef.current
      viewBeforeRef.current = null
      if (before && !cytoscapeInstance.destroyed?.()) {
        cytoscapeInstance.stop()
        cytoscapeInstance.animate(before, { duration: motionMs(animationDuration) })
      }
      return
    }
    viewBeforeRef.current ??= { zoom: cytoscapeInstance.zoom(), pan: { ...cytoscapeInstance.pan() } }

    // A new path, or a step along the same one? Every path of an exploration
    // starts at the same event, so the whole path is compared.
    const isNewPath = previousPathRef.current?.events.join('\n') !== highlightedPath.events.join('\n')
    
    if (isNewPath) {
      // New path - show it whole first, then mark the current step.
      // The timer is kept so that closing the explorer (or a newer path or
      // step) cancels it: untracked, it styled the graph again after the
      // highlighter had cleared it.
      highlightPath(highlightedPath)
      animationRef.current = setTimeout(() => {
        animationRef.current = null
        highlightPathWithSteps(highlightedPath, currentStepIndex)
      }, animationDuration)
    } else {
      // Same path, another step: the view stays, unless the person has moved
      // it and the step is out of sight.
      highlightPathWithSteps(highlightedPath, currentStepIndex)
      const step = highlightedPath.events[currentStepIndex]
      if (step && (followsStepsRef.current || !inSight(step))) fitPath(highlightedPath)
    }

    // Update previous path reference
    previousPathRef.current = highlightedPath

  }, [cytoscapeInstance, highlightedPath, currentStepIndex, highlightPath, highlightPathWithSteps, clearHighlights, stopAnimation, animationDuration, fitPath, inSight])

  // A layout that ran under the path moved every event and framed the whole
  // graph: the path is shown again where it is now, and closing it goes back to
  // the view the layout made, not to one of the old arrangement.
  useEffect(() => {
    if (!cytoscapeInstance || !highlightedPath) return
    const refit = (event?: EventObject) => {
      if (isPreviewLayout(event?.layout)) return
      viewBeforeRef.current = { zoom: cytoscapeInstance.zoom(), pan: { ...cytoscapeInstance.pan() } }
      fitPath(highlightedPath)
    }
    cytoscapeInstance.on('layoutstop', refit)
    return () => {
      cytoscapeInstance.off('layoutstop', refit)
    }
  }, [cytoscapeInstance, highlightedPath, fitPath])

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
