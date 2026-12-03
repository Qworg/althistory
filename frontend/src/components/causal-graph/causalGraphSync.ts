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

/** How many links out from the placed graph a chain of new events is placed beside it. */
export const CHAIN_REACH = 8

/**
 * Positions for nodes that have none yet, among nodes that have.
 *
 * Added to a laid-out graph, an event with no saved position went to the
 * origin, under whatever was drawn there. Each one linked to a node placed
 * goes beside it (to the right of their centre, the way a cause leads to its
 * effects), moved out ring by ring until it overlaps no other node; a chain
 * of them follows on, up to CHAIN_REACH links out. The rest -- linked to
 * nothing placed -- go in a grid below the graph, about as many to a row as
 * there are rows. (In one row, two hundred events made a strip 27,000 px.)
 */
export function placeNewNodes(
  ids: readonly string[],
  neighbours: ReadonlyMap<string, readonly string[]>,
  placed: ReadonlyMap<string, Point>,
  spacing: number = PLACEMENT_SPACING
): Map<string, Point> {
  const positions = new Map<string, Point>(placed)
  const result = new Map<string, Point>()

  // The points by cell of a spacing-sized grid, so a free spot is checked
  // against the nodes near it rather than against every node.
  const cellHeight = spacing * 0.6
  const cells = new Map<string, Point[]>()
  const cellOf = (p: Point) => [Math.floor(p.x / spacing), Math.floor(p.y / cellHeight)] as const
  const occupy = (p: Point) => {
    const [cx, cy] = cellOf(p)
    const key = `${cx},${cy}`
    const cell = cells.get(key)
    if (cell) cell.push(p)
    else cells.set(key, [p])
  }
  for (const p of positions.values()) occupy(p)
  const isFree = (p: Point) => {
    const [cx, cy] = cellOf(p)
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const other of cells.get(`${cx + dx},${cy + dy}`) ?? []) {
          if (Math.abs(other.x - p.x) < spacing && Math.abs(other.y - p.y) < cellHeight) return false
        }
      }
    }
    return true
  }

  // Beside what they are linked to, outward from the graph already placed:
  // a new event linked to it first, then those linked to that one, and so
  // on, so a chain of causes and effects stays together, a cause before its
  // effects. Only CHAIN_REACH links out, so a long chain does not become a
  // strip of its own; what is left goes in the grid below.
  const pending = new Set(ids.filter(id => !positions.has(id)))
  const reach = new Map<string, number>()
  const queue: string[] = []
  for (const id of pending) {
    if ((neighbours.get(id) ?? []).some(other => placed.has(other))) {
      reach.set(id, 1)
      queue.push(id)
    }
  }
  for (let next = 0; next < queue.length; next++) {
    const id = queue[next]!
    const anchors = (neighbours.get(id) ?? [])
      .map((other) => positions.get(other))
      .filter((p): p is Point => p !== undefined)
    const cx = anchors.reduce((sum, p) => sum + p.x, 0) / anchors.length
    const cy = anchors.reduce((sum, p) => sum + p.y, 0) / anchors.length
    const position = nearestFree({ x: cx + spacing, y: cy }, spacing, isFree)
    positions.set(id, position)
    occupy(position)
    result.set(id, position)
    const depth = reach.get(id)!
    if (depth >= CHAIN_REACH) continue
    for (const other of neighbours.get(id) ?? []) {
      if (pending.has(other) && !reach.has(other)) {
        reach.set(other, depth + 1)
        queue.push(other)
      }
    }
  }
  const unanchored = [...pending].filter(id => !reach.has(id))
  if (unanchored.length === 0) return result

  // Below everything placed so far, from its left edge
  let x1 = Infinity
  let y2 = -Infinity
  for (const p of positions.values()) {
    if (p.x < x1) x1 = p.x
    if (p.y > y2) y2 = p.y
  }
  if (!Number.isFinite(x1)) {
    x1 = 0
    y2 = -spacing
  }
  const columns = Math.ceil(Math.sqrt(unanchored.length))
  unanchored.forEach((id, index) => {
    const position = {
      x: x1 + (index % columns) * spacing,
      y: y2 + spacing + Math.floor(index / columns) * spacing
    }
    positions.set(id, position)
    result.set(id, position)
  })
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

/** What eventPositions reads of a node. */
interface PositionedNode {
  id(): string
  data(key: string): unknown
  position(): Point
}

/**
 * Where these nodes (a canvas's, or those just dragged) are: the events only,
 * not the placeholders for missing or foreign ones -- a placeholder may be an
 * event of a graph still loading, laid out once it arrives.
 */
export function eventPositions(nodes: { forEach(each: (node: PositionedNode) => void): unknown }): Record<string, Point> {
  const positions: Record<string, Point> = {}
  nodes.forEach(node => {
    if (node.data('isForeign')) return
    const { x, y } = node.position()
    positions[node.id()] = { x, y }
  })
  return positions
}
