import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, render, screen, fireEvent } from '@testing-library/react'
import { currentAnnouncements, resetAnnouncements } from '@/components/a11y/announcer'
import { LiveChangeNotices } from './LiveChangeNotices'
import { NOTICE_MS, resetLiveChangesStore, useLiveChangesStore } from '@/stores/liveChangesStore'

describe('LiveChangeNotices', () => {
  beforeEach(() => {
    resetAnnouncements()
    vi.useFakeTimers()
    resetLiveChangesStore()
  })

  afterEach(() => {
    resetLiveChangesStore()
    vi.useRealTimers()
  })

  it('renders nothing while nothing has changed', () => {
    const { container } = render(<LiveChangeNotices />)
    expect(container).toBeEmptyDOMElement()
  })

  it('says who changed what, politely, for a few seconds', () => {
    render(<LiveChangeNotices />)
    act(() => useLiveChangesStore.getState().addNotices(['An agent (Claude) added 3 events to “The Tide War”']))
    expect(screen.getByTestId('live-change-notice')).toHaveTextContent('An agent (Claude) added 3 events to “The Tide War”')
    // Said once, by the app's announcer: the notice and the stack are no live
    // regions, which one inside the other were read twice (#183).
    expect(currentAnnouncements().map((line) => line.text)).toEqual(['An agent (Claude) added 3 events to “The Tide War”'])
    const stack = screen.getByRole('region', { name: 'Live changes' })
    expect(stack.closest('[aria-live]') ?? stack.querySelector('[aria-live], [role="status"]')).toBeNull()
    act(() => {
      vi.advanceTimersByTime(NOTICE_MS + 200)
    })
    expect(screen.queryByTestId('live-change-notice')).not.toBeInTheDocument()
  })

  it('can be dismissed, and uses the theme tokens rather than raw colours', () => {
    render(<LiveChangeNotices />)
    act(() => useLiveChangesStore.getState().addNotices(['One', 'Two']))
    const className = screen.getAllByTestId('live-change-notice')[0]?.className ?? ''
    expect(className).toMatch(/bg-card/)
    expect(className).not.toMatch(/bg-(gray|slate|white|black)/)
    const [dismiss] = screen.getAllByRole('button', { name: 'Dismiss notice' })
    if (!dismiss) throw new Error('no dismiss button')
    fireEvent.click(dismiss)
    expect(screen.getAllByTestId('live-change-notice')).toHaveLength(1)
    expect(screen.getByTestId('live-change-notice')).toHaveTextContent('Two')
  })

  it('shows a warning with the warning colour and keeps it until it is dismissed', () => {
    render(<LiveChangeNotices />)
    act(() => {
      useLiveChangesStore.getState().setNotice('rebuild:g1', '“Tide War” was rebuilt, but 1 arc lies outside its parent arc\'s time span.')
      useLiveChangesStore.getState().addNotices(['An agent added 1 event'])
    })
    const [warning] = screen.getAllByTestId('live-change-notice')
    expect(warning?.querySelector('span')?.className).toMatch(/bg-warning/)
    expect(warning?.querySelector('span')?.className).not.toMatch(/bg-success/)
    act(() => {
      vi.advanceTimersByTime(NOTICE_MS * 3)
    })
    // The other notice expired; the warning did not.
    expect(screen.getAllByTestId('live-change-notice')).toHaveLength(1)
    expect(screen.getByTestId('live-change-notice')).toHaveTextContent('outside its parent arc')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }))
    expect(screen.queryByTestId('live-change-notice')).not.toBeInTheDocument()
  })
})
