// @vitest-environment node
import { compile, optimize } from '@tailwindcss/node'
import { describe, expect, it } from 'vitest'

type Fs = { readFileSync(path: URL, encoding: 'utf8'): string }
const nodeProcess = (globalThis as unknown as { process: { getBuiltinModule(id: 'node:fs'): Fs } }).process
const css = nodeProcess.getBuiltinModule('node:fs').readFileSync(new URL('../index.css', import.meta.url), 'utf8')

/** Each `@custom-variant` of index.css with its whole statement: up to `;`, or its block. */
const variants = [...css.matchAll(/^@custom-variant ([\w-]+) (?:\([^;{]*\);|\{[\s\S]*?^\})/gm)].map(([statement, name]) => ({ name: name!, statement }))

/** What the production build makes of a class. */
async function built(className: string): Promise<string> {
  const compiler = await compile(`@tailwind utilities;\n${variants.map(({ statement }) => statement).join('\n')}`, { base: '/', onDependency() {} })
  const result: { code: string } = optimize(compiler.build([className]), { minify: true })
  return result.code
}

// The short form is split at a comma and the build drops the second half, with
// only a warning: from 640 to 1023 px the inspector was no sheet, though every
// class was there.
describe('the variants of index.css', () => {
  it('finds them all', () => {
    expect(variants.map(({ name }) => name)).toEqual(['dark', 'sheet', 'docked'])
  })

  it('keeps every condition in the built CSS', async () => {
    for (const { name, statement } of variants) {
      const asked = [...new Set(statement.match(/[\d.]+(?:rem|px)/g) ?? [])]
      const code = await built(`${name}:fixed`)
      expect(code).toContain('position:fixed')
      expect(asked.filter((bound) => !code.includes(bound)), `${name} lost a bound in: ${code}`).toEqual([])
    }
  })
})
