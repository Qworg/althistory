// @vitest-environment node
import { expect, it } from 'vitest'

type Fs = { readFileSync(path: URL, encoding: 'utf8'): string }
const nodeProcess = (globalThis as unknown as { process: { getBuiltinModule(id: 'node:fs'): Fs } }).process
const css = nodeProcess.getBuiltinModule('node:fs').readFileSync(new URL('../index.css', import.meta.url), 'utf8')

// Tab put the focus on controls wholly behind the inspector's sheet or the tab
// bar. How it works out in a browser is checked in e2e/tests/a11y.spec.ts.
it('keeps what the focus moves to clear of the header, the tab bar and the sheet below lg', () => {
  const rule = /@media \(width < 64rem\) \{\s*html \{([^}]*)\}/.exec(css)?.[1] ?? ''
  expect(rule).toMatch(/scroll-padding-top: calc\(var\(--app-header-h, 0px\)/)
  expect(rule).toMatch(/scroll-padding-bottom: calc\(4rem \+ env\(safe-area-inset-bottom, 0px\) \+ var\(--inspector-sheet-h, 0px\)\)/)
})
