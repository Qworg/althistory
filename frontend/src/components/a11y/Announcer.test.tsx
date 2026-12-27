import { act, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ModalBase } from '@/components/modals/ModalBase'
import { Announcer } from './AnnouncerRegions'
import { announce, ANNOUNCEMENT_MS, PLACE_MS, resetAnnouncements, SETTLE_MS, useAnnounceSettled } from './announcer'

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

  it('says a failure over what is being read, and the rest in its turn', () => {
    render(<Announcer />)
    act(() => announce('Network error: Failed to load events', { urgent: true }))
    expect(said()).toEqual([])
    const urgent = screen.getByTestId('announcer-urgent')
    expect(urgent).toHaveAttribute('aria-live', 'assertive')
    expect(urgent).toHaveTextContent('Network error: Failed to load events')
  })

  // A live region outside an aria-modal dialog is passed over by some readers.
  it('speaks inside the topmost open dialog, and there alone', () => {
    const page = (open: boolean) => (
      <>
        <Announcer />
        <ModalBase isOpen={open} onClose={() => {}} title="Edit event">
          <p>Form</p>
        </ModalBase>
      </>
    )
    const { rerender } = render(page(true))
    const dialog = screen.getByRole('dialog', { name: 'Edit event' })
    // There before there is anything to say.
    expect(within(dialog).getByTestId('announcer-dialog')).toBeEmptyDOMElement()
    act(() => announce('Showing 3 of 19 events'))
    wait(PLACE_MS)
    expect(within(dialog).getByTestId('announcer-dialog')).toHaveTextContent('Showing 3 of 19 events')
    expect(said()).toEqual([])
    wait(2000)
    // Said as the dialog closes: on the page alone, and what was heard is not said again.
    act(() => announce('Saved “The bridge opens”'))
    expect(within(dialog).getByTestId('announcer-dialog')).not.toHaveTextContent('Saved')
    rerender(page(false))
    wait(PLACE_MS)
    expect(said()).toEqual(['Saved “The bridge opens”'])
  })

  it('says a line again on the page when its dialog closed before it could be heard', () => {
    const page = (open: boolean) => (
      <>
        <Announcer />
        <ModalBase isOpen={open} onClose={() => {}} title="Pressure">
          <p>Details</p>
        </ModalBase>
      </>
    )
    const { rerender } = render(page(true))
    act(() => announce('Read long ago'))
    wait(2000)
    act(() => announce('Kept the pressure'))
    wait(PLACE_MS + 100)
    expect(screen.getByTestId('announcer-dialog')).toHaveTextContent('Kept the pressure')
    rerender(page(false))
    wait(PLACE_MS)
    expect(said()).toEqual(['Kept the pressure'])
    wait(ANNOUNCEMENT_MS)
    expect(said()).toEqual([])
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
