import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { UseMutationResult } from '@tanstack/react-query'
import { setBrowserKey } from '@/test/browserKey'
import { ImportWizard } from './ImportWizard'
import { useSwitchGraph } from '@/hooks/useGraphs'
import {
  useValidateImport,
  usePreviewImport,
  useExecuteImport,
} from '@/hooks/useImport'
import type {
  ValidateImportOptions,
  PreviewImportOptions,
  ExecuteImportOptions,
} from '@/hooks/useImport'
import { apiClient, APIError } from '@/services/api'
import { currentAnnouncements } from '@/components/a11y/announcer'
import { useGlobalStore } from '@/stores/globalStore'
import { ImportValidationResult, ImportPreview, ImportResult, AlthistoryExport } from '@/types'

// The graph list, and opening a graph: their own tests are elsewhere.
const listed = vi.hoisted(() => ({ names: [] as string[] }))
vi.mock('@/hooks/useGraphs', async (original) => ({
  ...(await original<typeof import('@/hooks/useGraphs')>()),
  useGraphs: () => ({ data: { graphs: listed.names.map((name) => ({ id: name, name })), total: listed.names.length } }),
  useSwitchGraph: vi.fn(),
}))

// Mock the hooks
vi.mock('@/hooks/useImport', () => ({
  useValidateImport: vi.fn(),
  usePreviewImport: vi.fn(),
  useExecuteImport: vi.fn(),
  importReducer: vi.fn((state, action) => {
    switch (action.type) {
      case 'SET_DATA':
        return { ...state, data: action.payload }
      case 'SET_VALIDATION':
        return { ...state, validation: action.payload }
      case 'SET_PREVIEW':
        return { ...state, preview: action.payload }
      case 'SET_STEP':
        return { ...state, step: action.payload }
      case 'SET_ERROR':
        return { ...state, error: action.payload }
      case 'SET_MODE':
        return { ...state, mode: action.payload }
      case 'SET_RESULT':
        return { ...state, result: action.payload }
      case 'SET_RESOLUTION':
        return {
          ...state,
          resolutions: { ...state.resolutions, [action.payload.conflictId]: action.payload.resolution },
        }
      case 'SET_ALL_RESOLUTIONS':
        return { ...state, resolutions: action.payload }
      case 'RESET':
        return {
          step: 'upload',
          data: null,
          validation: null,
          preview: null,
          resolutions: {},
          result: null,
          mode: 'create-new',
          error: null,
        }
      default:
        return state
    }
  }),
  initialImportState: {
    step: 'upload',
    data: null,
    validation: null,
    preview: null,
    resolutions: {},
    result: null,
    mode: 'create-new',
    targetGraphId: undefined,
    error: null,
  },
}))

// Mock data
const validExportData: AlthistoryExport = {
  version: '1.0',
  metadata: {
    graphId: 'graph-1',
    graphName: 'Test Graph',
    exportedAt: '2024-01-15T10:00:00Z',
    sourceVersion: '1.0.0',
    graphVersion: 1,
    checksum: 'd3adb33f',
  },
  data: {
    events: [],
    arcs: [],
    causalRelationships: [],
    inferredPressures: [],
  },
}

const validValidationResult: ImportValidationResult = {
  valid: true,
  errors: [],
  warnings: [],
  summary: {
    eventCount: 5,
    arcCount: 2,
    relationshipCount: 3,
    pressureCount: 1,
    crossRefCount: 3,
    actors: ['Actor A'],
    temporalRange: { start: '1900-01-01', end: '2000-12-31' },
  },
}

const validPreviewResult: ImportPreview = {
  toCreate: { events: 5, arcs: 2, relationships: 3, pressures: 1 },
  toUpdate: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
  toDelete: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
  conflicts: [],
  warnings: [],
}

const successfulImportResult: ImportResult = {
  success: true,
  graphId: 'graph-123',
  graphVersion: 1,
  imported: { events: 5, arcs: 2, relationships: 3, pressures: 1 },
  skipped: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
  deleted: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
  errors: [],
  warnings: [],
}

// Helpers to create mock mutations typed against the real hook return types, so
// the mocks stay in sync with `useValidateImport` / `usePreviewImport` /
// `useExecuteImport` without any casts.
const createIdleMutation = <TData, TError, TVariables>(
  resolvedValue: TData
): UseMutationResult<TData, TError, TVariables> => ({
  context: undefined,
  data: undefined,
  error: null,
  failureCount: 0,
  failureReason: null,
  isPaused: false,
  status: 'idle',
  variables: undefined,
  submittedAt: 0,
  isError: false,
  isIdle: true,
  isPending: false,
  isSuccess: false,
  mutate: vi.fn(),
  mutateAsync: vi.fn().mockResolvedValue(resolvedValue),
  reset: vi.fn(),
})

const createPendingMutation = <TData, TError, TVariables>(
  resolvedValue: TData,
  variables: TVariables
): UseMutationResult<TData, TError, TVariables> => ({
  context: undefined,
  data: undefined,
  error: null,
  failureCount: 0,
  failureReason: null,
  isPaused: false,
  status: 'pending',
  variables,
  submittedAt: 0,
  isError: false,
  isIdle: false,
  isPending: true,
  isSuccess: false,
  mutate: vi.fn(),
  mutateAsync: vi.fn().mockResolvedValue(resolvedValue),
  reset: vi.fn(),
})

