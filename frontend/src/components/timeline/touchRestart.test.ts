/**
 * With the real d3-zoom: a finger whose moves were kept from d3 (a held
 * mark) and then joined by a second finger must pinch from where it is, not
 * from where it first came down.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as d3 from 'd3'
import { restartTouch, type TouchPoint } from './touchRestart'

function fire(target: Element, type: string, touches: TouchPoint[], changedTouches: TouchPoint[]) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'touches', { value: touches })
  Object.defineProperty(event, 'changedTouches', { value: changedTouches })
  target.dispatchEvent(event)
}

const finger = (identifier: number, clientX: number): TouchPoint => ({ identifier, clientX, clientY: 100 })

let svg: SVGSVGElement

beforeEach(() => {
  // jsdom has no SVG geometry: an identity screen transform.
  Object.defineProperty(SVGElement.prototype, 'getScreenCTM', {
    configurable: true,
    writable: true,
    value: () => ({ inverse: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) }),
  })
  Object.defineProperty(SVGElement.prototype, 'createSVGPoint', {
    configurable: true,
    writable: true,
    value: () => {
      const point = { x: 0, y: 0, matrixTransform: () => ({ x: point.x, y: point.y }) }
      return point
    },
  })
  svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  document.body.appendChild(svg)
  d3.select(svg).call(
    d3.zoom<SVGSVGElement, unknown>().extent([[0, 0], [800, 400]]).touchable(() => true)
  )
})

afterEach(() => {
  svg.remove()
})

/** A finger down at 100, held (its move to 300 never reaches d3), then a pinch. */
function heldThenPinched(restart: boolean): number {
  fire(svg, 'touchstart', [finger(1, 100)], [finger(1, 100)])
  if (restart) restartTouch(svg, finger(1, 300))
  fire(svg, 'touchstart', [finger(1, 300), finger(2, 500)], [finger(2, 500)])
  // Both fingers stir by a pixel: the pinch has barely begun.
  fire(svg, 'touchmove', [finger(1, 300), finger(2, 501)], [finger(1, 300), finger(2, 501)])
  return d3.zoomTransform(svg).k
}

describe('restartTouch', () => {
  it('without it, d3 pinches from where the held finger first came down: the view jumps', () => {
    expect(heldThenPinched(false)).toBeLessThan(0.6)
  })

  it('with it, the pinch starts from where the fingers are', () => {
    expect(heldThenPinched(true)).toBeCloseTo(1, 1)
  })
})
