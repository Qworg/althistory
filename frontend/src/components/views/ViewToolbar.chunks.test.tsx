import { describe, it, expect, vi } from 'vitest'
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderWithProviders } from '../../test/utils'
import { ViewToolbar } from './ViewToolbar'

// A wizard or panel whose chunk cannot be fetched (#103): the failure stays in
// the dialog that was opened, and Try again fetches the chunk again. The
// hooks are mocked as in ViewToolbar.io.test.tsx.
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
import { ErrorBoundary } from '@/components/notifications/ErrorBoundary'
import { page } from '@/utils/chunkReload'

// The import wizard's chunk cannot be fetched; once failed, Chromium fails
// every later import of it at once, so the mock fails every time too.
vi.mock('@/components/import/ImportWizard', () => {
  throw new TypeError('Failed to fetch dynamically imported module: /assets/ImportWizard-old.js')
})

describe('a dialog whose chunk cannot be loaded', () => {
  it('says so in place of the dialog, keeps the toolbar, and reloads the page on Try again', async () => {
    const user = userEvent.setup()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const reload = vi.spyOn(page, 'reload').mockImplementation(() => {})
    renderWithProviders(
      <ErrorBoundary>
        <div>the header</div>
        <ViewToolbar viewMode="timeline" />
      </ErrorBoundary>
    )
    await user.click(screen.getByRole('button', { name: 'Bring in history' }))
    await user.click(screen.getByRole('menuitem', { name: /^import an export file/i }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Couldn’t load the import wizard.')
    expect(screen.getByText('the header')).toBeInTheDocument()
    expect(screen.getByRole('toolbar', { name: 'View toolbar' })).toBeInTheDocument()

    await user.click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
