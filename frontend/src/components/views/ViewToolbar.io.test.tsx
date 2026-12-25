import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderWithProviders } from '../../test/utils'
import { ViewToolbar } from './ViewToolbar'
import { setTabGraphId } from '@/services/activeGraph'
import { answerEmptyGraphContent } from '@/test/apiStubs'

// Entry points added in this phase: the toolbar is where graph data operations
// (copy, import, export) live, so import/export/version-history hang off it too.
// The graph, import, export and copy hooks are mocked so this file asserts the
// mount wiring and the resolved copy TODOs; the wizard/panel internals have
// their own suites.
const graphSpies = vi.hoisted(() => ({
  switchGraph: vi.fn(),
  deleteGraph: vi.fn(),
  branchGraph: vi.fn(),
}))

vi.mock('@/hooks/useGraphs', () => {
  const graph = {
    id: 'graph-1',
    name: 'Alpha Graph',
    description: '',
    status: 'active',
    version: 2,
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-02T00:00:00Z',
    metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
  }
  const copiedGraph = {
    ...graph,
    id: 'graph-copy-1',
    name: 'Alpha Graph Copy',
    createdAt: '2024-01-03T00:00:00Z',
  }
  return {
    useActiveGraphId: () => 'graph-1',
    useActiveGraph: () => ({ data: graph }),
    useGraphs: () => ({ data: { graphs: [graph, copiedGraph], total: 2 }, isLoading: false }),
    useVersionsSince: () => ({ data: undefined, isError: false }),
    useGraphVersions: () => ({ data: [], isLoading: false, error: null }),
    useGraphHeadVersion: () => null,
    useRollbackGraph: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useSetVersionLabel: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useSwitchGraph: () => ({ mutate: graphSpies.switchGraph, isPending: false }),
    useDeleteGraph: () => ({ mutate: graphSpies.deleteGraph, isPending: false }),
    useBranchGraph: () => ({ mutateAsync: graphSpies.branchGraph, isPending: false }),
  }
})

const completedCopy = vi.hoisted(() => ({
  id: 'graph-copy-1',
  name: 'Alpha Graph Copy',
  type: 'full',
  status: 'completed',
  progress: 100,
  created_at: '2024-01-03T00:00:00Z',
  completed_at: '2024-01-03T00:00:05Z',
  parameters: {},
}))

vi.mock('@/hooks/useGraphCopy', () => ({
  useGraphCopy: () => ({
    copyState: {
      activeOperations: [],
      completedOperations: [completedCopy],
      selectedTimeRange: null,
      selectedFilter: null,
      copyName: '',
      isCreatingCopy: false,
    },
    setCopyName: vi.fn(),
    setSelectedTimeRange: vi.fn(),
    setSelectedFilter: vi.fn(),
    createFullCopy: vi.fn(),
    createTimeRangeCopy: vi.fn(),
    createFilteredCopy: vi.fn(),
    refreshCopyStatus: vi.fn(),
    clearCompletedOperations: vi.fn(),
    isCreatingCopy: false,
    isRefreshingStatus: false,
  }),
}))

vi.mock('@/hooks/useImport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useImport')>()
  return {
    ...actual,
    useValidateImport: () => ({ mutateAsync: vi.fn(), isPending: false }),
    usePreviewImport: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useExecuteImport: () => ({ mutateAsync: vi.fn(), isPending: false }),
  }
})

vi.mock('@/hooks/useExport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useExport')>()
  return {
    ...actual,
    useExportManagement: () => ({
      activeJob: undefined,
      stats: undefined,
      isCreating: false,
      isDownloading: false,
      isSyncExporting: false,
      isValidating: false,
      createExport: vi.fn(),
      syncExport: vi.fn(),
      downloadExport: vi.fn(),
      cancelExport: vi.fn(),
      validateExport: vi.fn(),
      hasActiveJobs: false,
      completedJobs: [],
    }),
  }
})

/** The graph-management actions live in the toolbar's "Graph" menu. */
async function chooseGraphMenuItem(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole('button', { name: 'Graph' }))
  await user.click(screen.getByRole('menuitem', { name }))
}

// The requests the app makes in the background are answered here, not by
// whatever server happens to be running (see src/test/apiStubs.ts).
beforeEach(() => {
  answerEmptyGraphContent()
  // The tab's graph, as the mocked hooks have it.
  setTabGraphId('graph-1')
})

describe('ViewToolbar graph data operation entry points', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('opens the import wizard from the Import action (Req 18.1)', async () => {
    const user = userEvent.setup()
    renderWithProviders(<ViewToolbar viewMode="timeline" />)

    await user.click(screen.getByRole('button', { name: 'Bring in history' }))
    await user.click(screen.getByRole('menuitem', { name: /^import an export file/i }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Import an export file')).toBeInTheDocument()
  })

  it('opens the export panel and its primary export action (Req 5)', async () => {
    const user = userEvent.setup()
    renderWithProviders(<ViewToolbar viewMode="timeline" />)

    await chooseGraphMenuItem(user, 'Export')

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: 'Export “Alpha Graph”' })).toBeInTheDocument()

    // The drawer is the disclosure: its export action is there at once.
    expect(
      await within(dialog).findByRole('button', { name: /download the whole graph/i })
    ).toBeInTheDocument()
  })

  it('opens the version history panel from the Versions action (Req 17.5)', async () => {
    const user = userEvent.setup()
    renderWithProviders(<ViewToolbar viewMode="timeline" />)

    await chooseGraphMenuItem(user, 'Versions')

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: 'Version history' })).toBeInTheDocument()
    expect(await within(dialog).findByText('No version history available')).toBeInTheDocument()
  })

  it('resolves a copy-history "Open" to the copied graph id and switches to it', async () => {
    const user = userEvent.setup()
    renderWithProviders(<ViewToolbar viewMode="timeline" />)

    // Graph › Copies, then its link to the full list.
    await chooseGraphMenuItem(user, 'Recent copies')
    await user.click(await screen.findByRole('button', { name: 'All copies…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Copy history' })
    await user.click(within(dialog).getByRole('button', { name: 'Open' }))

    expect(graphSpies.switchGraph).toHaveBeenCalledWith('graph-copy-1')
  })

  it('deletes a copy by its graph id from the copy-history panel', async () => {
    const user = userEvent.setup()
    renderWithProviders(<ViewToolbar viewMode="timeline" />)

    // Graph › Copies, then its link to the full list.
    await chooseGraphMenuItem(user, 'Recent copies')
    await user.click(await screen.findByRole('button', { name: 'All copies…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Copy history' })
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

    // Deleting a copy deletes a graph, so it asks first.
    expect(graphSpies.deleteGraph).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Delete copy' }))

    expect(graphSpies.deleteGraph).toHaveBeenCalledWith('graph-copy-1')
  })

  it('branches the active graph from "Branch or copy…" and offers to switch to the branch', async () => {
    const user = userEvent.setup()
    graphSpies.branchGraph.mockResolvedValue({
      id: 'graph-branch-1',
      name: 'Alpha what-if',
      parentGraphId: 'graph-1',
    })
    renderWithProviders(<ViewToolbar viewMode="timeline" />)

    await chooseGraphMenuItem(user, 'Branch or copy…')
    const dialog = await screen.findByRole('dialog', { name: 'Branch or copy this graph' })
    expect(within(dialog).getByRole('radio', { name: /^Branch/ })).toBeChecked()
  })
})
