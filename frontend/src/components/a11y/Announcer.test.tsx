import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Announcer } from './Announcer'
import { announce, ANNOUNCEMENT_MS, resetAnnouncements, SETTLE_MS, useAnnounceSettled } from './announcer'

const said = () => [...screen.getByTestId('announcer').children].map((line) => line.textContent)
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms))

function Count({ filter, line }: { filter: string; line: string | null }) {
  useAnnounceSettled(filter, line)
  return null
}

describe('Announcer', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetAnnouncements()
  })
  afterEach(() => vi.useRealTimers())

  it('is one polite live region, in the page before there is anything to say', () => {
    render(<Announcer />)
    const region = screen.getByRole('status')
    expect(region).toHaveAttribute('aria-live', 'polite')
    expect(region).toBeEmptyDOMElement()
  })

  it('says each line once, on its own, and lets it go', () => {
    render(<Announcer />)
    act(() => announce('Created “The bridge opens”'))
    act(() => announce('Created “The bridge opens”'))
    act(() => announce('Now showing Vael, 9 events'))
    expect(said()).toEqual(['Created “The bridge opens”', 'Now showing Vael, 9 events'])
    wait(ANNOUNCEMENT_MS)
    expect(said()).toEqual([])
    act(() => announce('Created “The bridge opens”'))
    expect(said()).toEqual(['Created “The bridge opens”'])
  })

  it('waits for a value to settle, and is silent about the one it starts with', () => {
    const view = (filter: string, line: string | null) => (
      <>
        <Announcer />
        <Count filter={filter} line={line} />
      </>
    )
    const { rerender } = render(view('', 'Showing all 19 events'))
    wait(SETTLE_MS * 2)
    expect(said()).toEqual([])
    for (const text of ['c', 'cl', 'cle']) {
      rerender(view(text, `Showing ${10 - text.length} of 19 events`))
      wait(SETTLE_MS / 2)
    }
    expect(said()).toEqual([])
    wait(SETTLE_MS)
    expect(said()).toEqual(['Showing 7 of 19 events'])
    // The answer still being worked out: said when it comes, once.
    rerender(view('clerks', null))
    wait(SETTLE_MS * 2)
    rerender(view('clerks', 'Showing 3 of 19 events'))
    wait(SETTLE_MS)
    rerender(view('clerks', 'Showing 4 of 19 events'))
    wait(SETTLE_MS)
    expect(said()).toEqual(['Showing 7 of 19 events', 'Showing 3 of 19 events'])
  })
})
