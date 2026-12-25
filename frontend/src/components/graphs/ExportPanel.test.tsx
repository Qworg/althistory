import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { UseQueryResult } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'vitest-axe'
import { currentAnnouncements, resetAnnouncements } from '@/components/a11y/announcer'
import { ModalBase } from '@/components/modals/ModalBase'
import { ExportPanel } from './ExportPanel'
import { useExportCount, useExportManagement } from '@/hooks/useExport'
import { useActiveGraphId, useActiveGraph, useGraphs } from '@/hooks/useGraphs'
import { useActorSearch, useActorSummary } from '@/hooks/useActorEvents'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import { AlthistoryExport, ApiKey, ExportCounts, ExportJob, Graph } from '@/types'
import { useGlobalStore } from '@/stores/globalStore'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'

import { VAEL, vael } from '@/test/fixtures/worldCalendars'

// Mock dependencies
vi.mock('@/hooks/useExport')
vi.mock('@/hooks/useGraphs')
vi.mock('@/hooks/useActorEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useActorEvents')>()),
  useActorSummary: vi.fn(),
  useActorSearch: vi.fn(),
}))

// Mock URL and Blob APIs
const mockCreateObjectURL = vi.fn().mockReturnValue('blob:test-url')
const mockRevokeObjectURL = vi.fn()
globalThis.URL.createObjectURL = mockCreateObjectURL
globalThis.URL.revokeObjectURL = mockRevokeObjectURL

/** The value useExportManagement resolves to. */
type ExportManagement = ReturnType<typeof useExportManagement>

/** A resolved useQuery result, carrying the given graph data. */
const createMockActiveGraphResult = (graph: Graph): ReturnType<typeof useActiveGraph> => ({
  data: graph,
  dataUpdatedAt: 0,
  error: null,
  errorUpdateCount: 0,
  errorUpdatedAt: 0,
  failureCount: 0,
  failureReason: null,
  fetchStatus: 'idle',
  isEnabled: true,
  isError: false,
  isFetched: true,
  isFetchedAfterMount: true,
  isFetching: false,
  isInitialLoading: false,
  isLoading: false,
  isLoadingError: false,
  isPaused: false,
  isPending: false,
  isPlaceholderData: false,
  isRefetchError: false,
  isRefetching: false,
  isStale: false,
  isSuccess: true,
  status: 'success',
  promise: Promise.resolve(graph),
  refetch: vi.fn()
}) satisfies UseQueryResult<Graph, Error>

const mockActiveGraph: Graph = {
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
  }
}

const mockPendingJob: ExportJob = {
  id: 'job1',
  type: 'export',
  status: 'processing',
  progress: 45,
  createdAt: '2024-01-15T10:00:00Z',
  startedAt: '2024-01-15T10:00:01Z'
}

const mockCompletedJob: ExportJob = {
  id: 'job2',
  type: 'export',
  status: 'completed',
  progress: 100,
  createdAt: '2024-01-14T10:00:00Z',
  startedAt: '2024-01-14T10:00:01Z',
  completedAt: '2024-01-14T10:05:00Z',
  result: {
    downloadUrl: '/api/export/jobs/job2/download'
  }
}

const mockExportData: AlthistoryExport = {
  version: '1.0',
  metadata: {
    graphId: 'graph1',
    graphName: 'Main Timeline',
    exportedAt: '2024-01-15T10:00:00Z',
    sourceVersion: '1.0.0',
    graphVersion: 3,
    checksum: 'abc123'
  },
  data: { events: [], arcs: [], causalRelationships: [], inferredPressures: [] }
}

const createMockExportManagement = (
  overrides: Partial<ExportManagement> = {}
): ExportManagement => ({
  jobs: [],
  activeJob: undefined,
  activeJobId: null,
  stats: {
    total: 5,
    pending: 0,
    processing: 0,
    completed: 4,
    failed: 1
  },
  isLoading: false,
  isCreating: false,
  isDownloading: false,
  downloadProgress: null,
  isCancelling: false,
  isValidating: false,
  isSyncExporting: false,
  createExport: vi.fn().mockResolvedValue({ jobId: 'new-job' }),
  syncExport: vi.fn().mockResolvedValue({ export: mockExportData, size: 1024 }),
  syncDocument: vi.fn().mockResolvedValue({ content: '# Main Timeline' }),
  downloadExport: vi.fn().mockResolvedValue(new Blob()),
  cancelExport: vi.fn().mockResolvedValue(undefined),
  validateExport: vi.fn().mockResolvedValue({ valid: true, errors: [], warnings: [] }),
  setActiveJobId: vi.fn(),
  hasActiveJobs: false,
  jobsError: null,
  reloadJobs: vi.fn(),
  isReloadingJobs: false,
  completedJobs: [mockCompletedJob],
  failedJobs: [],
  ...overrides
})

/** The parts of a query's answer the panel reads. */
const answer = <T,>(data: T | undefined, more: object = {}) =>
  ({ data, isLoading: false, isError: false, ...more }) as never

const actor = (name: string, asActor: number, asTarget = 0) => ({
  name,
  events: asActor + asTarget,
  asActor,
  asTarget,
  first: '1800-01-01T00:00:00.000Z',
  last: '1815-06-18T00:00:00.000Z',
})
const ACTORS = [actor('Napoleon', 40), actor('Wellington, Duke of', 7), actor('Blücher', 1), actor('Paris', 0, 5)]
const COUNTS: ExportCounts = { events: 47, arcs: 3, relationships: 1, pressures: 0 }

beforeEach(() => {
  vi.mocked(useActorSummary).mockReturnValue(answer({ actors: ACTORS, total: ACTORS.length }))
  vi.mocked(useActorSearch).mockReturnValue(answer(undefined))
  vi.mocked(useExportCount).mockReturnValue(answer(COUNTS))
  vi.mocked(useGraphs).mockReturnValue(answer({ graphs: [mockActiveGraph], total: 1 }))
  useBrowserKeyStore.setState({ info: null })
})

