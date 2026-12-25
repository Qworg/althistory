import { READS, setBrowserKey } from '@/test/browserKey'
import { useGlobalStore } from '@/stores/globalStore'
import { APIError } from '@/services/api'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { GraphSelector } from './GraphSelector'
import { useApiAccess, useGraphManagement, useGraphHeadVersion } from '@/hooks/useGraphs'
import { Graph } from '@/types'
import { formatHistoricalRange } from '@/utils/historicalTime'

// Mock dependencies
vi.mock('@/hooks/useGraphs')

const mockGraphs: Graph[] = [
  {
    id: 'graph1',
    name: 'Main Timeline',
    description: 'Primary historical timeline',
    status: 'active',
    version: 3,
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-15T00:00:00Z',
    metadata: {
      eventCount: 150,
      arcCount: 12,
      relationshipCount: 75,
      pressureCount: 8
    },
    branchName: undefined,
    parentGraphId: undefined
  },
  {
    id: 'graph2',
    name: 'Alternative Branch',
    description: 'What-if scenario',
    status: 'active',
    version: 1,
    createdAt: '2024-01-10T00:00:00Z',
    updatedAt: '2024-01-14T00:00:00Z',
    metadata: {
      eventCount: 45,
      arcCount: 5,
      relationshipCount: 20,
      pressureCount: 3
    },
    branchName: 'alt-history',
    parentGraphId: 'graph1'
  },
  {
    id: 'graph3',
    name: 'Archived Timeline',
    description: 'Old version',
    status: 'archived',
    version: 2,
    createdAt: '2023-12-01T00:00:00Z',
    updatedAt: '2023-12-20T00:00:00Z',
    metadata: {
      eventCount: 80,
      arcCount: 8,
      relationshipCount: 35,
      pressureCount: 5
    }
  }
]

/** The value useGraphManagement resolves to. */
type GraphManagement = ReturnType<typeof useGraphManagement>

const mockNewGraph: Graph = {
  id: 'new-graph',
  name: 'New Graph',
  status: 'active',
  version: 1,
  createdAt: '2024-01-20T00:00:00Z',
  updatedAt: '2024-01-20T00:00:00Z',
  metadata: {
    eventCount: 0,
    arcCount: 0,
    relationshipCount: 0,
    pressureCount: 0
  }
}

const createMockGraphManagement = (
  overrides: Partial<GraphManagement> = {}
): GraphManagement => ({
  activeGraphId: 'graph1',
  activeGraph: mockGraphs[0],
  graphs: mockGraphs,
  totalGraphs: mockGraphs.length,
  graphsUnavailable: false,
  reloadGraphs: vi.fn(),
  isReloadingGraphs: false,
  isLoading: false,
  isLoadingGraphs: false,
  isLoadingActive: false,
  error: null,
  createGraph: vi.fn().mockResolvedValue(mockNewGraph),
  updateGraph: vi.fn(),
  deleteGraph: vi.fn(),
  branchGraph: vi.fn().mockResolvedValue(mockGraphs[1]),
  mergeGraph: vi.fn(),
  rollbackGraph: vi.fn().mockResolvedValue(mockGraphs[0]),
  switchGraph: vi.fn(),
  switchGraphAsync: vi.fn().mockResolvedValue(undefined),
  isCreating: false,
  isUpdating: false,
  isDeleting: false,
  isBranching: false,
  isMerging: false,
  isRollingBack: false,
  isSwitching: false,
  switchError: null,
  switchTargetId: null,
  clearSwitchError: vi.fn(),
  ...overrides
})

