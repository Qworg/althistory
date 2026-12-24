import { render, screen, fireEvent, within, act, waitFor } from '@testing-library/react'
import { vi, describe, it, expect, afterEach } from 'vitest'
import CausalSuggestionManager from './CausalSuggestionManager'
import { apiClient } from '@/services/api'
import { Event } from '@/types'
import { SuggestionWithState } from '@/hooks/useCausalSuggestions'

// The panel only shows what it is given and says what the person chose: it
// must never call the server itself (#65: it created the link, then the hook
// created it again).
vi.mock('@/services/api', () => ({
  apiClient: {
    causal: {
      getSuggestions: vi.fn(),
      createLink: vi.fn(),
      sendSuggestionFeedback: vi.fn()
    }
  }
}))

const events: Event[] = [
  {
    id: '1',
    description: 'Event 1',
    actor: 'Actor 1',
    target: 'Target 1',
    timestamp: '2023-01-01T00:00:00Z',
    created_at: '2023-01-01T00:00:00Z',
    updated_at: '2023-01-01T00:00:00Z'
  },
  {
    id: '2',
    description: 'Event 2',
    actor: 'Actor 2',
    target: 'Target 2',
    timestamp: '2023-01-02T00:00:00Z',
    created_at: '2023-01-02T00:00:00Z',
    updated_at: '2023-01-02T00:00:00Z'
  },
  {
    id: '3',
    description: 'Event 3',
    actor: 'Actor 3',
    target: 'Target 3',
    timestamp: '2023-01-03T00:00:00Z',
    created_at: '2023-01-03T00:00:00Z',
    updated_at: '2023-01-03T00:00:00Z'
  }
]

const suggestion = (overrides: Partial<SuggestionWithState> = {}): SuggestionWithState => ({
  id: '1->2',
  cause_event_id: '1',
  effect_event_id: '2',
  suggested_weight: 0.8,
  confidence: 0.9,
  relationship_type: 'direct',
  reasoning: 'Strong causal connection based on temporal proximity and thematic similarity',
  isVisible: true,
  isProcessing: false,
  ...overrides
})

