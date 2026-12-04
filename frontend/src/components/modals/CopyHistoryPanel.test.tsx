import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'vitest-axe'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { CopyHistoryPanel } from './CopyHistoryPanel'
import { useGraphCopy } from '@/hooks/useGraphCopy'
import { CopyOperation } from '@/types'
import { formatHistoricalRange } from '@/utils/historicalTime'

// Mock the useGraphCopy hook
vi.mock('@/hooks/useGraphCopy')

// Tuple-typed so that the fixture indices below are not widened to
// `CopyOperation | undefined` by noUncheckedIndexedAccess.
const mockOperations: [CopyOperation, CopyOperation, CopyOperation] = [
  {
    id: '1',
    name: 'Test Copy 1',
    type: 'full',
    status: 'completed',
    progress: 100,
    created_at: '2023-01-01T00:00:00Z',
    completed_at: '2023-01-01T00:05:00Z',
    parameters: {},
    sourceGraphId: 'graph-source'
  },
  {
    id: '2',
    name: 'Test Copy 2',
    type: 'time_range',
    status: 'failed',
    progress: 50,
    error_message: 'Network error',
    created_at: '2023-01-02T00:00:00Z',
    completed_at: '2023-01-02T00:03:00Z',
    parameters: {
      timeRange: {
        start: new Date('2023-01-01'),
        end: new Date('2023-12-31')
      }
    }
  },
  {
    id: '3',
    name: 'Test Copy 3',
    type: 'filtered',
    status: 'in_progress',
    progress: 75,
    created_at: '2023-01-03T00:00:00Z',
    parameters: {
      filter: {
        actors: ['Actor1', 'Actor2'],
        targets: ['Target1']
      }
    }
  }
]

const mockCopyState: ReturnType<typeof useGraphCopy>['copyState'] = {
  activeOperations: [mockOperations[2]], // in_progress operation
  completedOperations: [mockOperations[0], mockOperations[1]], // completed and failed
  selectedTimeRange: null,
  selectedFilter: null,
  copyName: '',
  isCreatingCopy: false
}

// Full typed stand-in for UseGraphCopyReturn: the panel only touches copyState
// and clearCompletedOperations, but the automocked module is still typed against
// the real hook's return type, so every member has to be present.
const createMockUseGraphCopy = (copyState: ReturnType<typeof useGraphCopy>['copyState']) => ({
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
  isRefreshingStatus: false
})

const mockUseGraphCopy = createMockUseGraphCopy(mockCopyState)

const createWrapper = () => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false }
    }
  })
  
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      {children}
    </QueryClientProvider>
  )
}

