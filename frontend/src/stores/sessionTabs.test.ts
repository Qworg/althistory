/**
 * Two tabs share one saved session (#126). Each tab is its own copy of the
 * store module here (`vi.resetModules`), over the one localStorage, as two
 * tabs of the app are.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import type { CausalGraphSavedLayout, SessionData } from '@/types'

type Store = typeof import('./globalStore').useGlobalStore

async function openTab(): Promise<Store> {
  vi.resetModules()
  const { useGlobalStore } = await import('./globalStore')
  useGlobalStore.getState().loadSessionData()
  return useGlobalStore
}

const arranged = (x: number, usedAt: number): CausalGraphSavedLayout => ({ positions: { e1: { x, y: 0 } }, userArranged: true, usedAt })

/** What CausalGraphComponent does on a drag: this graph's layout, the rest as this tab holds them. */
function arrange(tab: Store, graphId: string, layout: CausalGraphSavedLayout) {
  const { sessionData, updateSessionData } = tab.getState()
  const causalGraph = sessionData.viewportState.causalGraph
  updateSessionData({
    viewportState: {
      ...sessionData.viewportState,
      causalGraph: { ...causalGraph, causalLayouts: { ...causalGraph.causalLayouts, [graphId]: layout } },
    },
  })
}

const stored = (): SessionData => JSON.parse(localStorage.getItem('timeline-interface-session') as string).state

