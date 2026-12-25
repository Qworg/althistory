import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ImportConflictStep } from './ImportConflictStep'
import { ImportConflict, ConflictResolution } from '@/types'

// Mock conflict data
const errorConflict: ImportConflict = {
  id: 'conflict-1',
  type: 'duplicate-id',
  entityType: 'event',
  entityId: 'event-1',
  severity: 'error',
  message: 'Event with this ID already exists in the graph',
  existingEntity: { id: 'event-1', description: 'Existing event' },
  incomingEntity: { id: 'event-1', description: 'New imported event' },
  suggestedResolution: 'skip',
}

const warningConflict: ImportConflict = {
  id: 'conflict-2',
  type: 'temporal-violation',
  entityType: 'arc',
  entityId: 'arc-1',
  severity: 'warning',
  message: 'Arc dates may overlap with existing arcs',
  incomingEntity: {
    id: 'arc-1',
    name: 'Imported arc',
    start_time: '1900-01-01T00:00:00Z',
    end_time: '1950-01-01T00:00:00Z',
  },
  suggestedResolution: 'overwrite',
}

const anotherErrorConflict: ImportConflict = {
  id: 'conflict-3',
  type: 'duplicate-id',
  entityType: 'relationship',
  entityId: 'rel-1',
  severity: 'error',
  message: 'Relationship with ID "rel-1" already exists',
  incomingEntity: {
    id: 'rel-1',
    cause_event_id: 'event-1',
    effect_event_id: 'event-2',
  },
  suggestedResolution: 'rename',
}

