/**
 * A component or hook that calls `useGlobalStore()` with no selector
 * re-renders on every change to the store: an error notice, a loading
 * operation, a drag (CLAUDE.md pitfall 3, #103). Each one picks the fields it
 * reads, with a selector or `useShallow`.
 */
import { describe, it, expect } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useGlobalStore } from './globalStore'
import { useCausalPathExploration } from '@/hooks/useCausalPathExploration'

const sources = import.meta.glob(['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}', '!../test/**'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>

describe('global store subscriptions (#103)', () => {
  it('no source file subscribes to the whole store', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(100)
    const whole = Object.entries(sources)
      .filter(([, text]) => /useGlobalStore\(\s*\)/.test(text))
      .map(([file]) => file)
    expect(whole).toEqual([])
  })

  it('a hook does not re-render for store changes it does not read', () => {
    let renders = 0
    renderHook(() => {
      renders += 1
      return useCausalPathExploration()
    })
    const before = renders

    act(() => {
      useGlobalStore.getState().addLoadingOperation('unrelated')
      useGlobalStore.getState().setSelectedEvents(['e1'])
    })
    expect(renders).toBe(before)

    act(() => {
      useGlobalStore.getState().removeLoadingOperation('unrelated')
      useGlobalStore.getState().setSelectedEvents([])
    })
  })
})
