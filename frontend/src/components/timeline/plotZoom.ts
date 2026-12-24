import * as d3 from 'd3'
import { addInstantMs, msApart } from '@althistory/calendar'
import type { TimeRange } from '@/types'
import { type InstantScale, rescaleInstantX } from '@/utils/timeScale'
import { prefersReducedMotion } from '@/utils/motion'

/**
 * d3-zoom on a chart whose plot sits inside the SVG, a margin from its left
 * edge: the transform d3 keeps, and setting it to match a view the chart
 * already shows. Shared by the timeline and the actor timeline (#128).
 */

/**
 * The nearest x to `x` (in the plot's pixels) that d3's zoom allows at `k`
 * (its translate and viewport extents are both the plot, `innerWidth` wide):
 * zoomed in, the viewport stays inside the extent; zoomed out, d3 centres the
 * extent. A transform it does not allow is moved on the next gesture, which
 * the user sees as a jump.
 */
export function allowedX(x: number, k: number, innerWidth: number): number {
  if (k <= 1) return (innerWidth * (1 - k)) / 2
  return Math.min(0, Math.max(innerWidth * (1 - k), x))
}

/**
 * d3-zoom measures the pointer in the SVG's pixels, so its transform is in
 * them too, while the plot (and anything a chart reckons in the plot's
 * pixels: a kept view, a pan to the selection) starts `marginLeft` further
 * right. A view of the plot zoomed `k` and moved `x` plot pixels is, to d3,
 * moved `x + marginLeft * (1 - k)`. Handed to d3 in its own pixels, the time
 * under the pointer is the time d3 keeps there, so a wheel or a pinch zooms
 * about it rather than drifting by the margin (#128).
 */
export function zoomTransformAt(x: number, k: number, marginLeft: number): d3.ZoomTransform {
  return d3.zoomIdentity.translate(x + marginLeft * (1 - k), 0).scale(k)
}

/** The plot's x of d3's transform: the inverse of zoomTransformAt. */
export function plotXOf(transform: { x: number; k: number }, marginLeft: number): number {
  return transform.x - marginLeft * (1 - transform.k)
}

/**
 * Sets d3's transform on the SVG to match a view the chart already shows,
 * without the zoom handler acting on it. A fresh behaviour has no listeners
 * (and its fixed extent spares d3 measuring the SVG), but while a gesture is
 * under way (a wheel's last 150 ms, a drag, a pinch) d3 hands any transform
 * set on the node to that gesture's listeners, the chart's handler among
 * them, which would read it with the scale of the width or margin before; so
 * `quiet` is up while it is set, and the handler stands aside.
 */
export function setZoomQuietly(svgEl: SVGSVGElement, transform: d3.ZoomTransform, quiet: { current: boolean }): void {
  const silent = d3.zoom<SVGSVGElement, unknown>().extent([[0, 0], [1, 1]])
  quiet.current = true
  try {
    d3.select(svgEl).call(silent.transform, transform)
  } finally {
    quiet.current = false
  }
}

/** Zoomed in past this, a stretch's two ends reckoned apart no longer agree on its width. */
const DEEP_ZOOM = 2 ** 20

/**
 * The stretch of time a transform shows of `base` (the whole extent over the
 * plot). Zoomed far into a long history an end is right only to a part in
 * 10^16 of the whole (seconds, of 500 million years), so the width is taken
 * from the zoom and the far end from the near one: a pan there moves the
 * marks without stretching them.
 */
export function rangeShown(transform: d3.ZoomTransform, base: InstantScale): TimeRange {
  const [start, end] = rescaleInstantX(transform, base).domain() as [Date, Date]
  if (!(transform.k > DEEP_ZOOM)) return { start, end }
  const [first, last] = base.domain() as [Date, Date]
  return { start, end: addInstantMs(start, msApart(first, last) / transform.k) }
}

/**
 * Whether d3 can glide from one zoom to another: between two very far apart
 * its interpolation divides nothing by nothing, and every frame is NaN.
 */
export function canGlide(from: { k: number } | undefined, to: { k: number }): boolean {
  if (!from) return true
  return Math.max(from.k / to.k, to.k / from.k) <= DEEP_ZOOM
}

/** Glides to a transform, or goes there at once: with reduced motion, and between two zooms d3 cannot glide between. */
export function glideTo(svgEl: SVGSVGElement, zoom: d3.ZoomBehavior<SVGSVGElement, unknown>, transform: d3.ZoomTransform): void {
  const svg = d3.select(svgEl)
  if (!prefersReducedMotion() && canGlide(d3.zoomTransform(svgEl), transform)) svg.transition().duration(300).call(zoom.transform, transform)
  else svg.call(zoom.transform, transform)
}
