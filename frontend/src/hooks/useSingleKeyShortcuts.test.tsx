import { act, render, screen } from '@testing-library/react'
import type { Core } from 'cytoscape'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CausalGraphLayoutManager } from '@/components/causal-graph/CausalGraphLayoutManager'
import { useGlobalStore } from '@/stores/globalStore'
import { createMockCytoscape } from '@/test/__mocks__/cytoscape'
import { stubPhone } from '@/test/touchScreen'
import { useKeyHint } from './useSingleKeyShortcuts'

const initial = useGlobalStore.getState().userPreferences
const switchOff = () =>
  act(() => useGlobalStore.setState({ userPreferences: { ...initial, accessibility: { ...initial.accessibility, singleKeyShortcuts: false } } }))

function Tip({ text }: { text: string }) {
  return <p>{useKeyHint()(text)}</p>
}

describe('no key is offered that does nothing (#170)', () => {
  beforeEach(() => useGlobalStore.setState({ userPreferences: initial }))
  afterEach(() => {
    vi.unstubAllGlobals()
    act(() => useGlobalStore.setState({ userPreferences: initial }))
  })

  it('takes the key off a tooltip while single-key shortcuts are off', () => {
    render(<Tip text="Show Filters (Shift+F)" />)
    expect(screen.getByText('Show Filters (Shift+F)')).toBeInTheDocument()
    switchOff()
    expect(screen.getByText('Show Filters')).toBeInTheDocument()
  })

  const layoutMenu = () => render(<CausalGraphLayoutManager cytoscapeInstance={createMockCytoscape() as unknown as Core} />)

  it('takes the layout keys away with them', () => {
    layoutMenu()
    expect(screen.getByText('Switch with the keys')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^clusters/i })).toHaveAttribute('aria-keyshortcuts', '1')
    switchOff()
    expect(screen.queryByText('Switch with the keys')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^clusters/i })).not.toHaveAttribute('aria-keyshortcuts')
  })

  it('shows no layout keys to a finger (#182)', () => {
    stubPhone()
    layoutMenu()
    expect(screen.queryByText('Switch with the keys')).not.toBeInTheDocument()
  })
})
