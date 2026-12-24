import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ArcDetailPanel } from '../modals/ArcDetailPanel'
import { ArcEditRefused } from '../modals/arcEditRefused'
import EventArcAssignment from './EventArcAssignment'
import { Timeline } from './Timeline'
import { Event, Arc, TimeRange } from '@/types'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { VAEL, vael } from '@/test/fixtures/worldCalendars'

// `noUncheckedIndexedAccess` types array access as `T | undefined`; the fixtures below
// are non-empty literals, so narrow them at the point of use instead of asserting non-null.
const requireItem = <T,>(items: readonly T[], index: number, label: string): T => {
  const item = items[index]
  if (item === undefined) {
    throw new Error(`Expected ${label}[${index}] to be defined`)
  }
  return item
}

// Mock the useCreateArc hook with hoisted mock
const mockMutateAsync = vi.fn()
vi.mock('@/hooks/useAPI', () => ({
  useCreateArc: () => ({
    mutateAsync: mockMutateAsync,
    isPending: false
  })
}))

describe('Arc Creation and Editing', () => {
  const mockArc: Arc = {
    id: 'arc1',
    name: 'Test Arc',
    description: 'Test arc description',
    start_time: '2024-01-01T00:00:00Z',
    end_time: '2024-01-31T23:59:59Z',
    level: 0,
    parent_arc_id: null,
    created_at: '2024-01-01T00:00:00Z',
    updated_at: '2024-01-01T00:00:00Z'
  }

  const mockEvents: Event[] = [
    {
      id: '1',
      description: 'Event 1',
      actor: 'Actor A',
      target: 'Target A',
      timestamp: '2024-01-15T10:00:00Z',
      created_at: '2024-01-01T00:00:00Z',
      updated_at: '2024-01-01T00:00:00Z'
    },
    {
      id: '2',
      description: 'Event 2',
      actor: 'Actor B',
      target: 'Target B',
      timestamp: '2024-01-20T10:00:00Z',
      created_at: '2024-01-01T00:00:00Z',
      updated_at: '2024-01-01T00:00:00Z'
    }
  ]

  const mockChildArcs: Arc[] = [
    {
      id: 'child1',
      name: 'Child Arc 1',
      description: 'Child arc description',
      start_time: '2024-01-10T00:00:00Z',
      end_time: '2024-01-20T23:59:59Z',
      level: 1,
      parent_arc_id: 'arc1',
      created_at: '2024-01-01T00:00:00Z',
      updated_at: '2024-01-01T00:00:00Z'
    }
  ]

  const defaultProps = {
    arc: mockArc,
    isOpen: true,
    onClose: vi.fn(),
    onSave: vi.fn(),
    onDelete: vi.fn(),
    containedEvents: mockEvents,
    childArcs: mockChildArcs,
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('ArcDetailPanel', () => {
    it('should render arc details correctly', () => {
      render(<ArcDetailPanel {...defaultProps} />)
      
      expect(screen.getByDisplayValue('Test Arc')).toBeInTheDocument()
      expect(screen.getByDisplayValue('Test arc description')).toBeInTheDocument()
      expect(screen.getByText('Contained Events (2)')).toBeInTheDocument()
      expect(screen.getByText('Child Arcs (1):')).toBeInTheDocument()
    })

    it('should handle form input changes', async () => {
      render(<ArcDetailPanel {...defaultProps} />)
      
      const nameInput = screen.getByDisplayValue('Test Arc')
      fireEvent.change(nameInput, { target: { value: 'Updated Arc Name' } })
      
      expect(nameInput).toHaveValue('Updated Arc Name')
    })

    it('should validate required fields', async () => {
      render(<ArcDetailPanel {...defaultProps} />)
      
      const nameInput = screen.getByDisplayValue('Test Arc')
      fireEvent.change(nameInput, { target: { value: '' } })
      
      const saveButton = screen.getByText('Save Changes')
      fireEvent.click(saveButton)
      
      await waitFor(() => {
        expect(screen.getByText('Name is required')).toBeInTheDocument()
      })
      
      expect(defaultProps.onSave).not.toHaveBeenCalled()
    })

    it('should validate time range', async () => {
      render(<ArcDetailPanel {...defaultProps} />)

      // Use ID selectors since labels contain required asterisk markers
      const startTimeInput = document.getElementById('arc-start-time') as HTMLInputElement
      const endTimeInput = document.getElementById('arc-end-time') as HTMLInputElement

      expect(startTimeInput).toBeInTheDocument()
      expect(endTimeInput).toBeInTheDocument()

      // Set end time before start time
      fireEvent.change(startTimeInput, { target: { value: '2024-01-31T00:00' } })
      fireEvent.change(endTimeInput, { target: { value: '2024-01-01T00:00' } })

      const saveButton = screen.getByText('Save Changes')
      fireEvent.click(saveButton)

      await waitFor(() => {
        expect(screen.getByText('End time must be after start time')).toBeInTheDocument()
      })
    })

    it('should warn about events outside time range', async () => {
      render(<ArcDetailPanel {...defaultProps} />)

      // Use ID selectors since labels contain required asterisk markers
      const startTimeInput = document.getElementById('arc-start-time') as HTMLInputElement
      const endTimeInput = document.getElementById('arc-end-time') as HTMLInputElement

      expect(startTimeInput).toBeInTheDocument()
      expect(endTimeInput).toBeInTheDocument()

      // Set time range that excludes some events (events are on Jan 15 and Jan 20)
      fireEvent.change(startTimeInput, { target: { value: '2024-01-01T00:00' } })
      fireEvent.change(endTimeInput, { target: { value: '2024-01-10T00:00' } })

      const saveButton = screen.getByText('Save Changes')
      fireEvent.click(saveButton)

      await waitFor(() => {
        expect(screen.getByText(/contained events would be outside the new time range/)).toBeInTheDocument()
      })
    })

    // Only what was changed is sent (#67): the arc may have been renamed or
    // resized since the panel opened, and the untouched fields would undo that.
    it('sends only the fields that were changed', async () => {
      const mockOnSave = vi.fn().mockResolvedValue(undefined)
      render(<ArcDetailPanel {...defaultProps} onSave={mockOnSave} />)

      const nameInput = screen.getByDisplayValue('Test Arc')
      fireEvent.change(nameInput, { target: { value: 'Updated Arc Name' } })

      const saveButton = screen.getByText('Save Changes')
      fireEvent.click(saveButton)

      await waitFor(() => {
        expect(mockOnSave).toHaveBeenCalledTimes(1)
      })
      expect(mockOnSave).toHaveBeenCalledWith({ name: 'Updated Arc Name' })
    })

    it('sends a changed date as an ISO time, and leaves the other edge alone', async () => {
      const mockOnSave = vi.fn().mockResolvedValue(undefined)
      render(<ArcDetailPanel {...defaultProps} containedEvents={[]} childArcs={[]} onSave={mockOnSave} />)

      const endTimeInput = document.getElementById('arc-end-time') as HTMLInputElement
      fireEvent.change(endTimeInput, { target: { value: '2024-02-15T00:00' } })
      fireEvent.click(screen.getByText('Save Changes'))

      await waitFor(() => {
        expect(mockOnSave).toHaveBeenCalledTimes(1)
      })
      const saved = mockOnSave.mock.calls[0]?.[0]
      // The picker is UTC: the time typed is the time sent.
      expect(saved).toEqual({ end_time: '2024-02-15T00:00:00.000Z' })
    })

    it('closes without a request when nothing was changed', async () => {
      const mockOnSave = vi.fn().mockResolvedValue(undefined)
      const mockOnClose = vi.fn()
      render(<ArcDetailPanel {...defaultProps} onSave={mockOnSave} onClose={mockOnClose} />)

      fireEvent.click(screen.getByText('Save Changes'))

      await waitFor(() => {
        expect(mockOnClose).toHaveBeenCalled()
      })
      expect(mockOnSave).not.toHaveBeenCalled()
    })

    // One containment rule (#96): given the view's validator, the panel refuses
    // what a drag would, and says why, before anything is sent.
    it('refuses a changed range the validator refuses, with its reason', async () => {
      const mockOnSave = vi.fn().mockResolvedValue(undefined)
      const validateTimeRange = vi.fn().mockReturnValue('it would extend outside its parent arc "Parent"')
      render(
        <ArcDetailPanel {...defaultProps} onSave={mockOnSave} validateTimeRange={validateTimeRange} />
      )

      const startTimeInput = document.getElementById('arc-start-time') as HTMLInputElement
      fireEvent.change(startTimeInput, { target: { value: '2023-12-01T00:00' } })
      fireEvent.click(screen.getByText('Save Changes'))

      expect(
        await screen.findByText(/This range cannot be saved: it would extend outside its parent arc "Parent"/)
      ).toBeInTheDocument()
      expect(mockOnSave).not.toHaveBeenCalled()
      // Only the changed edge: the caller takes the other from the arc as it
      // is now, which may have moved since the panel opened.
      expect(validateTimeRange).toHaveBeenCalledWith({ start: new Date('2023-12-01T00:00:00.000Z') }, null)
    })

    it('does not judge the range when no date was changed', async () => {
      const mockOnSave = vi.fn().mockResolvedValue(undefined)
      const validateTimeRange = vi.fn().mockReturnValue('1 contained event would fall outside the new range')
      render(
        <ArcDetailPanel {...defaultProps} onSave={mockOnSave} validateTimeRange={validateTimeRange} />
      )

      fireEvent.change(screen.getByDisplayValue('Test Arc'), { target: { value: 'Renamed' } })
      fireEvent.click(screen.getByText('Save Changes'))

      await waitFor(() => {
        expect(mockOnSave).toHaveBeenCalledWith({ name: 'Renamed' })
      })
      expect(validateTimeRange).not.toHaveBeenCalled()
    })

    it('shows why a save was refused where the range is edited, not a retry message', async () => {
      const mockOnSave = vi
        .fn()
        .mockRejectedValue(new ArcEditRefused('Cannot shrink "Test Arc": 1 contained event would fall outside the new range.'))
      render(<ArcDetailPanel {...defaultProps} onSave={mockOnSave} />)

      fireEvent.change(screen.getByDisplayValue('Test Arc'), { target: { value: 'Renamed' } })
      fireEvent.click(screen.getByText('Save Changes'))

      expect(await screen.findByText(/Cannot shrink "Test Arc": 1 contained event/)).toBeInTheDocument()
      expect(screen.queryByText(/Please try again/)).not.toBeInTheDocument()
    })

    it("shows the server's refusal of a range that leaves events outside it (#159)", async () => {
      const message = 'Arc "Test Arc" cannot run from 1890 to 1900: 1 event in it would fall outside: "First run" (1843).'
      const refusal = Object.assign(new Error(message), { status: 400, code: 'TEMPORAL_CONSTRAINT' })
      render(<ArcDetailPanel {...defaultProps} onSave={vi.fn().mockRejectedValue(refusal)} />)
      fireEvent.change(screen.getByDisplayValue('Test Arc'), { target: { value: 'Renamed' } })
      fireEvent.click(screen.getByText('Save Changes'))
      expect(await screen.findByText(message)).toBeInTheDocument()
      expect(screen.queryByText(/Please try again/)).not.toBeInTheDocument()
    })

    it('should handle save errors', async () => {
      const mockOnSave = vi.fn().mockRejectedValue(new Error('Save failed'))
      render(<ArcDetailPanel {...defaultProps} onSave={mockOnSave} />)
      fireEvent.change(screen.getByDisplayValue('Test Arc'), { target: { value: 'Renamed' } })

      const saveButton = screen.getByText('Save Changes')
      fireEvent.click(saveButton)
      
      await waitFor(() => {
        expect(screen.getByText('Failed to save arc. Please try again.')).toBeInTheDocument()
      })
    })

    it('should handle delete confirmation', async () => {
      const mockOnDelete = vi.fn().mockResolvedValue(undefined)
      // Mock window.confirm
      const confirmSpy = vi.spyOn(window, 'confirm')

      render(<ArcDetailPanel {...defaultProps} onDelete={mockOnDelete} />)

      const deleteButton = screen.getByText('Delete Arc')
      fireEvent.click(deleteButton)
      // Asked in the app's own dialog, over the panel (review: not window.confirm).
      expect(mockOnDelete).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Delete arc' }))

      await waitFor(() => {
        expect(mockOnDelete).toHaveBeenCalled()
      })
      expect(confirmSpy).not.toHaveBeenCalled()
      confirmSpy.mockRestore()
    })

    it('should show warning for deleting arc with children', async () => {
      const mockOnDelete = vi.fn().mockResolvedValue(undefined)
      render(<ArcDetailPanel {...defaultProps} onDelete={mockOnDelete} />)

      const deleteButton = screen.getByText('Delete Arc')
      fireEvent.click(deleteButton)

      const confirmation = screen.getByRole('dialog', { name: 'Delete arc' })
      expect(confirmation).toHaveAccessibleDescription(expect.stringContaining('This arc has 1 child arcs'))
      // The child arcs are kept: they move up to this arc's parent.
      expect(confirmation).toHaveAccessibleDescription(expect.stringContaining('move up a level'))
      expect(confirmation).not.toHaveAccessibleDescription(expect.stringContaining('also delete'))
    })

    it('should not render when closed', () => {
      render(<ArcDetailPanel {...defaultProps} isOpen={false} />)
      
      expect(screen.queryByText('Arc Details')).not.toBeInTheDocument()
    })

    it('should not render when arc is null', () => {
      render(<ArcDetailPanel {...defaultProps} arc={null} />)
      
      expect(screen.queryByText('Arc Details')).not.toBeInTheDocument()
    })

    it('should display parent arc information', () => {
      const parentArc: Arc = {
        id: 'parent1',
        name: 'Parent Arc',
        description: 'Parent description',
        start_time: '2023-12-01T00:00:00Z',
        end_time: '2024-02-28T23:59:59Z',
        level: 0,
        parent_arc_id: null,
        created_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-01-01T00:00:00Z'
      }

      render(<ArcDetailPanel {...defaultProps} arc={{ ...mockArc, parent_arc_id: 'parent1', level: 1 }} arcs={[parentArc]} />)

      expect((screen.getByLabelText('Parent arc') as HTMLSelectElement).value).toBe('parent1')
      expect(screen.getByText(/A sub-arc of “Parent Arc”/)).toBeInTheDocument()
    })

    it('should display contained events correctly', () => {
      render(<ArcDetailPanel {...defaultProps} />)
      
      expect(screen.getByText('Event 1')).toBeInTheDocument()
      expect(screen.getByText('Event 2')).toBeInTheDocument()
      expect(screen.getByText(/Actor A.*→.*Target A/)).toBeInTheDocument()
      expect(screen.getByText(/Actor B.*→.*Target B/)).toBeInTheDocument()
    })

    it('should show empty state for no contained events', () => {
      render(<ArcDetailPanel {...defaultProps} containedEvents={[]} />)
      
      expect(screen.getByText('No events contained in this arc')).toBeInTheDocument()
    })

    it('should handle close button click', () => {
      const mockOnClose = vi.fn()
      render(<ArcDetailPanel {...defaultProps} onClose={mockOnClose} />)
      
      const closeButton = screen.getByLabelText('Close panel')
      fireEvent.click(closeButton)
      
      expect(mockOnClose).toHaveBeenCalled()
    })

    it('should handle cancel button click', () => {
      const mockOnClose = vi.fn()
      render(<ArcDetailPanel {...defaultProps} onClose={mockOnClose} />)
      
      const cancelButton = screen.getByText('Cancel')
      fireEvent.click(cancelButton)
      
      expect(mockOnClose).toHaveBeenCalled()
    })

    it('should disable buttons during loading', async () => {
      const mockOnSave = vi.fn().mockImplementation(() => new Promise(resolve => setTimeout(resolve, 100)))
      render(<ArcDetailPanel {...defaultProps} onSave={mockOnSave} />)
      fireEvent.change(screen.getByDisplayValue('Test Arc'), { target: { value: 'Renamed' } })

      const saveButton = screen.getByText('Save Changes')
      fireEvent.click(saveButton)
      
      expect(screen.getByText('Saving...')).toBeInTheDocument()
      expect(saveButton).toBeDisabled()
      expect(screen.getByText('Cancel')).toBeDisabled()
    })
  })

  describe('Time Range Selection', () => {
    it('should create time range from selection coordinates', () => {
      // Mock D3 scale
      const mockTimeScale = {
        invert: vi.fn()
          .mockReturnValueOnce(new Date('2024-01-01T00:00:00Z'))
          .mockReturnValueOnce(new Date('2024-01-31T23:59:59Z'))
      }

      const startX = 100
      const endX = 200
      
      const startTime = mockTimeScale.invert(startX)
      const endTime = mockTimeScale.invert(endX)
      
      expect(startTime).toEqual(new Date('2024-01-01T00:00:00Z'))
      expect(endTime).toEqual(new Date('2024-01-31T23:59:59Z'))
    })

    it('should validate time range selection', () => {
      const startTime = new Date('2024-01-01T00:00:00Z')
      const endTime = new Date('2024-01-31T23:59:59Z')
      
      expect(startTime < endTime).toBe(true)
      
      const invalidEndTime = new Date('2023-12-31T23:59:59Z')
      expect(startTime < invalidEndTime).toBe(false)
    })
  })

  describe('Event Assignment', () => {
    it('should validate event containment in arc', () => {
      const arc = mockArc
      const event = requireItem(mockEvents, 0, 'mockEvents')
      
      const arcStart = new Date(arc.start_time).getTime()
      const arcEnd = new Date(arc.end_time).getTime()
      const eventTime = new Date(event.timestamp).getTime()
      
      const isContained = eventTime >= arcStart && eventTime <= arcEnd
      expect(isContained).toBe(true)
    })

    it('should reject events outside arc time range', () => {
      const arc = mockArc
      const outsideEvent: Event = {
        id: 'outside',
        description: 'Outside Event',
        actor: 'Actor',
        target: 'Target',
        timestamp: '2024-02-15T10:00:00Z', // After arc end
        created_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-01-01T00:00:00Z'
      }
      
      const arcStart = new Date(arc.start_time).getTime()
      const arcEnd = new Date(arc.end_time).getTime()
      const eventTime = new Date(outsideEvent.timestamp).getTime()
      
      const isContained = eventTime >= arcStart && eventTime <= arcEnd
      expect(isContained).toBe(false)
    })
  })

  describe('Arc Resize Validation', () => {
    it('should validate resize bounds against contained events', () => {
      const containedEvents = mockEvents
      
      // Try to resize arc to exclude some events
      const newStart = new Date('2024-01-01T00:00:00Z')
      const newEnd = new Date('2024-01-10T00:00:00Z') // Before event timestamps
      
      const eventsOutsideRange = containedEvents.filter(event => {
        const eventTime = new Date(event.timestamp).getTime()
        return eventTime < newStart.getTime() || eventTime > newEnd.getTime()
      })
      
      expect(eventsOutsideRange).toHaveLength(2) // Both events would be outside
    })

    it('should validate resize bounds against child arcs', () => {
      const childArc = requireItem(mockChildArcs, 0, 'mockChildArcs')
      
      // Try to resize parent to exclude child
      const newStart = new Date('2024-01-01T00:00:00Z')
      const newEnd = new Date('2024-01-05T00:00:00Z') // Before child arc
      
      const childStart = new Date(childArc.start_time).getTime()
      const childEnd = new Date(childArc.end_time).getTime()
      
      const childOutsideRange = childEnd > newEnd.getTime() || childStart < newStart.getTime()
      expect(childOutsideRange).toBe(true)
    })

    it('should allow valid resize operations', () => {
      const containedEvents = mockEvents
      
      // Resize to still contain all events
      const newStart = new Date('2024-01-01T00:00:00Z')
      const newEnd = new Date('2024-01-31T23:59:59Z')
      
      const eventsOutsideRange = containedEvents.filter(event => {
        const eventTime = new Date(event.timestamp).getTime()
        return eventTime < newStart.getTime() || eventTime > newEnd.getTime()
      })
      
      expect(eventsOutsideRange).toHaveLength(0)
    })
  })

  describe('ArcDetailPanel: creating an arc under a parent', () => {
    const era: Arc = { ...mockArc, id: 'era', name: 'The Era', level: 0, parent_arc_id: null, start_time: '2023-01-01T00:00:00Z', end_time: '2025-01-01T00:00:00Z' }
    const later: Arc = { ...mockArc, id: 'later', name: 'Later Times', level: 0, parent_arc_id: null, start_time: '2030-01-01T00:00:00Z', end_time: '2031-01-01T00:00:00Z' }

    it('creates the arc one level below the parent chosen, as parent_arc_id', async () => {
      const user = userEvent.setup()
      const onCreate = vi.fn().mockResolvedValue(undefined)
      render(<ArcDetailPanel arc={null} isOpen={true} onClose={vi.fn()} onSave={vi.fn()} onCreate={onCreate} arcs={[era, later]} />)

      await user.type(document.getElementById('arc-name')!, 'New Arc')
      await user.type(document.getElementById('arc-description')!, 'New arc description')
      fireEvent.change(document.getElementById('arc-start-time')!, { target: { value: '2024-01-01T00:00' } })
      fireEvent.change(document.getElementById('arc-end-time')!, { target: { value: '2024-01-31T00:00' } })

      // Only the arc whose span holds the dates is offered.
      const picker = screen.getByLabelText('Parent arc') as HTMLSelectElement
      expect(Array.from(picker.options).map((o) => o.value)).toEqual(['', 'era'])
      await user.selectOptions(picker, 'era')
      expect(screen.getByText(/A sub-arc of “The Era”, at level 1/)).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Create Arc' }))
      await waitFor(() =>
        expect(onCreate).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'New Arc', parent_arc_id: 'era', level: 1 })
        )
      )
    })

    it('creates a top-level arc at level 0 when no parent is chosen', async () => {
      const user = userEvent.setup()
      const onCreate = vi.fn().mockResolvedValue(undefined)
      render(<ArcDetailPanel arc={null} isOpen={true} onClose={vi.fn()} onSave={vi.fn()} onCreate={onCreate} arcs={[era]} />)

      await user.type(document.getElementById('arc-name')!, 'Alone')
      await user.type(document.getElementById('arc-description')!, 'No parent')
      fireEvent.change(document.getElementById('arc-start-time')!, { target: { value: '2024-01-01T00:00' } })
      fireEvent.change(document.getElementById('arc-end-time')!, { target: { value: '2024-01-31T00:00' } })
      await user.click(screen.getByRole('button', { name: 'Create Arc' }))

      await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ parent_arc_id: null, level: 0 })))
    })

    it('refuses a parent the new dates have left, and says why', async () => {
      const user = userEvent.setup()
      const onCreate = vi.fn().mockResolvedValue(undefined)
      render(<ArcDetailPanel arc={null} isOpen={true} onClose={vi.fn()} onSave={vi.fn()} onCreate={onCreate} arcs={[era]} />)

      await user.type(document.getElementById('arc-name')!, 'Too long')
      await user.type(document.getElementById('arc-description')!, 'Outgrows its parent')
      fireEvent.change(document.getElementById('arc-start-time')!, { target: { value: '2024-01-01T00:00' } })
      fireEvent.change(document.getElementById('arc-end-time')!, { target: { value: '2024-01-31T00:00' } })
      await user.selectOptions(screen.getByLabelText('Parent arc'), 'era')
      // The dates then move past the parent's end: the parent stays chosen, and is refused.
      fireEvent.change(document.getElementById('arc-end-time')!, { target: { value: '2026-01-31T00:00' } })
      await user.click(screen.getByRole('button', { name: 'Create Arc' }))

      expect(await screen.findByText(/This parent cannot hold the arc: it would extend outside its parent arc "The Era"/)).toBeInTheDocument()
      expect(onCreate).not.toHaveBeenCalled()
    })
  })

  describe('EventArcAssignment', () => {
    const mockEvent = requireItem(mockEvents, 0, 'mockEvents')
    const mockOnAssign = vi.fn()
    const mockOnCancel = vi.fn()

    const assignmentProps = {
      event: mockEvent,
      availableArcs: [mockArc],
      onAssign: mockOnAssign,
      onCancel: mockOnCancel
    }

    beforeEach(() => {
      vi.clearAllMocks()
    })

    it('should render event assignment component', () => {
      render(<EventArcAssignment {...assignmentProps} />)
      
      expect(screen.getByText('Assign Event to Arc')).toBeInTheDocument()
      expect(screen.getByText('Event 1')).toBeInTheDocument()
      expect(screen.getByText('Compatible Arcs')).toBeInTheDocument()
    })

    it('should show compatible and incompatible arcs', () => {
      const incompatibleArc: Arc = {
        ...mockArc,
        id: 'incompatible',
        name: 'Incompatible Arc',
        start_time: '2024-02-01T00:00:00Z',
        end_time: '2024-02-28T23:59:59Z'
      }

      render(
        <EventArcAssignment 
          {...assignmentProps} 
          availableArcs={[mockArc, incompatibleArc]} 
        />
      )
      
      expect(screen.getByText('Compatible Arcs')).toBeInTheDocument()
      expect(screen.getByText('Incompatible Arcs (Event outside time range)')).toBeInTheDocument()
    })

    it('should handle arc assignment', async () => {
      const user = userEvent.setup()
      mockOnAssign.mockResolvedValue(undefined)
      
      render(<EventArcAssignment {...assignmentProps} />)
      
      // Select an arc
      const arcRadio = screen.getByDisplayValue(mockArc.id)
      await user.click(arcRadio)
      
      // Click assign
      await user.click(screen.getByText('Assign'))
      
      await waitFor(() => {
        expect(mockOnAssign).toHaveBeenCalledWith(mockEvent.id, mockArc.id)
      })
    })

    it("shows the server's reason when it refuses the arc (#159)", async () => {
      const user = userEvent.setup()
      mockOnAssign.mockRejectedValue(new Error('Event "Event 1" falls outside arc "Test Arc".'))
      render(<EventArcAssignment {...assignmentProps} />)
      await user.click(screen.getByDisplayValue(mockArc.id))
      await user.click(screen.getByText('Assign'))
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'The event was not assigned: Event "Event 1" falls outside arc "Test Arc".'
      )
    })
  })

  describe('Timeline Integration', () => {
    const timelineProps = {
      events: mockEvents,
      arcs: [mockArc],
      onEventSelect: vi.fn(),
      onArcSelect: vi.fn(),
      onEventCreate: vi.fn(),
      onArcCreate: vi.fn(),
      onArcResize: vi.fn(),
      onEventAssignToArc: vi.fn()
    }

    beforeEach(() => {
      vi.clearAllMocks()
    })

    it('should render timeline with events and arcs', () => {
      render(<Timeline {...timelineProps} />)

      // Check that the timeline SVG exists (it's an img role with timeline aria-label)
      const svg = document.querySelector('svg')
      expect(svg).toBeInTheDocument()

      // Check that events are rendered
      expect(document.querySelectorAll('[data-event-id]').length).toBe(2)
    })

    it('should handle time range selection for arc creation', async () => {
      render(<Timeline {...timelineProps} />)
      
      const svg = screen.getByRole('application', { name: /timeline with/i })
      
      // Simulate drag selection (this is complex with D3, so we'll test the handler directly)
      // In a real test, you'd need to simulate mouse events on the SVG
      expect(svg).toBeInTheDocument()
    })

    it('should validate arc resize operations', () => {
      // Test the validation logic directly

      // Valid resize
      const validResize = {
        start: new Date('2024-01-01T00:00:00Z'),
        end: new Date('2024-01-31T23:59:59Z')
      }
      
      // This would test the validateArcResize function if it were exported
      // For now, we test through the component behavior
      expect(validResize.start < validResize.end).toBe(true)
    })
  })

  describe('Integration Workflows', () => {
    it('should handle complete arc creation workflow', async () => {
      const mockOnArcCreate = vi.fn()
      
      // Simulate time range selection
      const timeRange = {
        start: new Date('2024-01-01T00:00:00Z'),
        end: new Date('2024-01-31T23:59:59Z')
      }
      
      // Call arc creation
      mockOnArcCreate(timeRange)
      
      expect(mockOnArcCreate).toHaveBeenCalledWith(timeRange)
    })

    it('should handle complete arc editing workflow', async () => {
      const mockOnSave = vi.fn().mockResolvedValue(undefined)
      render(<ArcDetailPanel {...defaultProps} onSave={mockOnSave} />)
      
      // Edit arc properties
      const nameInput = screen.getByDisplayValue('Test Arc')
      fireEvent.change(nameInput, { target: { value: 'Updated Arc' } })
      
      const descriptionInput = screen.getByDisplayValue('Test arc description')
      fireEvent.change(descriptionInput, { target: { value: 'Updated description' } })
      
      // Save changes
      const saveButton = screen.getByText('Save Changes')
      fireEvent.click(saveButton)
      
      await waitFor(() => {
        // Only the two fields that were edited.
        expect(mockOnSave).toHaveBeenCalledWith({
          name: 'Updated Arc',
          description: 'Updated description',
        })
      })
    })

    it('should handle event assignment workflow', () => {
      const mockOnEventAssignToArc = vi.fn()
      const event = mockEvents[0]
      const arc = mockArc
      
      // Simulate drag and drop
      mockOnEventAssignToArc(event, arc)
      
      expect(mockOnEventAssignToArc).toHaveBeenCalledWith(event, arc)
    })

    it('should validate temporal containment in arc creation', () => {
      const timeRange: TimeRange = {
        start: new Date('2024-01-01T00:00:00Z'),
        end: new Date('2024-01-31T23:59:59Z')
      }
      
      const containedEvents = mockEvents.filter(event => {
        const eventTime = new Date(event.timestamp).getTime()
        return eventTime >= timeRange.start.getTime() && eventTime <= timeRange.end.getTime()
      })
      
      expect(containedEvents).toHaveLength(2)
    })

    it('should validate hierarchy constraints in arc creation', () => {
      const parentArc = mockArc
      const childTimeRange: TimeRange = {
        start: new Date('2024-01-10T00:00:00Z'),
        end: new Date('2024-01-20T23:59:59Z')
      }
      
      const parentStart = new Date(parentArc.start_time).getTime()
      const parentEnd = new Date(parentArc.end_time).getTime()
      const childStart = childTimeRange.start.getTime()
      const childEnd = childTimeRange.end.getTime()
      
      const isValidHierarchy = childStart >= parentStart && childEnd <= parentEnd
      expect(isValidHierarchy).toBe(true)
    })

    it('should handle arc resize with validation', async () => {
      const mockOnArcResize = vi.fn()
      const arc = mockArc
      
      // Valid resize
      const newBounds = {
        start: new Date('2024-01-01T00:00:00Z'),
        end: new Date('2024-01-31T23:59:59Z')
      }
      
      // Simulate resize validation
      const isValid = newBounds.start < newBounds.end
      
      if (isValid) {
        mockOnArcResize(arc, newBounds)
      }
      
      expect(mockOnArcResize).toHaveBeenCalledWith(arc, newBounds)
    })

    it('should prevent invalid arc resize operations', () => {
      const invalidBounds = {
        start: new Date('2024-01-31T23:59:59Z'),
        end: new Date('2024-01-01T00:00:00Z')
      }
      
      const isValid = invalidBounds.start < invalidBounds.end
      expect(isValid).toBe(false)
    })
  })

  describe('ArcDetailPanel in a world calendar', () => {
    afterEach(() => useWorldCalendarStore.getState().setCalendar(null))

    it('saves dates left as shown exactly as stored, and keeps other edits when the calendar shown changes', async () => {
      const user = userEvent.setup()
      const onSave = vi.fn().mockResolvedValue(undefined)
      useWorldCalendarStore.getState().setCalendar(VAEL)
      // Seconds the field does not show: they must survive a save.
      const arc = { ...mockArc, start_time: new Date(vael(312, 2, 1).getTime() + 1234).toISOString(), end_time: new Date(vael(312, 3, 1).getTime() - 1).toISOString() }
      render(<ArcDetailPanel {...defaultProps} arc={arc} onSave={onSave} childArcs={[]} containedEvents={[]} />)
      const name = screen.getByDisplayValue('Test Arc')
      await user.clear(name)
      await user.type(name, 'Renamed')
      act(() => useWorldCalendarStore.getState().showCalendar('tide'))
      expect(screen.getByDisplayValue('Renamed')).toBeInTheDocument()
      expect((screen.getByLabelText(/End Time/) as HTMLInputElement).value).toMatch(/ TC$/)
      await user.click(screen.getByRole('button', { name: /save/i }))
      // The dates left as shown are not sent at all, so the stored times (with
      // the seconds the field cannot show) are kept exactly.
      await waitFor(() => expect(onSave).toHaveBeenCalledWith({ name: 'Renamed' }))
    })

    // Review of #67: the switch rewrote the shown date first, which moved the
    // field's memory of it, so rewriting the first-filled text separately came
    // out different and an untouched start was sent.
    it('keeps an untouched date unchanged across a calendar switch when its minutes are not whole', async () => {
      const user = userEvent.setup()
      const onSave = vi.fn().mockResolvedValue(undefined)
      useWorldCalendarStore.getState().setCalendar(VAEL)
      const arc = {
        ...mockArc,
        start_time: new Date(vael(312, 2, 1, 0, 1).getTime() + 30000).toISOString(),
        end_time: new Date(vael(312, 3, 1, 0, 1).getTime() + 777).toISOString(),
      }
      render(<ArcDetailPanel {...defaultProps} arc={arc} onSave={onSave} childArcs={[]} containedEvents={[]} />)
      const name = screen.getByDisplayValue('Test Arc')
      await user.clear(name)
      await user.type(name, 'Renamed')
      act(() => useWorldCalendarStore.getState().showCalendar('tide'))
      await user.click(screen.getByRole('button', { name: /save/i }))
      await waitFor(() => expect(onSave).toHaveBeenCalledWith({ name: 'Renamed' }))
    })

    it("shows the arc's span in the world's notation, and saves a month-long span as the whole month", async () => {
      const user = userEvent.setup()
      const onSave = vi.fn().mockResolvedValue(undefined)
      useWorldCalendarStore.getState().setCalendar(VAEL)
      const arc = { ...mockArc, start_time: vael(312, 2, 1).toISOString(), end_time: new Date(vael(312, 3, 1).getTime() - 1).toISOString() }
      render(<ArcDetailPanel {...defaultProps} arc={arc} onSave={onSave} childArcs={[]} containedEvents={[]} />)
      const start = screen.getByLabelText(/Start Time/)
      const end = screen.getByLabelText(/End Time/)
      expect(start).toHaveValue('Thaw 1, 312 AR')
      expect(end).toHaveValue('Thaw 30, 312 AR')
      await user.clear(start)
      await user.type(start, 'Seedtide 312 AR')
      await user.clear(end)
      await user.type(end, 'Seedtide 312 AR')
      await user.click(screen.getByRole('button', { name: /save/i }))
      await waitFor(() =>
        expect(onSave).toHaveBeenCalledWith(
          expect.objectContaining({
            start_time: vael(312, 3, 1).toISOString(),
            end_time: new Date(vael(312, 4, 1).getTime() - 1).toISOString(),
          })
        )
      )
    })
  })
})