describe('ExportPanel', () => {
  const user = userEvent.setup()
  let mockExportManagement: ReturnType<typeof createMockExportManagement>

  beforeEach(() => {
    mockExportManagement = createMockExportManagement()
    
    vi.mocked(useActiveGraphId).mockReturnValue('graph1')
    vi.mocked(useActiveGraph).mockReturnValue(createMockActiveGraphResult(mockActiveGraph))
    vi.mocked(useExportManagement).mockReturnValue(mockExportManagement)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  describe('No Graph Selected', () => {
    it('should display message when no graph is selected', () => {
      vi.mocked(useActiveGraphId).mockReturnValue(null)
      
      render(<ExportPanel />)
      
      expect(screen.getByText('Choose a graph from the header to export it.')).toBeInTheDocument()
    })
  })

  // #165: a filtered view exported whole, and nothing said so.
  it('says that the filters on screen are not applied, when there are any', () => {
    const note = /Your on-screen filters are not applied/
    const before = useGlobalStore.getState().activeFilters
    const { rerender } = render(<ExportPanel collapsible={false} />)
    expect(screen.queryByText(note)).not.toBeInTheDocument()
    act(() => useGlobalStore.setState({ activeFilters: { ...before, searchQuery: 'engine' } }))
    rerender(<ExportPanel collapsible={false} />)
    expect(screen.getByText(note)).toBeInTheDocument()
    act(() => useGlobalStore.setState({ activeFilters: before }))
  })

  describe('Panel Header', () => {
    it('should display panel header with export title', () => {
      render(<ExportPanel />)
      
      expect(screen.getByText('Export')).toBeInTheDocument()
    })

    it('should apply custom className', () => {
      const { container } = render(<ExportPanel className="custom-class" />)
      
      expect(container.firstChild).toHaveClass('custom-class')
    })

    it('should show "Preparing…" badge when jobs are active', () => {
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({
        hasActiveJobs: true
      }))
      
      render(<ExportPanel />)
      
      expect(screen.getByText('Preparing…')).toBeInTheDocument()
    })
  })

  describe('Collapse/Expand Behavior', () => {
    it('should be collapsed by default', () => {
      render(<ExportPanel />)
      
      // Content should not be visible
      expect(screen.queryByText('Download the whole graph (.json)')).not.toBeInTheDocument()
    })

    it('should expand when header is clicked', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      expect(screen.getByText('Download the whole graph (.json)')).toBeInTheDocument()
    })

    it('should collapse when header is clicked again', async () => {
      render(<ExportPanel />)
      
      const header = screen.getByRole('button', { name: /Export/i })
      
      // Expand
      await user.click(header)
      expect(screen.getByText('Download the whole graph (.json)')).toBeInTheDocument()
      
      // Collapse
      await user.click(header)
      expect(screen.queryByText('Download the whole graph (.json)')).not.toBeInTheDocument()
    })
  })

  describe('Quick Export', () => {
    it('should display Quick Export button', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      expect(screen.getByRole('button', { name: /Download the whole graph/i })).toBeInTheDocument()
    })

    it('should call syncExport when Quick Export is clicked', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      await user.click(screen.getByRole('button', { name: /Download the whole graph/i }))
      
      await waitFor(() => {
        expect(mockExportManagement.syncExport).toHaveBeenCalledWith({
          scope: 'full',
          includeProvenance: false
        })
      })
    })

    it('should show loading state during quick export', async () => {
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({
        isSyncExporting: true
      }))
      
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      expect(screen.getByText(/Downloading/i)).toBeInTheDocument()
    })

    it('should disable button during quick export', async () => {
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({
        isSyncExporting: true
      }))
      
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      const quickExportButton = screen.getByRole('button', { name: /Downloading/i })
      expect(quickExportButton).toHaveAttribute('aria-disabled', 'true')
    })

    it('should trigger download after successful quick export', async () => {
      // This test verifies that syncExport is called and URL handling is attempted
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      await user.click(screen.getByRole('button', { name: /Download the whole graph/i }))
      
      await waitFor(() => {
        expect(mockExportManagement.syncExport).toHaveBeenCalled()
        expect(mockCreateObjectURL).toHaveBeenCalled()
      })
    })

    it('should handle quick export error gracefully', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({
        syncExport: vi.fn().mockRejectedValue(new Error('Export failed'))
      }))
      
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      await user.click(screen.getByRole('button', { name: /Download the whole graph/i }))
      
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent('The graph was not downloaded: Export failed.')
      })
      
      consoleSpy.mockRestore()
    })
  })

  describe('picking events by actor (#185)', () => {
    const open = async () => {
      render(<ExportPanel collapsible={false} />)
      await user.click(screen.getByText('Only some events'))
      await user.click(screen.getByText('Choose which events'))
      return screen.getByRole('combobox', { name: 'Actors' })
    }
    const options = () => within(screen.getByRole('listbox')).getAllByRole('option').map((option) => option.textContent)
    const prepare = () => screen.getByRole('button', { name: 'Prepare export file' })

    it("lists the graph's actors with their events, and not those only acted on", async () => {
      await user.click(await open())
      expect(options()).toEqual(['Napoleon40 events', 'Wellington, Duke of7 events', 'Blücher1 event'])
    })

    it('finds and picks by keyboard, a name with a comma whole, and takes one out', async () => {
      const field = await open()
      await user.type(field, 'duke{Enter}')
      await user.keyboard('{ArrowDown}{Enter}')
      expect(field).toHaveValue('')
      expect(screen.getAllByRole('button', { name: /^Remove/ })).toHaveLength(2)
      await user.click(prepare())
      expect(mockExportManagement.createExport).toHaveBeenLastCalledWith(
        expect.objectContaining({ filters: { actors: ['Wellington, Duke of', 'Napoleon'] } })
      )
      await user.click(screen.getByRole('button', { name: 'Remove Napoleon' }))
      expect(field).toHaveFocus()
      await user.click(prepare())
      expect(mockExportManagement.createExport).toHaveBeenLastCalledWith(
        expect.objectContaining({ filters: { actors: ['Wellington, Duke of'] } })
      )
    })

    it('takes a whole name left in the field, and nothing less', async () => {
      const field = await open()
      await user.type(field, 'napo')
      await user.tab()
      expect(screen.queryByRole('button', { name: /^Remove/ })).not.toBeInTheDocument()
      expect(field).toHaveValue('')
      await user.type(field, 'napoleon')
      await user.tab()
      expect(screen.getByRole('button', { name: 'Remove Napoleon' })).toBeInTheDocument()
    })

    it('says so when no actor is found, and Escape closes the list alone', async () => {
      const closed = vi.fn()
      document.addEventListener('keydown', closed)
      const field = await open()
      await user.type(field, 'zz')
      expect(screen.getByText('No actor has that in their name.')).toBeInTheDocument()
      closed.mockClear()
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
      expect(closed).not.toHaveBeenCalled()
      document.removeEventListener('keydown', closed)
    })

    it('leaves the dialog it is in open when Escape closes the list', async () => {
      const onClose = vi.fn()
      render(
        <ModalBase isOpen onClose={onClose} title="Export graph">
          <ExportPanel collapsible={false} />
        </ModalBase>
      )
      await user.click(screen.getByText('Only some events'))
      await user.click(screen.getByText('Choose which events'))
      await user.type(screen.getByRole('combobox', { name: 'Actors' }), 'zz')
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
      expect(onClose).not.toHaveBeenCalled()
      await user.keyboard('{Escape}')
      expect(onClose).toHaveBeenCalledTimes(1)
    })

    it('searches the server in a graph with more actors than it lists', async () => {
      vi.mocked(useActorSummary).mockReturnValue(answer({ actors: ACTORS, total: 4000 }))
      vi.mocked(useActorSearch).mockImplementation((enabled, text) =>
        answer(enabled && text === 'ney' ? { actors: [actor('Ney', 2)], total: 1 } : undefined)
      )
      await user.type(await open(), 'ney')
      await waitFor(() => expect(options()).toEqual(['Ney2 events']))
    })

    it('takes a typed name when the actors cannot be listed', async () => {
      vi.mocked(useActorSummary).mockReturnValue(answer(undefined, { isError: true }))
      const field = await open()
      expect(field).toHaveAccessibleDescription(/could not be listed/)
      await user.type(field, 'Murat{Enter}')
      expect(screen.getByRole('button', { name: 'Remove Murat' })).toBeInTheDocument()
    })

    it('counts the whole of a small graph too, and says what could not be read', () => {
      vi.mocked(useExportCount).mockReturnValue(answer({ ...COUNTS, unreadable: 2 }))
      render(<ExportPanel collapsible={false} />)
      expect(useExportCount).toHaveBeenLastCalledWith('graph1', 'all')
      expect(
        screen.getByText('The file will have 47 events, 3 arcs and 1 link. 2 records could not be read, because their files on the server are damaged or missing. The file will not have them.')
      ).toBeInTheDocument()
    })

    it('says what a graph has when its file is not counted: a large one, or no answer', () => {
      vi.mocked(useExportCount).mockReturnValue(answer(undefined, { isError: true }))
      const { unmount } = render(<ExportPanel collapsible={false} />)
      expect(screen.getByText(/^The graph has /)).toBeInTheDocument()
      unmount()
      vi.mocked(useActiveGraph).mockReturnValue(
        createMockActiveGraphResult({ ...mockActiveGraph, metadata: { eventCount: 6000, arcCount: 40, relationshipCount: 0, pressureCount: 0 } })
      )
      render(<ExportPanel collapsible={false} />)
      expect(useExportCount).toHaveBeenLastCalledWith('graph1', null)
      expect(screen.getByText('The graph has 6,000 events and 40 arcs.')).toBeInTheDocument()
    })

    it('says of a document that it lacks what could not be read', () => {
      const summary = { graphId: 'graph1', graphName: 'Main Timeline', scope: 'full', format: 'html', adjustments: { unreadable: 1, linksLeftOut: 1 } } as const
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({ completedJobs: [{ ...mockCompletedJob, result: { summary } }] }))
      render(<ExportPanel collapsible={false} />)
      expect(
        screen.getByText('1 record could not be read, because its file on the server is damaged or missing. This document does not have it. This document also differs from the graph. It says how, at its start.')
      ).toBeInTheDocument()
    })

    it('says what the file will have before it is made', async () => {
      await user.type(await open(), 'napo{Enter}')
      expect(await screen.findByText('The file will have 47 events, 3 arcs and 1 link.')).toBeInTheDocument()
      expect(useExportCount).toHaveBeenLastCalledWith('graph1', { actors: ['Napoleon'] })
    })

    it('says that nothing matches, and offers no file of it', async () => {
      vi.mocked(useExportCount).mockReturnValue(answer({ events: 0, arcs: 0, relationships: 0, pressures: 0 }))
      await user.type(await open(), 'napo{Enter}')
      expect(await screen.findByText(/^Nothing in this graph matches/)).toBeInTheDocument()
      expect(prepare()).toBeDisabled()
    })

    it('can be exported when it cannot be counted', async () => {
      vi.mocked(useExportCount).mockReturnValue(answer(undefined, { isError: true }))
      await user.type(await open(), 'napo{Enter}')
      expect(await screen.findByText(/could not be counted/)).toBeInTheDocument()
      expect(prepare()).toBeEnabled()
    })
  })

  describe('a document to read (#185)', () => {
    it('is downloaded beside the backup', async () => {
      render(<ExportPanel collapsible={false} />)
      await user.click(screen.getByRole('button', { name: 'Readable document (.md)' }))
      expect(mockExportManagement.syncDocument).toHaveBeenCalledWith('readable')
      await waitFor(() => expect(mockCreateObjectURL).toHaveBeenCalled())
      expect(mockCreateObjectURL.mock.lastCall![0].type).toBe('text/markdown')
      expect(screen.queryByText(/differs from the graph/)).not.toBeInTheDocument()
    })

    it('is prepared by a job for a large graph, and for a chosen part', async () => {
      vi.mocked(useActiveGraph).mockReturnValue(
        createMockActiveGraphResult({ ...mockActiveGraph, metadata: { ...mockActiveGraph.metadata, eventCount: 9000 } })
      )
      render(<ExportPanel collapsible={false} />)
      await user.click(screen.getByRole('button', { name: 'Page to print (.html)' }))
      expect(mockExportManagement.syncDocument).not.toHaveBeenCalled()
      expect(mockExportManagement.createExport).toHaveBeenLastCalledWith({ scope: 'full', includeProvenance: false, format: 'html' })
      await user.click(screen.getByRole('checkbox'))
      await user.selectOptions(screen.getByLabelText('File'), 'readable')
      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Prepare export file' }))
      expect(mockExportManagement.createExport).toHaveBeenLastCalledWith({ scope: 'full', includeProvenance: false, format: 'readable' })
    })

    it('says when it differs from the graph, without speaking of a backup', async () => {
      vi.mocked(mockExportManagement.syncDocument).mockResolvedValue({ content: '#', adjustments: { linksLeftOut: 1 } })
      render(<ExportPanel collapsible={false} />)
      await user.click(screen.getByRole('button', { name: 'Readable document (.md)' }))
      expect(await screen.findByText('This document differs from the graph. It says how, at its start.')).toBeInTheDocument()
      expect(screen.queryByText(/can be imported, it has/)).not.toBeInTheDocument()
    })
  })

  it('says why a key that may not export cannot, and sends nothing', async () => {
    useBrowserKeyStore.setState({ info: { permissions: ['read:events'], allowedGraphs: '*' } as unknown as ApiKey })
    render(<ExportPanel collapsible={false} />)
    for (const name of [/Download the whole graph/, 'Readable document (.md)', 'Prepare export file', 'Download']) {
      const button = screen.getByRole('button', { name })
      expect(button).toHaveAttribute('aria-disabled', 'true')
      await user.click(button)
    }
    for (const call of ['syncExport', 'syncDocument', 'createExport', 'downloadExport'] as const) {
      expect(mockExportManagement[call]).not.toHaveBeenCalled()
    }
  })

  describe('by keyboard and by ear', () => {
    it('names the choice, its disclosure and its range, and shows where the focus is', async () => {
      const { container } = render(<ExportPanel collapsible={false} />)
      const choice = screen.getByRole('radiogroup', { name: 'What to export' })
      const some = within(choice).getByRole('radio', { name: 'Only some events' })
      expect(some.nextElementSibling).toHaveClass('peer-focus-visible:ring-2')
      await user.click(some)
      expect(some.nextElementSibling).toHaveAttribute('data-chosen')
      const which = screen.getByRole('button', { name: 'Choose which events' })
      expect(which).toHaveAttribute('aria-expanded', 'false')
      await user.click(which)
      expect(which).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByRole('group', { name: 'Between' })).toBeInTheDocument()
      expect(await axe(container)).toHaveNoViolations()
    })

    it('says who was picked and taken out, and what the choice comes to in one place, not that it is counting', async () => {
      resetAnnouncements()
      render(<ExportPanel collapsible={false} />)
      await user.click(screen.getByRole('radio', { name: 'Only some events' }))
      const place = screen.getByText('Choose a date or an actor to export only some events.')
      expect(place).toHaveAttribute('aria-live', 'polite')
      await user.click(screen.getByRole('button', { name: 'Choose which events' }))
      vi.mocked(useExportCount).mockReturnValue({ data: undefined, isError: false } as unknown as ReturnType<typeof useExportCount>)
      await user.type(screen.getByLabelText(/Actors/), 'Blücher{Enter}')
      expect(place).toBeEmptyDOMElement()
      // Still there: one that comes with its words is not read out.
      expect(place).toHaveClass('sr-only')
      expect(screen.getByLabelText(/Actors/)).toHaveAttribute('aria-expanded', 'false')
      expect(screen.getByText('Counting what matches…')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Remove Blücher' }))
      expect(screen.getByLabelText(/Actors/)).toHaveFocus()
      expect(currentAnnouncements().map((line) => line.text)).toEqual(['Picked Blücher', 'Removed Blücher'])
    })

    it('says which file each Download is of, and goes to the first of the rest when they are shown', async () => {
      const jobs = [1, 2, 3, 4].map((n) => ({ ...mockCompletedJob, id: `made${n}`, result: { summary: { graphName: `World ${n}` } } })) as ExportJob[]
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({ completedJobs: jobs }))
      render(<ExportPanel collapsible={false} />)
      expect(screen.getAllByRole('button', { name: 'Download' })[1]).toHaveAccessibleDescription(/^“World 2” /)
      await user.click(screen.getByRole('button', { name: /^Show 1 more/ }))
      expect(screen.getAllByRole('button', { name: 'Download' })[3]).toHaveFocus()
    })
  })

  describe('recent exports in words (#185)', () => {
    const listed = (summary: NonNullable<ExportJob['result']>['summary'], more: Partial<ExportJob> = {}) => {
      const jobs = [{ ...mockCompletedJob, ...more, result: { summary } }]
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({ completedJobs: jobs }))
      render(<ExportPanel collapsible={false} />)
    }
    const made = { graphId: 'graph1', graphName: 'Main Timeline', scope: 'full', format: 'json', counts: COUNTS, size: 14_200 } as const

    it('say the graph, what was exported, the counts and the size', () => {
      listed(made)
      expect(screen.getByText('“Main Timeline”')).toBeInTheDocument()
      expect(screen.getByText('Backup (.json) · 47 events, 3 arcs and 1 link · 14 KB')).toBeInTheDocument()
      expect(screen.queryByText(/job2|graphId|scope/)).not.toBeInTheDocument()
    })

    it('say which events a part was of', () => {
      listed({
        ...made,
        scope: 'filtered',
        format: 'readable',
        filters: { actors: ['Napoleon', 'Lewis and Clark'], timeRange: { start: '1800-01-01T00:00:00.000Z' } },
      })
      expect(screen.getByText('Events by Napoleon or Lewis and Clark, from Jan 1, 1800')).toBeInTheDocument()
      expect(screen.getByText(/^Readable document \(\.md\) · /)).toBeInTheDocument()
    })

    it('say a range sent as text as the export read it', () => {
      listed({ ...made, scope: 'filtered', filters: { timeRange: { start: '1834', end: '1834' } } })
      expect(screen.getByText('Events, from Jan 1, 1834 to Dec 31, 1834')).toBeInTheDocument()
    })

    it('say a range in the calendar the file is in, whatever the graph has now, or though it is gone', () => {
      const calendar = {
        version: 2 as const,
        dayLength: 86_400,
        primary: 'main',
        calendars: [{ id: 'main', name: 'the Count', parts: [{ name: 'Thaw', days: 100 }], epoch: 0, eras: [{ label: 'AR', from: 1 }] }],
      }
      const ranged = { ...made, scope: 'filtered', filters: { timeRange: { start: '1970-01-04T00:00:00.000Z' } }, calendar } as const
      listed(ranged)
      expect(screen.getByText('Events, from Thaw 4, 1 AR')).toBeInTheDocument()
      cleanup()
      listed({ ...ranged, graphId: 'gone' })
      expect(screen.getByText('Events, from Thaw 4, 1 AR')).toBeInTheDocument()
      cleanup()
      listed({ ...ranged, calendar: null })
      expect(screen.getByText('Events, from Jan 4, 1970')).toBeInTheDocument()
    })

    it('say large numbers one way', () => {
      listed({ ...made, counts: { events: 6000, arcs: 1, relationships: 12_500, pressures: 0 } })
      expect(screen.getByText(/6,000 events, 1 arc and 12,500 links/)).toBeInTheDocument()
    })

    it('say that the graph was renamed, or deleted', () => {
      listed({ ...made, graphName: 'First draft' })
      expect(screen.getByText('“First draft”')).toBeInTheDocument()
      expect(screen.getByText('now “Main Timeline”')).toBeInTheDocument()
    })

    it('say that the graph is gone', () => {
      listed({ ...made, graphId: 'gone', graphName: 'Lost' })
      expect(screen.getByText('the graph was deleted since')).toBeInTheDocument()
    })

    it('name one from before the server kept these by its graph', () => {
      listed({ graphId: 'graph1', scope: 'full' })
      expect(screen.getByText('“Main Timeline”')).toBeInTheDocument()
      expect(screen.getByText('Everything', { selector: 'p' })).toBeInTheDocument()
    })

    it('are named after their own graph when downloaded', async () => {
      listed({ ...made, graphId: 'gone', graphName: 'Lost', format: 'html' })
      await user.click(screen.getByRole('button', { name: 'Download' }))
      expect(vi.mocked(useExportManagement)(undefined).downloadExport).toHaveBeenCalledWith('job2', 'Lost_job2.html')
    })
  })

  describe('A custom export', () => {
    it('should display export options section', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      expect(screen.getByText('A custom export')).toBeInTheDocument()
    })

    it('should have Full Export selected by default', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      const fullExportOption = screen.getByText('Everything').closest('label')?.querySelector('input')
      expect(fullExportOption).toBeChecked()
    })

    it('should allow selecting Filtered scope', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      // Click on Filtered option (the div acts as label)
      await user.click(screen.getByText('Only some events'))
      
      const filteredOption = screen.getByText('Only some events').closest('label')?.querySelector('input')
      expect(filteredOption).toBeChecked()
    })

    it('should show filter configuration when Filtered is selected', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      await user.click(screen.getByText('Only some events'))
      
      expect(screen.getByText('Choose which events')).toBeInTheDocument()
    })

    it('should toggle filter panel visibility', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      await user.click(screen.getByText('Only some events'))
      
      // Expand filters
      await user.click(screen.getByText('Choose which events'))
      
      expect(screen.getByText('Between')).toBeInTheDocument()
      expect(screen.getByLabelText('Actors')).toBeInTheDocument()
    })

    it('should allow setting time range filters', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      await user.click(screen.getByText('Only some events'))
      await user.click(screen.getByText('Choose which events'))
      
      expect(screen.getByLabelText('Export from')).toBeInTheDocument()
      expect(screen.getByLabelText('Export until')).toBeInTheDocument()
    })

    it('should allow setting actors filter', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      await user.click(screen.getByText('Only some events'))
      await user.click(screen.getByText('Choose which events'))
      
      const actorsInput = screen.getByLabelText('Actors')
      await user.type(actorsInput, 'Napoleon')
      
      expect(actorsInput).toHaveValue('Napoleon')
    })

    it('should allow toggling include provenance option', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      const provenanceCheckbox = screen.getByRole('checkbox')
      expect(provenanceCheckbox).not.toBeChecked()
      
      await user.click(provenanceCheckbox)
      
      expect(provenanceCheckbox).toBeChecked()
    })
  })

  it('says the earlier exports could not be listed, with a retry (#161)', async () => {
    const reloadJobs = vi.fn()
    vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({ jobsError: new Error('Network error'), reloadJobs }))
    render(<ExportPanel collapsible={false} />)
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn’t load your recent exports. The server didn’t answer.')
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(reloadJobs).toHaveBeenCalledTimes(1)
  })

  describe('Prepare export file', () => {
    it('should display Start Export Job button', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      expect(screen.getByRole('button', { name: /Prepare export file/i })).toBeInTheDocument()
    })

    it('should call createExport with full scope options', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      await user.click(screen.getByRole('button', { name: /Prepare export file/i }))
      
      await waitFor(() => {
        expect(mockExportManagement.createExport).toHaveBeenCalledWith({
          scope: 'full',
          filters: undefined,
          includeProvenance: false
        })
      })
    })

    it('should call createExport with filtered scope and filters', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      await user.click(screen.getByText('Only some events'))
      await user.click(screen.getByText('Choose which events'))
      
      await user.type(screen.getByLabelText('Actors'), 'Napoleon{Enter}')
      
      await user.click(screen.getByRole('button', { name: /Prepare export file/i }))
      
      await waitFor(() => {
        expect(mockExportManagement.createExport).toHaveBeenCalledWith({
          scope: 'filtered',
          filters: expect.objectContaining({
            actors: ['Napoleon']
          }),
          includeProvenance: false
        })
      })
    })

    it('should include provenance when checkbox is checked', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      await user.click(screen.getByRole('checkbox'))
      await user.click(screen.getByRole('button', { name: /Prepare export file/i }))
      
      await waitFor(() => {
        expect(mockExportManagement.createExport).toHaveBeenCalledWith(
          expect.objectContaining({
            includeProvenance: true
          })
        )
      })
    })

    it('should show loading state while creating export', async () => {
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({
        isCreating: true
      }))
      
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      expect(screen.getByText('Preparing…')).toBeInTheDocument()
    })

    it('should disable button while creating export', async () => {
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({
        isCreating: true
      }))
      
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      const startButton = screen.getByRole('button', { name: 'Preparing…' })
      expect(startButton).toHaveAttribute('aria-disabled', 'true')
      // Nor can another be asked for before there is a job to wait for (#185).
      expect(screen.getByRole('button', { name: 'Preparing the file…' })).toHaveAttribute('aria-disabled', 'true')
      expect(screen.getByRole('button', { name: 'Readable document (.md)' })).toHaveAttribute('aria-disabled', 'true')
    })

    it('should handle export creation error gracefully', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({
        createExport: vi.fn().mockRejectedValue(new Error('Creation failed'))
      }))
      
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      await user.click(screen.getByRole('button', { name: /Prepare export file/i }))
      
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent('The export was not made: Creation failed.')
      })
      
      consoleSpy.mockRestore()
    })
  })

  describe('what a filtered export is by (#166)', () => {
    const open = async () => {
      const createExport = vi.fn().mockResolvedValue({ jobId: 'j', status: 'pending' })
      vi.mocked(useExportManagement).mockReturnValue({ ...vi.mocked(useExportManagement)(undefined), createExport })
      render(<ExportPanel />)
      await user.click(screen.getByRole('button', { name: /Export/i }))
      await user.click(screen.getByText('Only some events'))
      await user.click(screen.getByText('Choose which events'))
      return { createExport, prepare: screen.getByRole('button', { name: /Prepare export file/i }) }
    }
    const from = () => screen.getByLabelText('Export from')

    it('asks for a date or an actor first', async () => {
      const { prepare } = await open()
      expect(prepare).toBeDisabled()
      expect(screen.getByText(/Choose a date or an actor/)).toBeInTheDocument()
    })

    it('sends a range with one end, and leaves the other open', async () => {
      const { createExport, prepare } = await open()
      fireEvent.change(from(), { target: { value: '1840-01-01' } })
      await user.click(prepare)
      const { filters } = createExport.mock.calls[0]![0]
      expect(filters).toEqual({ timeRange: { start: expect.stringMatching(/^1840-01-01T/) } })
    })

    it('sends no range once both ends are cleared', async () => {
      const { createExport, prepare } = await open()
      fireEvent.change(from(), { target: { value: '1840-01-01' } })
      fireEvent.change(from(), { target: { value: '' } })
      expect(prepare).toBeDisabled()
      await user.type(screen.getByLabelText(/Actors/), 'Blücher{Enter}')
      await user.click(prepare)
      expect(createExport.mock.calls[0]![0].filters).toEqual({ actors: ['Blücher'] })
    })
  })

  describe('Progress Display', () => {
    it('should show progress bar when there is an active job', async () => {
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({
        activeJob: mockPendingJob
      }))
      
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      expect(screen.getByText('Preparing the export…')).toBeInTheDocument()
      expect(screen.getByText('45%')).toBeInTheDocument()
    })

    it('should display progress bar with correct width', async () => {
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({
        activeJob: mockPendingJob
      }))
      
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      const progressBar = document.querySelector('[style*="width: 45%"]')
      expect(progressBar).toBeInTheDocument()
    })

    it('should show Cancel button during export', async () => {
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({
        activeJob: mockPendingJob
      }))
      
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      expect(screen.getByRole('button', { name: /Cancel/i })).toBeInTheDocument()
    })

    it('should call cancelExport when Cancel is clicked', async () => {
      const cancelFn = vi.fn()
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({
        activeJob: mockPendingJob,
        cancelExport: cancelFn
      }))
      
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      // Find the cancel button in the progress section (the text says "Cancel" not a button role)
      const cancelButton = screen.getByText('Cancel')
      await user.click(cancelButton)
      
      expect(cancelFn).toHaveBeenCalledWith('job1')
    })

    it('should not show progress when job status is completed', async () => {
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({
        activeJob: { ...mockCompletedJob, status: 'completed' as const }
      }))
      
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      // Progress section should not be visible for completed jobs
      expect(screen.queryByText('45%')).not.toBeInTheDocument()
    })
  })

  describe('a graph too large for one request (#171)', () => {
    const large: Graph = { ...mockActiveGraph, metadata: { eventCount: 4000, arcCount: 40, relationshipCount: 2989, pressureCount: 0 } }
    const job = (over: Partial<ExportJob>): ExportJob => ({ ...mockPendingJob, id: 'whole', ...over })
    const download = () => screen.getByRole('button', { name: /Download the whole graph|Preparing the file/ })
    let shown = 0
    const show = (management: Partial<ExportManagement>) => {
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement(management))
      // The panel is memoised: another class name makes it read the hook again.
      return <ExportPanel collapsible={false} className={`shown-${++shown}`} />
    }
    const createExport = vi.fn().mockResolvedValue({ jobId: 'whole' })
    const syncExport = vi.fn()
    const downloadExport = vi.fn().mockResolvedValue(new Blob())

    beforeEach(() => {
      for (const mock of [createExport, syncExport, downloadExport]) mock.mockClear()
      vi.mocked(useActiveGraph).mockReturnValue(createMockActiveGraphResult(large))
    })

    it('is prepared by a job, with its progress, and downloaded when it is ready', async () => {
      const actions = { createExport, syncExport, downloadExport }
      const { rerender } = render(show(actions))
      await user.click(download())
      expect(createExport).toHaveBeenCalledWith({ scope: 'full', includeProvenance: false })
      expect(syncExport).not.toHaveBeenCalled()

      rerender(show({ ...actions, activeJob: job({ progress: 40 }) }))
      expect(download()).toHaveAttribute('aria-disabled', 'true')
      expect(screen.getByText('40%')).toBeInTheDocument()
      expect(screen.getByText(/It downloads by itself/)).toBeInTheDocument()
      expect(downloadExport).not.toHaveBeenCalled()

      rerender(show({ ...actions, activeJob: job({ status: 'completed', progress: 100 }) }))
      await waitFor(() => expect(downloadExport).toHaveBeenCalledTimes(1))
      expect(downloadExport).toHaveBeenCalledWith('whole', expect.stringMatching(/^Main Timeline_\d+\.json$/))
      expect(download()).not.toHaveAttribute('aria-disabled')
    })

    it('makes one job of a double click (#185)', async () => {
      const slow = vi.fn(() => new Promise<{ jobId: string }>(() => {}))
      render(show({ createExport: slow as unknown as ExportManagement['createExport'] }))
      await user.dblClick(download())
      expect(slow).toHaveBeenCalledTimes(1)
    })

    it('says what the file its job made changed, once, and how much of it has come', async () => {
      let ended!: () => void
      const slow = vi.fn(() => new Promise<Blob>((resolve) => (ended = () => resolve(new Blob()))))
      const actions = { createExport, downloadExport: slow }
      const { rerender } = render(show(actions))
      await user.click(download())
      const made = job({ status: 'completed', result: { summary: { adjustments: { linksLeftOut: 2 } } } })
      rerender(show({ ...actions, activeJob: made, completedJobs: [made], isDownloading: true, downloadProgress: { loaded: 3_100_000, total: 41_000_000 } }))
      await waitFor(() => expect(slow).toHaveBeenCalledTimes(1))
      expect(screen.getByText('3.1 of 41.0 MB')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Downloading…' })).toHaveAttribute('aria-disabled', 'true')
      expect(screen.getAllByText('2 links left out')).toHaveLength(1)
      ended()
      rerender(show({ ...actions, activeJob: made, completedJobs: [made] }))
      await waitFor(() => expect(download()).not.toHaveAttribute('aria-disabled'))
      expect(screen.getByRole('status')).toHaveTextContent('2 links left out')
    })

    it('says in the drawer why its job failed, and can be asked for again', async () => {
      const { rerender } = render(show({ createExport }))
      await user.click(download())
      rerender(show({ createExport, activeJob: job({ status: 'failed', error: 'the disk is full' }) }))
      expect(await screen.findByRole('alert')).toHaveTextContent('The export failed: the disk is full')
      expect(download()).not.toHaveAttribute('aria-disabled')
    })

    // Each button was disabled with the focus on it, or went.
    it('keeps the focus on the button pressed, and passes Cancel’s on; each end is said once', async () => {
      resetAnnouncements()
      const said = () => currentAnnouncements().map((line) => line.text)
      const actions = { createExport, downloadExport }
      const { rerender } = render(show(actions))
      const cancel = () => screen.getByRole('button', { name: 'Cancel' })
      await user.click(download())
      rerender(show({ ...actions, activeJob: job({}) }))
      expect(download()).toHaveFocus()
      await user.click(download())
      expect(createExport).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('progressbar', { name: 'Preparing the export' })).toHaveAttribute('aria-valuenow', '45')
      rerender(show({ ...actions, activeJob: job({ status: 'completed' }) }))
      await waitFor(() => expect(said()).toEqual(['The file was downloaded.']))

      rerender(show({ ...actions, activeJob: job({ id: 'custom' }) }))
      cancel().focus()
      rerender(show({ ...actions, activeJob: job({ id: 'custom', status: 'completed' }) }))
      expect(screen.getByRole('heading', { name: 'Recent exports' })).toHaveFocus()
      rerender(show({ ...actions, activeJob: job({ id: 'other' }) }))
      cancel().focus()
      rerender(show({ ...actions, activeJob: job({ id: 'other', status: 'cancelled' }) }))
      expect(screen.getByRole('button', { name: 'Prepare export file' })).toHaveFocus()
      expect(said().slice(1)).toEqual(['The export is ready, under Recent exports.', 'The export was cancelled.'])
    })

    it('can be asked for again once it is cancelled', async () => {
      const cancelExport = vi.fn().mockResolvedValue(undefined)
      const { rerender } = render(show({ createExport }))
      await user.click(download())
      rerender(show({ createExport, cancelExport, activeJob: job({}) }))
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(cancelExport).toHaveBeenCalledWith('whole')
      rerender(show({ createExport, cancelExport }))
      expect(download()).not.toHaveAttribute('aria-disabled')
    })

    it('turns to a job when one request turns out too short for a smaller graph', async () => {
      vi.mocked(useActiveGraph).mockReturnValue(createMockActiveGraphResult(mockActiveGraph))
      syncExport.mockRejectedValueOnce(Object.assign(new Error('Request timeout'), { status: 408 }))
      render(show({ createExport, syncExport }))
      await user.click(download())
      expect(syncExport).toHaveBeenCalledTimes(1)
      expect(createExport).toHaveBeenCalledWith({ scope: 'full', includeProvenance: false })
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })
  })

  describe('Download Completed Export', () => {
    it('should display recent exports section', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      expect(screen.getByText('Recent exports')).toBeInTheDocument()
    })

    it('should display completed export with download button', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      expect(screen.getByText('An earlier export')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /^Download$/i })).toBeInTheDocument()
    })

    it('should display export completion timestamp', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      // Should show the completion date
      const dateText = new Date('2024-01-14T10:05:00Z').toLocaleString()
      expect(screen.getByText(dateText)).toBeInTheDocument()
    })

    it('should call downloadExport when Download is clicked', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      await user.click(screen.getByRole('button', { name: /^Download$/i }))
      
      await waitFor(() => {
        expect(mockExportManagement.downloadExport).toHaveBeenCalledWith(
          'job2',
          expect.stringContaining('Main Timeline')
        )
      })
    })

    it('should disable download button while downloading', async () => {
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({
        isDownloading: true
      }))
      
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      const downloadButton = screen.getByRole('button', { name: /^Downloading/i })
      expect(downloadButton).toHaveAttribute('aria-disabled', 'true')
    })

    it('should handle download error gracefully', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({
        downloadExport: vi.fn().mockRejectedValue(new Error('Download failed'))
      }))
      
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      await user.click(screen.getByRole('button', { name: /^Download$/i }))
      
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent('The file was not downloaded: Download failed.')
      })
      
      consoleSpy.mockRestore()
    })

    it('should only show up to 3 recent exports', async () => {
      const manyJobs = Array.from({ length: 5 }, (_, i) => ({
        ...mockCompletedJob,
        id: `job${i}`,
        completedAt: new Date(Date.now() - i * 1000 * 60 * 60).toISOString()
      }))
      
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({
        jobsError: null,
        reloadJobs: vi.fn(),
        isReloadingJobs: false,
        completedJobs: manyJobs
      }))
      
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      const downloadButtons = screen.getAllByRole('button', { name: /^Download$/i })
      expect(downloadButtons.length).toBe(3)
    })

    it('should not show recent exports section when no completed jobs', async () => {
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({
        jobsError: null,
        reloadJobs: vi.fn(),
        isReloadingJobs: false,
        completedJobs: []
      }))
      
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      expect(screen.queryByText('Recent exports')).not.toBeInTheDocument()
    })
  })

  describe('Checking an import file', () => {
    it('points to the import flow for checking a file, instead of validating here', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      expect(screen.getByText(/Import an export file: it validates the file/)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /validate/i })).not.toBeInTheDocument()
    })

  })

  describe('Export Stats', () => {
    it('should display export statistics', async () => {
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      expect(screen.getByText('5 exports so far, 4 ready')).toBeInTheDocument()
    })

    it('counts one export as one', () => {
      vi.mocked(useExportManagement).mockReturnValue(
        createMockExportManagement({ stats: { total: 1, pending: 0, processing: 0, completed: 1, failed: 0 } })
      )
      render(<ExportPanel collapsible={false} />)
      expect(screen.getByText('1 export so far, all ready')).toBeInTheDocument()
    })

    it('should not display stats when not available', async () => {
      vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({
        stats: undefined
      }))
      
      render(<ExportPanel />)
      
      await user.click(screen.getByRole('button', { name: /Export/i }))
      
      expect(screen.queryByText(/so far/)).not.toBeInTheDocument()
    })
  })
})

