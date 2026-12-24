import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { CausalRelationshipModal } from './CausalRelationshipModal'
import { useGlobalStore } from '@/stores/globalStore'
import { apiClient } from '@/services/api'
import { resetTabGraphForTests, setTabGraphId } from '@/services/activeGraph'
import { Event, CausalRelationship } from '@/types'

// Mock dependencies
vi.mock('@/stores/globalStore')
vi.mock('@/services/api')

const mockEvents: Event[] = [
  {
    id: 'event1',
    description: 'First event',
    actor: 'Actor A',
    target: 'Target A',
    timestamp: '2023-01-01T10:00:00Z',
    created_at: '2023-01-01T10:00:00Z',
    updated_at: '2023-01-01T10:00:00Z'
  },
  {
    id: 'event2',
    description: 'Second event',
    actor: 'Actor B',
    target: 'Target B',
    timestamp: '2023-01-01T11:00:00Z',
    created_at: '2023-01-01T11:00:00Z',
    updated_at: '2023-01-01T11:00:00Z'
  }
]

const mockRelationship: CausalRelationship = {
  id: 'rel1',
  cause_event_id: 'event1',
  effect_event_id: 'event2',
  weight: 0.8,
  evidence: 'Strong evidence for this relationship',
  confidence: 0.9,
  relationship_type: 'direct',
  created_at: '2023-01-01T12:00:00Z',
  updated_at: '2023-01-01T12:00:00Z'
}

/**
 * The modal only reports errors through the store (its events come from
 * `eventPool`, and it keeps no copy of the links: its caller reads them
 * again, #95), so the store double is partial. The seam with the automocked
 * `useGlobalStore` (typed against the full real store) is bridged once, below,
 * with the reason rather than via an unchecked assertion at the call site.
 */
const mockGlobalStore = {
  addError: vi.fn()
}

type GlobalStoreState = ReturnType<typeof useGlobalStore>

const asStore = (partial: Partial<GlobalStoreState>) => partial as GlobalStoreState

