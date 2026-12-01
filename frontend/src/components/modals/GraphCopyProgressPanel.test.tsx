import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { GraphCopyProgressPanel } from './GraphCopyProgressPanel'
import { useGraphCopy } from '@/hooks/useGraphCopy'
import { CopyOperation } from '@/types'

vi.mock('@/hooks/useGraphCopy')

const running: CopyOperation = {
  id: 'graph-copy-1',
  name: 'Big copy',
  type: 'full',
  status: 'in_progress',
  progress: 40,
  created_at: '2026-11-30T00:00:00Z',
  parameters: {},
}

const copyState: ReturnType<typeof useGraphCopy>['copyState'] = {
  activeOperations: [running],
  completedOperations: [],
  selectedTimeRange: null,
  selectedFilter: null,
  copyName: '',
  isCreatingCopy: false,
}

describe('GraphCopyProgressPanel', () => {
  beforeEach(() => {
    vi.mocked(useGraphCopy).mockReturnValue({
      copyState,
      setCopyName: vi.fn(),
      setSelectedTimeRange: vi.fn(),
      setSelectedFilter: vi.fn(),
      createFullCopy: vi.fn(() => Promise.resolve()),
      createTimeRangeCopy: vi.fn(() => Promise.resolve()),
      createFilteredCopy: vi.fn(() => Promise.resolve()),
      cancelCopy: vi.fn(),
      refreshCopyStatus: vi.fn(),
      clearCompletedOperations: vi.fn(),
      isCreatingCopy: false,
      isRefreshingStatus: false,
    })
  })

  // A copy runs on the server as a job (#47).
  it('shows how far a running copy has got, and offers no Cancel the server could not honour', () => {
    render(<GraphCopyProgressPanel isOpen onClose={vi.fn()} />)

    expect(screen.getByText(/Copying/)).toHaveTextContent('Copying… 40%')
    expect(screen.getByRole('button', { name: 'Refresh status of Big copy' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Cancel copy/ })).not.toBeInTheDocument()
  })
})