describe('CausalSuggestionManager', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('renders nothing without suggestions', () => {
    const { container } = render(<CausalSuggestionManager suggestions={[]} events={events} />)
    expect(container.firstChild).toBeNull()
  })

  it('lists a row for each suggestion, from the events it is given', () => {
    render(
      <CausalSuggestionManager
        suggestions={[suggestion(), suggestion({ id: '2->3', cause_event_id: '2', effect_event_id: '3', confidence: 0.6, suggested_weight: 0.55 })]}
        events={events}
      />
    )
    expect(screen.getByText('2 suggestions')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Accept' })).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: 'Reject' })).toHaveLength(2)
    expect(screen.getByText('Actor 1 → Target 1')).toBeInTheDocument()
    expect(screen.getByText('Weight: 0.55')).toBeInTheDocument()
    expect(screen.getAllByText(/^Strong causal connection/)).toHaveLength(2)
  })

  it('says "1 suggestion", not "1 suggestions"', () => {
    render(<CausalSuggestionManager suggestions={[suggestion()]} events={events} />)
    expect(screen.getByText('1 suggestion')).toBeInTheDocument()
  })

  it('shows the confidence once, names the rule and claims no AI (#176)', () => {
    render(<CausalSuggestionManager suggestions={[suggestion()]} events={events} />)
    expect(screen.getAllByText(/90%/)).toHaveLength(1)
    expect(screen.getByText(/Found by rule: events up to 30 days apart/)).toBeInTheDocument()
    expect(screen.queryByText(/\bAI\b/)).not.toBeInTheDocument()
  })

  it('hands Accept, Reject and Hide on, and calls no server itself', () => {
    const onSuggestionAccept = vi.fn().mockResolvedValue(undefined)
    const onSuggestionReject = vi.fn()
    const onSuggestionHide = vi.fn()
    const only = suggestion()
    render(
      <CausalSuggestionManager
        suggestions={[only]}
        events={events}
        onSuggestionAccept={onSuggestionAccept}
        onSuggestionReject={onSuggestionReject}
        onSuggestionHide={onSuggestionHide}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Accept' }))
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    fireEvent.click(screen.getByTitle('Hide suggestion'))

    expect(onSuggestionAccept).toHaveBeenCalledTimes(1)
    expect(onSuggestionAccept).toHaveBeenCalledWith(only)
    expect(onSuggestionReject).toHaveBeenCalledWith(only)
    expect(onSuggestionHide).toHaveBeenCalledWith(only)
    expect(apiClient.causal.createLink).not.toHaveBeenCalled()
    expect(apiClient.causal.getSuggestions).not.toHaveBeenCalled()
    expect(apiClient.causal.sendSuggestionFeedback).not.toHaveBeenCalled()
  })

  it('does not leave a failed accept unhandled (the hook reports it)', async () => {
    const onSuggestionAccept = vi.fn().mockRejectedValue(new Error('refused'))
    render(<CausalSuggestionManager suggestions={[suggestion()]} events={events} onSuggestionAccept={onSuggestionAccept} />)
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }))
    await Promise.resolve()
    expect(onSuggestionAccept).toHaveBeenCalledTimes(1)
  })

  it('feedback dialog: focus moves in, Escape closes it, focus returns to Feedback (#101)', () => {
    render(<CausalSuggestionManager suggestions={[suggestion()]} events={events} onSuggestionFeedback={vi.fn()} />)

    const feedbackButton = screen.getByRole('button', { name: 'Feedback' })
    feedbackButton.focus()
    fireEvent.click(feedbackButton)

    const dialog = screen.getByRole('dialog', { name: 'Provide Feedback' })
    expect(dialog).toContainElement(document.activeElement as HTMLElement)
    expect(screen.getByRole('radiogroup', { name: 'How helpful was this suggestion?' })).toBeInTheDocument()
    expect(screen.getByLabelText('Additional comments (optional)')).toBeInTheDocument()

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Provide Feedback' })).not.toBeInTheDocument()
    expect(document.activeElement).toBe(feedbackButton)
  })

  it('disables the actions of a suggestion being saved', () => {
    render(<CausalSuggestionManager suggestions={[suggestion({ isProcessing: true })]} events={events} />)
    expect(screen.getByRole('button', { name: 'Creating...' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Reject' })).toBeDisabled()
  })

  it('counts hidden suggestions and offers to show them', () => {
    const onShowAllSuggestions = vi.fn()
    render(
      <CausalSuggestionManager
        suggestions={[suggestion(), suggestion({ id: '2->3', cause_event_id: '2', effect_event_id: '3', isVisible: false })]}
        events={events}
        onShowAllSuggestions={onShowAllSuggestions}
      />
    )
    expect(screen.getAllByRole('button', { name: 'Accept' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 hidden' }))
    expect(onShowAllSuggestions).toHaveBeenCalled()
  })

  it('collects feedback in a dialog and hands it on', () => {
    const onSuggestionFeedback = vi.fn()
    const only = suggestion()
    render(<CausalSuggestionManager suggestions={[only]} events={events} onSuggestionFeedback={onSuggestionFeedback} />)

    fireEvent.click(screen.getByRole('button', { name: 'Feedback' }))
    const dialog = screen.getByRole('dialog', { name: 'Provide Feedback' })
    fireEvent.click(within(dialog).getByLabelText(/^Not helpful/))
    fireEvent.change(within(dialog).getByPlaceholderText(/Tell us more/), { target: { value: 'Wrong actors' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit Feedback' }))

    expect(onSuggestionFeedback).toHaveBeenCalledWith(only, expect.objectContaining({ rating: 'not_helpful', comment: 'Wrong actors' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shows the feedback given', () => {
    render(
      <CausalSuggestionManager
        suggestions={[suggestion({ userFeedback: { rating: 'helpful', comment: 'Spot on' } })]}
        events={events}
      />
    )
    expect(screen.getByText('Your Feedback:')).toBeInTheDocument()
    expect(screen.getByText('"Spot on"')).toBeInTheDocument()
  })

  it('shows an empty state when every suggestion is hidden', () => {
    render(<CausalSuggestionManager suggestions={[suggestion({ isVisible: false })]} events={events} />)
    expect(screen.getByText('No suggestions available')).toBeInTheDocument()
  })

  it('says the kind of link in words', () => {
    render(
      <CausalSuggestionManager
        suggestions={[suggestion(), suggestion({ id: '2->3', cause_event_id: '2', effect_event_id: '3', relationship_type: 'contributory' })]}
        events={events}
      />
    )
    expect(screen.getByText('Type: Direct')).toBeInTheDocument()
    expect(screen.getByText('Type: Contributory')).toBeInTheDocument()
  })

  it('offers to undo the last rejection, in a polite live region, even with no suggestion left', () => {
    const onUndoReject = vi.fn()
    const rejected = suggestion({ isRejected: true, isVisible: false })
    const { rerender } = render(
      <CausalSuggestionManager suggestions={[suggestion()]} events={events} onUndoReject={onUndoReject} />
    )
    // The region is there before anything is announced in it.
    const status = screen.getByRole('status')
    expect(status).toHaveAttribute('aria-live', 'polite')
    expect(status).toBeEmptyDOMElement()

    rerender(<CausalSuggestionManager suggestions={[]} events={events} recentlyRejected={rejected} onUndoReject={onUndoReject} />)
    expect(within(screen.getByRole('status')).getByText('Rejected')).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('status')).getByRole('button', { name: 'Undo' }))
    expect(onUndoReject).toHaveBeenCalledWith(rejected)
  })

  it('does not leave a failed undo unhandled (the hook reports it)', async () => {
    const onUndoReject = vi.fn().mockRejectedValue(new Error('offline'))
    render(
      <CausalSuggestionManager suggestions={[]} events={events} recentlyRejected={suggestion()} onUndoReject={onUndoReject} />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await Promise.resolve()
    expect(onUndoReject).toHaveBeenCalled()
  })

  it('keeps the Undo offered, and says so, when the rejection could not be taken back', async () => {
    const rejected = suggestion({ isRejected: true, isVisible: false })
    const onUndoReject = vi.fn().mockResolvedValue(false)
    render(<CausalSuggestionManager suggestions={[rejected]} events={events} recentlyRejected={rejected} onUndoReject={onUndoReject} />)
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    const status = screen.getByRole('status')
    expect(await within(status).findByText('Could not undo. Try again.')).toBeInTheDocument()
    expect(within(status).getByRole('button', { name: 'Undo' })).toBeInTheDocument()

    // A retry clears the message while it runs.
    onUndoReject.mockReturnValueOnce(new Promise(() => undefined))
    fireEvent.click(within(status).getByRole('button', { name: 'Undo' }))
    expect(within(status).queryByText('Could not undo. Try again.')).not.toBeInTheDocument()
  })

  it('waits for an undo on its way rather than calling it failed when Undo is clicked again', async () => {
    const rejected = suggestion({ isRejected: true, isVisible: false })
    let undone: (value: boolean) => void = () => undefined
    const onUndoReject = vi.fn(() => new Promise<boolean>(resolve => { undone = resolve }))
    render(<CausalSuggestionManager suggestions={[rejected]} events={events} recentlyRejected={rejected} onUndoReject={onUndoReject} />)
    const undo = screen.getByRole('button', { name: 'Undo' })
    fireEvent.click(undo)
    expect(undo).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(undo)
    await act(async () => { await Promise.resolve() })
    expect(onUndoReject).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Could not undo. Try again.')).not.toBeInTheDocument()

    // Once it has answered, Undo can be used again.
    await act(async () => { undone(false) })
    expect(await screen.findByText('Could not undo. Try again.')).toBeInTheDocument()
    expect(undo).not.toHaveAttribute('aria-disabled')
    onUndoReject.mockReturnValueOnce(new Promise(() => undefined))
    fireEvent.click(undo)
    expect(onUndoReject).toHaveBeenCalledTimes(2)
  })

  it('moves the focus to the suggestion an undo brought back, not to the page', async () => {
    const rejected = suggestion({ isRejected: true, isVisible: false })
    let undone: (value: boolean) => void = () => undefined
    const onUndoReject = vi.fn(() => new Promise<boolean>(resolve => { undone = resolve }))
    const { rerender } = render(
      <CausalSuggestionManager suggestions={[rejected]} events={events} recentlyRejected={rejected} onUndoReject={onUndoReject} />
    )
    const undo = screen.getByRole('button', { name: 'Undo' })
    undo.focus()
    fireEvent.click(undo)
    // The hook takes the rejection back, and the panel is given the suggestion again.
    const restored = { ...rejected, isRejected: false, isVisible: true }
    rerender(<CausalSuggestionManager suggestions={[restored]} events={events} recentlyRejected={null} onUndoReject={onUndoReject} />)
    await act(async () => { undone(true) })
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector(`[data-suggestion-id="${restored.id}"]`)))
  })

  it('moves the focus to the panel when the suggestion an undo brought back is not listed', async () => {
    const rejected = suggestion({ isRejected: true, isVisible: false })
    const other = suggestion({ id: '2->3', cause_event_id: '2', effect_event_id: '3' })
    render(
      <CausalSuggestionManager suggestions={[other]} events={events} recentlyRejected={rejected} onUndoReject={vi.fn().mockResolvedValue(true)} />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Suggested links')))
  })

  it('uses the theme tokens, not raw colours that do not follow dark mode', () => {
    const { container } = render(
      <CausalSuggestionManager
        suggestions={[suggestion({ userFeedback: { rating: 'helpful', comment: 'Good' } }), suggestion({ id: '2->3', cause_event_id: '2', effect_event_id: '3', isVisible: false })]}
        events={events}
        recentlyRejected={suggestion({ id: '1->3' })}
        onUndoReject={vi.fn()}
      />
    )
    const classes = Array.from(container.querySelectorAll('[class]')).map(el => el.getAttribute('class') ?? '').join(' ')
    expect(classes).not.toMatch(/\b(?:bg|text|border|ring)-(?:blue|green|purple|red|yellow|gray|slate)-\d/)
  })
})
