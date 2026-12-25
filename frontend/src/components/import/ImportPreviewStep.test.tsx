import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ImportPreviewStep } from './ImportPreviewStep'
import { ImportPreview, ImportMode } from '@/types'

// Mock preview data
const emptyCountsMock = {
  events: 0,
  arcs: 0,
  relationships: 0,
  pressures: 0,
}

const createPreviewMock = (overrides = {}): ImportPreview => ({
  toCreate: { events: 10, arcs: 3, relationships: 5, pressures: 2 },
  toUpdate: { events: 2, arcs: 1, relationships: 0, pressures: 0 },
  toDelete: emptyCountsMock,
  conflicts: [],
  warnings: [],
  ...overrides,
})

const previewWithConflicts: ImportPreview = createPreviewMock({
  conflicts: [
    {
      id: 'conflict-1',
      type: 'duplicate-id',
      entityType: 'event',
      entityId: 'event-1',
      severity: 'error',
      message: 'Event ID already exists',
      existingEntity: { id: 'event-1', description: 'Old event' },
      incomingEntity: { id: 'event-1', description: 'New event' },
      suggestedResolution: 'skip',
    },
  ],
})

const previewWithWarnings: ImportPreview = createPreviewMock({
  warnings: [
    { code: 'ORPHAN_REF', message: 'Orphan reference detected', path: 'arcs[0]' },
    { code: 'DEPRECATED', message: 'Deprecated field found', path: 'events[1]' },
  ],
})

const previewNoChanges: ImportPreview = createPreviewMock({
  toCreate: emptyCountsMock,
  toUpdate: emptyCountsMock,
  toDelete: emptyCountsMock,
})

