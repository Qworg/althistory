// @vitest-environment node
import { describe, expect, it } from 'vitest'

// Read from disk, as focusIndicators.test.ts does.
type Dirent = { name: string; isDirectory(): boolean }
type Fs = {
  readFileSync(path: URL, encoding: 'utf8'): string
  readdirSync(path: URL, options: { withFileTypes: true }): Dirent[]
}
const fs = (globalThis as unknown as { process: { getBuiltinModule(id: 'node:fs'): Fs } }).process.getBuiltinModule('node:fs')
const srcRoot = new URL('../', import.meta.url)

function sourceFiles(dir: URL, out: { path: string; text: string }[] = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const url = new URL(entry.isDirectory() ? `${entry.name}/` : entry.name, dir)
    if (entry.isDirectory()) sourceFiles(url, out)
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push({ path: url.pathname.slice(srcRoot.pathname.length), text: fs.readFileSync(url, 'utf8') })
    }
  }
  return out
}

/**
 * The rule in index.css stops CSS animations; what a script animates it cannot
 * reach. Every such place goes through utils/motion.ts, so a new one that does
 * not is found here.
 */
describe('scripted motion asks for reduced motion', () => {
  const files = sourceFiles(srcRoot)
  const found = (pattern: RegExp) =>
    files.flatMap(({ path, text }) => (text.match(pattern) ?? []).map((line) => `${path}: ${line.trim()}`))

  it('glides the timelines only through glideTo', () => {
    expect(found(/^.*\.transition\(\).*$/gm).filter((line) => !line.startsWith('components/timeline/plotZoom.ts'))).toEqual([])
  })

  it('scrolls smoothly only through scrollBehavior', () => {
    expect(found(/^.*behavior: ?'smooth'.*$/gm)).toEqual([])
  })

  it('times every Cytoscape animation with motionMs', () => {
    const bare = files.flatMap(({ path, text }) =>
      [...text.matchAll(/\.animate\(/g)].filter((m) => !/motionMs\(|prefersReducedMotion\(/.test(text.slice(m.index, m.index + 400))).map((m) => `${path}@${m.index}`)
    )
    expect(bare).toEqual([])
  })

  it('stops CSS animations, those of pseudo-elements too', () => {
    const css = fs.readFileSync(new URL('index.css', srcRoot), 'utf8')
    const rule = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)')).slice(0, 400)
    expect(rule).toMatch(/\*,\s*::before,\s*::after\s*\{/)
    expect(rule).toMatch(/animation-duration:/)
    expect(rule).toMatch(/transition-duration:/)
  })
})
