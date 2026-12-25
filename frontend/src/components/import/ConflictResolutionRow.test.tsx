import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ConflictResolutionRow } from './ConflictResolutionRow'
import { ImportConflict } from '@/types'

const errorConflict: ImportConflict = {
  id: 'conflict-1',
  type: 'duplicate-id',
  entityType: 'event',
  entityId: 'event-1',
  severity: 'error',
  message: 'Event with this ID already exists',
  existingEntity: { id: 'event-1', description: 'Existing event' },
  incomingEntity: { id: 'event-1', description: 'New event' },
  suggestedResolution: 'skip',
}

const warningConflict: ImportConflict = {
  id: 'conflict-2',
  type: 'temporal-violation',
  entityType: 'arc',
  entityId: 'arc-1',
  severity: 'warning',
  message: 'Arc dates may overlap',
  incomingEntity: { id: 'arc-1', name: 'Test Arc' },
  suggestedResolution: 'overwrite',
}

describe('ConflictResolutionRow', () => {
  const user = userEvent.setup()
  const mockOnResolve = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('Rendering', () => {
    it('names the record and says what differs, without ids, codes or JSON (#185)', () => {
      render(
        <ConflictResolutionRow
          conflict={{
            ...errorConflict,
            existingEntity: { id: 'event-1', description: 'New event', actor: 'Ada', timestamp: '1843-01-01T00:00:00.000Z', created_at: 'x' },
            incomingEntity: { id: 'event-1', description: 'New event', actor: 'Babbage', timestamp: '1843-01-01T00:00:00Z' },
          }}
          resolution={undefined}
          onResolve={mockOnResolve}
        />
      )
      const row = screen.getByRole('group', { name: 'New event' })
      expect(row).toHaveTextContent('The graph has this event already, and it differs from the file’s.')
      expect(row).toHaveTextContent('Actor: “Ada” in the graph, “Babbage” in the file')
      expect(row).not.toHaveTextContent(/event-1|duplicate-id|error|Date:|[{}]/)
    })

    it('names the arc an event would fall outside of, and does not compare the event with it (#185)', () => {
      render(
        <ConflictResolutionRow
          conflict={{
            ...errorConflict,
            type: 'temporal-violation',
            existingEntity: { id: 'arc-1', name: 'The Engine Age', description: 'An age' },
            message: 'Temporal violation: event "event-1" timestamp falls outside assigned arc "arc-1" boundaries',
          }}
          resolution={undefined}
          onResolve={mockOnResolve}
        />
      )
      const row = screen.getByRole('group', { name: 'New event' })
      expect(row).toHaveTextContent('It is dated outside the arc it is in, “The Engine Age”.')
      expect(row).not.toHaveTextContent(/in the graph|arc-1/)
    })

    it('should not show entity comparison when existingEntity is absent', () => {
      render(
        <ConflictResolutionRow
          conflict={warningConflict}
          resolution={undefined}
          onResolve={mockOnResolve}
        />
      )

      expect(screen.getByRole('group', { name: 'Test Arc' })).toHaveTextContent('Arc dates may overlap')
      expect(screen.queryByText(/in the graph/)).not.toBeInTheDocument()
    })

    it('should show suggested resolution', () => {
      render(
        <ConflictResolutionRow
          conflict={errorConflict}
          resolution={undefined}
          onResolve={mockOnResolve}
        />
      )

      expect(screen.getByText('(suggested: skip)')).toBeInTheDocument()
    })
  })

  describe('Resolution Buttons', () => {
    it('should render all resolution buttons', () => {
      render(
        <ConflictResolutionRow
          conflict={errorConflict}
          resolution={undefined}
          onResolve={mockOnResolve}
        />
      )

      expect(screen.getByRole('button', { name: 'Skip' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Overwrite' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Rename' })).toBeInTheDocument()
    })

    it('should call onResolve with skip when Skip clicked', async () => {
      render(
        <ConflictResolutionRow
          conflict={errorConflict}
          resolution={undefined}
          onResolve={mockOnResolve}
        />
      )

      await user.click(screen.getByRole('button', { name: 'Skip' }))
      expect(mockOnResolve).toHaveBeenCalledWith('skip')
    })

    it('should call onResolve with overwrite when Overwrite clicked', async () => {
      render(
        <ConflictResolutionRow
          conflict={errorConflict}
          resolution={undefined}
          onResolve={mockOnResolve}
        />
      )

      await user.click(screen.getByRole('button', { name: 'Overwrite' }))
      expect(mockOnResolve).toHaveBeenCalledWith('overwrite')
    })

    it('should call onResolve with rename when Rename clicked', async () => {
      render(
        <ConflictResolutionRow
          conflict={errorConflict}
          resolution={undefined}
          onResolve={mockOnResolve}
        />
      )

      await user.click(screen.getByRole('button', { name: 'Rename' }))
      expect(mockOnResolve).toHaveBeenCalledWith('rename')
    })

    it('should highlight selected resolution button', () => {
      render(
        <ConflictResolutionRow
          conflict={errorConflict}
          resolution="skip"
          onResolve={mockOnResolve}
        />
      )

      const skipButton = screen.getByRole('button', { name: 'Skip' })
      expect(skipButton).toHaveClass('bg-baseline')
      expect(skipButton).toHaveClass('text-on-accent')
    })

    it('should not highlight unselected resolution buttons', () => {
      render(
        <ConflictResolutionRow
          conflict={errorConflict}
          resolution="skip"
          onResolve={mockOnResolve}
        />
      )

      const overwriteButton = screen.getByRole('button', { name: 'Overwrite' })
      expect(overwriteButton).toHaveClass('bg-subtle')
    })
  })
})
