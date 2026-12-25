import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import CausalChainNavigationControls, { type CausalChainNavigationControlsProps } from './CausalChainNavigationControls'
import type { CausalPath } from '@/types'

const path: CausalPath = {
  events: ['a', 'b'],
  relationships: [{ weight: 0.8, evidence: 'e', confidence: 0.9, relationship_type: 'direct' }],
  total_strength: 0.72,
  relationship_weights: [0.8],
  depth: 1
}

function renderControls(props: Partial<CausalChainNavigationControlsProps> = {}) {
  const handlers = {
    onPathSelect: vi.fn(),
    onStepNavigate: vi.fn(),
    onNextStep: vi.fn(),
    onPreviousStep: vi.fn(),
    onNextPath: vi.fn(),
    onPreviousPath: vi.fn(),
    onToggleAutoAdvance: vi.fn(),
    onSetAutoAdvanceInterval: vi.fn(),
    onStopNavigation: vi.fn()
  }
  const result = render(
    <CausalChainNavigationControls
      availablePaths={[path]}
      currentPathIndex={0}
      currentStepIndex={0}
      isNavigating={true}
      autoAdvance={false}
      autoAdvanceInterval={2000}
      {...handlers}
      {...props}
    />
  )
  return { ...result, handlers }
}

describe('CausalChainNavigationControls', () => {
  it('names the auto-advance switch and says whether it is on', () => {
    const { handlers, rerender } = renderControls()
    const toggle = screen.getByRole('button', { name: 'Auto-advance' })
    expect(toggle).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(toggle)
    expect(handlers.onToggleAutoAdvance).toHaveBeenCalledTimes(1)

    rerender(
      <CausalChainNavigationControls
        availablePaths={[path]}
        currentPathIndex={0}
        currentStepIndex={0}
        isNavigating={true}
        autoAdvance={true}
        autoAdvanceInterval={2000}
        {...handlers}
      />
    )
    expect(screen.getByRole('button', { name: 'Auto-advance' })).toHaveAttribute('aria-pressed', 'true')
  })

  // #181: 60% for one link and 74% for three, sorted the other way round.
  it('shows the strength the paths are ordered by, which falls as a path gets longer', () => {
    const relationship = { weight: 0.8, evidence: 'e', confidence: 0.9, relationship_type: 'direct' as const }
    const longer: CausalPath = { ...path, events: ['a', 'b', 'c'], relationships: [relationship, relationship], total_strength: 0.8, depth: 2 }
    const { unmount } = renderControls({ availablePaths: [path, longer] })
    expect(screen.getByText('cumulative strength 0.72')).toBeInTheDocument()
    unmount()
    renderControls({ availablePaths: [path, longer], currentPathIndex: 1, currentStepIndex: 1 })
    expect(screen.getByText('cumulative strength 0.52')).toBeInTheDocument()
    expect(screen.getByText('weight 0.80')).toBeInTheDocument()
    expect(screen.getByText('confidence 0.90')).toBeInTheDocument()
  })
})