describe('two tabs, one saved session (#126)', () => {
  beforeEach(() => localStorage.clear())

  it('a tab saving its own change keeps the layout another tab just saved', async () => {
    const tabA = await openTab()
    const tabB = await openTab()

    arrange(tabA, 'graph-a', arranged(100, 1))
    // Tab B has not heard of it, and saves a layout of another graph.
    arrange(tabB, 'graph-b', arranged(200, 2))

    expect(stored().viewportState.causalGraph.causalLayouts).toEqual({
      'graph-a': arranged(100, 1),
      'graph-b': arranged(200, 2),
    })
    // And tab B holds both now.
    expect(tabB.getState().sessionData.viewportState.causalGraph.causalLayouts?.['graph-a']).toEqual(arranged(100, 1))
  })

  it('a tab saving another field keeps the other tab’s fields', async () => {
    const tabA = await openTab()
    const tabB = await openTab()

    arrange(tabA, 'graph-a', arranged(100, 1))
    act(() => tabB.getState().setViewMode('causal'))

    expect(stored().lastViewMode).toBe('causal')
    expect(stored().viewportState.causalGraph.causalLayouts?.['graph-a']).toEqual(arranged(100, 1))
  })

  it('a tab takes in another tab’s save from the storage event, keeping its own unsaved change', async () => {
    const tabA = await openTab()
    const tabB = await openTab()
    const { useStoreInitialization } = await import('@/hooks/useStoreInitialization')
    // The hook and tab B are the same module instance (the last one opened).
    renderHook(() => useStoreInitialization())

    // An unsaved change in tab B (set directly, as the debounced save catches).
    act(() => tabB.setState({ sessionData: { ...tabB.getState().sessionData, recentSearches: ['Rubicon'] } }))
    arrange(tabA, 'graph-a', arranged(100, 1))

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'timeline-interface-session' }))
    })
    const session = tabB.getState().sessionData
    expect(session.viewportState.causalGraph.causalLayouts?.['graph-a']).toEqual(arranged(100, 1))
    expect(session.recentSearches).toEqual(['Rubicon'])
  })

  it('does not take another tab’s view, filters or "fit to view" from the storage event', async () => {
    const tabA = await openTab()
    const tabB = await openTab()
    const { useStoreInitialization } = await import('@/hooks/useStoreInitialization')
    renderHook(() => useStoreInitialization())
    const timelineB = tabB.getState().sessionData.viewportState.timeline

    // Tab A refits its timeline (F) and switches to the causal view.
    act(() => {
      const { sessionData, updateSessionData } = tabA.getState()
      updateSessionData({
        viewportState: {
          ...sessionData.viewportState,
          timeline: { ...sessionData.viewportState.timeline, fitToViewTrigger: 7 },
        },
      })
      tabA.getState().setViewMode('causal')
    })
    arrange(tabA, 'graph-a', arranged(100, 1))
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'timeline-interface-session' }))
    })

    const session = tabB.getState().sessionData
    expect(session.viewportState.timeline).toEqual(timelineB)
    expect(session.lastViewMode).toBe('timeline')
    expect(session.viewportState.causalGraph.causalLayouts?.['graph-a']).toEqual(arranged(100, 1))
    // Tab B's next save keeps tab A's choices in storage all the same.
    arrange(tabB, 'graph-b', arranged(200, 2))
    expect(stored().lastViewMode).toBe('causal')
    expect(stored().viewportState.timeline.fitToViewTrigger).toBe(7)
    expect(tabB.getState().sessionData.viewportState.timeline.fitToViewTrigger).toBe(timelineB.fitToViewTrigger)
  })

  it('a change whose write failed (storage full) is written by the next save', async () => {
    const tab = await openTab()
    tab.getState().updateSessionData({ recentSearches: ['first'] })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('quota', 'QuotaExceededError')
    })
    tab.getState().updateSessionData({ lastSelectedEvents: ['e1'] })
    setItem.mockRestore()
    warn.mockRestore()

    tab.getState().updateSessionData({ lastViewMode: 'causal' })
    expect(stored().lastSelectedEvents).toEqual(['e1'])
    expect(stored().lastViewMode).toBe('causal')
  })

  it('writes a choice this tab makes again, though it equals what the tab last read', async () => {
    const tabA = await openTab()
    const tabB = await openTab()
    act(() => tabB.getState().setViewMode('causal'))
    expect(stored().lastViewMode).toBe('causal')

    // Tab A never left the timeline, and picks it again: its latest choice.
    act(() => tabA.getState().setViewMode('timeline'))
    expect(stored().lastViewMode).toBe('timeline')
    // And tab B's other fields are still kept.
    arrange(tabB, 'graph-b', arranged(200, 2))
    act(() => tabA.getState().setViewMode('timeline'))
    expect(stored().viewportState.causalGraph.causalLayouts?.['graph-b']).toEqual(arranged(200, 2))
  })

  it('takes alternating choices of two tabs as each one’s latest', async () => {
    const tabA = await openTab()
    const tabB = await openTab()
    const range = (end: number) => ({ start: new Date('1800-01-01T00:00:00Z'), end: new Date(`${end}-01-01T00:00:00Z`) })
    act(() => tabA.getState().setFilters({ ...tabA.getState().activeFilters, dateRange: range(1950) }))
    act(() => tabB.getState().setViewMode('causal'))
    act(() => tabB.getState().setFilters({ ...tabB.getState().activeFilters, dateRange: range(1850) }))
    act(() => tabA.getState().setViewMode('timeline'))
    act(() => tabA.getState().setFilters({ ...tabA.getState().activeFilters, dateRange: range(1960) }))

    expect(stored().lastViewMode).toBe('timeline')
    expect(stored().lastActiveFilters.dateRange?.end).toBe('1960-01-01T00:00:00.000Z')
  })

  it('does not restore a stored selection, which may be another tab’s, of another graph', async () => {
    localStorage.setItem(
      'timeline-interface-session',
      JSON.stringify({
        state: { lastViewMode: 'causal', lastSelectedEvents: ['event-of-graph-a'], lastSelectedArcs: ['arc-of-graph-a'] },
        version: 1,
        timestamp: Date.now(),
      }),
    )
    const tab = await openTab()
    // The record was read: its view is restored.
    expect(tab.getState().viewMode).toBe('causal')
    expect(tab.getState().selectedEvents).toEqual([])
    expect(tab.getState().selectedArcs).toEqual([])
  })

  it('ignores a storage event for another key', async () => {
    await openTab()
    const tabB = await openTab()
    const { useStoreInitialization } = await import('@/hooks/useStoreInitialization')
    renderHook(() => useStoreInitialization())
    const before = tabB.getState().sessionData

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'timeline-interface-preferences' }))
    })
    expect(tabB.getState().sessionData).toBe(before)
  })
})
