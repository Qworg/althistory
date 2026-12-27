/**
 * Causal links drawn on the timeline, and the ripple of a selected event.
 *
 * A link leaves the bottom of the cause's stem, dips into the link band and
 * lands on the effect's stem. The causal-order invariant (a cause is never
 * after its effect) means every link runs left to right, so the direction of
 * time is the direction of cause; the arrowhead only confirms it.
 *
 * With nothing selected every link is drawn faintly, as the weave the history
 * hangs on. Selecting an event traces its ripple: the events that caused it
 * (one step back) and everything it set in motion (up to RIPPLE_DEPTH steps
 * forward), with the rest of the canvas dimmed.
 */

export type LinkType = 'direct' | 'indirect' | 'contributory'

export interface TimelineLink {
  id: string
  causeId: string
  effectId: string
  type: LinkType
  /** 0–1. Drawn as stroke width. */
  weight: number
}

/** How far forward a selection's ripple is traced. */
export const RIPPLE_DEPTH = 3

export interface Ripple {
  /** Direct causes of the selected event. */
  causes: Set<string>
  /** Downstream events, by the step at which they are reached (1 = direct effect). */
  effects: Map<string, number>
  /** Links on the ripple: `cause` for a link into the selection, else the step of its effect. */
  links: Map<string, 'cause' | number>
}

export const EMPTY_RIPPLE: Ripple = { causes: new Set(), effects: new Map(), links: new Map() }

/** The ripple of `selectedId` through `links` (see the module comment). */
export function computeRipple(selectedId: string | null, links: readonly TimelineLink[]): Ripple {
  if (!selectedId) return EMPTY_RIPPLE
  const causes = new Set<string>()
  const effects = new Map<string, number>()
  const rippleLinks = new Map<string, 'cause' | number>()

  const outgoing = new Map<string, TimelineLink[]>()
  for (const link of links) {
    if (link.effectId === selectedId) {
      causes.add(link.causeId)
      rippleLinks.set(link.id, 'cause')
    }
    const list = outgoing.get(link.causeId)
    if (list) list.push(link)
    else outgoing.set(link.causeId, [link])
  }

  // Breadth-first, so an event reached by two paths takes its nearest step.
  let frontier = [selectedId]
  for (let step = 1; step <= RIPPLE_DEPTH && frontier.length > 0; step++) {
    const next: string[] = []
    for (const id of frontier) {
      for (const link of outgoing.get(id) ?? []) {
        if (link.effectId === selectedId) continue
        if (!rippleLinks.has(link.id)) rippleLinks.set(link.id, step)
        if (!effects.has(link.effectId)) {
          effects.set(link.effectId, step)
          next.push(link.effectId)
        }
      }
    }
    frontier = next
  }

  return { causes, effects, links: rippleLinks }
}

/** Dash pattern per link type: the legend's solid / dashed / dotted. */
export const LINK_DASH: Record<LinkType, string | undefined> = {
  direct: undefined,
  indirect: '6 4',
  contributory: '1.5 3.5',
}

/** Stroke width for a weight in [0, 1]. */
export function linkStrokeWidth(weight: number): number {
  const w = Number.isFinite(weight) ? Math.min(1, Math.max(0, weight)) : 0.5
  return 1 + w * 2.5
}

/**
 * The path of a link from x1 (cause) to x2 (effect), hanging from `top` into a
 * band `depth` deep. Longer links sag further, so links that share an end
 * fan apart instead of overprinting; a link between simultaneous events is a
 * small loop that still reads as one. The sag is measured against the plot's
 * width, so the longest possible link reaches the floor of the band at any
 * size and a narrow canvas does not leave the band empty.
 */
export function linkPath(x1: number, x2: number, top: number, depth: number, plotWidth: number): string {
  const span = Math.abs(x2 - x1)
  const reach = Math.min(1, span / Math.max(1, plotWidth))
  // How deep the link's lowest point hangs.
  const sag = Math.min(depth - 6, 10 + Math.sqrt(reach) * (depth - 16))
  if (span < 2) {
    return `M ${x1} ${top} C ${x1 - 10} ${top + 18}, ${x1 + 10} ${top + 18}, ${x2} ${top}`
  }
  // A cubic whose control points sit under each end: a level-bottomed swag.
  // Its lowest point is 3/4 of the way to the control points.
  const y = top + sag / 0.75
  return `M ${x1} ${top} C ${x1} ${y}, ${x2} ${y}, ${x2} ${top}`
}