describe('ExportPanel in a world calendar', () => {
  const user = userEvent.setup()

  beforeEach(() => {
    vi.mocked(useActiveGraphId).mockReturnValue('graph1')
    vi.mocked(useActiveGraph).mockReturnValue(createMockActiveGraphResult(mockActiveGraph))
    vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement())
  })

  afterEach(() => useWorldCalendarStore.getState().setCalendar(null))

  it("takes the range in the world's notation, and sends the instants it names", async () => {
    useWorldCalendarStore.getState().setCalendar(VAEL)
    const mockExportManagement = createMockExportManagement()
    vi.mocked(useExportManagement).mockReturnValue(mockExportManagement)
    render(<ExportPanel />)
    await user.click(screen.getByRole('button', { name: /Export/i }))
    await user.click(screen.getByText('Only some events'))
    await user.click(screen.getByText('Choose which events'))

    const start = screen.getByLabelText('Export from')
    const end = screen.getByLabelText('Export until')
    expect(start).toHaveAttribute('type', 'text')
    await user.type(start, 'Thaw 312 AR')
    await user.type(end, 'Thaw 4, 312 AR')
    await user.click(screen.getByRole('button', { name: /Prepare export file/i }))

    await waitFor(() => {
      expect(mockExportManagement.createExport).toHaveBeenCalledWith(
        expect.objectContaining({
          filters: expect.objectContaining({
            // The month from its first moment; the day to its last.
            timeRange: { start: vael(312, 2, 1).toISOString(), end: new Date(vael(312, 2, 5).getTime() - 1).toISOString() },
          }),
        })
      )
    })
  })

  it('says what it cannot read once the field is left', async () => {
    useWorldCalendarStore.getState().setCalendar(VAEL)
    render(<ExportPanel />)
    await user.click(screen.getByRole('button', { name: /Export/i }))
    await user.click(screen.getByText('Only some events'))
    await user.click(screen.getByText('Choose which events'))
    const start = screen.getByLabelText('Export from')
    await user.type(start, 'Thaw 31, 312 AR')
    await user.tab()
    expect(screen.getByText(/Thaw has 30 days/)).toBeInTheDocument()
    expect(start).toHaveAttribute('aria-invalid', 'true')
    // Nothing is sent for it: the export waits until it reads, or is cleared.
    expect(screen.getByText(/not one this graph can read/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Prepare export file/i })).toBeDisabled()
    await user.clear(start)
    expect(screen.queryByText(/not one this graph can read/)).not.toBeInTheDocument()
    await user.type(screen.getByLabelText(/Actors/), 'Blücher{Enter}')
    expect(screen.getByRole('button', { name: /Prepare export file/i })).toBeEnabled()
  })

  it('keeps the date pickers without a calendar', async () => {
    const { container } = render(<ExportPanel />)
    await user.click(screen.getByRole('button', { name: /Export/i }))
    await user.click(screen.getByText('Only some events'))
    await user.click(screen.getByText('Choose which events'))
    expect(container.querySelectorAll('input[type="date"]')).toHaveLength(2)
  })
})