describe('ImportPreviewStep', () => {
  const user = userEvent.setup()
  const mockOnContinue = vi.fn()
  const mockOnBack = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  const renderComponent = (preview: ImportPreview, mode: ImportMode = 'create-new', props = {}) => {
    return render(
      <ImportPreviewStep
        preview={preview}
        mode={mode}
        onContinue={mockOnContinue}
        onBack={mockOnBack}
        hasConflicts={preview.conflicts.length > 0}
        {...props}
      />
    )
  }

  describe('Initial Render', () => {
    it('should display preview header', () => {
      renderComponent(createPreviewMock())
      
      expect(screen.getByText('Import Preview')).toBeInTheDocument()
      expect(screen.getByText('What the new graph will have. Your other graphs stay as they are.')).toBeInTheDocument()
    })

    it.each(['merge', 'replace'] as const)('speaks of changes to your graph only when there are some (%s)', (mode) => {
      renderComponent(createPreviewMock(), mode)
      expect(screen.getByText('Review what changes will be made to your graph')).toBeInTheDocument()
    })

    it('leaves the mode to the step before: it is chosen once (#185)', () => {
      renderComponent(createPreviewMock())
      expect(screen.queryByRole('radio')).not.toBeInTheDocument()
    })
  })

  describe('Change Summary Cards', () => {
    it('should display counts for entities to create', () => {
      renderComponent(createPreviewMock())
      
      expect(screen.getByText('To Create')).toBeInTheDocument()
      expect(screen.getByText('10 events, 3 arcs, 5 links and 2 pressures')).toBeInTheDocument()
      // One is one, not "1 arcs".
      expect(screen.getByText('2 events and 1 arc')).toBeInTheDocument()
    })

    it('should display counts for entities to update', () => {
      renderComponent(createPreviewMock())
      
      expect(screen.getByText('To Update')).toBeInTheDocument()
    })

    it('should not display card when all counts are zero', () => {
      renderComponent(previewNoChanges)
      
      expect(screen.queryByText('To Create')).not.toBeInTheDocument()
      expect(screen.queryByText('To Update')).not.toBeInTheDocument()
      expect(screen.queryByText('To Delete')).not.toBeInTheDocument()
    })

    it('should show no changes message when nothing will change', () => {
      renderComponent(previewNoChanges)
      
      expect(screen.getByText('No changes will be made with current settings')).toBeInTheDocument()
    })
  })

  describe('Conflicts Warning', () => {
    it('should show conflicts warning when hasConflicts is true', () => {
      renderComponent(previewWithConflicts)
      
      expect(screen.getByText('Conflicts Detected')).toBeInTheDocument()
      expect(screen.getByText(/^1 record in the file differs from the graph’s and needs your choice/)).toBeInTheDocument()
    })

    it('should not show conflicts warning when no conflicts', () => {
      renderComponent(createPreviewMock())
      
      expect(screen.queryByText('Conflicts Detected')).not.toBeInTheDocument()
    })

    it('should change continue button text when has conflicts', () => {
      renderComponent(previewWithConflicts)
      
      expect(screen.getByRole('button', { name: 'Resolve Conflicts' })).toBeInTheDocument()
    })
  })

  describe('Warnings Display', () => {
    it('should display warnings when present', () => {
      renderComponent(previewWithWarnings)
      
      expect(screen.getByText('Warnings (2)')).toBeInTheDocument()
      expect(screen.getByText('Orphan reference detected')).toBeInTheDocument()
      expect(screen.queryByText(/ORPHAN_REF|DEPRECATED/)).not.toBeInTheDocument()
    })

    it('should not display warnings section when no warnings', () => {
      renderComponent(createPreviewMock())
      
      expect(screen.queryByText(/Warnings \(/)).not.toBeInTheDocument()
    })

    it('should count the warnings of one kind, not list each as one', () => {
      const manyWarnings: ImportPreview = createPreviewMock({
        warnings: Array.from({ length: 8 }, (_, i) => ({
          code: 'RENAMED_ID',
          message: `Warning ${i}`,
          path: `$.data.causalRelationships[${i}].id`,
        })),
      })
      renderComponent(manyWarnings)
      
      expect(screen.getByText('Warnings (1)')).toBeInTheDocument()
      expect(screen.getByText('8 links are given a new id, because another has the same one.')).toBeInTheDocument()
    })
  })

  describe('Navigation', () => {
    it('should call onContinue when continue button clicked', async () => {
      renderComponent(createPreviewMock())
      
      const continueButton = screen.getByRole('button', { name: 'Continue to Import' })
      await user.click(continueButton)
      
      expect(mockOnContinue).toHaveBeenCalled()
    })

    it('should call onBack when back button clicked', async () => {
      renderComponent(createPreviewMock())
      
      const backButton = screen.getByRole('button', { name: 'Back' })
      await user.click(backButton)
      
      expect(mockOnBack).toHaveBeenCalled()
    })
  })

  describe('Loading State', () => {
    it('should disable back button when loading', () => {
      renderComponent(createPreviewMock(), 'create-new', { isLoading: true })
      
      const backButton = screen.getByRole('button', { name: 'Back' })
      expect(backButton).toBeDisabled()
    })

    it('should show loading text on continue button', () => {
      renderComponent(createPreviewMock(), 'create-new', { isLoading: true })
      
      expect(screen.getByRole('button', { name: 'Loading...' })).toBeInTheDocument()
    })
  })

  describe('what is kept, and what would be refused (#173)', () => {
    const renderStep = (preview: ImportPreview, hasConflicts = false) =>
      render(
        <ImportPreviewStep
          preview={preview}
          mode="merge"
          onContinue={mockOnContinue}
          onBack={mockOnBack}
          hasConflicts={hasConflicts}
        />
      )

    it('counts what the graph keeps', () => {
      renderStep(createPreviewMock({ toSkip: { events: 47, arcs: 0, relationships: 0, pressures: 0 } }))
      expect(screen.getByText('Already in the Graph, Kept')).toBeInTheDocument()
      expect(screen.getByText('47 events')).toBeInTheDocument()
    })

    it('counts only the conflicts there is something to choose about', () => {
      const [conflict] = previewWithConflicts.conflicts
      renderStep(
        createPreviewMock({
          conflicts: [conflict!, { ...conflict!, id: 'conflict-2', entityId: 'event-2', severity: 'warning', identical: true }],
        }),
        true
      )
      expect(screen.getByText(/^1 record in the file/)).toBeInTheDocument()
    })

    it('says why the import would be refused', () => {
      renderStep(createPreviewMock({ errors: [{ path: '$.metadata.checksum', message: 'The file was changed', code: 'CHECKSUM_MISMATCH' }] }))
      expect(screen.getByText('This import would be refused')).toBeInTheDocument()
      expect(screen.getByText('The file was changed after it was exported, or it is damaged. Export the graph again.')).toBeInTheDocument()
    })
  })
})
