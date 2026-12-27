import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { currentAnnouncements, resetAnnouncements, SETTLE_MS } from '@/components/a11y/announcer'
import { setTabGraphId } from '@/services/activeGraph'
import { useGlobalStore } from '@/stores/globalStore'
import type { FilterState } from '@/types'
import { useAnnounceFilterResult, type FilterResult } from './useAnnounceFilterResult'

const none = useGlobalStore.getInitialState().activeFilters
const searching = (searchQuery: string): FilterState => ({ ...none, searchQuery })
const said = () => currentAnnouncements().map((line) => line.text)

function View({ filters, result }: { filters: FilterState; result: FilterResult }) {
  useAnnounceFilterResult(filters, result)
  return null
}

describe('what a filter leaves, said aloud', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetAnnouncements()
  })
  afterEach(() => vi.useRealTimers())

  it('gives the count after the typing, none for no match, and all once cleared', () => {
    const { rerender } = render(<View filters={none} result={{ shown: 19, total: 19 }} />)
    const change = (filters: FilterState, shown: number, wait = SETTLE_MS) => {
      rerender(<View filters={filters} result={{ shown, total: 19 }} />)
      act(() => vi.advanceTimersByTime(wait))
    }
    change(searching('c'), 12, 100)
    change(searching('cl'), 6, 100)
    change(searching('clerks'), 3)
    change(searching('zzzz'), 0)
    change(none, 19)
    expect(said()).toEqual(['Showing 3 of 19 events', 'No events match the filters', 'No filters: showing all 19 events'])
  })

  // The switch then says the graph's name alone: its whole count is not what is shown.
  it('says what the filters leave of a graph opened with them on, not of the one the app starts with', () => {
    act(() => setTabGraphId('g1'))
    const first = render(<View filters={searching('clerks')} result={{ shown: 3, total: 19 }} />)
    act(() => vi.advanceTimersByTime(SETTLE_MS * 2))
    expect(said()).toEqual([])
    first.unmount()
    act(() => setTabGraphId('g2'))
    // Drawn anew once its world calendar is read.
    render(<View filters={searching('clerks')} result={{ shown: 0, total: 9 }} />).unmount()
    const second = render(<View filters={searching('clerks')} result={{ shown: 0, total: 9 }} />)
    act(() => vi.advanceTimersByTime(SETTLE_MS))
    expect(said()).toEqual(['No events match the filters'])
    second.unmount()
    // Another view of the same graph says nothing new.
    render(<View filters={searching('clerks')} result={{ shown: 0, total: 9 }} />)
    act(() => vi.advanceTimersByTime(SETTLE_MS * 2))
    expect(said()).toHaveLength(1)
  })

  it('waits for the server, and leaves a large graph’s count to the view’s own line', () => {
    const { rerender } = render(<View filters={none} result={{ shown: 1000, total: null }} />)
    rerender(<View filters={searching('zz')} result={{ shown: 0, total: null, pending: true, saidByView: true }} />)
    act(() => vi.advanceTimersByTime(5 * SETTLE_MS))
    expect(said()).toEqual([])
    rerender(<View filters={searching('zz')} result={{ shown: 0, total: null, saidByView: true }} />)
    act(() => vi.advanceTimersByTime(SETTLE_MS))
    expect(said()).toEqual(['No events match the filters'])
    rerender(<View filters={searching('z')} result={{ shown: 40, total: null, saidByView: true }} />)
    act(() => vi.advanceTimersByTime(SETTLE_MS))
    expect(said()).toHaveLength(1)
  })
})