describe('ImportConflictStep', () => {
  const user = userEvent.setup()
  const mockOnResolve = vi.fn()
  const mockOnResolveAll = vi.fn()
  const mockOnContinue = vi.fn()
  const mockOnBack = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  const renderComponent = (
    conflicts: ImportConflict[],
    resolutions: Record<string, ConflictResolution> = {},
    props = {}
  ) => {
    return render(
      <ImportConflictStep
        conflicts={conflicts}
        resolutions={resolutions}
        onResolve={mockOnResolve}
        onResolveAll={mockOnResolveAll}
        onContinue={mockOnContinue}
        onBack={mockOnBack}
        {...props}
      />
    )
  }

  describe('Initial Render', () => {
    it('should display conflict resolution header', () => {
      renderComponent([errorConflict])
      
      expect(screen.getByText('Resolve Conflicts')).toBeInTheDocument()
      expect(screen.getByText(/^1 record in the file clashes with the graph\. Skip/)).toBeInTheDocument()
    })

    it('should show resolution progress', () => {
      renderComponent([errorConflict, warningConflict])
      
      expect(screen.getByText('Resolution Progress')).toBeInTheDocument()
      expect(screen.getByText('0 / 2 resolved')).toBeInTheDocument()
    })

    it('should show bulk action buttons', () => {
      renderComponent([errorConflict])
      
      expect(screen.getByText('Apply to all conflicts:')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Skip All' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Overwrite All' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Rename All' })).toBeInTheDocument()
    })
  })

  it('takes no other choice while what the last ones come to is worked out (#185)', () => {
    render(
      <ImportConflictStep
        conflicts={[errorConflict, warningConflict]}
        resolutions={{ 'conflict-1': 'skip' }}
        onResolve={mockOnResolve}
        onResolveAll={mockOnResolveAll}
        onContinue={mockOnContinue}
        onBack={mockOnBack}
        isLoading
      />
    )
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled()
  })

  describe('Conflict Display', () => {
    it('should group errors separately from warnings', () => {
      renderComponent([errorConflict, warningConflict, anotherErrorConflict])
      
      expect(screen.getByText('Needs a choice (2)')).toBeInTheDocument()
      expect(screen.getByText('Optional (1)')).toBeInTheDocument()
    })

    it('should display conflict details', () => {
      renderComponent([errorConflict])
      
      expect(screen.getByRole('group', { name: 'New imported event' })).toBeInTheDocument()
      expect(screen.getByText('The graph has this event already, and it differs from the file’s.')).toBeInTheDocument()
    })

    it('should show entity comparison for duplicate-id conflicts', () => {
      renderComponent([errorConflict])
      
      expect(screen.getByRole('group')).toHaveTextContent(
        'Description: “Existing event” in the graph, “New imported event” in the file'
      )
    })

    it('should show suggested resolution hint', () => {
      renderComponent([errorConflict])
      
      expect(screen.getByText('(suggested: skip)')).toBeInTheDocument()
    })
  })

  describe('Resolution Selection', () => {
    it('should show resolution buttons for each conflict', () => {
      renderComponent([errorConflict])
      
      // Each conflict row has Skip, Overwrite, Rename buttons
      const skipButtons = screen.getAllByRole('button', { name: 'Skip' })
      const overwriteButtons = screen.getAllByRole('button', { name: 'Overwrite' })
      const renameButtons = screen.getAllByRole('button', { name: 'Rename' })
      
      expect(skipButtons.length).toBeGreaterThanOrEqual(1)
      expect(overwriteButtons.length).toBeGreaterThanOrEqual(1)
      expect(renameButtons.length).toBeGreaterThanOrEqual(1)
    })

    it('should call onResolve when resolution button clicked', async () => {
      renderComponent([errorConflict])
      
      // Get the Skip button from the conflict row (not bulk action)
      const conflictSection = screen.getByText('Resolution:').closest('div')
      const skipButton = conflictSection?.querySelector('button')
      
      if (skipButton) {
        await user.click(skipButton)
        expect(mockOnResolve).toHaveBeenCalledWith('conflict-1', 'skip')
      }
    })

    it('should highlight selected resolution', () => {
      renderComponent([errorConflict], { 'conflict-1': 'skip' })
      
      // The skip button should have the selected style (bg-blue-600)
      const skipButtons = screen.getAllByRole('button', { name: 'Skip' })
      const selectedButton = skipButtons.find(btn => btn.className.includes('bg-baseline'))
      expect(selectedButton).toBeTruthy()
    })
  })

  describe('Bulk Actions', () => {
    it('should call onResolveAll with skip when Skip All clicked', async () => {
      renderComponent([errorConflict, warningConflict])
      
      const skipAllButton = screen.getByRole('button', { name: 'Skip All' })
      await user.click(skipAllButton)
      
      expect(mockOnResolveAll).toHaveBeenCalledWith('skip')
    })

    it('should call onResolveAll with overwrite when Overwrite All clicked', async () => {
      renderComponent([errorConflict, warningConflict])
      
      const overwriteAllButton = screen.getByRole('button', { name: 'Overwrite All' })
      await user.click(overwriteAllButton)
      
      expect(mockOnResolveAll).toHaveBeenCalledWith('overwrite')
    })

    it('should call onResolveAll with rename when Rename All clicked', async () => {
      renderComponent([errorConflict, warningConflict])
      
      const renameAllButton = screen.getByRole('button', { name: 'Rename All' })
      await user.click(renameAllButton)
      
      expect(mockOnResolveAll).toHaveBeenCalledWith('rename')
    })
  })

  describe('Progress Tracking', () => {
    it('should update progress as resolutions are added', () => {
      renderComponent([errorConflict, warningConflict], { 'conflict-1': 'skip' })
      
      expect(screen.getByText('1 / 2 resolved')).toBeInTheDocument()
    })

    it('should show all resolved when complete', () => {
      renderComponent(
        [errorConflict, warningConflict],
        { 'conflict-1': 'skip', 'conflict-2': 'overwrite' }
      )
      
      expect(screen.getByText('2 / 2 resolved')).toBeInTheDocument()
    })

    it('should show error count when errors not resolved', () => {
      renderComponent([errorConflict, anotherErrorConflict])
      
      expect(screen.getByText('2 still to choose')).toBeInTheDocument()
    })

    it('should not show error count when all errors resolved', () => {
      renderComponent(
        [errorConflict, warningConflict],
        { 'conflict-1': 'skip' } // error resolved, warning not
      )
      
      expect(screen.queryByText(/still to choose/)).not.toBeInTheDocument()
    })
  })

  describe('Continue Button', () => {
    it('should disable continue button when errors not resolved', () => {
      renderComponent([errorConflict])
      
      const continueButton = screen.getByRole('button', { name: 'Continue to Import' })
      expect(continueButton).toBeDisabled()
    })

    it('should enable continue button when all errors resolved', () => {
      renderComponent([errorConflict], { 'conflict-1': 'skip' })
      
      const continueButton = screen.getByRole('button', { name: 'Continue to Import' })
      expect(continueButton).not.toBeDisabled()
    })

    it('should enable continue button with unresolved warnings if errors are resolved', () => {
      renderComponent(
        [errorConflict, warningConflict],
        { 'conflict-1': 'skip' } // only error resolved
      )
      
      const continueButton = screen.getByRole('button', { name: 'Continue to Import' })
      expect(continueButton).not.toBeDisabled()
    })

    it('should call onContinue when clicked', async () => {
      renderComponent([errorConflict], { 'conflict-1': 'skip' })
      
      const continueButton = screen.getByRole('button', { name: 'Continue to Import' })
      await user.click(continueButton)
      
      expect(mockOnContinue).toHaveBeenCalled()
    })
  })

  describe('Navigation', () => {
    it('should call onBack when back button clicked', async () => {
      renderComponent([errorConflict])
      
      const backButton = screen.getByRole('button', { name: 'Back' })
      await user.click(backButton)
      
      expect(mockOnBack).toHaveBeenCalled()
    })

    it('should disable back button when loading', () => {
      renderComponent([errorConflict], {}, { isLoading: true })
      
      const backButton = screen.getByRole('button', { name: 'Back' })
      expect(backButton).toBeDisabled()
    })

    it('should show loading text on continue button', () => {
      renderComponent([errorConflict], { 'conflict-1': 'skip' }, { isLoading: true })
      
      expect(screen.getByRole('button', { name: 'Loading...' })).toBeInTheDocument()
    })
  })

  describe('Edge Cases', () => {
    it('should handle empty conflicts array', () => {
      renderComponent([])
      
      expect(screen.getByText(/^0 records in the file/)).toBeInTheDocument()
      // Continue should be enabled when no conflicts
      const continueButton = screen.getByRole('button', { name: 'Continue to Import' })
      expect(continueButton).not.toBeDisabled()
    })

    it('should handle warnings only (no errors)', () => {
      renderComponent([warningConflict])
      
      expect(screen.queryByText(/Needs a choice/)).not.toBeInTheDocument()
      expect(screen.getByText('Optional (1)')).toBeInTheDocument()
      
      // Continue should be enabled since no errors
      const continueButton = screen.getByRole('button', { name: 'Continue to Import' })
      expect(continueButton).not.toBeDisabled()
    })
  })
})