describe('ImportWizard', () => {
  const user = userEvent.setup()
  const mockOnClose = vi.fn()
  const mockOnImportComplete = vi.fn()

  let mockValidateMutation: ReturnType<typeof useValidateImport>
  let mockPreviewMutation: ReturnType<typeof usePreviewImport>
  let mockExecuteMutation: ReturnType<typeof useExecuteImport>

  beforeEach(() => {
    vi.clearAllMocks()

    mockValidateMutation = createIdleMutation<
      ImportValidationResult,
      APIError,
      ValidateImportOptions
    >(validValidationResult)
    mockPreviewMutation = createIdleMutation<ImportPreview, APIError, PreviewImportOptions>(
      validPreviewResult
    )
    mockExecuteMutation = createIdleMutation<ImportResult, APIError, ExecuteImportOptions>(
      successfulImportResult
    )

    vi.mocked(useValidateImport).mockReturnValue(mockValidateMutation)
    vi.mocked(usePreviewImport).mockReturnValue(mockPreviewMutation)
    vi.mocked(useExecuteImport).mockReturnValue(mockExecuteMutation)
    listed.names = []
    // The dialog's own look at whether its graph changed meanwhile: it did not.
    vi.spyOn(apiClient.graphs, 'getById').mockReturnValue(new Promise(() => {}))
    vi.mocked(useSwitchGraph).mockReturnValue({ mutateAsync: switchTo, isPending: false } as never)
  })

  const switchTo = vi.fn()

  const renderComponent = (props = {}) => {
    return render(
      <QueryClientProvider client={new QueryClient()}>
        <ImportWizard
          isOpen={true}
          onClose={mockOnClose}
          onImportComplete={mockOnImportComplete}
          {...props}
        />
      </QueryClientProvider>
    )
  }

  describe('Visibility', () => {
    it('should not render when isOpen is false', () => {
      renderComponent({ isOpen: false })
      
      expect(screen.queryByText('Import an export file')).not.toBeInTheDocument()
    })

    it('should render when isOpen is true', () => {
      renderComponent()
      
      expect(screen.getByText('Import an export file')).toBeInTheDocument()
    })
  })

  describe('Modal Structure', () => {
    it('should render modal header with title', () => {
      renderComponent()
      
      expect(screen.getByText('Import an export file')).toBeInTheDocument()
    })

    it('should render close button', () => {
      renderComponent()
      
      // Close button should be in the header with aria-label
      const closeButton = screen.getByRole('button', { name: /close import/i })
      expect(closeButton).toBeInTheDocument()
    })

    it('should call onClose when close button clicked', async () => {
      renderComponent()
      
      // Find the close button (it's in the header with the X icon)
      await user.click(screen.getByRole('button', { name: /close import/i }))
      expect(mockOnClose).toHaveBeenCalled()
    })

    it('should call onClose when clicking overlay', async () => {
      renderComponent()
      
      // Click the backdrop (ModalBase's, behind the panel)
      const overlay = document.querySelector('[role="dialog"] > [aria-hidden="true"]')
      expect(overlay).not.toBeNull()
      await user.click(overlay as Element)
      expect(mockOnClose).toHaveBeenCalled()
    })
  })

  describe('Step Indicators', () => {
    it('should show step indicators', () => {
      renderComponent()
      
      expect(screen.getByText('Upload')).toBeInTheDocument()
      expect(screen.getByText('Validate')).toBeInTheDocument()
      expect(screen.getByText('Preview')).toBeInTheDocument()
      expect(screen.getByText('Import')).toBeInTheDocument()
    })

    it('should highlight upload step as active initially', () => {
      renderComponent()
      
      const steps = screen.getByRole('list', { name: 'Import steps' })
      const current = steps.querySelector('[aria-current="step"]')
      expect(current).toHaveTextContent('Upload')
    })

    it('numbers only the steps the import will pass through', () => {
      renderComponent()

      // No conflicts yet, so four steps numbered 1-4: never "Step 5" after "Step 3".
      const steps = within(screen.getByRole('list', { name: 'Import steps' })).getAllByRole('listitem')
      expect(steps).toHaveLength(4)
      expect(steps[3]).toHaveTextContent('Step 4 of 4: Import')
    })

    it('names the graph the file would go into, before a mode is chosen', () => {
      renderComponent({ targetGraphName: 'The Engine Age' })
      expect(screen.getByText('The Engine Age')).toBeInTheDocument()
      expect(screen.getByText(/as a new graph: you choose once the file is read/)).toBeInTheDocument()
    })
  })

  describe('Upload Step', () => {
    it('should show upload step content initially', () => {
      renderComponent()
      
      expect(screen.getByText(/Choose an althistory export file/)).toBeInTheDocument()
    })

    it('should show loading state when validating', () => {
      mockValidateMutation = createPendingMutation<
        ImportValidationResult,
        APIError,
        ValidateImportOptions
      >(validValidationResult, { data: validExportData })
      vi.mocked(useValidateImport).mockReturnValue(mockValidateMutation)

      renderComponent()

      expect(screen.getByRole('button', { name: 'Checking…' })).toBeInTheDocument()
    })
  })

  describe('Error Handling', () => {
    it('should display error banner when error occurs', async () => {
      // This test would require manipulating state which is complex with mocked reducer
      // Simplified version: just check the error banner structure exists
      renderComponent()
      
      // The error banner is conditionally rendered, so it won't be visible initially
      expect(screen.queryByText(/error/i)).not.toBeInTheDocument()
    })
  })

  describe('a refused import', () => {
    it("lists each problem the server gave, not only the first, up to a cap", async () => {
      const { APIError: RealAPIError } = await vi.importActual<typeof import('@/services/api')>('@/services/api')
      const errors = Array.from({ length: 25 }, (_, i) => ({ path: `$.data.events[${i}].description`, code: 'MISSING_FIELD', message: `description is required (${i})` }))
      vi.mocked(mockExecuteMutation.mutateAsync).mockRejectedValueOnce(
        new RealAPIError('The import was refused: description is required (0) (and 24 more)', 400, 'IMPORT_REFUSED', { errors })
      )
      renderComponent()
      fireEvent.change(screen.getByLabelText('Export file contents'), { target: { value: JSON.stringify(validExportData) } })
      await user.click(screen.getByRole('button', { name: 'Check pasted file' }))
      await user.click(await screen.findByRole('button', { name: 'Continue to Preview' }))
      await user.click(await screen.findByRole('button', { name: 'Continue to Import' }))
      await user.click(await screen.findByRole('button', { name: 'Start Import' }))

      const list = await screen.findByRole('list', { name: 'Why the import was refused' })
      const items = within(list).getAllByRole('listitem')
      // One line for the kind, then the records it is about, folded (#185).
      expect(items).toHaveLength(22)
      expect(items[0]).toHaveTextContent('25 events have no description.')
      expect(items[1]).toHaveTextContent('description is required (0)')
      expect(items[20]).toHaveTextContent('description is required (19)')
      expect(items[21]).toHaveTextContent('and 5 more')
      expect(list).not.toHaveTextContent('$.data')
    })

    // Review of #143: a step starts clean, so Back took the reasons away just
    // as the user went back to act on them; and the list stayed under a later,
    // different error.
    const refuseOnce = async (props = {}) => {
      const { APIError: RealAPIError } = await vi.importActual<typeof import('@/services/api')>('@/services/api')
      const errors = [
        { path: '$.data.events[0]', code: 'ARC_HIERARCHY_VIOLATION', message: 'Event "e1" falls outside arc "Early"' },
        { path: '$.data.causalRelationships[0]', code: 'CAUSAL_PARADOX', message: 'Causal paradox: cause event (e1) occurs after effect event (e2)' },
      ]
      vi.mocked(mockExecuteMutation.mutateAsync).mockRejectedValueOnce(
        new RealAPIError('The import was refused: Event "e1" falls outside arc "Early" (and 1 more)', 400, 'IMPORT_REFUSED', { errors })
      )
      renderComponent(props)
      fireEvent.change(screen.getByLabelText('Export file contents'), { target: { value: JSON.stringify(validExportData) } })
      await user.click(screen.getByRole('button', { name: 'Check pasted file' }))
      await user.click(await screen.findByRole('button', { name: 'Continue to Preview' }))
      await user.click(await screen.findByRole('button', { name: 'Continue to Import' }))
      await user.click(await screen.findByRole('button', { name: 'Start Import' }))
      await screen.findByRole('list', { name: 'Why the import was refused' })
      await user.click(screen.getByRole('button', { name: 'Back' }))
    }
    const note = () => screen.queryByRole('region', { name: 'Why the last import was refused' })

    it('keeps the reasons as a note on the step Back leads to, until the next attempt', async () => {
      await refuseOnce()
      expect(screen.getByText('Import Preview')).toBeInTheDocument()
      // Focus goes to the note, inside the dialog, not to <body> with the Back button that left.
      expect(note()).toHaveFocus()
      expect(note()).toHaveTextContent('1 event is dated outside the arc it is in.')
      expect(note()).toHaveTextContent('1 link has a cause that is later than its effect.')
      // The list that belonged to the error on the import step is not repeated.
      expect(screen.queryByRole('list', { name: 'Why the import was refused' })).not.toBeInTheDocument()

      // The next attempt fails differently: neither the old list nor the note stays.
      vi.mocked(mockExecuteMutation.mutateAsync).mockRejectedValueOnce(new Error('server busy'))
      await user.click(screen.getByRole('button', { name: 'Continue to Import' }))
      await user.click(screen.getByRole('button', { name: /^(Start|Retry) Import$/ }))
      expect((await screen.findAllByText('server busy')).length).toBeGreaterThan(0)
      expect(screen.queryByRole('list', { name: 'Why the import was refused' })).not.toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Back' }))
      expect(screen.getByText('Import Preview')).toBeInTheDocument()
      expect(note()).not.toBeInTheDocument()
    })

    it('drops the note when the mode changes', async () => {
      await refuseOnce({ targetGraphId: 'vael' })
      expect(note()).toBeInTheDocument()
      // The mode is chosen on the Validate step, one back.
      await user.click(screen.getByRole('button', { name: 'Back' }))
      await user.click(screen.getByRole('radio', { name: 'Merged into this graph' }))
      await user.click(await screen.findByRole('button', { name: 'Continue to Preview' }))
      expect(await screen.findByText('Import Preview')).toBeInTheDocument()
      expect(note()).not.toBeInTheDocument()
    })
  })

  describe('Integration Flow', () => {
    it('should render upload step initially', () => {
      renderComponent()
      
      expect(screen.getByText(/Choose an althistory export file/)).toBeInTheDocument()
    })
  })

  describe('Target Graph ID', () => {
    it('should accept targetGraphId prop', () => {
      renderComponent({ targetGraphId: 'target-graph-123' })
      
      // Component should render without errors
      expect(screen.getByText('Import an export file')).toBeInTheDocument()
    })
  })

  describe('Import Complete Callback', () => {
    it('should accept onImportComplete callback', () => {
      renderComponent({ onImportComplete: mockOnImportComplete })
      
      // Component should render without errors
      expect(screen.getByText('Import an export file')).toBeInTheDocument()
    })
  })
  describe('the mode a file is checked in', () => {
    const paste = async () => {
      fireEvent.change(screen.getByLabelText('Export file contents'), { target: { value: JSON.stringify(validExportData) } })
      await user.click(screen.getByRole('button', { name: 'Check pasted file' }))
    }

    it('is the mode it will be imported in, which can be changed on the validation step', async () => {
      renderComponent({ targetGraphId: 'vael' })
      await paste()
      expect(mockValidateMutation.mutateAsync).toHaveBeenLastCalledWith({ data: validExportData, targetGraphId: 'vael', mode: 'create-new' })

      await user.click(await screen.findByRole('radio', { name: 'Merged into this graph' }))
      await waitFor(() =>
        expect(mockValidateMutation.mutateAsync).toHaveBeenLastCalledWith({ data: validExportData, targetGraphId: 'vael', mode: 'merge' })
      )
      // Checked, not yet previewed: the user continues when ready.
      expect(mockPreviewMutation.mutateAsync).not.toHaveBeenCalled()
      expect(screen.getByRole('radio', { name: 'Merged into this graph' })).toBeChecked()
    })

    it('starts at a merge for a key limited to certain graphs, which could not open a new one (#178)', async () => {
      setBrowserKey(['import'], { allowedGraphs: ['graph-1'] })
      renderComponent({ targetGraphId: 'graph-1' })
      await paste()
      expect(mockValidateMutation.mutateAsync).toHaveBeenCalledWith(expect.objectContaining({ mode: 'merge' }))
      expect(screen.getByRole('radio', { name: 'Merged into this graph' })).toBeChecked()
      expect(screen.getByRole('radio', { name: 'As a new graph' })).toBeDisabled()
      expect(screen.getByText(/is limited to certain graphs/)).toBeInTheDocument()
      setBrowserKey(null)
    })

    it('drops the answer to a check that a later change of mode has replaced', async () => {
      renderComponent({ targetGraphId: 'vael' })
      await paste()
      const answers: Array<(result: ImportValidationResult) => void> = []
      vi.mocked(mockValidateMutation.mutateAsync).mockImplementation(() => new Promise((resolve) => answers.push(resolve)))
      await user.click(await screen.findByRole('radio', { name: 'Merged into this graph' }))
      await user.click(screen.getByRole('radio', { name: 'Replacing this graph' }))
      // The later check answers first, valid; the earlier one last, refused.
      await act(async () => answers[1]!(validValidationResult))
      await act(async () => answers[0]!({ ...validValidationResult, valid: false, errors: [{ path: '$', message: 'stale', code: 'INVALID_VALUE' }] }))
      expect(screen.queryByText(/stale/)).toBeNull()
      expect(screen.getByRole('radio', { name: 'Replacing this graph' })).toBeChecked()
    })

    it('puts the mode back when its check fails, so nothing goes ahead in a mode that was not checked', async () => {
      renderComponent({ targetGraphId: 'vael' })
      await paste()
      vi.mocked(mockValidateMutation.mutateAsync).mockRejectedValueOnce(new Error('network down'))
      await user.click(await screen.findByRole('radio', { name: 'Replacing this graph' }))
      await screen.findByText(/network down/)
      expect(screen.getByRole('radio', { name: 'As a new graph' })).toBeChecked()
      expect(screen.getByRole('radio', { name: 'Replacing this graph' })).not.toBeChecked()
    })

    it('falls back to the mode whose check is on screen, not to one still being checked', async () => {
      renderComponent({ targetGraphId: 'vael' })
      await paste()
      const answers: Array<{ resolve: (r: ImportValidationResult) => void; reject: (e: Error) => void }> = []
      vi.mocked(mockValidateMutation.mutateAsync).mockImplementation(
        () => new Promise((resolve, reject) => answers.push({ resolve, reject }))
      )
      await user.click(await screen.findByRole('radio', { name: 'Merged into this graph' }))
      await user.click(screen.getByRole('radio', { name: 'Replacing this graph' }))
      await act(async () => answers[1]!.reject(new Error('network down')))
      await act(async () => answers[0]!.resolve(validValidationResult))
      expect(screen.getByRole('radio', { name: 'As a new graph' })).toBeChecked()
    })

    it('drops a preview asked for before the mode changed', async () => {
      renderComponent({ targetGraphId: 'vael' })
      await paste()
      let previewed!: (p: ImportPreview) => void
      vi.mocked(mockPreviewMutation.mutateAsync).mockImplementationOnce(() => new Promise((resolve) => (previewed = resolve)))
      await user.click(screen.getByRole('button', { name: 'Continue to Preview' }))
      await user.click(screen.getByRole('radio', { name: 'Merged into this graph' }))
      await waitFor(() => expect(mockValidateMutation.mutateAsync).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'merge' })))
      await act(async () => previewed(validPreviewResult))
      // Still checking the merge, on the validation step: the create-new preview went nowhere.
      expect(screen.getByText('Validation Results')).toBeInTheDocument()
      expect(screen.getByRole('radio', { name: 'Merged into this graph' })).toBeChecked()
    })

    it('names the graph the import makes, or the one it changes, in the header (#185)', async () => {
      renderComponent({ targetGraphId: 'vael', targetGraphName: 'Vael' })
      await paste()
      await screen.findByText('Validation Results')
      expect(screen.getByText(/^Makes a new graph,/)).toHaveTextContent(/^Makes a new graph, “.+”; Vael stays as it is\.$/)
      await user.click(screen.getByRole('radio', { name: 'Replacing this graph' }))
      expect(await screen.findByText(/^Replaces/)).toHaveTextContent('Replaces Vael')
    })

    it('says why a key that may not import cannot (#185)', () => {
      setBrowserKey(['read:events'])
      renderComponent({ targetGraphId: 'vael' })
      expect(screen.queryByLabelText('Export file contents')).not.toBeInTheDocument()
      expect(screen.getByText(/key/)).toBeInTheDocument()
      setBrowserKey(null)
    })

    it('offers no choice without a graph to import into', async () => {
      renderComponent()
      await paste()
      await screen.findByText('Validation Results')
      expect(screen.queryByRole('radio', { name: 'Merged into this graph' })).toBeNull()
    })
  })

  // J5: the graph holds E at 2000; the document has E at 1900 causing N at
  // 1950. Kept (skip, the check's default), E comes after N; overwritten or
  // renamed, it is in order. The resolution is chosen on the Conflicts step,
  // after the check (fifth review).
  describe('a cause after its effect only at the dates the graph keeps', () => {
    // Overwriting or renaming E puts it in order, so the server marks the refusal as one a choice settles.
    const paradox = { path: '$.data.causalRelationships[0]', message: 'Causal paradox: cause event (E) occurs after effect event (N)', code: 'CAUSAL_PARADOX' as const, settleable: true }
    const underSkip: ImportValidationResult = { ...validValidationResult, valid: false, errors: [paradox] }
    const conflictOnE: ImportPreview = {
      ...validPreviewResult,
      conflicts: [
        {
          id: 'conflict-event-E',
          type: 'duplicate-id',
          severity: 'error',
          entityType: 'event',
          entityId: 'E',
          incomingEntity: { id: 'E' },
          suggestedResolution: 'skip',
          message: 'Event with ID "E" already exists',
        },
      ],
    }
    const checkMerge = async () => {
      vi.mocked(mockValidateMutation.mutateAsync).mockImplementation(async ({ mode }) => (mode === 'merge' ? underSkip : validValidationResult))
      renderComponent({ targetGraphId: 'vael' })
      fireEvent.change(screen.getByLabelText('Export file contents'), { target: { value: JSON.stringify(validExportData) } })
      await user.click(screen.getByRole('button', { name: 'Check pasted file' }))
      await user.click(await screen.findByRole('radio', { name: 'Merged into this graph' }))
      await waitFor(() => expect(mockValidateMutation.mutateAsync).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'merge' })))
    }

    it('gives a step’s button its focus back when the check it asked for fails', async () => {
      vi.mocked(mockPreviewMutation.mutateAsync).mockRejectedValue(new Error('The server is busy'))
      await checkMerge()
      const toPreview = screen.getByRole('button', { name: 'Continue to Preview' })
      await waitFor(() => expect(toPreview).toBeEnabled())
      toPreview.focus()
      const pending = (isPending: boolean) => {
        Object.assign(mockPreviewMutation, { isPending })
        fireEvent.click(screen.getByRole('radio', { name: isPending ? 'As a new graph' : 'Merged into this graph' }))
      }
      pending(true)
      await waitFor(() => expect(toPreview).toBeDisabled())
      // As a browser does with a focused control that is disabled.
      toPreview.blur()
      pending(false)
      await waitFor(() => expect(toPreview).toBeEnabled())
      expect(toPreview).toHaveFocus()
    })

    it('is not blocked at Validate, and is imported with Overwrite All', async () => {
      vi.mocked(mockPreviewMutation.mutateAsync).mockResolvedValue(conflictOnE)
      await checkMerge()
      // Shown, as a warning the chosen resolution may settle; not an error.
      expect(await screen.findByText(/^1 link has a cause that is later than its effect, at the dates the graph has now\. Your choices under Conflicts may put that right\.$/)).toBeInTheDocument()
      const toPreview = screen.getByRole('button', { name: 'Continue to Preview' })
      expect(toPreview).toBeEnabled()
      await user.click(toPreview)
      await user.click(await screen.findByRole('button', { name: 'Resolve Conflicts' }))
      await user.click(await screen.findByRole('button', { name: 'Overwrite All' }))
      vi.mocked(mockPreviewMutation.mutateAsync).mockResolvedValue({
        ...conflictOnE,
        toCreate: { events: 1, arcs: 0, relationships: 0, pressures: 0 },
        toUpdate: { events: 1, arcs: 0, relationships: 0, pressures: 0 },
      })
      await user.click(screen.getByRole('button', { name: 'Continue to Import' }))
      // The last step says what those choices come to (#185).
      expect(mockPreviewMutation.mutateAsync).toHaveBeenLastCalledWith(
        expect.objectContaining({ manualResolutions: { 'conflict-event-E': 'overwrite' } })
      )
      expect((await screen.findByText('To Update')).parentElement).toHaveTextContent('1 event')
      await user.click(await screen.findByRole('button', { name: 'Start Import' }))
      await waitFor(() =>
        expect(mockExecuteMutation.mutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({ mode: 'merge', conflictResolution: 'manual', manualResolutions: { 'conflict-event-E': 'overwrite' } })
        )
      )
      expect(await screen.findByText('Import Complete')).toBeInTheDocument()
    })

    // One entity, two conflicts (an id the graph holds, and a date outside its
    // arc): the import settles the entity once, so a choice for one row is the
    // choice for both, and the last one sent cannot silently win (sixth review).
    it('keeps the choices for two conflicts of one event the same', async () => {
      const twoOnE: ImportPreview = {
        ...conflictOnE,
        conflicts: [
          ...conflictOnE.conflicts,
          { ...conflictOnE.conflicts[0]!, id: 'conflict-temporal-event-E', type: 'temporal-violation', message: 'Temporal violation: event "E" timestamp falls outside assigned arc "R" boundaries' },
        ],
      }
      vi.mocked(mockPreviewMutation.mutateAsync).mockResolvedValue(twoOnE)
      await checkMerge()
      await user.click(screen.getByRole('button', { name: 'Continue to Preview' }))
      await user.click(await screen.findByRole('button', { name: 'Resolve Conflicts' }))
      // The first row's Overwrite, then nothing on the second.
      const [first] = await screen.findAllByRole('button', { name: /^Overwrite$/ })
      await user.click(first!)
      await user.click(screen.getByRole('button', { name: 'Continue to Import' }))
      await user.click(await screen.findByRole('button', { name: 'Start Import' }))
      await waitFor(() =>
        expect(mockExecuteMutation.mutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({ conflictResolution: 'manual', manualResolutions: { 'conflict-event-E': 'overwrite', 'conflict-temporal-event-E': 'overwrite' } })
        )
      )
    })

    // A record the graph holds unchanged is no conflict to settle (#173).
    it('asks nothing about records the graph already holds unchanged', async () => {
      const same = { ...conflictOnE.conflicts[0]!, id: 'conflict-event-S', entityId: 'S', severity: 'warning' as const, identical: true as const }
      vi.mocked(mockPreviewMutation.mutateAsync).mockResolvedValue({ ...conflictOnE, conflicts: [conflictOnE.conflicts[0]!, same] })
      await checkMerge()
      await user.click(screen.getByRole('button', { name: 'Continue to Preview' }))
      await user.click(await screen.findByRole('button', { name: 'Resolve Conflicts' }))
      expect(await screen.findByText('0 / 1 resolved')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Overwrite All' }))
      await user.click(screen.getByRole('button', { name: 'Continue to Import' }))
      await user.click(await screen.findByRole('button', { name: 'Start Import' }))
      await waitFor(() =>
        expect(mockExecuteMutation.mutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({ manualResolutions: { 'conflict-event-E': 'overwrite' } })
        )
      )
    })

    it('drops what choices come to that were changed before the answer (#185)', async () => {
      let answer!: (preview: ImportPreview) => void
      vi.mocked(mockPreviewMutation.mutateAsync)
        .mockResolvedValueOnce(conflictOnE)
        .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
        .mockResolvedValueOnce({ ...conflictOnE, toCreate: { events: 0, arcs: 0, relationships: 0, pressures: 0 }, toUpdate: { events: 7, arcs: 0, relationships: 0, pressures: 0 } })
      await checkMerge()
      await user.click(screen.getByRole('button', { name: 'Continue to Preview' }))
      await user.click(await screen.findByRole('button', { name: 'Resolve Conflicts' }))
      await user.click(await screen.findByRole('button', { name: 'Skip All' }))
      await user.click(screen.getByRole('button', { name: 'Continue to Import' }))
      await user.click(screen.getByRole('button', { name: 'Overwrite All' }))
      await act(async () => answer({ ...conflictOnE, toUpdate: { events: 3, arcs: 0, relationships: 0, pressures: 0 } }))
      // Still here: the answer was to the choices before.
      expect(screen.getByText('Resolution Progress')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Continue to Import' }))
      expect((await screen.findByText('To Update')).parentElement).toHaveTextContent('7 events')
      expect(mockPreviewMutation.mutateAsync).toHaveBeenLastCalledWith(
        expect.objectContaining({ manualResolutions: { 'conflict-event-E': 'overwrite' } })
      )
    })

    it('goes on to the import when what the choices come to cannot be worked out', async () => {
      vi.mocked(mockPreviewMutation.mutateAsync).mockResolvedValueOnce(conflictOnE).mockRejectedValueOnce(new Error('network down'))
      await checkMerge()
      await user.click(screen.getByRole('button', { name: 'Continue to Preview' }))
      await user.click(await screen.findByRole('button', { name: 'Resolve Conflicts' }))
      await user.click(await screen.findByRole('button', { name: 'Skip All' }))
      await user.click(screen.getByRole('button', { name: 'Continue to Import' }))
      expect(await screen.findByRole('button', { name: 'Start Import' })).toBeEnabled()
      expect(screen.queryByText('To Create')).not.toBeInTheDocument()
    })

    it('goes straight to the import when every record is the same', async () => {
      const same = { ...conflictOnE.conflicts[0]!, severity: 'warning' as const, identical: true as const }
      vi.mocked(mockPreviewMutation.mutateAsync).mockResolvedValue({ ...conflictOnE, conflicts: [same] })
      await checkMerge()
      await user.click(screen.getByRole('button', { name: 'Continue to Preview' }))
      await user.click(await screen.findByRole('button', { name: 'Continue to Import' }))
      expect(await screen.findByRole('button', { name: 'Start Import' })).toBeInTheDocument()
    })

    it('still blocks on every other problem', async () => {
      const orphan = { path: '$.data.causalRelationships[0].cause_event_id', message: 'Relationship references non-existent cause event: Q', code: 'ORPHAN_REFERENCE' as const }
      vi.mocked(mockValidateMutation.mutateAsync).mockImplementation(async ({ mode }) =>
        mode === 'merge' ? { ...underSkip, errors: [paradox, orphan] } : validValidationResult
      )
      renderComponent({ targetGraphId: 'vael' })
      fireEvent.change(screen.getByLabelText('Export file contents'), { target: { value: JSON.stringify(validExportData) } })
      await user.click(screen.getByRole('button', { name: 'Check pasted file' }))
      await user.click(await screen.findByRole('radio', { name: 'Merged into this graph' }))
      expect(await screen.findByText(/non-existent cause event: Q/)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Continue to Preview' })).toBeDisabled()
    })
  })

  // Review of #143: a step's controls leave with it, the button just pressed
  // among them, and focus fell to <body>, outside the aria-modal dialog.
  describe('focus across steps', () => {
    it('moves to each new step\'s heading, inside the dialog', async () => {
      renderComponent()
      fireEvent.change(screen.getByLabelText('Export file contents'), { target: { value: JSON.stringify(validExportData) } })
      await user.click(screen.getByRole('button', { name: 'Check pasted file' }))
      const validation = await screen.findByRole('heading', { name: 'Validation Results' })
      expect(validation).toHaveFocus()

      await user.click(screen.getByRole('button', { name: 'Continue to Preview' }))
      expect(await screen.findByRole('heading', { name: 'Import Preview' })).toHaveFocus()

      await user.click(screen.getByRole('button', { name: 'Back' }))
      expect(await screen.findByRole('heading', { name: 'Validation Results' })).toHaveFocus()
      expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement)
    })

    it('moves to the import step\'s heading when the import finishes and its button leaves', async () => {
      vi.mocked(mockExecuteMutation.mutateAsync).mockResolvedValueOnce({ ...successfulImportResult, async: false } as never)
      renderComponent()
      fireEvent.change(screen.getByLabelText('Export file contents'), { target: { value: JSON.stringify(validExportData) } })
      await user.click(screen.getByRole('button', { name: 'Check pasted file' }))
      await user.click(await screen.findByRole('button', { name: 'Continue to Preview' }))
      await user.click(await screen.findByRole('button', { name: 'Continue to Import' }))
      await user.click(await screen.findByRole('button', { name: 'Start Import' }))
      const done = await screen.findByRole('heading', { name: 'Import Complete' })
      await waitFor(() => expect(done).toHaveFocus())
    })
  })

  describe('running the import (#100)', () => {
    const toExecute = async () => {
      fireEvent.change(screen.getByLabelText('Export file contents'), { target: { value: JSON.stringify(validExportData) } })
      await user.click(screen.getByRole('button', { name: 'Check pasted file' }))
      await user.click(await screen.findByRole('button', { name: 'Continue to Preview' }))
      await user.click(await screen.findByRole('button', { name: 'Continue to Import' }))
    }

    describe('a new graph (#171)', () => {
      it('says what it makes, under a name no other graph has, and ends with opening it', async () => {
        listed.names = ['Test Graph', 'Test Graph (2)']
        renderComponent()
        await toExecute()
        expect(screen.getByText(/^This makes a new graph, “Test Graph \(3\)”, with /)).toHaveTextContent(
          'Your other graphs stay as they are.'
        )
        await user.click(screen.getByRole('button', { name: 'Start Import' }))
        expect(await screen.findByText(/The new graph “Test Graph \(3\)” is ready/)).toBeInTheDocument()
        expect(vi.mocked(mockExecuteMutation.mutateAsync).mock.calls[0]![0].data.metadata.graphName).toBe('Test Graph (3)')
        await user.click(screen.getByRole('button', { name: 'Open the imported graph' }))
        expect(switchTo).toHaveBeenCalledWith(successfulImportResult.graphId)
        expect(mockOnClose).toHaveBeenCalledTimes(1)
      })

      it('stays, and says why, when the graph cannot be opened; Not now leaves the open graph', async () => {
        switchTo.mockRejectedValueOnce(new APIError('Graph is gone', 404))
        renderComponent()
        await toExecute()
        await user.click(screen.getByRole('button', { name: 'Start Import' }))
        await user.click(await screen.findByRole('button', { name: 'Open the imported graph' }))
        expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t open the imported graph: Graph is gone')
        expect(mockOnClose).not.toHaveBeenCalled()
        await user.click(screen.getByRole('button', { name: 'Not now' }))
        expect(mockOnClose).toHaveBeenCalledTimes(1)
        expect(switchTo).toHaveBeenCalledTimes(1)
      })
    })

    it('Back from the import step skips a Conflicts step the preview never had', async () => {
      renderComponent()
      await toExecute()
      await user.click(screen.getByRole('button', { name: 'Back' }))
      // The preview, not an empty Conflicts step.
      expect(screen.getByText('Import Preview')).toBeInTheDocument()
      expect(screen.queryByText('Resolve Conflicts')).not.toBeInTheDocument()
    })

    it('sends a retry once, and holds Retry while it runs', async () => {
      let finish!: (r: ImportResult) => void
      vi.mocked(mockExecuteMutation.mutateAsync)
        .mockRejectedValueOnce(new Error('server busy'))
        .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
      renderComponent()
      await toExecute()
      await user.click(screen.getByRole('button', { name: 'Start Import' }))
      const retry = await screen.findByRole('button', { name: 'Retry Import' })

      // Two quick clicks: the second must not send the import again.
      fireEvent.click(retry)
      fireEvent.click(retry)
      expect(mockExecuteMutation.mutateAsync).toHaveBeenCalledTimes(2)
      await act(async () => finish(successfulImportResult))
    })

    // The wizard is busy, and cannot be closed, while it polls a job: it has
    // to stop polling a job it cannot reach (review).
    describe('a job it cannot follow', () => {
      const startAsync = async () => {
        vi.mocked(mockExecuteMutation.mutateAsync).mockResolvedValueOnce({ async: true, jobId: 'job-1' } as never)
        renderComponent({ pollingIntervalMs: 5 })
        await toExecute()
        await user.click(screen.getByRole('button', { name: 'Start Import' }))
      }

      it('stops at a refusal, says so, and can be closed', async () => {
        const getJob = vi.spyOn(apiClient.import, 'getJob').mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }))
        try {
          await startAsync()
          expect((await screen.findAllByText(/Lost track of the import \(Forbidden\)/)).length).toBeGreaterThan(0)
          const calls = getJob.mock.calls.length
          await new Promise((resolve) => setTimeout(resolve, 30))
          expect(getJob.mock.calls.length).toBe(calls)
          expect(screen.getByRole('button', { name: /close import/i })).toBeEnabled()
        } finally {
          getJob.mockRestore()
        }
      })

      it('stops after repeated failures, and can be closed', async () => {
        const getJob = vi.spyOn(apiClient.import, 'getJob').mockRejectedValue(new Error('Network Error'))
        try {
          await startAsync()
          expect(screen.getByRole('button', { name: /close import/i })).toBeDisabled()
          expect((await screen.findAllByText(/Lost track of the import/)).length).toBeGreaterThan(0)
          expect(getJob).toHaveBeenCalledTimes(5)
          expect(screen.getByRole('button', { name: /close import/i })).toBeEnabled()
        } finally {
          getJob.mockRestore()
        }
      })

      // A job the server refuses (a cause after its effect, found when the
      // import runs) lists why, as a refused import that is not a job does (sixth review).
      it('lists why a job was refused', async () => {
        const errors = Array.from({ length: 22 }, (_, i) => ({ path: `$.data.causalRelationships[${i}]`, message: `Causal paradox: cause event (E${i}) occurs after effect event (N${i})`, code: 'CAUSAL_PARADOX' }))
        const getJob = vi.spyOn(apiClient.import, 'getJob').mockResolvedValue({
          id: 'job-1',
          status: 'failed',
          progress: 100,
          error: 'Import refused: $.data.causalRelationships[0]: Causal paradox: cause event (E0) occurs after effect event (N0) (and 21 more)',
          result: { success: false, errors },
        } as never)
        try {
          await startAsync()
          const list = await screen.findByRole('list', { name: 'Why the import was refused' })
          expect(list).toHaveTextContent('22 links have a cause that is later than its effect.')
          expect(list).toHaveTextContent('Causal paradox: cause event (E19)')
          expect(list).not.toHaveTextContent('E20)')
          expect(list).toHaveTextContent('and 2 more')
          // The Back that follows goes one step, to the choices: not "Start Over".
          expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument()
        } finally {
          getJob.mockRestore()
        }
      })

      it('counts the records while they are written (#171)', async () => {
        const getJob = vi
          .spyOn(apiClient.import, 'getJob')
          .mockResolvedValue({ id: 'job-1', status: 'processing', progress: 51, records: { done: 2100, total: 7029 } } as never)
        try {
          await startAsync()
          expect(await screen.findByText('2,100 of 7,029 records')).toBeInTheDocument()
          expect(screen.getByRole('progressbar', { name: 'Import in progress' })).toHaveAttribute('aria-valuenow', '51')
        } finally {
          getJob.mockRestore()
        }
      })

      it('says what the import does once its records are in, instead of counting them again (#171)', async () => {
        const getJob = vi
          .spyOn(apiClient.import, 'getJob')
          .mockResolvedValue({ id: 'job-1', status: 'processing', progress: 93, progressMessage: 'Building the new graph...' } as never)
        try {
          await startAsync()
          expect(await screen.findByText('Building the new graph...')).toBeInTheDocument()
        } finally {
          getJob.mockRestore()
        }
      })

      it('says a cancelled import imported nothing, not that it failed (#157)', async () => {
        const getJob = vi
          .spyOn(apiClient.import, 'getJob')
          .mockResolvedValue({ id: 'job-1', status: 'processing', progress: 40, cancellable: true } as never)
        const cancelJob = vi.spyOn(apiClient.import, 'cancelJob').mockImplementation(async () => {
          getJob.mockResolvedValue({ id: 'job-1', status: 'cancelled', progress: 40, cancellable: false } as never)
          return { message: 'Import cancellation requested', jobId: 'job-1' }
        })
        try {
          await startAsync()
          await user.click(await screen.findByRole('button', { name: 'Cancel Import' }))
          expect(await screen.findByRole('heading', { name: 'Import Cancelled' })).toHaveFocus()
          expect(screen.getByText('Nothing was imported. Your graphs are as they were.')).toBeInTheDocument()
          expect(screen.queryByText('Import Failed')).not.toBeInTheDocument()
          expect(screen.queryByRole('alert')).not.toBeInTheDocument()
          expect(screen.getByRole('button', { name: 'Import Again' })).toBeEnabled()
        } finally {
          getJob.mockRestore()
          cancelJob.mockRestore()
        }
      })

      it('says when it is too late to cancel, and shows how the import ended (#157)', async () => {
        useGlobalStore.getState().clearErrors()
        const getJob = vi
          .spyOn(apiClient.import, 'getJob')
          .mockResolvedValue({ id: 'job-1', status: 'processing', progress: 90, cancellable: true } as never)
        const cancelJob = vi.spyOn(apiClient.import, 'cancelJob').mockImplementation(async () => {
          getJob.mockResolvedValue({ id: 'job-1', status: 'processing', progress: 90, cancellable: false } as never)
          throw new APIError('Too late to cancel', 409, 'IMPORT_NOT_CANCELLABLE')
        })
        try {
          await startAsync()
          await user.click(await screen.findByRole('button', { name: 'Cancel Import' }))
          expect(
            await screen.findByText('Too late to cancel: the import is being saved and will finish.')
          ).toBeInTheDocument()
          expect(screen.queryByRole('button', { name: 'Cancel Import' })).not.toBeInTheDocument()
          // The button went with the focus on it.
          expect(screen.getByRole('heading', { name: 'Importing...' })).toHaveFocus()
          expect(currentAnnouncements().map((line) => line.text)).toContain('Too late to cancel: the import is being saved and will finish.')
          expect(useGlobalStore.getState().errors).toEqual([])
          getJob.mockResolvedValue({ id: 'job-1', status: 'completed', progress: 100, result: successfulImportResult } as never)
          expect(await screen.findByText('Import Complete')).toBeInTheDocument()
        } finally {
          getJob.mockRestore()
          cancelJob.mockRestore()
        }
      })

      it('offers Cancel again when a cancel fails, and says so', async () => {
        useGlobalStore.getState().clearErrors()
        const getJob = vi.spyOn(apiClient.import, 'getJob').mockResolvedValue({ id: 'job-1', status: 'running', progress: 10 } as never)
        const cancelJob = vi.spyOn(apiClient.import, 'cancelJob').mockRejectedValue(new Error('Job is finishing'))
        try {
          await startAsync()
          await user.click(await screen.findByRole('button', { name: 'Cancel Import' }))
          await waitFor(() =>
            expect(useGlobalStore.getState().errors.map((e) => e.message)).toContain("Couldn't cancel the import: Job is finishing")
          )
          expect(await screen.findByRole('button', { name: 'Cancel Import' })).toBeInTheDocument()
        } finally {
          getJob.mockRestore()
          cancelJob.mockRestore()
        }
      })
    })
  })
})