/**
 * Where the links' curves pass through horizontal bands of the link band: for
 * each band `[from, to]` (px below the band's top), the x spans (padded by
 * `pad`, which covers the stroke and a little clear space) that some link's
 * curve occupies there. The curve is the one {@link linkPath} draws, sampled
 * finely enough that a span never misses a stretch of it. Labels use these
 * to keep out of the links: a link is structure, a label can go elsewhere.
 */
export function linkSpansInBands(
  links: ReadonlyArray<{ x1: number; x2: number }>,
  depth: number,
  plotWidth: number,
  bands: ReadonlyArray<readonly [number, number]>,
  pad = 4
): Array<Array<[number, number]>> {
  const spans: Array<Array<[number, number]>> = bands.map(() => [])
  const STEPS = 48
  for (const { x1, x2 } of links) {
    const span = Math.abs(x2 - x1)
    const reach = Math.min(1, span / Math.max(1, plotWidth))
    const sag = Math.min(depth - 6, 10 + Math.sqrt(reach) * (depth - 16))
    // The same cubic as linkPath (the loop of a link between simultaneous events included).
    const ctrl = span < 2 ? 18 : sag / 0.75
    const c1 = span < 2 ? x1 - 10 : x1
    const c2 = span < 2 ? x1 + 10 : x2
    let px = x1
    let py = 0
    for (let step = 1; step <= STEPS; step++) {
      const t = step / STEPS
      const u = 1 - t
      const x = u * u * u * x1 + 3 * u * u * t * c1 + 3 * u * t * t * c2 + t * t * t * x2
      const y = 3 * u * u * t * ctrl + 3 * u * t * t * ctrl
      bands.forEach(([from, to], index) => {
        if (Math.max(py, y) >= from && Math.min(py, y) <= to) spans[index]!.push([Math.min(px, x) - pad, Math.max(px, x) + pad])
      })
      px = x
      py = y
    }
  }
  // Merged, so a label checks a few spans rather than every sample.
  return spans.map((row) => {
    const merged: Array<[number, number]> = []
    for (const [left, right] of row.sort((a, b) => a[0] - b[0])) {
      const last = merged[merged.length - 1]
      if (last && left <= last[1]) last[1] = Math.max(last[1], right)
      else merged.push([left, right])
    }
    return merged
  })
}

/**
 * How many events each event sets in motion: the size of its forward ripple
 * (within RIPPLE_DEPTH steps, the same count the inspector reports). Events
 * that cause nothing are absent.
 *
 * This is what the canvas shows at rest. Chronology alone gives every event
 * the same weight; reach is what makes a point of divergence look like one.
 */
export function computeReach(links: readonly TimelineLink[]): Map<string, number> {
  const reach = new Map<string, number>()
  const causes = new Set(links.map((link) => link.causeId))
  for (const id of causes) {
    const size = computeRipple(id, links).effects.size
    if (size > 0) reach.set(id, size)
  }
  return reach
}

/** Base radius of an event mark that sets nothing in motion. */
export const MARK_RADIUS_MIN = 4.5
/** Base radius of the event with the greatest reach. */
export const MARK_RADIUS_MAX = 11

/**
 * A mark's base radius from its reach. The exponent sits between a radius
 * scale (1) and an area scale (0.5): area-true sizing left a reach of 3 and a
 * reach of 11 too close to tell apart at these sizes. Marks with no reach
 * stay small.
 */
export function reachRadius(reach: number, maxReach: number): number {
  if (reach <= 0 || maxReach <= 0) return MARK_RADIUS_MIN
  return MARK_RADIUS_MIN + 1.5 + (MARK_RADIUS_MAX - MARK_RADIUS_MIN - 1.5) * Math.pow(reach / maxReach, 0.75)
}

/** The faintest resting link, and how strong each step of a ripple is drawn. */
export const RESTING_LINK_MIN = 0.74
export const RIPPLE_OPACITY = [1, 0.82, 0.68] as const

/**
 * A link's opacity with nothing selected: links out of far-reaching events
 * read darker, so the chains that carry the history show before any click.
 * The faintest is still 3:1 on the card in every link colour and both themes
 * (WCAG 1.4.11): timelineLinks.contrast.test.ts measures it.
 */
export function restingLinkOpacity(causeReach: number, maxReach: number): number {
  if (maxReach <= 0) return RESTING_LINK_MIN
  return RESTING_LINK_MIN + (1 - RESTING_LINK_MIN) * Math.sqrt(Math.max(0, causeReach) / maxReach)
}
