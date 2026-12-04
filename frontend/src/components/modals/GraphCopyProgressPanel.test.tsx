import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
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
      refreshCopyStatus: vi.fn(),
      cancelCopy: vi.fn(),
      clearCompletedOperations: vi.fn(),
      isCreatingCopy: false,
      isRefreshingStatus: false,
    })
  })

  // A copy runs on the server as a job (#47).
  it('shows how far a running copy has got, and offers to cancel it on the server', () => {
    render(<GraphCopyProgressPanel isOpen onClose={vi.fn()} />)

    expect(screen.getByText(/Copying/)).toHaveTextContent('Copying… 40%')
    expect(screen.getByRole('button', { name: 'Refresh status of Big copy' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the copy Big copy' }))
    expect(vi.mocked(useGraphCopy).mock.results[0]!.value.cancelCopy).toHaveBeenCalledWith('graph-copy-1')
  })

  it('says how long a running copy has left, from the rate this browser saw (Req 11.3)', () => {
    // The server's clock is an hour behind this browser's: its created_at
    // says nothing about how long the copy has run here.
    vi.useFakeTimers({ now: new Date('2026-11-30T01:00:00Z') })
    // A copy no other test has shown: the tab remembers where it first saw each.
    const skewed = { ...running, id: 'graph-copy-skewed' }
    vi.mocked(useGraphCopy).mockReturnValue({
      ...vi.mocked(useGraphCopy)(),
      copyState: { ...copyState, activeOperations: [skewed] },
    })
    try {
      const { rerender } = render(<GraphCopyProgressPanel isOpen onClose={vi.fn()} />)
      expect(screen.getByText(/Copying/)).toHaveTextContent('Copying… 40% · estimating the time left')

      // The next poll, 10 s later: 10% in 10 s, so 50 s for the other 50%.
      vi.setSystemTime(new Date('2026-11-30T01:00:10Z'))
      vi.mocked(useGraphCopy).mockReturnValue({
        ...vi.mocked(useGraphCopy)(),
        copyState: { ...copyState, activeOperations: [{ ...skewed, progress: 50 }] },
      })
      rerender(<GraphCopyProgressPanel isOpen onClose={vi.fn()} />)
      expect(screen.getByText(/Copying/)).toHaveTextContent('Copying… 50% · about 50 s left')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the rate when the panel is closed and opened again', () => {
    vi.useFakeTimers({ now: new Date('2026-11-30T02:00:00Z') })
    try {
      const copy = { ...running, id: 'graph-copy-reopened', progress: 20 }
      const withCopy = (progress: number) =>
        vi.mocked(useGraphCopy).mockReturnValue({
          ...vi.mocked(useGraphCopy)(),
          copyState: { ...copyState, activeOperations: [{ ...copy, progress }] },
        })
      withCopy(20)
      const first = render(<GraphCopyProgressPanel isOpen onClose={vi.fn()} />)
      first.unmount()

      // Opened again 10 s and 20% later: 20% in 10 s, so 30 s for the other 60%.
      vi.setSystemTime(new Date('2026-11-30T02:00:10Z'))
      withCopy(40)
      render(<GraphCopyProgressPanel isOpen onClose={vi.fn()} />)
      expect(screen.getByText(/Copying/)).toHaveTextContent('Copying… 40% · about 30 s left')
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads Cancelling… until the server says the copy stopped, and offers no second cancel', () => {
    vi.mocked(useGraphCopy).mockReturnValue({
      ...vi.mocked(useGraphCopy)(),
      copyState: { ...copyState, activeOperations: [{ ...running, cancelling: true }] },
    })
    render(<GraphCopyProgressPanel isOpen onClose={vi.fn()} />)
    expect(screen.getByText('Cancelling…')).toBeInTheDocument()
    expect(screen.queryByText(/Copying/)).not.toBeInTheDocument()
    const cancel = screen.getByRole('button', { name: 'Cancel the copy Big copy' })
    expect(cancel).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(cancel)
    expect(vi.mocked(useGraphCopy).mock.results.slice(-1)[0]!.value.cancelCopy).not.toHaveBeenCalled()
  })

  it('shows a cancelled copy as cancelled, with no way to switch to it', () => {
    vi.mocked(useGraphCopy).mockReturnValue({
      ...vi.mocked(useGraphCopy)(),
      copyState: {
        ...copyState,
        activeOperations: [],
        completedOperations: [{ ...running, status: 'cancelled', completed_at: '2026-11-30T01:00:00Z' }],
      },
    })
    render(<GraphCopyProgressPanel isOpen onClose={vi.fn()} onSwitchToGraph={vi.fn()} />)
    expect(screen.getAllByText('Cancelled').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Switch to copy' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Cancel the copy/ })).not.toBeInTheDocument()
  })
})
