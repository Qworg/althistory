import { act, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { MoreSheet } from '@/components/layout/MoreSheet'
import { Announcer } from './AnnouncerRegions'
import { announce, resetAnnouncements } from './announcer'

type Dirent = { name: string; isDirectory(): boolean }
type Fs = { readFileSync(path: string, encoding: 'utf8'): string; readdirSync(path: string, options: { withFileTypes: true }): Dirent[] }
const nodeProcess = (globalThis as unknown as { process: { cwd(): string; getBuiltinModule(id: 'node:fs'): Fs } }).process
const fs = nodeProcess.getBuiltinModule('node:fs')

function filesWith(dir: string, text: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) return filesWith(path, text)
    return /\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name) && fs.readFileSync(path, 'utf8').includes(text) ? [path] : []
  })
}

// What is said on the page is passed over by some readers while a modal dialog is open.
describe('every modal dialog', () => {
  beforeEach(() => resetAnnouncements())

  it('has a place of its own for what is said, through useDialog or announceInside', () => {
    const files = filesWith(`${nodeProcess.cwd()}/src`, 'aria-modal="true"')
    expect(files.length).toBeGreaterThan(5)
    expect(files.filter((path) => !/useDialog(?:<\w+>)?\(|announceInside\(/.test(fs.readFileSync(path, 'utf8')))).toEqual([])
  })

  it('says it there: the More sheet', async () => {
    render(
      <>
        <Announcer />
        <MoreSheet isOpen onClose={() => {}} groups={[{ label: 'Graph', items: [{ id: 'a', label: 'Versions', icon: null, onClick: () => {} }] }]} />
      </>
    )
    act(() => announce('Online again.'))
    expect(await within(screen.getByRole('dialog', { name: 'More' })).findByText('Online again.')).toBeInTheDocument()
  })
})

// What scrolls is a Tab stop of its own in Chromium: after a pick, Tab went to the list, which closed under it.
it('no listbox is a Tab stop', () => {
  const files = filesWith(`${nodeProcess.cwd()}/src`, 'role="listbox"')
  expect(files.length).toBeGreaterThan(3)
  const lists = files.flatMap((path) => [...fs.readFileSync(path, 'utf8').matchAll(/<ul(?:=>|[^>])*?role="listbox"(?:=>|[^>])*>/g)].map(([tag]) => ({ path, tag })))
  expect(lists.length).toBeGreaterThan(3)
  expect(lists.filter(({ tag }) => !tag.includes('tabIndex={-1}'))).toEqual([])
})
