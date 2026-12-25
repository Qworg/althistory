/**
 * The "Time order" layout of the causal graph: events left to right by date,
 * as the timeline reads, so a cause always sits to the left of its effects and
 * the arrangement is the same on every load. (A force layout settles into a
 * different shape each time, so the graph never looked the same twice.)
 *
 * x follows time, but a stretch without events takes no more than a set room
 * (`GAP_CAP`): a few events a century from the rest would otherwise press the
 * rest into one column. Events too close in x to share a row (their labels would
 * overprint) stack into further rows, alternating above and below the axis so
 * the picture stays centred on it.
 *
 * Events with no causal link are laid out apart, in a band of rows below the
 * linked ones, filled top to bottom so a crowded column reads down in time
 * order. Stacked among the linked events they sat where the links ran, and a
 * column of them crossed by edges read as one long chain that did not exist.
 */
import type { Core, NodeSingular } from 'cytoscape'
import { type AxisTime, toAxisTime } from '@althistory/calendar'

export interface TimedNode {
  id: string
  /**
   * When the node happened: an exact axis time, or milliseconds as a number
   * (NaN for none). Ordered exactly: past 2^53 ms a getTime() is a rounded
   * double, and a cause a second before its effect would be ordered by id.
   */
  time: AxisTime | number
  /**
   * Whether the node has a causal link. Left out (or every node the same),
   * all share one set of rows; when some are and some are not, the unlinked
   * go in a band below the linked.
   */
  linked?: boolean
}

/** The exact time of a node, or null when it has none. */
function exactTime(time: AxisTime | number): AxisTime | null {
  if (typeof time === 'bigint') return time
  return Number.isFinite(time) ? BigInt(Math.trunc(time)) : null
}

export interface TimeOrderOptions {
  /** Width the timespan is spread over, in graph units. */
  width?: number
  /** Least horizontal room between two nodes in one row (their labels). */
  minGap?: number
  /** Vertical pitch between rows. */
  rowPitch?: number
}

/** The most room a stretch without events takes, in usual gaps (the mean of all but the widest tenth). */
const GAP_CAP = 10
/** Fewer events than this have the room to be drawn to scale. */
const CAPPED_FROM = 12

/** How far along the span each time is, from 0 to 1; `times` in order. */
function alongSpan(times: readonly AxisTime[]): Map<AxisTime, number> {
  // The distances between neighbours are exact; only their ratios are doubles.
  const gaps = times.slice(1).map((time, i) => Number(time - times[i]!))
  const usual = [...gaps].sort((a, b) => a - b).slice(0, Math.max(1, Math.floor(gaps.length * 0.9)))
  const usualGap = usual.reduce((sum, gap) => sum + gap, 0) / usual.length
  const cap = times.length >= CAPPED_FROM && usualGap > 0 ? GAP_CAP * usualGap : Infinity
  const total = gaps.reduce((sum, gap) => sum + Math.min(gap, cap), 0)
  const along = new Map<AxisTime, number>(times.length > 0 ? [[times[0]!, total === 0 ? 0.5 : 0]] : [])
  let at = 0
  gaps.forEach((gap, i) => {
    at += Math.min(gap, cap)
    if (total > 0) along.set(times[i + 1]!, at / total)
  })
  return along
}

/** Positions for `nodes` (see the module comment). Untimed nodes go at the end. */
export function timeOrderPositions(
  nodes: readonly TimedNode[],
  { width, minGap = 150, rowPitch = 96 }: TimeOrderOptions = {}
): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>()
  if (nodes.length === 0) return positions
  const timed = nodes
    .flatMap((n) => {
      const time = exactTime(n.time)
      return time === null ? [] : [{ id: n.id, time }]
    })
    .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : a.id.localeCompare(b.id)))
  const untimed = nodes.filter((n) => exactTime(n.time) === null)
  // Wide enough to read as a time axis, narrow enough that the canvas's fit
  // keeps labels at a legible size: crowding goes into more rows, not into
  // a wider strip that the fit then shrinks until the labels are culled.
  const span = Math.max(1, width ?? Math.min(1400, Math.max(600, Math.sqrt(timed.length) * 170)))
  const along = alongSpan(timed.map((n) => n.time))
  const scale = (t: AxisTime) => along.get(t)! * span

  // Each row remembers the x it last reached; a node takes the first row it
  // fits in, or opens the next.
  const fill = (group: typeof timed, rowY: (index: number) => number) => {
    const rowEnds: number[] = []
    for (const node of group) {
      const x = scale(node.time)
      let row = rowEnds.findIndex((end) => x - end >= minGap)
      if (row === -1) {
        row = rowEnds.length
        rowEnds.push(x)
      } else {
        rowEnds[row] = x
      }
      positions.set(node.id, { x, y: rowY(row) })
    }
  }
  // Rows in the order 0, -1, +1, -2, +2 …, centred on the axis.
  const centred = (index: number) => (index === 0 ? 0 : (index % 2 === 1 ? -1 : 1) * Math.ceil(index / 2) * rowPitch)

  const unlinkedIds = new Set(nodes.filter((n) => n.linked === false).map((n) => n.id))
  const separate = unlinkedIds.size > 0 && nodes.some((n) => n.linked === true)
  if (!separate) {
    fill(timed, centred)
  } else {
    fill(timed.filter((n) => !unlinkedIds.has(n.id)), centred)
    // The band starts a row and a half below the lowest linked row.
    const lowest = Math.max(0, ...[...positions.values()].map((p) => p.y))
    const top = lowest + rowPitch * 1.5
    fill(timed.filter((n) => unlinkedIds.has(n.id)), (index) => top + index * rowPitch)
  }
  untimed.forEach((node, i) => positions.set(node.id, { x: span + minGap * (i + 1), y: 0 }))
  return positions
}

