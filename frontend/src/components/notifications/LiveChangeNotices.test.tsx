import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, render, screen, fireEvent } from '@testing-library/react'
import { currentAnnouncements, resetAnnouncements } from '@/components/a11y/announcer'
import { LiveChangeNotices } from './LiveChangeNotices'
import { GATHER_MS } from './useSayGathered'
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

  // An agent at work was one announcement a second.
  it('says the first of a run of changes at once, and those that keep coming together', () => {
    render(<LiveChangeNotices />)
    const said = () => currentAnnouncements().map((line) => line.text)
    const heard: string[] = []
    for (let i = 1; i <= 12; i++) {
      act(() => useLiveChangesStore.getState().addNotices([`An agent added event ${i}`]))
      heard.push(...said().filter((line) => !heard.includes(line)))
      act(() => void vi.advanceTimersByTime(1000))
    }
    heard.push(...said().filter((line) => !heard.includes(line)))
    expect(heard).toEqual(['An agent added event 1', '9 more changes. The latest: An agent added event 10'])
    act(() => void vi.advanceTimersByTime(GATHER_MS))
    expect(said()).toEqual(['2 more changes. The latest: An agent added event 12'])
    // Quiet for a while: the next is said at once again.
    act(() => void vi.advanceTimersByTime(GATHER_MS))
    act(() => useLiveChangesStore.getState().addNotices(['An agent added event 13']))
    expect(said()).toEqual(['An agent added event 13'])
  })

  // Over the inspector's sheet on a phone, the fourth was above the window.
  it('scrolls to the newest within the room there is', () => {
    render(<LiveChangeNotices />)
    act(() => useLiveChangesStore.getState().addNotices(['An agent added event 1']))
    const stack = screen.getByRole('region', { name: 'Live changes' })
    expect(stack).toHaveClass('overflow-y-auto')
    expect(stack.className).toMatch(/max-lg:max-h-\[.*--inspector-sheet-h.*--notices-h/)
    Object.defineProperty(stack, 'scrollHeight', { value: 400 })
    act(() => useLiveChangesStore.getState().addNotices(['An agent added event 2']))
    expect(stack.scrollTop).toBe(400)
  })

  it('says a warning at once, whatever is being gathered', () => {
    render(<LiveChangeNotices />)
    act(() => useLiveChangesStore.getState().addNotices(['One']))
    act(() => useLiveChangesStore.getState().addNotices(['Two']))
    act(() => useLiveChangesStore.getState().setNotice('rebuild:g1', 'Rebuilt without an arc'))
    expect(currentAnnouncements().map((line) => line.text)).toEqual(['One', 'Rebuilt without an arc'])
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
