import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'vitest-axe'
import { renderWithProviders } from '@/test/utils'
import { clearMutationQueue, enqueueMutation, removeMutation } from '@/offline/mutationQueue'
import { ArcDetailPanel } from './ArcDetailPanel'
import {
  createMockArc,
  createMockEvent
} from '@/test/fixtures/modalFixtures'
import { expectDialogAccessibility } from '@/test/helpers/a11yTestHelpers'

describe('ArcDetailPanel', () => {
  const defaultProps = {
    arc: null as ReturnType<typeof createMockArc> | null,
    isOpen: false,
    onClose: vi.fn(),
    onSave: vi.fn().mockResolvedValue(undefined),
    onDelete: vi.fn().mockResolvedValue(undefined),
    containedEvents: [] as ReturnType<typeof createMockEvent>[],
    childArcs: [] as ReturnType<typeof createMockArc>[],
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('Rendering', () => {
    it('does not render when isOpen is false', () => {
      renderWithProviders(<ArcDetailPanel {...defaultProps} arc={createMockArc()} />)
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('renders in create mode when arc is null and isOpen is true', () => {
      renderWithProviders(<ArcDetailPanel {...defaultProps} isOpen={true} arc={null} />)
      expect(screen.getByRole('dialog')).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: /create arc/i })).toBeInTheDocument()
    })

    it('gives each date the full width of a phone (#182)', () => {
      renderWithProviders(<ArcDetailPanel {...defaultProps} isOpen={true} arc={null} />)
      const row = screen.getByLabelText(/^Start Time/).closest('.grid')
      expect(row).toContainElement(screen.getByLabelText(/^End Time/))
      expect(row).toHaveClass('grid-cols-1', 'sm:grid-cols-2')
    })

    it('renders panel when isOpen is true and arc is provided', () => {
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={createMockArc()} isOpen={true} />
      )
      expect(screen.getByRole('dialog')).toBeInTheDocument()
    })

    it('shows "Arc Details" title', () => {
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={createMockArc()} isOpen={true} />
      )
      expect(screen.getByRole('heading', { name: /arc details/i })).toBeInTheDocument()
    })

    it('has proper dialog accessibility attributes', () => {
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={createMockArc()} isOpen={true} />
      )
      const dialog = screen.getByRole('dialog')
      expectDialogAccessibility(dialog)
    })
  })

  describe('while the arc changes elsewhere, and on closing (#158, #180)', () => {
    it('takes the new value of an untouched field, keeps an edited one, says so, and saves only the edit', async () => {
      const user = userEvent.setup()
      const onSave = vi.fn().mockResolvedValue(undefined)
      const arc = createMockArc({ name: 'Old name', description: 'Old words' })
      // The arc as it was opened, and the graph's arcs as they are now.
      const panel = (now: typeof arc) => <ArcDetailPanel {...defaultProps} arc={arc} arcs={[now]} isOpen onSave={onSave} />
      const { rerender } = render(panel(arc))
      await user.type(screen.getByDisplayValue('Old name'), ' II')
      rerender(panel({ ...arc, name: 'Theirs', description: 'New words' }))
      expect(await screen.findByDisplayValue('New words')).toBeInTheDocument()
      expect(screen.getByDisplayValue('Old name II')).toBeInTheDocument()
      expect(screen.getByTestId('changed-elsewhere-notice')).toHaveTextContent('Theirs')
      await user.click(screen.getByRole('button', { name: 'Save Changes' }))
      await waitFor(() => expect(onSave).toHaveBeenCalledWith({ name: 'Old name II' }))
    })

    it('says that its arc was deleted when no arc is left', () => {
      const arc = createMockArc({ name: 'The only one' })
      const panel = (props: object) => <ArcDetailPanel {...defaultProps} arc={arc} isOpen {...props} />
      const { rerender } = render(panel({ arcs: [arc], arcsAreLoaded: true }))
      expect(screen.queryByTestId('changed-elsewhere-notice')).not.toBeInTheDocument()
      rerender(panel({ arcs: [], arcsAreLoaded: true }))
      expect(screen.getByTestId('changed-elsewhere-notice')).toHaveTextContent(/deleted/)
      expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled()
      // No arcs because none were read says nothing of this one.
      rerender(panel({ arcs: [], arcsAreLoaded: false }))
      expect(screen.queryByTestId('changed-elsewhere-notice')).not.toBeInTheDocument()
    })

    it('shows an edit made offline when it is opened again, and sends only what is edited next', async () => {
      const user = userEvent.setup()
      const onSave = vi.fn().mockResolvedValue(undefined)
      const arc = createMockArc({ id: 'arc-off', name: 'Stored', description: 'As stored' })
      const queued = enqueueMutation({ method: 'PUT', url: '/arcs/arc-off', body: { name: 'Renamed offline' }, entityKey: 'arc:arc-off', graphId: 'g1' })
      try {
        const panel = (now: typeof arc) => (
          <ArcDetailPanel {...defaultProps} arc={arc} arcs={[now]} isOpen graphId="g1" onSave={onSave} />
        )
        const { rerender } = render(panel(arc))
        expect(screen.getByLabelText(/^name/i)).toHaveValue('Renamed offline')
        expect(screen.getByTestId('queued-edit-notice')).toHaveTextContent(/not sent yet/)

        // Sent, and the arc read again: nothing changed elsewhere.
        act(() => removeMutation(queued.id, { sent: true }))
        expect(screen.queryByTestId('queued-edit-notice')).not.toBeInTheDocument()
        expect(screen.getByLabelText(/^name/i)).toHaveValue('Renamed offline')
        rerender(panel({ ...arc, name: 'Renamed offline' }))
        expect(screen.queryByTestId('changed-elsewhere-notice')).not.toBeInTheDocument()

        await user.type(screen.getByDisplayValue('As stored'), '!')
        await user.click(screen.getByRole('button', { name: 'Save Changes' }))
        await waitFor(() => expect(onSave).toHaveBeenCalledWith({ description: 'As stored!' }))
      } finally {
        clearMutationQueue()
      }
    })

    it('keeps the values of an edit made offline that was refused, unsaved, so that Save sends them', async () => {
      const user = userEvent.setup()
      const onSave = vi.fn().mockResolvedValue(undefined)
      const arc = createMockArc({ id: 'arc-off', name: 'Stored', start_time: '1840-01-01T00:00:00.000Z', end_time: '1870-01-01T00:00:00.000Z' })
      // The start as a drag leaves it: finer than the field shows.
      const body = { name: 'Renamed offline', start_time: '1841-02-03T04:05:06.789Z' }
      const queued = enqueueMutation({ method: 'PUT', url: '/arcs/arc-off', body, entityKey: 'arc:arc-off', graphId: 'g1' })
      try {
        const panel = (now: typeof arc) => (
          <ArcDetailPanel {...defaultProps} arc={arc} arcs={[now]} isOpen graphId="g1" onSave={onSave} />
        )
        const { rerender } = render(panel(arc))
        act(() => removeMutation(queued.id))
        rerender(panel({ ...arc }))
        expect(screen.queryByTestId('changed-elsewhere-notice')).not.toBeInTheDocument()
        expect(screen.getByLabelText(/^name/i)).toHaveValue('Renamed offline')
        expect(screen.getByTestId('queued-edit-notice')).toHaveTextContent(/were not saved/)
        // The name taken back by hand: only the start is still an edit not saved.
        await user.clear(screen.getByLabelText(/^name/i))
        await user.type(screen.getByLabelText(/^name/i), 'Renamed offline')
        expect(screen.getByTestId('queued-edit-notice')).toBeInTheDocument()
        await user.click(screen.getByRole('button', { name: 'Save Changes' }))
        await waitFor(() => expect(onSave).toHaveBeenCalledWith(body))

        // Saved and read again: what is typed next is not the edit made offline.
        rerender(panel({ ...arc, ...body }))
        await waitFor(() => expect(screen.queryByTestId('queued-edit-notice')).not.toBeInTheDocument())
        await user.type(screen.getByLabelText(/^name/i), '!')
        expect(screen.queryByTestId('queued-edit-notice')).not.toBeInTheDocument()
      } finally {
        clearMutationQueue()
      }
    })

    it('asks before Escape drops a typed arc', async () => {
      const user = userEvent.setup()
      const onClose = vi.fn()
      renderWithProviders(<ArcDetailPanel {...defaultProps} arc={null} isOpen onClose={onClose} />)
      await user.type(screen.getByLabelText(/name/i), 'The long peace')
      await user.keyboard('{Escape}')
      expect(onClose).not.toHaveBeenCalled()
      await user.click(screen.getByRole('button', { name: 'Discard' }))
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })

  describe('Form Population', () => {
    it('populates form fields with arc data', () => {
      const arc = createMockArc({ name: 'My Test Arc', description: 'My Test Description' })
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={arc} isOpen={true} />
      )

      expect(screen.getByDisplayValue('My Test Arc')).toBeInTheDocument()
      expect(screen.getByDisplayValue('My Test Description')).toBeInTheDocument()
    })

    it('updates form data when arc changes', () => {
      const arc1 = createMockArc({ name: 'Arc 1' })
      const arc2 = createMockArc({ name: 'Arc 2' })

      const { rerender } = renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={arc1} isOpen={true} />
      )
      expect(screen.getByDisplayValue('Arc 1')).toBeInTheDocument()

      rerender(
        <ArcDetailPanel {...defaultProps} arc={arc2} isOpen={true} />
      )
      expect(screen.getByDisplayValue('Arc 2')).toBeInTheDocument()
    })
  })

  describe('Form Interaction', () => {
    it('updates name field when typing', async () => {
      const user = userEvent.setup()
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={createMockArc()} isOpen={true} />
      )

      const nameInput = screen.getByLabelText(/name/i)
      await user.clear(nameInput)
      await user.type(nameInput, 'New Arc Name')

      expect(nameInput).toHaveValue('New Arc Name')
    })

    it('updates description field when typing', async () => {
      const user = userEvent.setup()
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={createMockArc()} isOpen={true} />
      )

      const descInput = screen.getByLabelText(/description/i)
      await user.clear(descInput)
      await user.type(descInput, 'New Description')

      expect(descInput).toHaveValue('New Description')
    })
  })

  describe('Validation', () => {
    it('shows validation error for empty name', async () => {
      const user = userEvent.setup()
      const arc = createMockArc({ name: '' })
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={arc} isOpen={true} />
      )

      const saveButton = screen.getByRole('button', { name: /save changes/i })
      await user.click(saveButton)

      await waitFor(() => {
        expect(screen.getByText('Name is required')).toBeInTheDocument()
      })
      expect(defaultProps.onSave).not.toHaveBeenCalled()
    })

    it('shows validation error for empty description', async () => {
      const user = userEvent.setup()
      const arc = createMockArc({ description: '' })
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={arc} isOpen={true} />
      )

      const saveButton = screen.getByRole('button', { name: /save changes/i })
      await user.click(saveButton)

      await waitFor(() => {
        expect(screen.getByText('Description is required')).toBeInTheDocument()
      })
    })

    it('shows validation error when end time is before start time', async () => {
      const user = userEvent.setup()
      const arc = createMockArc({
        start_time: '2023-01-31T00:00:00Z',
        end_time: '2023-01-01T00:00:00Z'
      })
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={arc} isOpen={true} />
      )

      const saveButton = screen.getByRole('button', { name: /save changes/i })
      await user.click(saveButton)

      await waitFor(() => {
        expect(screen.getByText('End time must be after start time')).toBeInTheDocument()
      })
    })

    it('warns about contained events outside time range', async () => {
      const user = userEvent.setup()
      const arc = createMockArc({
        start_time: '2023-01-20T00:00:00Z',
        end_time: '2023-01-25T00:00:00Z'
      })
      const containedEvents = [
        createMockEvent({ timestamp: '2023-01-10T00:00:00Z' })
      ]

      renderWithProviders(
        <ArcDetailPanel
          {...defaultProps}
          arc={arc}
          containedEvents={containedEvents}
          isOpen={true}
        />
      )

      // It scrolls, and nothing in it takes the focus: the keyboard reaches it itself.
      expect(screen.getByRole('group', { name: 'Contained Events (1)' })).toHaveAttribute('tabindex', '0')

      const saveButton = screen.getByRole('button', { name: /save changes/i })
      await user.click(saveButton)

      await waitFor(() => {
        expect(screen.getByText(/contained events would be outside/i)).toBeInTheDocument()
      })
    })

    it('clears field error when user starts typing', async () => {
      const user = userEvent.setup()
      const arc = createMockArc({ name: '' })
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={arc} isOpen={true} />
      )

      // Trigger validation error
      const saveButton = screen.getByRole('button', { name: /save changes/i })
      await user.click(saveButton)

      await waitFor(() => {
        expect(screen.getByText('Name is required')).toBeInTheDocument()
      })

      // Start typing to clear error
      const nameInput = screen.getByLabelText(/name/i)
      await user.type(nameInput, 'New Name')

      await waitFor(() => {
        expect(screen.queryByText('Name is required')).not.toBeInTheDocument()
      })
    })
  })

  describe('Actions', () => {
    it('calls onClose when close button is clicked', async () => {
      const user = userEvent.setup()
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={createMockArc()} isOpen={true} />
      )

      const closeButton = screen.getByRole('button', { name: /close panel/i })
      await user.click(closeButton)

      expect(defaultProps.onClose).toHaveBeenCalledOnce()
    })

    it('calls onClose when cancel button is clicked', async () => {
      const user = userEvent.setup()
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={createMockArc()} isOpen={true} />
      )

      const cancelButton = screen.getByRole('button', { name: /cancel/i })
      await user.click(cancelButton)

      expect(defaultProps.onClose).toHaveBeenCalledOnce()
    })

    it('calls onSave with form data when valid', async () => {
      const user = userEvent.setup()
      const onSave = vi.fn().mockResolvedValue(undefined)
      const arc = createMockArc({
        name: 'Test Arc',
        description: 'Test Description',
        start_time: '2023-01-01T00:00:00Z',
        end_time: '2023-01-31T00:00:00Z'
      })

      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={arc} onSave={onSave} isOpen={true} />
      )

      const description = screen.getByLabelText(/description/i)
      await user.clear(description)
      await user.type(description, 'A new description')
      const saveButton = screen.getByRole('button', { name: /save changes/i })
      await user.click(saveButton)

      // Only the field that was changed: the others may have moved on since
      // the panel opened, and sending them would undo that (#67).
      await waitFor(() => {
        expect(onSave).toHaveBeenCalledWith({ description: 'A new description' })
      })
    })

    it('closes without saving when nothing was changed', async () => {
      const user = userEvent.setup()
      const onSave = vi.fn().mockResolvedValue(undefined)
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={createMockArc()} onSave={onSave} isOpen={true} />
      )

      await user.click(screen.getByRole('button', { name: /save changes/i }))

      await waitFor(() => expect(defaultProps.onClose).toHaveBeenCalledOnce())
      expect(onSave).not.toHaveBeenCalled()
    })

    it('shows loading state during save', async () => {
      const user = userEvent.setup()
      const onSave = vi.fn(() => new Promise<void>(resolve => { setTimeout(resolve, 100) }))
      const arc = createMockArc()

      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={arc} onSave={onSave} isOpen={true} />
      )

      await user.type(screen.getByLabelText(/^name/i), ' renamed')
      const saveButton = screen.getByRole('button', { name: /save changes/i })
      await user.click(saveButton)

      expect(screen.getByText(/saving/i)).toBeInTheDocument()
    })

    it('shows error message when save fails', async () => {
      const user = userEvent.setup()
      const onSave = vi.fn().mockRejectedValue(new Error('Save failed'))
      const arc = createMockArc()

      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={arc} onSave={onSave} isOpen={true} />
      )

      await user.type(screen.getByLabelText(/^name/i), ' renamed')
      const saveButton = screen.getByRole('button', { name: /save changes/i })
      await user.click(saveButton)

      await waitFor(() => {
        expect(screen.getByText('The arc could not be saved: Save failed. Your changes are still here.')).toBeInTheDocument()
      })
    })

    it('closes panel after successful save', async () => {
      const user = userEvent.setup()
      const onSave = vi.fn().mockResolvedValue(undefined)
      const arc = createMockArc()

      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={arc} onSave={onSave} isOpen={true} />
      )

      const saveButton = screen.getByRole('button', { name: /save changes/i })
      await user.click(saveButton)

      await waitFor(() => {
        expect(defaultProps.onClose).toHaveBeenCalled()
      })
    })
  })

  describe('Delete', () => {
    it('renders delete button when onDelete is provided', () => {
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={createMockArc()} onDelete={vi.fn()} isOpen={true} />
      )

      expect(screen.getByRole('button', { name: /delete/i })).toBeInTheDocument()
    })

    it('does not render delete button when onDelete is not provided', () => {
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={createMockArc()} onDelete={undefined} isOpen={true} />
      )

      expect(screen.queryByRole('button', { name: /delete/i })).not.toBeInTheDocument()
    })
  })

  describe('Hierarchy Display', () => {
    it('shows the parent the arc sits under in the parent picker', () => {
      const parentArc = createMockArc({ id: 'parent', name: 'My Parent Arc Name', start_time: '1000-01-01T00:00:00Z', end_time: '3000-01-01T00:00:00Z' })
      const arc = createMockArc({ parent_arc_id: 'parent', level: 1 })

      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={arc} arcs={[parentArc, arc]} isOpen={true} />
      )

      const picker = screen.getByLabelText('Parent arc') as HTMLSelectElement
      expect(picker.value).toBe('parent')
      // The arc itself is never offered as its own parent.
      expect(Array.from(picker.options).map((o) => o.value)).toEqual(['', 'parent'])
      expect(screen.getByText(/A sub-arc of “My Parent Arc Name”, at level 1/)).toBeInTheDocument()
    })

    it('sends a new parent alone, and a cleared one as null', async () => {
      const user = userEvent.setup()
      const onSave = vi.fn().mockResolvedValue(undefined)
      const parentArc = createMockArc({ id: 'parent', name: 'Wide', start_time: '1000-01-01T00:00:00Z', end_time: '3000-01-01T00:00:00Z' })
      const arc = createMockArc({ parent_arc_id: null })

      const { unmount } = renderWithProviders(
        <ArcDetailPanel {...defaultProps} onSave={onSave} arc={arc} arcs={[parentArc, arc]} isOpen={true} />
      )
      await user.selectOptions(screen.getByLabelText('Parent arc'), 'parent')
      await user.click(screen.getByRole('button', { name: /save changes/i }))
      await waitFor(() => expect(onSave).toHaveBeenCalledWith({ parent_arc_id: 'parent' }))
      unmount()

      onSave.mockClear()
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} onSave={onSave} arc={{ ...arc, parent_arc_id: 'parent', level: 1 }} arcs={[parentArc, { ...arc, parent_arc_id: 'parent', level: 1 }]} isOpen={true} />
      )
      await user.selectOptions(screen.getByLabelText('Parent arc'), '')
      await user.click(screen.getByRole('button', { name: /save changes/i }))
      await waitFor(() => expect(onSave).toHaveBeenCalledWith({ parent_arc_id: null }))
    })

    it('names a parent the graph no longer has, rather than show None over it', async () => {
      const user = userEvent.setup()
      const onSave = vi.fn().mockResolvedValue(undefined)
      const arc = createMockArc({ parent_arc_id: 'gone', level: 1 })
      renderWithProviders(<ArcDetailPanel {...defaultProps} onSave={onSave} arc={arc} arcs={[arc]} isOpen={true} />)

      const picker = screen.getByLabelText('Parent arc') as HTMLSelectElement
      expect(picker.value).toBe('gone')
      expect(picker.selectedOptions[0]).toHaveTextContent('(missing arc gone)')
      expect(screen.getByText(/no longer an arc of this graph/)).toBeInTheDocument()

      // Choosing None clears it, as asked.
      await user.selectOptions(picker, '')
      await user.click(screen.getByRole('button', { name: /save changes/i }))
      await waitFor(() => expect(onSave).toHaveBeenCalledWith({ parent_arc_id: null }))
    })

    it('never offers one of the arc\'s own sub-arcs as its parent', () => {
      const arc = createMockArc({ id: 'top', start_time: '1000-01-01T00:00:00Z', end_time: '3000-01-01T00:00:00Z' })
      const child = createMockArc({ id: 'child', parent_arc_id: 'top', level: 1 })
      const grandchild = createMockArc({ id: 'grandchild', parent_arc_id: 'child', level: 2 })
      const other = createMockArc({ id: 'other', start_time: '0900-01-01T00:00:00Z', end_time: '3100-01-01T00:00:00Z' })

      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={arc} arcs={[arc, child, grandchild, other]} isOpen={true} />
      )

      const picker = screen.getByLabelText('Parent arc') as HTMLSelectElement
      expect(Array.from(picker.options).map((o) => o.value)).toEqual(['', 'other'])
    })

    it('displays child arcs when provided', () => {
      const arc = createMockArc()
      const childArcs = [
        createMockArc({ id: 'child1', name: 'First Child Arc', parent_arc_id: arc.id }),
        createMockArc({ id: 'child2', name: 'Second Child Arc', parent_arc_id: arc.id })
      ]

      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={arc} childArcs={childArcs} isOpen={true} />
      )

      expect(screen.getByText(/Child Arcs \(2\)/i)).toBeInTheDocument()
      // Child arc names are displayed in list items with bullet point prefix
      expect(screen.getByText(/First Child Arc/)).toBeInTheDocument()
      expect(screen.getByText(/Second Child Arc/)).toBeInTheDocument()
    })
  })

  describe('Contained Events Display', () => {
    it('displays contained events count', () => {
      const arc = createMockArc()
      const containedEvents = [
        createMockEvent({ id: '1', description: 'Event 1' }),
        createMockEvent({ id: '2', description: 'Event 2' })
      ]

      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={arc} containedEvents={containedEvents} isOpen={true} />
      )

      expect(screen.getByText(/contained events \(2\)/i)).toBeInTheDocument()
    })

    it('displays event details', () => {
      const arc = createMockArc()
      const containedEvents = [
        createMockEvent({
          description: 'Test Event',
          actor: 'Test Actor',
          target: 'Test Target'
        })
      ]

      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={arc} containedEvents={containedEvents} isOpen={true} />
      )

      expect(screen.getByText('Test Event')).toBeInTheDocument()
      expect(screen.getByText(/test actor.*test target/i)).toBeInTheDocument()
    })

    it('shows message when no events contained', () => {
      const arc = createMockArc()

      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={arc} containedEvents={[]} isOpen={true} />
      )

      expect(screen.getByText(/no events contained/i)).toBeInTheDocument()
    })
  })

  describe('Accessibility', () => {
    it('has labeled form fields', () => {
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={createMockArc()} isOpen={true} />
      )

      expect(screen.getByLabelText(/name/i)).toBeInTheDocument()
      expect(screen.getByLabelText(/description/i)).toBeInTheDocument()
      expect(screen.getByLabelText(/start time/i)).toBeInTheDocument()
      expect(screen.getByLabelText(/end time/i)).toBeInTheDocument()
    })

    it('marks required fields with aria-required', () => {
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={createMockArc()} isOpen={true} />
      )

      expect(screen.getByLabelText(/name/i)).toHaveAttribute('aria-required', 'true')
      expect(screen.getByLabelText(/description/i)).toHaveAttribute('aria-required', 'true')
    })

    it('sets aria-invalid on fields with errors', async () => {
      const user = userEvent.setup()
      const arc = createMockArc({ name: '' })
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={arc} isOpen={true} />
      )

      const saveButton = screen.getByRole('button', { name: /save changes/i })
      await user.click(saveButton)

      await waitFor(() => {
        expect(screen.getByLabelText(/name/i)).toHaveAttribute('aria-invalid', 'true')
      })
    })

    it('shows validation errors with role="alert"', async () => {
      const user = userEvent.setup()
      const arc = createMockArc({ name: '' })
      renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={arc} isOpen={true} />
      )

      const saveButton = screen.getByRole('button', { name: /save changes/i })
      await user.click(saveButton)

      await waitFor(() => {
        const alerts = screen.getAllByRole('alert')
        expect(alerts.length).toBeGreaterThan(0)
      })
    })
  })

  describe('Accessibility (axe)', () => {
    it('edit mode has no axe violations', async () => {
      const { container } = renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={createMockArc()} isOpen={true} />
      )

      expect(await axe(container)).toHaveNoViolations()
    })

    it('create mode has no axe violations', async () => {
      const { container } = renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={null} isOpen={true} />
      )

      expect(await axe(container)).toHaveNoViolations()
    })

    it('validation error state has no axe violations', async () => {
      const user = userEvent.setup()
      const { container } = renderWithProviders(
        <ArcDetailPanel {...defaultProps} arc={createMockArc({ name: '' })} isOpen={true} />
      )

      await user.click(screen.getByRole('button', { name: /save changes/i }))
      await waitFor(() => {
        expect(screen.getAllByRole('alert').length).toBeGreaterThan(0)
      })

      expect(await axe(container)).toHaveNoViolations()
    })
  })
})
