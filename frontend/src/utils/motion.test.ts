import { afterEach, describe, expect, it, vi } from 'vitest'
import * as d3 from 'd3'
import { useGlobalStore } from '@/stores/globalStore'
import { glideTo } from '@/components/timeline/plotZoom'
import { toCytoscapeLayoutOptions } from './layoutManagerUtils'
import { motionMs, prefersReducedMotion, scrollBehavior } from './motion'

const ask = (reduce: boolean) =>
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: reduce && query.includes('prefers-reduced-motion: reduce'), media: query }))

const before = useGlobalStore.getState().userPreferences
afterEach(() => {
  vi.unstubAllGlobals()
  useGlobalStore.setState({ userPreferences: before })
})

describe('reduced motion', () => {
  it('follows the system setting, read each time', () => {
    ask(false)
    expect([prefersReducedMotion(), motionMs(300), scrollBehavior()]).toEqual([false, 300, 'smooth'])
    ask(true)
    expect([prefersReducedMotion(), motionMs(300), scrollBehavior()]).toEqual([true, 0, 'auto'])
  })

  it('follows the app’s own preference too', () => {
    ask(false)
    useGlobalStore.setState({ userPreferences: { ...before, accessibility: { ...before.accessibility, reducedMotion: true } } })
    expect(prefersReducedMotion()).toBe(true)
  })

  it('places the nodes of a causal graph layout instead of flying them', () => {
    ask(true)
    expect(toCytoscapeLayoutOptions({ name: 'cose', animate: true })).toMatchObject({ animate: false })
    ask(false)
    expect(toCytoscapeLayoutOptions({ name: 'cose', animate: true })).toMatchObject({ animate: true })
  })

  it('goes to a timeline zoom at once', () => {
    const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    document.body.append(el)
    const zoom = d3.zoom<SVGSVGElement, unknown>().extent([[0, 0], [100, 100]])
    d3.select(el).call(zoom)
    ask(true)
    glideTo(el, zoom, d3.zoomIdentity.scale(3))
    expect(d3.zoomTransform(el).k).toBe(3)
    ask(false)
    glideTo(el, zoom, d3.zoomIdentity)
    expect(d3.zoomTransform(el).k).toBe(3) // still on its way
    d3.select(el).interrupt()
    el.remove()
  })
})
