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

/**
 * A call that subscribes to the whole store: no selector, or one that returns
 * the state itself (`useGlobalStore((state) => state)`, also inside
 * `useShallow`).
 */
const WHOLE_STORE =
  /useGlobalStore\(\s*(?:\)|(?:useShallow\(\s*)?\(?\s*(\w+)(?:\s*:\s*[\w.<>[\]]+)?\s*\)?\s*=>\s*\1\s*[,)])/

const sources = import.meta.glob(['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}', '!../test/**'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>

describe('global store subscriptions (#103)', () => {
  it('no source file subscribes to the whole store', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(100)
    const whole = Object.entries(sources)
      .filter(([, text]) => WHOLE_STORE.test(text))
      .map(([file]) => file)
    expect(whole).toEqual([])
  })

  it('recognises each way of subscribing to the whole store, and not a selector', () => {
    for (const call of [
      'useGlobalStore()',
      'useGlobalStore( )',
      'useGlobalStore(s => s)',
      'useGlobalStore((state) => state)',
      'useGlobalStore((state: GlobalState) => state)',
      'useGlobalStore(useShallow((s) => s))',
    ]) {
      expect(WHOLE_STORE.test(call), call).toBe(true)
    }
    for (const call of [
      'useGlobalStore((state) => state.sessionData)',
      'useGlobalStore((s) => s.error)',
      'useGlobalStore(useShallow((state) => ({ a: state.a })))',
      'useGlobalStore.getState()',
      'useGlobalStore(selectSession)',
    ]) {
      expect(WHOLE_STORE.test(call), call).toBe(false)
    }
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
