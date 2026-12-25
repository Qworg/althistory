// @vitest-environment node
import { describe, expect, it } from 'vitest'

type Fs = { readFileSync(path: URL, encoding: 'utf8'): string }
const nodeProcess = (globalThis as unknown as { process: { getBuiltinModule(id: 'node:fs'): Fs } }).process
const css = nodeProcess.getBuiltinModule('node:fs').readFileSync(new URL('../index.css', import.meta.url), 'utf8')

const start = css.indexOf('@media (forced-colors: active) {')
const block = start < 0 ? '' : css.slice(start, css.indexOf('\n}', start))

// #170: the rings are box-shadows and the current item a background, and the
// system drops both. How it looks is checked in e2e/tests/a11y.spec.ts.
describe('forced colours', () => {
  it('draws focus as an outline, over a control’s own `outline: none`', () => {
    expect(block).toMatch(/:focus-visible,[^{]*\[role\^='menuitem'\]:focus[^{]*\{\s*outline: 3px solid Highlight !important/)
  })

  it('fills what is current, pressed, checked or selected with the system’s selection colours', () => {
    for (const state of ["[aria-current]:not([aria-current='false'])", "[aria-pressed='true']", "[aria-checked='true']", "[role='tab'][aria-selected='true']", "[role='option'][aria-selected='true']"]) {
      expect(block).toContain(state)
    }
    expect(block).toContain('background-color: SelectedItem !important')
  })

  // The rule for what is in a chosen item cleared it, being the more specific.
  it('keeps the thumb of a switch that is on', () => {
    expect(block).toMatch(/\[role='menuitemcheckbox'\]\[aria-checked='true'\] \[data-switch-thumb\] \{\s*background-color: currentColor !important/)
  })

  it('draws an edge around a filled button, whose fill the system drops', () => {
    // PRIMARY_BUTTON (branchUi.ts) writes its words in the card's colour.
    expect(block).toMatch(/:is\(button, a\):is\(\.text-on-accent, \.bg-baseline\) \{\s*border: 1px solid currentColor !important/)
  })

  it('gives every colour the drawings use a system colour', () => {
    const svg = block.slice(block.indexOf('  svg {'))
    const mapped = new Set([...svg.matchAll(/(--[\w-]+):/g)].map(([, name]) => name))
    const root = css.slice(css.indexOf(':root {'), css.indexOf('\n}', css.indexOf(':root {')))
    const drawn = [...root.matchAll(/^ {2}(--(?:surface|text|border|accent|role|link|arc)-[\w-]+):/gm)].map(([, name]) => name)
    // Text in a field and on a filled button is never in a drawing.
    expect(drawn.filter((name) => !mapped.has(name) && name !== '--text-placeholder' && name !== '--text-on-accent')).toEqual([])
  })
})