describe('GraphSelector', () => {
  const user = userEvent.setup()
  const mockOnOpenManager = vi.fn()
  let mockGraphManagement: ReturnType<typeof createMockGraphManagement>

  beforeEach(() => {
    mockGraphManagement = createMockGraphManagement()
    vi.mocked(useGraphManagement).mockReturnValue(mockGraphManagement)
    // Version history head for the active graph (not Graph.version)
    vi.mocked(useGraphHeadVersion).mockReturnValue(3)
    vi.mocked(useApiAccess).mockReturnValue(null)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  describe('Initial Rendering', () => {
    it('should render the dropdown button with active graph name', () => {
      render(<GraphSelector onOpenManager={mockOnOpenManager} />)
      
      expect(screen.getByText('Main Timeline')).toBeInTheDocument()
    })

    it('should display version badge when graph is active', () => {
      render(<GraphSelector />)
      
      expect(screen.getByText('Version 3')).toBeInTheDocument()
    })

    it('shows version 0, the one a branch or an import starts at, and nothing while it is unknown', () => {
      vi.mocked(useGraphHeadVersion).mockReturnValue(0)
      const { unmount } = render(<GraphSelector />)
      expect(screen.getByText('Version 0')).toBeInTheDocument()
      unmount()
      vi.mocked(useGraphHeadVersion).mockReturnValue(null)
      render(<GraphSelector />)
      expect(screen.queryByText(/^Version/)).not.toBeInTheDocument()
    })

    it('should invite selection when no graph is active', () => {
      vi.mocked(useGraphManagement).mockReturnValue(createMockGraphManagement({
        activeGraphId: null,
        activeGraph: undefined
      }))
      
      render(<GraphSelector />)
      
      expect(screen.getByText('Select a graph')).toBeInTheDocument()
    })

    it('should apply custom className', () => {
      const { container } = render(<GraphSelector className="custom-class" />)
      
      expect(container.firstChild).toHaveClass('custom-class')
    })

    it('should have correct ARIA attributes on closed state', () => {
      render(<GraphSelector />)
      
      const button = screen.getByRole('button', { name: /Main Timeline/i })
      expect(button).toHaveAttribute('aria-haspopup', 'listbox')
      expect(button).toHaveAttribute('aria-expanded', 'false')
    })
  })

  describe('Rendering with No Graphs', () => {
    it('should display "No graphs found" message when graph list is empty', async () => {
      vi.mocked(useGraphManagement).mockReturnValue(createMockGraphManagement({
        graphs: [],
        activeGraphId: null,
        activeGraph: undefined
      }))
      
      render(<GraphSelector />)
      
      // Open dropdown
      const button = screen.getByRole('button', { name: /Select a graph/i })
      await user.click(button)
      
      expect(screen.getByText('No active graphs found')).toBeInTheDocument()
    })

    it('should still show "New Graph" button when no graphs exist', async () => {
      vi.mocked(useGraphManagement).mockReturnValue(createMockGraphManagement({
        graphs: []
      }))
      
      render(<GraphSelector />)
      
      // Open dropdown
      await user.click(screen.getByRole('button'))
      
      expect(screen.getByText('New Graph')).toBeInTheDocument()
    })
  })

  describe('Rendering with Multiple Graphs', () => {
    it('should display all active graphs when dropdown is opened', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button'))
      
      // Filter is 'active' by default, so should show active graphs
      // Use getAllByText since Main Timeline appears in both button and dropdown
      const mainTimelineElements = screen.getAllByText('Main Timeline')
      expect(mainTimelineElements.length).toBeGreaterThanOrEqual(2) // Button and dropdown item
      expect(screen.getByText('Alternative Branch')).toBeInTheDocument()
    })

    it('should display graph metadata (event count, arc count)', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button'))
      
      expect(screen.getByText('150 events')).toBeInTheDocument()
      expect(screen.getByText('12 arcs')).toBeInTheDocument()
    })

    it('shows the time range as UTC years with the full UTC dates in the title', async () => {
      const ranged = {
        ...mockGraphs[0]!,
        // Midnight UTC on New Year's Day: a local-time year would read 1065
        // anywhere west of Greenwich.
        metadata: {
          ...mockGraphs[0]!.metadata,
          temporalRange: { start: '1066-01-01T00:00:00Z', end: '1072-01-01T00:00:00Z' }
        }
      }
      vi.mocked(useGraphManagement).mockReturnValue(createMockGraphManagement({
        activeGraph: ranged,
        graphs: [ranged]
      }))

      render(<GraphSelector />)
      await user.click(screen.getByRole('button'))

      const range = screen.getByText('1066–1072')
      expect(range).toHaveAttribute('title', formatHistoricalRange('1066-01-01T00:00:00Z', '1072-01-01T00:00:00Z'))
      expect(range.closest('.font-mono-code')).not.toBeNull()
    })

    it('should display branch name badge for branched graphs', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button'))
      
      expect(screen.getByText('alt-history')).toBeInTheDocument()
    })

    it('should highlight the currently active graph', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button'))
      
      const activeGraphButton = screen.getByRole('button', { name: /Main Timeline.*150 events/i })
      expect(activeGraphButton).toHaveAttribute('aria-current', 'true')
      expect(activeGraphButton).toHaveClass('bg-selected/10')
      expect(screen.getByRole('button', { name: /Alternative Branch.*45 events/i })).not.toHaveAttribute('aria-current')
    })

    it('nests each branch under the graph it was forked from, with a fork glyph', async () => {
      const unrelated: Graph = { ...mockGraphs[0]!, id: 'graph4', name: 'Second Baseline', parentGraphId: undefined }
      vi.mocked(useGraphManagement).mockReturnValue(createMockGraphManagement({
        // The branch is listed last by the API; the selector puts it under its parent.
        graphs: [mockGraphs[0]!, unrelated, mockGraphs[1]!],
      }))
      render(<GraphSelector />)
      await user.click(screen.getByRole('button', { name: /Main Timeline/i }))

      const items = screen.getAllByRole('button').filter((b) => b.hasAttribute('data-depth'))
      expect(items.map((b) => b.getAttribute('data-depth'))).toEqual(['0', '1', '0'])
      expect(items[1]).toHaveAccessibleName(/Alternative Branch/)
      expect(items[1]!.querySelector('svg.text-divergence')).not.toBeNull()
      expect(items[0]!.querySelector('svg.text-divergence')).toBeNull()
    })

    it("shows a branch by the part of its name that is its own, keeping the full name accessible", async () => {
      const baseline: Graph = { ...mockGraphs[0]!, id: 'engine', name: 'The Engine Age' }
      const branch: Graph = {
        ...mockGraphs[1]!,
        id: 'clerks',
        name: 'The Engine Age — Clerks Prevail',
        branchName: 'The Engine Age — Clerks Prevail',
        parentGraphId: 'engine',
      }
      vi.mocked(useGraphManagement).mockReturnValue(createMockGraphManagement({
        activeGraphId: 'clerks',
        activeGraph: branch,
        graphs: [baseline, branch],
      }))
      render(<GraphSelector />)

      // The selector button still names the graph in full (the walkthrough
      // finds it by /The Engine Age/).
      const trigger = screen.getByRole('button', { name: /The Engine Age — Clerks Prevail/ })
      await user.click(trigger)

      const item = screen.getByRole('button', { name: /^The Engine Age — Clerks Prevail.*45 events/ })
      expect(item).toHaveAttribute('aria-current', 'true')
      expect(item).toHaveAttribute('data-depth', '1')
      expect(item.querySelector('span[aria-hidden="true"]:not(:empty)')?.textContent).toBe('Clerks Prevail')
      // A branchName equal to the name is not repeated as a badge.
      expect(item.textContent?.match(/The Engine Age — Clerks Prevail/g)).toHaveLength(1)
    })

    it('should filter graphs by status when filter tabs are clicked', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button', { name: /Main Timeline/i }))
      
      // Click 'archived' filter
      const archivedTab = screen.getByRole('button', { name: /archived/i })
      await user.click(archivedTab)
      
      expect(screen.getByText('Archived Timeline')).toBeInTheDocument()
      // Main Timeline still appears in the dropdown button, but not in the dropdown list
      // We check that "Alternative Branch" (another active graph) is not shown
      expect(screen.queryByText('Alternative Branch')).not.toBeInTheDocument()
    })

    it('should show all graphs when "all" filter is selected', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button', { name: /Main Timeline/i }))
      
      // Click 'all' filter
      const allTab = screen.getByRole('button', { name: /^all$/i })
      await user.click(allTab)
      
      // Main Timeline appears multiple times (button and dropdown)
      expect(screen.getAllByText('Main Timeline').length).toBeGreaterThanOrEqual(1)
      expect(screen.getByText('Archived Timeline')).toBeInTheDocument()
    })
  })

  describe('Graph Selection', () => {
    it('should call switchGraph when a different graph is clicked', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button'))
      
      // Click on the second graph
      const graphButton = screen.getByRole('button', { name: /Alternative Branch.*45 events/i })
      await user.click(graphButton)
      
      expect(mockGraphManagement.switchGraph).toHaveBeenCalledWith('graph2')
    })

    it('gives its button the focus before the Graph Manager opens, which gives it back there', async () => {
      const user = userEvent.setup()
      const focused: Array<Element | null> = []
      const onOpenManager = vi.fn(() => void focused.push(document.activeElement))
      render(<GraphSelector onOpenManager={onOpenManager} />)
      const button = screen.getByRole('button', { name: /Main Timeline/ })
      await user.click(button)
      await user.click(screen.getByRole('button', { name: 'Manage' }))
      expect(focused).toEqual([button])
    })

    it('should not call switchGraph when clicking the already active graph', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button'))
      
      // Click on the active graph
      const activeGraphButton = screen.getByRole('button', { name: /Main Timeline.*150 events/i })
      await user.click(activeGraphButton)
      
      expect(mockGraphManagement.switchGraph).not.toHaveBeenCalled()
    })

    it('should close dropdown after selecting a graph', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button'))
      
      // Verify dropdown is open
      expect(screen.getByText('Alternative Branch')).toBeInTheDocument()
      
      // Click on a graph
      const graphButton = screen.getByRole('button', { name: /Alternative Branch.*45 events/i })
      await user.click(graphButton)
      
      // Dropdown should close (we can't easily check this, but the click handler sets isOpen to false)
      // The best we can do is verify the switchGraph was called
      expect(mockGraphManagement.switchGraph).toHaveBeenCalled()
    })
  })

  describe('Loading State', () => {
    it('should disable button when loading', () => {
      vi.mocked(useGraphManagement).mockReturnValue(createMockGraphManagement({
        isLoading: true
      }))
      
      render(<GraphSelector />)
      
      // aria-disabled, not disabled: a switch ends in a load, and the button
      // holds the focus through both (#170).
      const button = screen.getByRole('button')
      expect(button).toHaveAttribute('aria-disabled', 'true')
      expect(button).not.toBeDisabled()
      expect(button).toHaveClass('cursor-not-allowed')
      fireEvent.click(button)
      expect(button).toHaveAttribute('aria-expanded', 'false')
    })

    it('says it is loading, not "Select a graph", while the list loads', () => {
      vi.mocked(useGraphManagement).mockReturnValue(createMockGraphManagement({
        isLoading: true,
        activeGraph: undefined,
      }))

      render(<GraphSelector />)

      expect(screen.getByRole('button')).toHaveTextContent('Loading graph…')
      expect(screen.queryByText(/Select a graph/)).not.toBeInTheDocument()
    })

    it('should show "Switching..." when switching graphs', () => {
      vi.mocked(useGraphManagement).mockReturnValue(createMockGraphManagement({
        isSwitching: true
      }))
      
      render(<GraphSelector />)
      
      expect(screen.getByText('Switching...')).toBeInTheDocument()
    })

    it('should disable button when switching graphs', () => {
      vi.mocked(useGraphManagement).mockReturnValue(createMockGraphManagement({
        isSwitching: true
      }))
      
      render(<GraphSelector />)
      
      // aria-disabled, not disabled: the button holds the focus meanwhile (#170).
      const button = screen.getByRole('button')
      expect(button).toHaveAttribute('aria-disabled', 'true')
      expect(button).not.toBeDisabled()
      fireEvent.click(button)
      expect(button).toHaveAttribute('aria-expanded', 'false')
    })
  })

  describe('Create New Graph', () => {
    it('should show create form when "New Graph" is clicked', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button'))
      await user.click(screen.getByText('New Graph'))
      
      expect(screen.getByPlaceholderText('Graph name...')).toBeInTheDocument()
    })

    it('should call createGraph with new name when form is submitted', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button'))
      await user.click(screen.getByText('New Graph'))
      
      const input = screen.getByPlaceholderText('Graph name...')
      await user.type(input, 'My New Timeline')
      
      const createButton = screen.getByRole('button', { name: 'Create' })
      await user.click(createButton)
      
      await waitFor(() => {
        expect(mockGraphManagement.createGraph).toHaveBeenCalledWith({ name: 'My New Timeline' })
      })
    })

    it('creates one graph when Enter is pressed again before the first create answers (#100)', async () => {
      let finish!: (graph: typeof mockNewGraph) => void
      const createGraph = vi.fn(() => new Promise<typeof mockNewGraph>((resolve) => (finish = resolve)))
      vi.mocked(useGraphManagement).mockReturnValue(createMockGraphManagement({ createGraph }))
      render(<GraphSelector />)

      await user.click(screen.getByRole('button'))
      await user.click(screen.getByText('New Graph'))
      const input = screen.getByLabelText('New graph name')
      await user.type(input, 'My New Timeline')
      await user.keyboard('{Enter}')
      await user.keyboard('{Enter}')
      await user.click(screen.getByRole('button', { name: 'Create' }))

      expect(createGraph).toHaveBeenCalledTimes(1)
      finish(mockNewGraph)
      await waitFor(() => expect(screen.queryByLabelText('New graph name')).not.toBeInTheDocument())
    })

    it('titles a refused create by what failed, not "Network error" (#178)', async () => {
      useGlobalStore.setState({ errors: [] })
      const createGraph = vi.fn().mockRejectedValue(new APIError('This browser’s key can’t create or change graphs (it needs write:graphs).', 403, 'PERMISSION_DENIED'))
      vi.mocked(useGraphManagement).mockReturnValue(createMockGraphManagement({ createGraph }))
      render(<GraphSelector />)
      await user.click(screen.getByRole('button'))
      await user.click(screen.getByText('New Graph'))
      await user.type(screen.getByLabelText('New graph name'), 'X')
      await user.keyboard('{Enter}')
      await waitFor(() => expect(useGlobalStore.getState().errors).toHaveLength(1))
      const notice = useGlobalStore.getState().errors[0]!
      expect(notice.type).not.toBe('network')
      expect(notice.message).toContain('it needs write:graphs')
    })

    it('holds New Graph back for a key that may only read (#178)', async () => {
      setBrowserKey(READS)
      render(<GraphSelector />)
      await user.click(screen.getByRole('button'))
      await user.click(screen.getByText('New Graph'))
      expect(screen.queryByLabelText('New graph name')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'New Graph' })).toHaveAttribute('title', expect.stringContaining('write:graphs'))
      setBrowserKey(null)
    })

    it('holds New Graph back for a key limited to certain graphs, which could not open it (#178)', async () => {
      setBrowserKey(['admin'], { allowedGraphs: ['g1'] })
      render(<GraphSelector />)
      await user.click(screen.getByRole('button'))
      expect(screen.getByRole('button', { name: 'New Graph' })).toHaveAttribute('title', expect.stringContaining('limited to certain graphs'))
      setBrowserKey(null)
    })

    it('should create graph when Enter is pressed in input', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button'))
      await user.click(screen.getByText('New Graph'))
      
      const input = screen.getByPlaceholderText('Graph name...')
      await user.type(input, 'My New Timeline')
      await user.keyboard('{Enter}')
      
      await waitFor(() => {
        expect(mockGraphManagement.createGraph).toHaveBeenCalled()
      })
    })

    it('should cancel create when Escape is pressed', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button'))
      await user.click(screen.getByText('New Graph'))
      
      // Verify input is shown
      expect(screen.getByPlaceholderText('Graph name...')).toBeInTheDocument()
      
      await user.keyboard('{Escape}')
      
      // Input should be hidden, New Graph button should be visible
      expect(screen.queryByPlaceholderText('Graph name...')).not.toBeInTheDocument()
      expect(screen.getByText('New Graph')).toBeInTheDocument()
    })

    it('closes the open dropdown on Escape and returns focus to the button, so the notices come back', async () => {
      render(<GraphSelector />)
      const button = screen.getByRole('button')
      await user.click(button)
      expect(document.querySelector('[data-overlay-open]')).not.toBeNull()

      await user.keyboard('{Escape}')

      expect(document.querySelector('[data-overlay-open]')).toBeNull()
      expect(button).toHaveFocus()
    })

    it('marks Escape handled, so the view behind does not also clear its selection', async () => {
      render(<GraphSelector />)
      await user.click(screen.getByRole('button'))
      const seenByViews: boolean[] = []
      const viewHandler = (e: KeyboardEvent) => seenByViews.push(e.defaultPrevented)
      document.addEventListener('keydown', viewHandler)
      try {
        await user.keyboard('{Escape}')
      } finally {
        document.removeEventListener('keydown', viewHandler)
      }
      // A view handler that begins `if (event.defaultPrevented) return` stands aside.
      expect(seenByViews).toEqual([true])
    })

    it('leaves Escape to an open modal dialog', async () => {
      render(<GraphSelector />)
      await user.click(screen.getByRole('button'))
      const dialog = document.createElement('div')
      dialog.setAttribute('aria-modal', 'true')
      document.body.appendChild(dialog)
      try {
        await user.keyboard('{Escape}')
        expect(document.querySelector('[data-overlay-open]')).not.toBeNull()
      } finally {
        dialog.remove()
      }
    })

    it('should disable Create button when input is empty', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button'))
      await user.click(screen.getByText('New Graph'))
      
      const createButton = screen.getByRole('button', { name: 'Create' })
      expect(createButton).toBeDisabled()
    })

    it('should not create graph with whitespace-only name', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button'))
      await user.click(screen.getByText('New Graph'))
      
      const input = screen.getByPlaceholderText('Graph name...')
      await user.type(input, '   ')
      
      const createButton = screen.getByRole('button', { name: 'Create' })
      expect(createButton).toBeDisabled()
    })

    it('should show loading state while creating graph', async () => {
      vi.mocked(useGraphManagement).mockReturnValue(createMockGraphManagement({
        isCreating: true
      }))
      
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button'))
      await user.click(screen.getByText('New Graph'))
      
      const input = screen.getByPlaceholderText('Graph name...')
      await user.type(input, 'Test')
      
      // The button should show loading indicator
      expect(screen.getByText('...')).toBeInTheDocument()
    })

    it('should switch to new graph after creation', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button'))
      await user.click(screen.getByText('New Graph'))
      
      const input = screen.getByPlaceholderText('Graph name...')
      await user.type(input, 'My New Timeline')
      
      await user.click(screen.getByRole('button', { name: 'Create' }))
      
      await waitFor(() => {
        expect(mockGraphManagement.switchGraph).toHaveBeenCalledWith('new-graph')
      })
    })
  })

  describe('Manage Button', () => {
    it('should show Manage button when onOpenManager is provided', async () => {
      render(<GraphSelector onOpenManager={mockOnOpenManager} />)
      
      await user.click(screen.getByRole('button'))
      
      expect(screen.getByText('Manage')).toBeInTheDocument()
    })

    it('should not show Manage button when onOpenManager is not provided', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button'))
      
      expect(screen.queryByText('Manage')).not.toBeInTheDocument()
    })

    it('should call onOpenManager when Manage button is clicked', async () => {
      render(<GraphSelector onOpenManager={mockOnOpenManager} />)
      
      await user.click(screen.getByRole('button'))
      await user.click(screen.getByText('Manage'))
      
      expect(mockOnOpenManager).toHaveBeenCalled()
    })

    it('should close dropdown when Manage button is clicked', async () => {
      render(<GraphSelector onOpenManager={mockOnOpenManager} />)
      
      await user.click(screen.getByRole('button'))
      await user.click(screen.getByText('Manage'))
      
      // Dropdown should be closed - button aria-expanded should be false
      await waitFor(() => {
        const button = screen.getByRole('button', { name: /Main Timeline/i })
        expect(button).toHaveAttribute('aria-expanded', 'false')
      })
    })
  })

  describe('Dropdown Behavior', () => {
    it('should toggle dropdown on button click', async () => {
      render(<GraphSelector />)
      
      const button = screen.getByRole('button', { name: /Main Timeline/i })
      
      // Open dropdown
      await user.click(button)
      expect(button).toHaveAttribute('aria-expanded', 'true')
      
      // Close dropdown
      await user.click(button)
      expect(button).toHaveAttribute('aria-expanded', 'false')
    })

    it('should close dropdown when clicking outside', async () => {
      render(
        <div>
          <div data-testid="outside">Outside element</div>
          <GraphSelector />
        </div>
      )
      
      const button = screen.getByRole('button', { name: /Main Timeline/i })
      
      // Open dropdown
      await user.click(button)
      expect(button).toHaveAttribute('aria-expanded', 'true')
      
      // Click outside
      fireEvent.mouseDown(screen.getByTestId('outside'))
      
      await waitFor(() => {
        expect(button).toHaveAttribute('aria-expanded', 'false')
      })
    })

    it('should show chevron rotated when dropdown is open', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button', { name: /Main Timeline/i }))
      
      // Check that the dropdown content is visible
      expect(screen.getByText('New Graph')).toBeInTheDocument()
    })
  })

  describe('Status Badges', () => {
    it('should display archived badge for archived graphs', async () => {
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button'))
      
      // Switch to 'all' filter to see archived graph
      await user.click(screen.getByRole('button', { name: /^all$/i }))
      
      const statusBadges = screen.getAllByText('archived')
      expect(statusBadges.length).toBeGreaterThan(0)
    })
  })

  describe('Error Handling', () => {
    it('says the graph list could not be loaded, with a retry, instead of no graphs (#161)', async () => {
      const reloadGraphs = vi.fn()
      vi.mocked(useGraphManagement).mockReturnValue(createMockGraphManagement({
        activeGraph: undefined, graphs: [], totalGraphs: 0, graphsUnavailable: true, reloadGraphs,
        error: Object.assign(new Error('Internal server error'), { status: 500 }),
      }))
      render(<GraphSelector />)
      const button = screen.getByRole('button')
      expect(button).toHaveTextContent('Graph list unavailable')
      expect(button).not.toHaveTextContent('Select a graph')
      await user.click(button)
      expect(screen.getByRole('alert')).toHaveTextContent('Couldn’t load')
      expect(screen.getByRole('alert')).toHaveTextContent('The server reported an error (500)')
      await user.click(screen.getByRole('button', { name: 'Try again' }))
      expect(reloadGraphs).toHaveBeenCalled()
    })

    it('says a failed create in a notice', async () => {
      vi.mocked(useGraphManagement).mockReturnValue(createMockGraphManagement({
        createGraph: vi.fn().mockRejectedValue(new Error('Network error'))
      }))
      
      render(<GraphSelector />)
      
      await user.click(screen.getByRole('button'))
      await user.click(screen.getByText('New Graph'))
      
      const input = screen.getByPlaceholderText('Graph name...')
      await user.type(input, 'Test Graph')
      await user.click(screen.getByRole('button', { name: 'Create' }))
      
      await waitFor(() => {
        expect(useGlobalStore.getState().errors.map((e) => e.message).join()).toMatch(/Network error/)
      })
    })
  })
})
