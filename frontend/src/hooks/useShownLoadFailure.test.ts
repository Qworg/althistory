import { afterEach, describe, expect, it } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { holdGraphSwitch } from '@/services/dialogHold'
import { useShownLoadFailure } from './useShownLoadFailure'

let release: (() => void) | null = null
afterEach(() => release?.())
const openDialog = () => act(() => void (release = holdGraphSwitch()))
const closeDialog = () => act(() => release?.())
const failure = { what: 'this graph’s events' }
const render = (initial: { failure: typeof failure | null; content: boolean }) =>
  renderHook((props: typeof initial) => useShownLoadFailure(props.failure, props.content), { initialProps: initial })

describe('useShownLoadFailure', () => {
  it('waits for the dialog over the content to close', () => {
    const { result, rerender } = render({ failure: null, content: true })
    openDialog()
    rerender({ failure, content: true })
    expect(result.current).toBeNull()
    closeDialog()
    expect(result.current).toBe(failure)
  })

  it('is shown under a dialog when there is nothing else to show, or it was shown already', () => {
    const { result, rerender } = render({ failure, content: true })
    expect(result.current).toBe(failure)
    openDialog()
    expect(result.current).toBe(failure)
    rerender({ failure: null, content: false })
    rerender({ failure, content: false })
    expect(result.current).toBe(failure)
  })
})
