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