describe('CausalRelationshipModal', () => {
  const user = userEvent.setup()
  const mockOnClose = vi.fn()
  const mockOnSave = vi.fn()
  const mockOnDelete = vi.fn()

  beforeEach(() => {
    vi.mocked(useGlobalStore).mockImplementation(
      ((selector: (state: GlobalStoreState) => unknown) => selector(asStore(mockGlobalStore))) as typeof useGlobalStore
    )
    vi.mocked(apiClient.causal.updateLink).mockResolvedValue({
      ...mockRelationship,
      weight: 0.6
    })
    vi.mocked(apiClient.causal.deleteLink).mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('should not render when isOpen is false', () => {
    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={mockRelationship}
        isOpen={false}
        onClose={mockOnClose}
      />
    )
    
    expect(screen.queryByText('Edit Causal Relationship')).not.toBeInTheDocument()
  })

  it('should not render when relationship is null', () => {
    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={null}
        isOpen={true}
        onClose={mockOnClose}
      />
    )
    
    expect(screen.queryByText('Edit Causal Relationship')).not.toBeInTheDocument()
  })

  it('should render modal with relationship data when open', () => {
    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={mockRelationship}
        isOpen={true}
        onClose={mockOnClose}
      />
    )
    
    expect(screen.getByText('Edit Causal Relationship')).toBeInTheDocument()
    expect(screen.getByText(/Actor A → Target A/)).toBeInTheDocument()
    expect(screen.getByText(/Actor B → Target B/)).toBeInTheDocument()
    expect(screen.getByDisplayValue('Strong evidence for this relationship')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: /relationship type/i })).toHaveValue('direct')
  })

  it('resolves create-mode events from the eventPool it is given', () => {
    // A counterfactual branch's events, not the open graph's
    const branchEvents: Event[] = [
      {
        id: 'branch-cause', description: 'Clerks strike', actor: 'Clerks', target: 'Offices',
        timestamp: '1851-03-01T00:00:00Z', created_at: '2023-01-01T00:00:00Z', updated_at: '2023-01-01T00:00:00Z'
      },
      {
        id: 'branch-effect', description: 'Offices petition', actor: 'Offices', target: 'Parliament',
        timestamp: '1851-04-01T00:00:00Z', created_at: '2023-01-01T00:00:00Z', updated_at: '2023-01-01T00:00:00Z'
      }
    ]
    render(
      <CausalRelationshipModal
        relationship={null}
        isOpen={true}
        onClose={mockOnClose}
        onCreate={vi.fn()}
        causeEventId="branch-cause"
        effectEventId="branch-effect"
        eventPool={branchEvents}
      />
    )

    expect(screen.getByText('Clerks strike')).toBeInTheDocument()
    expect(screen.getByText('Offices petition')).toBeInTheDocument()
    expect(screen.queryByText('Unknown Event')).not.toBeInTheDocument()
  })

  it('should display weight and confidence sliders with correct values', () => {
    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={mockRelationship}
        isOpen={true}
        onClose={mockOnClose}
      />
    )
    
    const weightSlider = screen.getByDisplayValue('0.8')
    const confidenceSlider = screen.getByDisplayValue('0.9')
    
    expect(weightSlider).toBeInTheDocument()
    expect(confidenceSlider).toBeInTheDocument()
    expect(screen.getByText('Weight (0.80)')).toBeInTheDocument()
    expect(screen.getByText('Confidence (0.90)')).toBeInTheDocument()
  })

  it('should update weight value when slider is moved', async () => {
    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={mockRelationship}
        isOpen={true}
        onClose={mockOnClose}
      />
    )
    
    const weightSlider = screen.getByDisplayValue('0.8')
    fireEvent.change(weightSlider, { target: { value: '0.6' } })
    
    expect(screen.getByText('Weight (0.60)')).toBeInTheDocument()
  })

  it('should update confidence value when slider is moved', async () => {
    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={mockRelationship}
        isOpen={true}
        onClose={mockOnClose}
      />
    )
    
    const confidenceSlider = screen.getByDisplayValue('0.9')
    fireEvent.change(confidenceSlider, { target: { value: '0.7' } })
    
    expect(screen.getByText('Confidence (0.70)')).toBeInTheDocument()
  })

  it('should update relationship type when dropdown is changed', async () => {
    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={mockRelationship}
        isOpen={true}
        onClose={mockOnClose}
      />
    )
    
    const typeSelect = screen.getByRole('combobox', { name: /relationship type/i })
    await user.selectOptions(typeSelect, 'indirect')
    
    expect(typeSelect).toHaveValue('indirect')
  })

  it('should update evidence when textarea is changed', async () => {
    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={mockRelationship}
        isOpen={true}
        onClose={mockOnClose}
      />
    )
    
    const evidenceTextarea = screen.getByDisplayValue('Strong evidence for this relationship')
    await user.clear(evidenceTextarea)
    await user.type(evidenceTextarea, 'Updated evidence')
    
    expect(screen.getByDisplayValue('Updated evidence')).toBeInTheDocument()
  })

  it('should call onClose when close button is clicked', async () => {
    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={mockRelationship}
        isOpen={true}
        onClose={mockOnClose}
      />
    )
    
    const closeButton = screen.getByLabelText('Close modal')
    await user.click(closeButton)
    
    expect(mockOnClose).toHaveBeenCalled()
  })

  it('should call onClose when cancel button is clicked', async () => {
    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={mockRelationship}
        isOpen={true}
        onClose={mockOnClose}
      />
    )
    
    const cancelButton = screen.getByText('Cancel')
    await user.click(cancelButton)
    
    expect(mockOnClose).toHaveBeenCalled()
  })

  it('should save changes when save button is clicked', async () => {
    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={mockRelationship}
        isOpen={true}
        onClose={mockOnClose}
        onSave={mockOnSave}
      />
    )
    
    // Modify weight
    const weightSlider = screen.getByDisplayValue('0.8')
    fireEvent.change(weightSlider, { target: { value: '0.6' } })
    
    // Click save
    const saveButton = screen.getByText('Save Changes')
    await user.click(saveButton)
    
    await waitFor(() => {
      expect(apiClient.causal.updateLink).toHaveBeenCalledWith('event1', 'event2', { weight: 0.6 }, 'rel1')
    })
    
    // The caller is handed the saved link, and reads its links again
    expect(mockOnSave).toHaveBeenCalledWith({ ...mockRelationship, weight: 0.6 })
    expect(mockOnClose).toHaveBeenCalled()
  })

  describe('evidence is required', () => {
    const createMode = (onCreate = vi.fn().mockResolvedValue(undefined)) => {
      render(
        <CausalRelationshipModal
          eventPool={mockEvents}
          relationship={null}
          isOpen={true}
          onClose={mockOnClose}
          onCreate={onCreate}
          causeEventId="event1"
          effectEventId="event2"
        />
      )
      return onCreate
    }

    it('marks the field required', () => {
      createMode()
      const field = screen.getByRole('textbox', { name: /evidence/i })
      expect(field).toBeRequired()
      expect(field).not.toHaveAttribute('aria-invalid', 'true')
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it.each([['empty', ''], ['whitespace', '   \n ']])(
      'refuses to create a link whose evidence is %s, with an inline error and no request',
      async (_name, typed) => {
        const onCreate = createMode()
        if (typed) fireEvent.change(screen.getByRole('textbox', { name: /evidence/i }), { target: { value: typed } })

        await user.click(screen.getByText('Create Relationship'))

        const alert = await screen.findByRole('alert')
        expect(alert).toHaveTextContent(/evidence is required/i)
        const field = screen.getByRole('textbox', { name: /evidence/i })
        expect(field).toHaveAttribute('aria-invalid', 'true')
        expect(field).toHaveAttribute('aria-describedby', alert.id)
        expect(field).toHaveFocus()
        expect(alert).toHaveClass('text-danger')
        expect(field).toHaveClass('border-danger')
        expect(onCreate).not.toHaveBeenCalled()
        expect(mockOnClose).not.toHaveBeenCalled()
      }
    )

    it('clears the error once evidence is typed, and creates the link with it trimmed', async () => {
      const onCreate = createMode()
      await user.click(screen.getByText('Create Relationship'))
      expect(await screen.findByRole('alert')).toBeInTheDocument()

      await user.type(screen.getByRole('textbox', { name: /evidence/i }), '  A contemporary letter  ')
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()

      await user.click(screen.getByText('Create Relationship'))
      await waitFor(() => {
        expect(onCreate).toHaveBeenCalledWith(
          'event1',
          'event2',
          expect.objectContaining({ evidence: 'A contemporary letter' })
        )
      })
    })

    it('does not save an edit that blanks the evidence of an existing link', async () => {
      render(<CausalRelationshipModal eventPool={mockEvents} relationship={mockRelationship} isOpen={true} onClose={mockOnClose} onSave={mockOnSave} />)
      fireEvent.change(screen.getByDisplayValue('Strong evidence for this relationship'), { target: { value: '  ' } })

      await user.click(screen.getByText('Save Changes'))

      expect(await screen.findByRole('alert')).toHaveTextContent(/evidence is required/i)
      expect(apiClient.causal.updateLink).not.toHaveBeenCalled()
    })
  })

  it('should validate weight range and show error for invalid values', async () => {
    // Mock the component to bypass HTML5 validation for testing
    const mockRelationshipWithInvalidWeight = { ...mockRelationship, weight: 1.5 }
    
    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={mockRelationshipWithInvalidWeight}
        isOpen={true}
        onClose={mockOnClose}
      />
    )
    
    const saveButton = screen.getByText('Save Changes')
    await user.click(saveButton)
    
    expect(mockGlobalStore.addError).toHaveBeenCalledWith({
      message: 'Weight must be between 0 and 1',
      type: 'validation'
    })
    
    expect(apiClient.causal.updateLink).not.toHaveBeenCalled()
  })

  it('should validate confidence range and show error for invalid values', async () => {
    // Mock the component to bypass HTML5 validation for testing
    const mockRelationshipWithInvalidConfidence = { ...mockRelationship, confidence: -0.1 }
    
    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={mockRelationshipWithInvalidConfidence}
        isOpen={true}
        onClose={mockOnClose}
      />
    )
    
    const saveButton = screen.getByText('Save Changes')
    await user.click(saveButton)
    
    expect(mockGlobalStore.addError).toHaveBeenCalledWith({
      message: 'Confidence must be between 0 and 1',
      type: 'validation'
    })
    
    expect(apiClient.causal.updateLink).not.toHaveBeenCalled()
  })

  it('should handle API errors during save', async () => {
    vi.mocked(apiClient.causal.updateLink).mockRejectedValue(new Error('Network error'))
    
    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={mockRelationship}
        isOpen={true}
        onClose={mockOnClose}
      />
    )
    
    // An edit: a save with nothing changed sends nothing.
    fireEvent.change(screen.getByRole('combobox', { name: /relationship type/i }), { target: { value: 'indirect' } })
    const saveButton = screen.getByText('Save Changes')
    await user.click(saveButton)
    
    await waitFor(() => {
      expect(mockGlobalStore.addError).toHaveBeenCalledWith({
        message: 'Failed to update causal relationship: Network error',
        type: 'network'
      })
    })
  })

  it('should delete relationship when delete button is clicked and confirmed', async () => {
    // Asked in the app's own dialog, not window.confirm.
    const confirmSpy = vi.spyOn(window, 'confirm')

    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={mockRelationship}
        isOpen={true}
        onClose={mockOnClose}
        onDelete={mockOnDelete}
      />
    )

    const deleteButton = screen.getByText('Delete Relationship')
    await user.click(deleteButton)
    expect(apiClient.causal.deleteLink).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Delete link' }))
    expect(confirmSpy).not.toHaveBeenCalled()
    confirmSpy.mockRestore()

    await waitFor(() => {
      expect(apiClient.causal.deleteLink).toHaveBeenCalledWith('event1', 'event2', 'rel1')
    })
    
    expect(mockOnDelete).toHaveBeenCalledWith('rel1')
    expect(mockOnClose).toHaveBeenCalled()
  })

  it('should not delete relationship when delete is not confirmed', async () => {
    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={mockRelationship}
        isOpen={true}
        onClose={mockOnClose}
        onDelete={mockOnDelete}
      />
    )
    
    const deleteButton = screen.getByText('Delete Relationship')
    await user.click(deleteButton)
    // Escape closes only the confirmation; the form stays.
    await user.keyboard('{Escape}')

    expect(screen.queryByRole('button', { name: 'Delete link' })).not.toBeInTheDocument()
    expect(screen.getByText('Delete Relationship')).toBeInTheDocument()
    expect(apiClient.causal.deleteLink).not.toHaveBeenCalled()
    expect(mockOnDelete).not.toHaveBeenCalled()
    expect(mockOnClose).not.toHaveBeenCalled()
  })

  it('should handle API errors during delete', async () => {
    vi.mocked(apiClient.causal.deleteLink).mockRejectedValue(new Error('Network error'))
    
    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={mockRelationship}
        isOpen={true}
        onClose={mockOnClose}
      />
    )

    const deleteButton = screen.getByText('Delete Relationship')
    await user.click(deleteButton)
    await user.click(screen.getByRole('button', { name: 'Delete link' }))

    await waitFor(() => {
      expect(mockGlobalStore.addError).toHaveBeenCalledWith({
        message: 'Failed to delete causal relationship: Network error',
        type: 'network'
      })
    })
  })

  it('should show loading state during save operation', async () => {
    // Mock a slow API call
    vi.mocked(apiClient.causal.updateLink).mockImplementation(
      () => new Promise(resolve => setTimeout(resolve, 100))
    )
    
    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={mockRelationship}
        isOpen={true}
        onClose={mockOnClose}
      />
    )
    
    // An edit: a save with nothing changed sends nothing.
    fireEvent.change(screen.getByRole('combobox', { name: /relationship type/i }), { target: { value: 'indirect' } })
    const saveButton = screen.getByText('Save Changes')
    await user.click(saveButton)
    
    expect(screen.getByText('Saving...')).toBeInTheDocument()
    
    // Wait for the operation to complete
    await waitFor(() => {
      expect(screen.getByText('Save Changes')).toBeInTheDocument()
    })
  })

  it('should disable form controls during loading', async () => {
    // Mock a slow API call
    vi.mocked(apiClient.causal.updateLink).mockImplementation(
      () => new Promise(resolve => setTimeout(resolve, 100))
    )
    
    render(
      <CausalRelationshipModal
        eventPool={mockEvents}
        relationship={mockRelationship}
        isOpen={true}
        onClose={mockOnClose}
      />
    )
    
    // An edit: a save with nothing changed sends nothing.
    fireEvent.change(screen.getByRole('combobox', { name: /relationship type/i }), { target: { value: 'indirect' } })
    const saveButton = screen.getByText('Save Changes')
    await user.click(saveButton)
    
    // Check that form controls are disabled
    const weightSlider = screen.getByDisplayValue('0.8')
    const confidenceSlider = screen.getByDisplayValue('0.9')
    const typeSelect = screen.getByRole('combobox', { name: /relationship type/i })
    const targetGraphSelect = screen.getByRole('combobox', { name: /target graph/i })
    const evidenceTextarea = screen.getByDisplayValue('Strong evidence for this relationship')
    
    expect(weightSlider).toBeDisabled()
    expect(confidenceSlider).toBeDisabled()
    expect(typeSelect).toBeDisabled()
    expect(targetGraphSelect).toBeDisabled()
    expect(evidenceTextarea).toBeDisabled()
    
    // Wait for the operation to complete
    await waitFor(() => {
      expect(weightSlider).not.toBeDisabled()
    })
  })

  it('sends nothing when nothing was edited', async () => {
    render(
      <CausalRelationshipModal eventPool={mockEvents} relationship={mockRelationship} isOpen onClose={mockOnClose} />
    )
    await user.click(screen.getByText('Save Changes'))
    expect(mockOnClose).toHaveBeenCalled()
    expect(apiClient.causal.updateLink).not.toHaveBeenCalled()
  })

  it('reports why a save failed once, and keeps what was typed (#180)', async () => {
    vi.mocked(apiClient.causal.updateLink).mockRejectedValue(Object.assign(new Error('Internal server error'), { status: 500 }))
    render(
      <CausalRelationshipModal eventPool={mockEvents} relationship={mockRelationship} isOpen onClose={mockOnClose} />
    )
    fireEvent.change(screen.getByRole('textbox', { name: /evidence/i }), { target: { value: 'A letter' } })
    await user.click(screen.getByText('Save Changes'))
    await waitFor(() =>
      expect(mockGlobalStore.addError).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringMatching(/^Failed to update causal relationship/) })
      )
    )
    expect(screen.getByRole('textbox', { name: /evidence/i })).toHaveValue('A letter')
    expect(mockOnClose).not.toHaveBeenCalled()
  })

  it('asks before closing over typed evidence, and Escape on the question keeps the form (#180)', async () => {
    render(
      <CausalRelationshipModal eventPool={mockEvents} relationship={mockRelationship} isOpen onClose={mockOnClose} />
    )
    fireEvent.change(screen.getByRole('textbox', { name: /evidence/i }), { target: { value: 'A letter' } })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByText('Discard your changes?')).toBeInTheDocument()
    expect(mockOnClose).not.toHaveBeenCalled()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByText('Discard your changes?')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: /evidence/i })).toHaveValue('A letter')
    await user.click(screen.getByLabelText('Close modal'))
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(mockOnClose).toHaveBeenCalledOnce()
  })

  it('sends its writes to the graph it was opened on, whatever the tab opens meanwhile (#156)', async () => {
    setTabGraphId('graph-a')
    render(
      <CausalRelationshipModal eventPool={mockEvents} relationship={mockRelationship} isOpen onClose={mockOnClose} />
    )
    act(() => setTabGraphId('graph-b'))
    expect(screen.getByTestId('graph-changed-notice')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox', { name: /evidence/i }), { target: { value: 'A letter' } })
    await user.click(screen.getByText('Save Changes'))
    await waitFor(() =>
      expect(apiClient.causal.updateLink).toHaveBeenCalledWith('event1', 'event2', { evidence: 'A letter' }, 'rel1', { graphId: 'graph-a' })
    )
    resetTabGraphForTests()
    localStorage.clear()
  })

  describe('Cross-graph reference handling', () => {
    it('renders available target graphs and allows selecting a foreign graph', async () => {
      const availableGraphs = [
        { id: 'foreign-graph-1', name: 'Branch Timeline Alpha' },
        { id: 'foreign-graph-2', name: 'Branch Timeline Beta' }
      ]

      render(
        <CausalRelationshipModal
          eventPool={mockEvents}
          relationship={mockRelationship}
          isOpen={true}
          onClose={mockOnClose}
          onSave={mockOnSave}
          availableGraphs={availableGraphs}
        />
      )

      const targetGraphSelect = screen.getByRole('combobox', { name: /target graph/i })
      expect(targetGraphSelect).toBeInTheDocument()
      expect(screen.getByText('Branch Timeline Alpha (Cross-Graph)')).toBeInTheDocument()

      // Select foreign graph
      await user.selectOptions(targetGraphSelect, 'foreign-graph-1')
      expect(targetGraphSelect).toHaveValue('foreign-graph-1')

      // Should display cross-graph alert banner
      expect(screen.getByRole('status')).toHaveTextContent(/Cross-Graph Reference/i)

      // Save changes with cross-graph reference
      const saveButton = screen.getByText('Save Changes')
      await user.click(saveButton)

      await waitFor(() => {
        expect(apiClient.causal.updateLink).toHaveBeenCalledWith('event1', 'event2', {
          isCrossGraph: true,
          effectGraphId: 'foreign-graph-1'
        }, 'rel1')
      })
    })

    it('initializes in cross-graph mode when relationship already has cross-graph metadata', () => {
      const crossGraphRel: CausalRelationship = {
        ...mockRelationship,
        isCrossGraph: true,
        effectGraphId: 'foreign-graph-99'
      }

      render(
        <CausalRelationshipModal
          eventPool={mockEvents}
          relationship={crossGraphRel}
          isOpen={true}
          onClose={mockOnClose}
          availableGraphs={[{ id: 'foreign-graph-99', name: 'Alternate History 99' }]}
        />
      )

      const targetGraphSelect = screen.getByRole('combobox', { name: /target graph/i })
      expect(targetGraphSelect).toHaveValue('foreign-graph-99')
      expect(screen.getByRole('status')).toHaveTextContent(/Cross-Graph Reference/i)
    })
  })
  describe('while the form is open', () => {
    const createProps = {
      relationship: null,
      isOpen: true,
      onClose: () => mockOnClose(),
      causeEventId: 'event1',
      effectEventId: 'event2'
    }

    it('keeps what was typed when the events are refetched', async () => {
      const onCreate = vi.fn().mockResolvedValue(undefined)
      const { rerender } = render(<CausalRelationshipModal {...createProps} onCreate={onCreate} eventPool={mockEvents} />)
      const field = screen.getByRole('textbox', { name: /evidence/i })
      await user.type(field, 'A contemporary letter')

      // A refetch: equal events, in a new array (and one of them renamed).
      const refetched = mockEvents.map(event => ({ ...event }))
      refetched[0] = { ...refetched[0]!, actor: 'Actor A, renamed' }
      rerender(<CausalRelationshipModal {...createProps} onCreate={onCreate} eventPool={refetched} />)

      expect(screen.getByRole('textbox', { name: /evidence/i })).toHaveValue('A contemporary letter')
      // The events shown are still the current ones.
      expect(screen.getByText(/Actor A, renamed → Target A/)).toBeInTheDocument()
    })

    it('starts afresh for another pair', async () => {
      const { rerender } = render(<CausalRelationshipModal {...createProps} onCreate={vi.fn()} eventPool={mockEvents} />)
      await user.type(screen.getByRole('textbox', { name: /evidence/i }), 'A contemporary letter')

      rerender(<CausalRelationshipModal {...createProps} causeEventId="event2" effectEventId="event1" onCreate={vi.fn()} eventPool={mockEvents} />)

      expect(screen.getByRole('textbox', { name: /evidence/i })).toHaveValue('')
    })

    it('says why the pair cannot be linked, and does not offer to create it', () => {
      render(
        <CausalRelationshipModal
          {...createProps}
          onCreate={vi.fn()}
          eventPool={mockEvents}
          cannotCreateReason="Causal relationship already exists between these events"
        />
      )

      const button = screen.getByRole('button', { name: 'Create Relationship' })
      expect(button).toBeDisabled()
      const reason = screen.getByRole('alert')
      expect(reason).toHaveTextContent('Causal relationship already exists between these events')
      expect(button).toHaveAttribute('aria-describedby', reason.id)
    })

    it.each([
      [409, 'Causal relationship already exists between these events', 'request'],
      [400, 'Evidence is too long', 'validation'],
    ] as const)('says why the server refused a new link (%i), not that the network failed', async (status, reason, type) => {
      const onCreate = vi.fn().mockRejectedValue(Object.assign(new Error(reason), { status }))
      render(<CausalRelationshipModal {...createProps} onCreate={onCreate} eventPool={mockEvents} />)
      await user.type(screen.getByRole('textbox', { name: /evidence/i }), 'A contemporary letter')

      await user.click(screen.getByRole('button', { name: 'Create Relationship' }))

      await waitFor(() => {
        expect(mockGlobalStore.addError).toHaveBeenCalledWith({ message: `Failed to create causal relationship: ${reason}`, type })
      })
      expect(mockGlobalStore.addError).toHaveBeenCalledTimes(1)
      expect(mockOnClose).not.toHaveBeenCalled()
    })

    it('reports a failure its thrower already reported only once, and stays open', async () => {
      const onCreate = vi.fn().mockRejectedValue(
        Object.assign(new Error('Causal relationship already exists between these events'), { reported: true })
      )
      render(<CausalRelationshipModal {...createProps} onCreate={onCreate} eventPool={mockEvents} />)
      await user.type(screen.getByRole('textbox', { name: /evidence/i }), 'A contemporary letter')

      await user.click(screen.getByRole('button', { name: 'Create Relationship' }))

      await waitFor(() => expect(onCreate).toHaveBeenCalled())
      expect(mockGlobalStore.addError).not.toHaveBeenCalled()
      expect(mockOnClose).not.toHaveBeenCalled()
      expect(screen.getByRole('textbox', { name: /evidence/i })).toHaveValue('A contemporary letter')
    })
  })
})
