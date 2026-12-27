// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { RESTING_LINK_MIN, RIPPLE_OPACITY, restingLinkOpacity } from './timelineLinks'

// Read from disk: Vitest blanks CSS modules (see tokens.contrast.test.ts).
type Fs = { readFileSync(path: URL, encoding: 'utf8'): string }
const nodeProcess = (globalThis as unknown as { process: { getBuiltinModule(id: 'node:fs'): Fs } }).process
const css = nodeProcess.getBuiltinModule('node:fs').readFileSync(new URL('../../index.css', import.meta.url), 'utf8')

function tokensOf(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`)
  const body = css.slice(start, css.indexOf('\n}', start)).replace(/\/\*[\s\S]*?\*\//g, '')
  return Object.fromEntries([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value?.trim()])) as Record<string, string>
}

function rgb(tokens: Record<string, string>, name: string): number[] {
  let value = tokens[name] ?? ''
  for (let ref = /^var\((--[\w-]+)\)$/.exec(value); ref?.[1]; ref = /^var\((--[\w-]+)\)$/.exec(value)) value = tokens[ref[1]] ?? ''
  expect(value, name).toMatch(/^#[0-9a-f]{6}$/i)
  return [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16))
}

function luminance(color: number[]): number {
  const [r = 0, g = 0, b = 0] = color.map((c) => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** Contrast of a stroke drawn at an opacity on the card. */
function drawnContrast(tokens: Record<string, string>, stroke: string, opacity: number): number {
  const ground = rgb(tokens, '--surface-card')
  const drawn = rgb(tokens, stroke).map((c, i) => (ground[i] ?? 0) + (c - (ground[i] ?? 0)) * opacity)
  const [hi = 0, lo = 0] = [luminance(ground), luminance(drawn)].sort((a, b) => b - a)
  return (hi + 0.05) / (lo + 0.05)
}

const light = tokensOf(':root')
const themes = { light, dark: { ...light, ...tokensOf('html.dark') } }

// #170: at rest the links measured 1.6-3.0:1 in the light theme.
describe('the timeline’s causal links hold 3:1 on the card (WCAG 1.4.11)', () => {
  for (const [theme, tokens] of Object.entries(themes)) {
    it.each(['direct', 'indirect', 'contributory'])(`${theme}: the faintest %s link at rest`, (type) => {
      for (const opacity of [RESTING_LINK_MIN, restingLinkOpacity(0, 10), restingLinkOpacity(0, 0)]) {
        expect(drawnContrast(tokens, `--link-${type}`, opacity)).toBeGreaterThanOrEqual(3)
      }
    })

    it(`${theme}: every step of a ripple`, () => {
      for (const opacity of RIPPLE_OPACITY) {
        expect(drawnContrast(tokens, '--accent-selected', opacity)).toBeGreaterThanOrEqual(3)
      }
    })
  }
})
