import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { BranchComparisonModal } from './LazyBranchComparisonModal'
import type { BranchComparisonModalProps } from './BranchComparisonModal'

const loaded = vi.hoisted(() => ({ mounts: 0 }))

vi.mock('./BranchComparisonModal', async () => {
  const { useEffect } = await import('react')
  return {
    BranchComparisonModal: ({ isOpen }: BranchComparisonModalProps) => {
      useEffect(() => {
        loaded.mounts += 1
      }, [])
      return isOpen ? <div role="dialog" aria-label="Compare branches" /> : null
    },
  }
})

describe('the Compare branches dialog, loaded on first open (#103)', () => {
  it('fetches nothing until it is opened, then stays mounted across a close', async () => {
    const { rerender } = render(<BranchComparisonModal isOpen={false} onClose={() => {}} />)
    await vi.dynamicImportSettled()
    expect(loaded.mounts).toBe(0)

    rerender(<BranchComparisonModal isOpen onClose={() => {}} />)
    expect(await screen.findByRole('dialog', { name: 'Compare branches' })).toBeInTheDocument()

    rerender(<BranchComparisonModal isOpen={false} onClose={() => {}} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    rerender(<BranchComparisonModal isOpen onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: 'Compare branches' })).toBeInTheDocument()
    // The same instance: what was chosen in it is kept.
    expect(loaded.mounts).toBe(1)
  })
})