describe('CopyHistoryPanel', () => {
  const mockOnClose = vi.fn()
  const mockOnSwitchToGraph = vi.fn()
  const mockOnCompareGraphs = vi.fn()
  const mockOnDeleteCopy = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(useGraphCopy).mockReturnValue(mockUseGraphCopy)
  })

  it('should not render when closed', () => {
    render(
      <CopyHistoryPanel
        isOpen={false}
        onClose={mockOnClose}
        onSwitchToGraph={mockOnSwitchToGraph}
        onCompareGraphs={mockOnCompareGraphs}
        onDeleteCopy={mockOnDeleteCopy}
      />,
      { wrapper: createWrapper() }
    )

    expect(screen.queryByText('Copy history')).not.toBeInTheDocument()
  })

  it('should render when open', () => {
    render(
      <CopyHistoryPanel
        isOpen={true}
        onClose={mockOnClose}
        onSwitchToGraph={mockOnSwitchToGraph}
        onCompareGraphs={mockOnCompareGraphs}
        onDeleteCopy={mockOnDeleteCopy}
      />,
      { wrapper: createWrapper() }
    )

    expect(screen.getByRole('dialog', { name: 'Copy history' })).toBeInTheDocument()
    expect(screen.getByText(/Branches are listed in the graph manager/)).toBeInTheDocument()
  })

  it('should display all operations', () => {
    render(
      <CopyHistoryPanel
        isOpen={true}
        onClose={mockOnClose}
        onSwitchToGraph={mockOnSwitchToGraph}
        onCompareGraphs={mockOnCompareGraphs}
        onDeleteCopy={mockOnDeleteCopy}
      />,
      { wrapper: createWrapper() }
    )

    expect(screen.getByText('Test Copy 1')).toBeInTheDocument()
    expect(screen.getByText('Test Copy 2')).toBeInTheDocument()
    expect(screen.getByText('Test Copy 3')).toBeInTheDocument()
  })

  it('should show correct status indicators', () => {
    render(
      <CopyHistoryPanel
        isOpen={true}
        onClose={mockOnClose}
        onSwitchToGraph={mockOnSwitchToGraph}
        onCompareGraphs={mockOnCompareGraphs}
        onDeleteCopy={mockOnDeleteCopy}
      />,
      { wrapper: createWrapper() }
    )

    const table = screen.getByRole('table')
    expect(within(table).getByText('Completed')).toBeInTheDocument()
    expect(within(table).getByText('Failed')).toBeInTheDocument()
    expect(within(table).getByText('In progress')).toBeInTheDocument()
    // Copies are named for what they are.
    expect(within(table).getByText('Full copy')).toBeInTheDocument()
    expect(within(table).getByText('Time-range copy')).toBeInTheDocument()
    expect(within(table).getByText('Filtered copy')).toBeInTheDocument()
  })

  it('should filter operations by status', async () => {
    const user = userEvent.setup()
    
    render(
      <CopyHistoryPanel
        isOpen={true}
        onClose={mockOnClose}
        onSwitchToGraph={mockOnSwitchToGraph}
        onCompareGraphs={mockOnCompareGraphs}
        onDeleteCopy={mockOnDeleteCopy}
      />,
      { wrapper: createWrapper() }
    )

    // Filter by completed
    const statusFilter = screen.getByDisplayValue('All statuses')
    await user.selectOptions(statusFilter, 'completed')

    // Should only show completed operations
    expect(screen.getByText('Test Copy 1')).toBeInTheDocument()
    expect(screen.queryByText('Test Copy 2')).not.toBeInTheDocument()
    expect(screen.queryByText('Test Copy 3')).not.toBeInTheDocument()
  })

  it('should search operations by name', async () => {
    const user = userEvent.setup()
    
    render(
      <CopyHistoryPanel
        isOpen={true}
        onClose={mockOnClose}
        onSwitchToGraph={mockOnSwitchToGraph}
        onCompareGraphs={mockOnCompareGraphs}
        onDeleteCopy={mockOnDeleteCopy}
      />,
      { wrapper: createWrapper() }
    )

    const searchInput = screen.getByPlaceholderText('Search by name or type...')
    await user.type(searchInput, 'Copy 1')

    // Should only show matching operation
    expect(screen.getByText('Test Copy 1')).toBeInTheDocument()
    expect(screen.queryByText('Test Copy 2')).not.toBeInTheDocument()
    expect(screen.queryByText('Test Copy 3')).not.toBeInTheDocument()
  })

  it('should sort operations by different fields', async () => {
    const user = userEvent.setup()
    
    render(
      <CopyHistoryPanel
        isOpen={true}
        onClose={mockOnClose}
        onSwitchToGraph={mockOnSwitchToGraph}
        onCompareGraphs={mockOnCompareGraphs}
        onDeleteCopy={mockOnDeleteCopy}
      />,
      { wrapper: createWrapper() }
    )

    // Sorted by creation date first
    expect(screen.getByRole('columnheader', { name: /Created/ })).toHaveAttribute('aria-sort', 'descending')

    // The header is a button, so sorting works from the keyboard too
    await user.click(screen.getByRole('button', { name: 'Name' }))

    expect(screen.getByRole('columnheader', { name: /Name/ })).toHaveAttribute('aria-sort', 'ascending')
    expect(screen.getByRole('columnheader', { name: /Created/ })).toHaveAttribute('aria-sort', 'none')
    const rows = screen.getAllByRole('row').slice(1)
    expect(rows.map((row) => within(row).getAllByRole('cell')[0]?.textContent)).toEqual([
      'Test Copy 1', expect.stringContaining('Test Copy 2'), expect.stringContaining('Test Copy 3'),
    ])
  })

  it('should call onSwitchToGraph when Open button is clicked', async () => {
    const user = userEvent.setup()
    
    render(
      <CopyHistoryPanel
        isOpen={true}
        onClose={mockOnClose}
        onSwitchToGraph={mockOnSwitchToGraph}
        onCompareGraphs={mockOnCompareGraphs}
        onDeleteCopy={mockOnDeleteCopy}
      />,
      { wrapper: createWrapper() }
    )

    const openButton = screen.getByText('Open')
    await user.click(openButton)

    // The copy's id is the id of the graph it created, so that is what the
    // switch needs -- resolving the name against the graph list would fail
    // right after a copy, because the list has not been refreshed.
    expect(mockOnSwitchToGraph).toHaveBeenCalledWith('1')
  })

  it('should call onCompareGraphs when Compare button is clicked', async () => {
    const user = userEvent.setup()
    
    render(
      <CopyHistoryPanel
        isOpen={true}
        onClose={mockOnClose}
        onSwitchToGraph={mockOnSwitchToGraph}
        onCompareGraphs={mockOnCompareGraphs}
        onDeleteCopy={mockOnDeleteCopy}
      />,
      { wrapper: createWrapper() }
    )

    // The row is found by its name, so the assertion names the copy whose
    // Compare button was clicked rather than depending on the sort order.
    const row = screen.getByText('Test Copy 1').closest('tr')
    if (!row) throw new Error('expected the copy to be in a table row')

    const compareButton = within(row).getByText('Compare')
    await user.click(compareButton)

    // The copy's graph id is passed too: without it the comparison falls back
    // to "the first graph that is not the active one", which is not
    // necessarily the copy that was clicked.
    // And the graph it was copied from: the original to compare with, not
    // whichever graph is open now (#111).
    expect(mockOnCompareGraphs).toHaveBeenCalledWith('Original', 'Test Copy 1', '1', 'graph-source')
  })

  it('should call onDeleteCopy when Delete button is clicked', async () => {
    const user = userEvent.setup()

    render(
      <CopyHistoryPanel
        isOpen={true}
        onClose={mockOnClose}
        onSwitchToGraph={mockOnSwitchToGraph}
        onCompareGraphs={mockOnCompareGraphs}
        onDeleteCopy={mockOnDeleteCopy}
      />,
      { wrapper: createWrapper() }
    )

    // Only a finished copy can be deleted: a running one is still being filled, a failed one is gone (#47).
    const deleteButtons = screen.getAllByText('Delete')
    expect(deleteButtons).toHaveLength(1)
    const firstDeleteButton = deleteButtons[0]
    if (!firstDeleteButton) throw new Error('expected at least one Delete button')
    await user.click(firstDeleteButton)

    // Deleting a copy deletes a graph, so it asks first and nothing happens
    // until the confirmation is accepted.
    expect(mockOnDeleteCopy).not.toHaveBeenCalled()
    expect(screen.getByRole('heading', { name: 'Delete this copy?' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Delete copy' }))

    expect(mockOnDeleteCopy).toHaveBeenCalledWith('1')
  })

  it('should not delete when the confirmation is cancelled', async () => {
    const user = userEvent.setup()

    render(
      <CopyHistoryPanel
        isOpen={true}
        onClose={mockOnClose}
        onSwitchToGraph={mockOnSwitchToGraph}
        onCompareGraphs={mockOnCompareGraphs}
        onDeleteCopy={mockOnDeleteCopy}
      />,
      { wrapper: createWrapper() }
    )

    const deleteButtons = screen.getAllByText('Delete')
    const firstDeleteButton = deleteButtons[0]
    if (!firstDeleteButton) throw new Error('expected at least one Delete button')
    await user.click(firstDeleteButton)

    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(mockOnDeleteCopy).not.toHaveBeenCalled()
    expect(screen.queryByRole('heading', { name: 'Delete this copy?' })).not.toBeInTheDocument()
  })

  it('should call clearCompletedOperations when Clear History is clicked', async () => {
    const user = userEvent.setup()
    
    render(
      <CopyHistoryPanel
        isOpen={true}
        onClose={mockOnClose}
        onSwitchToGraph={mockOnSwitchToGraph}
        onCompareGraphs={mockOnCompareGraphs}
        onDeleteCopy={mockOnDeleteCopy}
      />,
      { wrapper: createWrapper() }
    )

    const clearButton = screen.getByText('Clear history')
    await user.click(clearButton)

    expect(mockUseGraphCopy.clearCompletedOperations).toHaveBeenCalled()
  })

  it('should show summary statistics', () => {
    render(
      <CopyHistoryPanel
        isOpen={true}
        onClose={mockOnClose}
        onSwitchToGraph={mockOnSwitchToGraph}
        onCompareGraphs={mockOnCompareGraphs}
        onDeleteCopy={mockOnDeleteCopy}
      />,
      { wrapper: createWrapper() }
    )

    expect(screen.getByText('3')).toBeInTheDocument() // Total operations
    expect(screen.getByText('Total copies')).toBeInTheDocument()
    // "Completed" appears in both status badges and summary, use getAllByText
    expect(screen.getAllByText(/Completed/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/In Progress/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Failed/i).length).toBeGreaterThan(0)
  })

  it('should show empty state when no operations match filters', async () => {
    const user = userEvent.setup()
    
    render(
      <CopyHistoryPanel
        isOpen={true}
        onClose={mockOnClose}
        onSwitchToGraph={mockOnSwitchToGraph}
        onCompareGraphs={mockOnCompareGraphs}
        onDeleteCopy={mockOnDeleteCopy}
      />,
      { wrapper: createWrapper() }
    )

    const searchInput = screen.getByPlaceholderText('Search by name or type...')
    await user.type(searchInput, 'NonExistentCopy')

    expect(screen.getByText('No copies found')).toBeInTheDocument()
    expect(screen.getByText('No copies match your current filters.')).toBeInTheDocument()
  })

  it('should close modal when close button is clicked', async () => {
    const user = userEvent.setup()

    render(
      <CopyHistoryPanel
        isOpen={true}
        onClose={mockOnClose}
        onSwitchToGraph={mockOnSwitchToGraph}
        onCompareGraphs={mockOnCompareGraphs}
        onDeleteCopy={mockOnDeleteCopy}
      />,
      { wrapper: createWrapper() }
    )

    // Use the specific close panel button (aria-label)
    const closeButton = screen.getByRole('button', { name: /close modal/i })
    await user.click(closeButton)

    expect(mockOnClose).toHaveBeenCalled()
  })

  it('should display operation parameters correctly', () => {
    render(
      <CopyHistoryPanel
        isOpen={true}
        onClose={mockOnClose}
        onSwitchToGraph={mockOnSwitchToGraph}
        onCompareGraphs={mockOnCompareGraphs}
        onDeleteCopy={mockOnDeleteCopy}
      />,
      { wrapper: createWrapper() }
    )

    // Check time range display. The endpoints are historical dates stored as
    // UTC instants, so they are formatted in UTC (formatHistoricalRange) and do
    // not move with the viewer's time zone.
    const timeRange = mockOperations[1].parameters.timeRange
    if (!timeRange) throw new Error('fixture operation is missing parameters.timeRange')
    expect(screen.getByText(formatHistoricalRange(timeRange.start, timeRange.end))).toBeInTheDocument()
    expect(screen.getByText(/Jan 1, 2023/)).toBeInTheDocument()
    expect(screen.getByText(/Dec 31, 2023/)).toBeInTheDocument()
    
    // Check filter display
    expect(screen.getByText(/Filtered: 2 actors, 1 targets/)).toBeInTheDocument()
  })

  it('should show progress bars correctly', () => {
    render(
      <CopyHistoryPanel
        isOpen={true}
        onClose={mockOnClose}
        onSwitchToGraph={mockOnSwitchToGraph}
        onCompareGraphs={mockOnCompareGraphs}
        onDeleteCopy={mockOnDeleteCopy}
      />,
      { wrapper: createWrapper() }
    )

    expect(screen.getByText('100%')).toBeInTheDocument()
    expect(screen.getByText('50%')).toBeInTheDocument()
    expect(screen.getByText('75%')).toBeInTheDocument()
  })

  describe('Accessibility', () => {
    it('should have proper dialog accessibility attributes', () => {
      render(
        <CopyHistoryPanel
          isOpen={true}
          onClose={mockOnClose}
          onSwitchToGraph={mockOnSwitchToGraph}
          onCompareGraphs={mockOnCompareGraphs}
          onDeleteCopy={mockOnDeleteCopy}
        />,
        { wrapper: createWrapper() }
      )

      const dialog = screen.getByRole('dialog', { name: 'Copy history' })
      expect(dialog).toHaveAttribute('aria-modal', 'true')
    })

    it('should have accessible search input', () => {
      render(
        <CopyHistoryPanel
          isOpen={true}
          onClose={mockOnClose}
          onSwitchToGraph={mockOnSwitchToGraph}
          onCompareGraphs={mockOnCompareGraphs}
          onDeleteCopy={mockOnDeleteCopy}
        />,
        { wrapper: createWrapper() }
      )

      const searchInput = screen.getByLabelText(/search/i)
      expect(searchInput).toBeInTheDocument()
    })

    it('should have accessible status filter', () => {
      render(
        <CopyHistoryPanel
          isOpen={true}
          onClose={mockOnClose}
          onSwitchToGraph={mockOnSwitchToGraph}
          onCompareGraphs={mockOnCompareGraphs}
          onDeleteCopy={mockOnDeleteCopy}
        />,
        { wrapper: createWrapper() }
      )

      const statusFilter = screen.getByLabelText(/filter by status/i)
      expect(statusFilter).toBeInTheDocument()
    })

    it('should have accessible close button', () => {
      render(
        <CopyHistoryPanel
          isOpen={true}
          onClose={mockOnClose}
          onSwitchToGraph={mockOnSwitchToGraph}
          onCompareGraphs={mockOnCompareGraphs}
          onDeleteCopy={mockOnDeleteCopy}
        />,
        { wrapper: createWrapper() }
      )

      const closeButton = screen.getByRole('button', { name: /close modal/i })
      expect(closeButton).toBeInTheDocument()
    })

    it('should have no axe violations', async () => {
      const { container } = render(
        <CopyHistoryPanel
          isOpen={true}
          onClose={mockOnClose}
          onSwitchToGraph={mockOnSwitchToGraph}
          onCompareGraphs={mockOnCompareGraphs}
          onDeleteCopy={mockOnDeleteCopy}
        />,
        { wrapper: createWrapper() }
      )

      expect(await axe(container)).toHaveNoViolations()
    })

    it('should have no axe violations when the history is empty', async () => {
      vi.mocked(useGraphCopy).mockReturnValue(
        createMockUseGraphCopy({
          ...mockCopyState,
          activeOperations: [],
          completedOperations: []
        })
      )

      const { container } = render(
        <CopyHistoryPanel
          isOpen={true}
          onClose={mockOnClose}
          onSwitchToGraph={mockOnSwitchToGraph}
          onCompareGraphs={mockOnCompareGraphs}
          onDeleteCopy={mockOnDeleteCopy}
        />,
        { wrapper: createWrapper() }
      )

      expect(await axe(container)).toHaveNoViolations()
    })
  })
})