describe('ExportPanel, for a graph with records an import would refuse', () => {
  const adjustments = {
    counts: { arcsLifted: 1, linksLeftOut: 2 },
    changed: [{ type: 'arc', id: 'k', reasons: ['Arc "K" does not lie within its parent "P"'], original: { level: 1 } }],
    leftOut: ['l', 'm'].map((id) => ({ type: 'relationship', id, reasons: [`The cause of link ${id} follows its effect`], record: { id } })),
  }

  beforeEach(() => {
    vi.mocked(useActiveGraphId).mockReturnValue('graph1')
    vi.mocked(useActiveGraph).mockReturnValue(createMockActiveGraphResult(mockActiveGraph))
  })

  it('says after the download what the file changed, how many, and what to do', async () => {
    const user = userEvent.setup()
    const exported = { ...mockExportData, metadata: { ...mockExportData.metadata, adjustments } }
    vi.mocked(useExportManagement).mockReturnValue(
      createMockExportManagement({ syncExport: vi.fn().mockResolvedValue({ export: exported, size: 1 }) })
    )
    render(<ExportPanel collapsible={false} />)
    expect(screen.queryByText(/differs from the graph/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Download the whole graph/i }))
    expect(await screen.findByText('This file differs from the graph')).toBeInTheDocument()
    expect(screen.getByText('1 arc moved to the top level')).toBeInTheDocument()
    expect(screen.getByText('2 links left out')).toBeInTheDocument()
    expect(screen.getByText(/correct the records in the graph and export again/)).toBeInTheDocument()
    expect(screen.getByText('Arc "K" does not lie within its parent "P"')).toBeInTheDocument()
  })

  it('says first which records could not be read, and never that nothing is lost', () => {
    const jobWith = (id: string, adjustments: Record<string, number>) => ({
      ...mockCompletedJob, id, result: { ...mockCompletedJob.result, summary: { scope: 'full' as const, adjustments } },
    })
    vi.mocked(useExportManagement).mockReturnValue(
      createMockExportManagement({ completedJobs: [jobWith('a', { unreadable: 2 }), jobWith('b', { unreadable: 1, linksLeftOut: 1 })] })
    )
    render(<ExportPanel collapsible={false} />)
    expect(screen.getByText(/^2 records could not be read.*This file does not have them/)).toBeInTheDocument()
    expect(screen.getByText(/^1 record could not be read.*This file does not have it/)).toBeInTheDocument()
    expect(screen.queryByText(/Nothing is lost/)).not.toBeInTheDocument()
    expect(screen.getByText(/^Nothing else is lost/)).toBeInTheDocument()
  })

  it('says it of a file prepared in the background, and nothing of one that is the graph as it is', () => {
    const job = { ...mockCompletedJob, result: { ...mockCompletedJob.result, summary: { scope: 'full' as const, adjustments: { linksLeftOut: 1 } } } }
    vi.mocked(useExportManagement).mockReturnValue(createMockExportManagement({ completedJobs: [job, { ...mockCompletedJob, id: 'job3' }] }))
    render(<ExportPanel collapsible={false} />)
    expect(screen.getAllByText('This file differs from the graph')).toHaveLength(1)
    expect(screen.getByText('1 link left out')).toBeInTheDocument()
    expect(screen.queryByText(/object Object/)).not.toBeInTheDocument()
  })
})
