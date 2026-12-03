/**
 * Keeping the causal graph's Cytoscape elements in step with its data without
 * redrawing it.
 *
 * The canvas used to remove every element and add them all back whenever its
 * data changed -- a selection with the arrow keys, any refetch -- and then
 * refit, which threw away the user's zoom and pan (and anything another
 * component had marked on the elements). Now an update changes only what
 * changed: elements no longer in the data go, new ones are added, and the
 * rest keep their position, selection and classes while their data is
 * refreshed. New events are placed beside what they are linked to, not at
 * the origin (see placeNewNodes).
 */
import type { Core, ElementDefinition, SingularElementArgument } from 'cytoscape'

/**
 * The classes the canvas derives from an element's data, and so rewrites on
 * every update. Every other class (ripple, path and link-drawing states,
 * label culling, hover) belongs to other code and is left as it is.
 */
export const DATA_CLASSES: readonly string[] = [
  'foreign-node',
  'divergence-point',
  'branch-added',
  'live-new',
  'cross-graph'
]

export interface SyncResult {
  /** Ids of the nodes this update added (in the order of the data). */
  addedNodeIds: string[]
  /** How many elements it removed. */
  removed: number
}

function classesOf(definition: ElementDefinition): Set<string> {
  const classes = definition.classes
  const list = Array.isArray(classes) ? classes : typeof classes === 'string' ? classes.split(/\s+/) : []
  return new Set(list.filter(Boolean))
}

/**
 * Make the graph's nodes and edges those given, changing as little as it can.
 *
 * Elements another component drew on the graph -- the suggested links of
 * Suggest Links, marked `isSuggestion` -- are not the canvas's and are kept.
 * An edge whose ends changed is drawn again (Cytoscape cannot move an edge
 * by setting its data).
 */
export function syncGraphElements(
  cy: Core,
  nodes: readonly ElementDefinition[],
  edges: readonly ElementDefinition[]
): SyncResult {
  const wanted = new Map<string, ElementDefinition>()
  for (const definition of [...nodes, ...edges]) {
    const id = definition.data.id
    if (id !== undefined) wanted.set(String(id), definition)
  }

  const present = new Set<string>()
  const stale: SingularElementArgument[] = []
  cy.elements().forEach((element: SingularElementArgument) => {
    if (element.data('isSuggestion')) return
    const id = element.id()
    const definition = wanted.get(id)
    const isEdge = element.data('source') !== undefined
    if (
      !definition ||
      (isEdge &&
        (element.data('source') !== definition.data.source || element.data('target') !== definition.data.target))
    ) {
      stale.push(element)
      return
    }
    present.add(id)
  })

  const added: ElementDefinition[] = []
  cy.batch(() => {
    // Removing a node takes its edges with it.
    for (const element of stale) cy.remove(element)
    cy.elements().forEach((element: SingularElementArgument) => {
      const id = element.id()
      if (!present.has(id)) return
      const definition = wanted.get(id)
      if (!definition) return
      element.data(definition.data)
      const classes = classesOf(definition)
      for (const name of DATA_CLASSES) element.toggleClass(name, classes.has(name))
    })
    for (const definition of [...nodes, ...edges]) {
      if (!present.has(String(definition.data.id))) added.push(definition)
    }
    if (added.length > 0) cy.add(added)
  })

  return {
    addedNodeIds: added
      .filter((definition) => definition.data.source === undefined)
      .map((definition) => String(definition.data.id)),
    removed: stale.length
  }
}

type Point = { x: number; y: number }

/** The room a placed node keeps from every other node (it carries a label). */
export const PLACEMENT_SPACING = 140

/**
 * Positions for nodes that have none yet, among nodes that have.
 *
 * Added to a laid-out graph, an event with no saved position went to the
 * origin, under whatever was drawn there. Each is placed instead beside the
 * events it is linked to (to the right of their centre, the way a cause
 * leads to its effects), or, linked to nothing placed, in a row below the
 * graph; then moved out, ring by ring, until it overlaps no other node.
 * Nodes are placed in the order given, each one counted by those after it.
 */
export function placeNewNodes(
  ids: readonly string[],
  neighbours: ReadonlyMap<string, readonly string[]>,
  placed: ReadonlyMap<string, Point>,
  spacing: number = PLACEMENT_SPACING
): Map<string, Point> {
  const positions = new Map<string, Point>(placed)
  const result = new Map<string, Point>()
  const existing = [...placed.values()]
  const bounds = existing.length > 0
    ? {
        x1: Math.min(...existing.map((p) => p.x)),
        y2: Math.max(...existing.map((p) => p.y))
      }
    : { x1: 0, y2: -spacing }
  let rowSlot = 0

  const isFree = (p: Point) => {
    for (const other of positions.values()) {
      if (Math.abs(other.x - p.x) < spacing && Math.abs(other.y - p.y) < spacing * 0.6) return false
    }
    return true
  }

  for (const id of ids) {
    if (positions.has(id)) continue
    const anchors = (neighbours.get(id) ?? [])
      .map((other) => positions.get(other))
      .filter((p): p is Point => p !== undefined)
    let start: Point
    if (anchors.length > 0) {
      const cx = anchors.reduce((sum, p) => sum + p.x, 0) / anchors.length
      const cy = anchors.reduce((sum, p) => sum + p.y, 0) / anchors.length
      start = { x: cx + spacing, y: cy }
    } else {
      start = { x: bounds.x1 + rowSlot * spacing, y: bounds.y2 + spacing }
      rowSlot++
    }
    const position = nearestFree(start, spacing, isFree)
    positions.set(id, position)
    result.set(id, position)
  }
  return result
}

/** `start` if it is free, else the first free point on rings around it. */
function nearestFree(start: Point, spacing: number, isFree: (p: Point) => boolean): Point {
  if (isFree(start)) return start
  for (let ring = 1; ring <= 50; ring++) {
    const steps = ring * 8
    for (let step = 0; step < steps; step++) {
      const angle = (step / steps) * 2 * Math.PI
      const candidate = {
        x: start.x + Math.cos(angle) * ring * spacing,
        y: start.y + Math.sin(angle) * ring * spacing * 0.6
      }
      if (isFree(candidate)) return candidate
    }
  }
  return start
}