/** The least zoom at which a node label still reads once the canvas fits the graph. */
const LEGIBLE_ZOOM = 0.6

/**
 * Positions whose overall shape matches the canvas they will be fitted into.
 *
 * A fixed span ignored the canvas: on a wide one the stacked rows made the
 * graph taller than the canvas allowed, so the fit used the middle ~40% of the
 * width; on a phone the strip was wider than the screen and shrank to a clump.
 * The span is moved toward the canvas's aspect ratio (a wider span packs fewer
 * rows, a narrower one more) and capped so the fit never zooms labels below
 * legibility.
 */
export function timeOrderPositionsForViewport(
  nodes: readonly TimedNode[],
  viewport: { width: number; height: number } | null,
  { minGap = 150, rowPitch = 96 }: Omit<TimeOrderOptions, 'width'> = {}
): Map<string, { x: number; y: number }> {
  let positions = timeOrderPositions(nodes, { minGap, rowPitch })
  if (!viewport || viewport.width <= 0 || viewport.height <= 0 || nodes.length < 3) return positions
  const aspect = viewport.width / viewport.height
  const maxSpan = Math.max(minGap * 2, viewport.width / LEGIBLE_ZOOM)
  const extentOf = (map: Map<string, { x: number; y: number }>) => {
    const points = [...map.values()]
    const xs = points.map((p) => p.x)
    const ys = points.map((p) => p.y)
    // A row's label sits under its node: count one pitch for it.
    return { width: Math.max(...xs) - Math.min(...xs) + minGap, height: Math.max(...ys) - Math.min(...ys) + rowPitch }
  }
  let span = extentOf(positions).width - minGap
  for (let step = 0; step < 6; step++) {
    const { height } = extentOf(positions)
    // The geometric mean converges without overshooting into the other extreme.
    const next = Math.min(maxSpan, Math.max(minGap * 2, Math.sqrt(span * aspect * height)))
    if (Math.abs(next - span) / span < 0.05) break
    span = next
    positions = timeOrderPositions(nodes, { width: span, minGap, rowPitch })
  }
  return positions
}

/** One computation per layout run, shared by the per-node `positions` calls. */
const cache = new WeakMap<Core, { signature: string; positions: Map<string, { x: number; y: number }> }>()

/** Whether a node has a causal link (a suggested link drawn over the graph is not one). */
function nodeLinked(node: NodeSingular): boolean {
  return node.connectedEdges().some((edge) => !edge.data('isSuggestion'))
}

function nodeTime(node: NodeSingular): AxisTime | number {
  const event = node.data('event') as { timestamp?: string } | undefined
  return (event?.timestamp ? toAxisTime(event.timestamp) : null) ?? Number.NaN
}

/** Cytoscape's `preset` layout `positions` callback for the time-order layout. */
export function timeOrderNodePosition(node: NodeSingular): { x: number; y: number } {
  const cy = node.cy()
  const nodes = cy.nodes()
  const timedNodes = nodes.map((n) => ({ id: n.id(), time: nodeTime(n), linked: nodeLinked(n) }))
  const viewport = { width: Math.round(cy.width()), height: Math.round(cy.height()) }
  const signature = `${viewport.width}x${viewport.height}:` + timedNodes.map((n) => `${n.id}@${n.time}${n.linked ? '+' : ''}`).join('|')
  let entry = cache.get(cy)
  if (!entry || entry.signature !== signature) {
    entry = { signature, positions: timeOrderPositionsForViewport(timedNodes, viewport) }
    cache.set(cy, entry)
  }
  return entry.positions.get(node.id()) ?? { x: 0, y: 0 }
}
