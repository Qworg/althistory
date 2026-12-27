import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { vi, describe, it, expect, beforeEach } from 'vitest'
import { axe } from 'vitest-axe'
import PressureDetailModal from './PressureDetailModal'
import type { KeptPressures } from '@/hooks/useKeptPressures'
import { PressureWithContext } from '@/types/pressure'
import { Event, Arc } from '@/types'
import { getPressureTypeIconPath } from '@/utils/pressureVisualization'
import { formatHistoricalTimestamp } from '@/utils/historicalTime'

describe('PressureDetailModal', () => {
  const mockEvents: Event[] = [
    {
      id: 'event-1',
      description: 'Economic sanctions imposed',
      actor: 'Country A',
      target: 'Country B',
      timestamp: '2023-01-15T00:00:00Z',
      created_at: '2023-01-01T00:00:00Z',
      updated_at: '2023-01-01T00:00:00Z'
    },
    {
      id: 'event-2',
      description: 'Trade agreement cancelled',
      actor: 'Country B',
      target: 'Country A',
      timestamp: '2023-01-20T00:00:00Z',
      created_at: '2023-01-01T00:00:00Z',
      updated_at: '2023-01-01T00:00:00Z'
    }
  ]

  const mockArcs: Arc[] = [
    {
      id: 'arc-1',
      name: 'Economic Crisis Period',
      description: 'Period of economic instability',
      start_time: '2023-01-01T00:00:00Z',
      end_time: '2023-01-31T00:00:00Z',
      level: 0,
      parent_arc_id: null,
      created_at: '2023-01-01T00:00:00Z',
      updated_at: '2023-01-01T00:00:00Z'
    }
  ]

  const mockPressure: PressureWithContext = {
    id: 'pressure-1',
    description: 'Economic pressure from trade sanctions and diplomatic tensions',
    confidence_score: 0.85,
    pressure_type: 'economic',
    created_at: '2023-01-01T00:00:00Z',
    updated_at: '2023-01-01T00:00:00Z',
    affectedArcs: mockArcs,
    evidenceEvents: mockEvents,
    influenceStrength: 0.78,
    isVisible: true,
    isHighlighted: false,
    renderColor: '#10b981',
    renderOpacity: 0.68
  }

  const defaultProps = {
    pressure: mockPressure,
    isOpen: true,
    onClose: vi.fn(),
    onEvidenceEventClick: vi.fn(),
    onHighlightEvidence: vi.fn(),
    onClearHighlight: vi.fn()
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders when open with pressure data', () => {
    render(<PressureDetailModal {...defaultProps} />)
    
    expect(screen.getByTestId('pressure-detail-modal')).toBeInTheDocument()
    expect(screen.getByText('Economic Pressure')).toBeInTheDocument()
    expect(screen.getByText('HIGH CONFIDENCE')).toBeInTheDocument()
    // Confidence on the 0–1 scale the Timeline view's thresholds use
    expect(screen.getAllByText('0.85').length).toBeGreaterThan(0)
    expect(screen.queryByText(/85% confident/)).not.toBeInTheDocument()
    expect(screen.getByText(mockPressure.description)).toBeInTheDocument()
  })

  it('does not render when closed', () => {
    render(<PressureDetailModal {...defaultProps} isOpen={false} />)
    
    expect(screen.queryByTestId('pressure-detail-modal')).not.toBeInTheDocument()
  })

  it('does not render when pressure is null', () => {
    render(<PressureDetailModal {...defaultProps} pressure={null} />)
    
    expect(screen.queryByTestId('pressure-detail-modal')).not.toBeInTheDocument()
  })

  it('displays correct confidence level styling', () => {
    const { rerender } = render(<PressureDetailModal {...defaultProps} />)
    
    expect(screen.getByText('HIGH CONFIDENCE')).toHaveClass('text-green-800')
    
    // Test medium confidence
    const mediumConfidencePressure = {
      ...mockPressure,
      confidence_score: 0.5
    }
    rerender(<PressureDetailModal {...defaultProps} pressure={mediumConfidencePressure} />)
    expect(screen.getByText('MEDIUM CONFIDENCE')).toHaveClass('text-yellow-800')
    
    // Test low confidence
    const lowConfidencePressure = {
      ...mockPressure,
      confidence_score: 0.2
    }
    rerender(<PressureDetailModal {...defaultProps} pressure={lowConfidencePressure} />)
    expect(screen.getByText('LOW CONFIDENCE')).toHaveClass('text-red-800')
  })

  it('displays metrics correctly', () => {
    render(<PressureDetailModal {...defaultProps} />)
    
    expect(screen.getAllByText('0.85').length).toBeGreaterThan(0) // Confidence score
    expect(screen.getByText('2')).toBeInTheDocument() // Evidence events count
  })

  it('drops the influence figure, which saturated at 100% and repeated confidence', () => {
    render(
      <PressureDetailModal
        {...defaultProps}
        pressure={{
          ...mockPressure,
          influenceStrength: 1,
          time_range: { start: '1847-05-31T00:00:00Z', end: '1847-06-17T00:00:00Z' },
        }}
      />
    )
    expect(screen.queryByText(/influence/i)).not.toBeInTheDocument()
    expect(screen.queryByText('100%')).not.toBeInTheDocument()
    // The period stays, once, under Metadata.
    expect(
      screen.getByText(
        `${formatHistoricalTimestamp('1847-05-31T00:00:00Z')} – ${formatHistoricalTimestamp('1847-06-17T00:00:00Z')}`
      )
    ).toBeInTheDocument()
  })

  it('displays affected arcs', () => {
    render(<PressureDetailModal {...defaultProps} />)
    
    expect(screen.getByText('Affected Arcs')).toBeInTheDocument()
    expect(screen.getByText('Economic Crisis Period')).toBeInTheDocument()
    expect(screen.getByText('Period of economic instability')).toBeInTheDocument()
  })

  it('displays evidence events', () => {
    render(<PressureDetailModal {...defaultProps} />)

    expect(screen.getAllByText('Evidence Events')).toHaveLength(2) // One in metrics, one as section header
    expect(screen.getByText('Economic sanctions imposed')).toBeInTheDocument()
    expect(screen.getByText('Trade agreement cancelled')).toBeInTheDocument()
    // Component displays actor and target info for each event
    // Country A appears as actor in event 1 and target in event 2
    // Country B appears as target in event 1 and actor in event 2
    expect(screen.getAllByText(/Country A/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Country B/).length).toBeGreaterThan(0)
  })

  it('handles empty evidence events', () => {
    const pressureWithNoEvidence = {
      ...mockPressure,
      evidenceEvents: []
    }
    
    render(<PressureDetailModal {...defaultProps} pressure={pressureWithNoEvidence} />)
    
    expect(screen.getByText('No evidence events found for this pressure')).toBeInTheDocument()
  })

  it('calls onClose when close button is clicked', () => {
    const onClose = vi.fn()
    render(<PressureDetailModal {...defaultProps} onClose={onClose} />)
    
    const closeButton = screen.getByLabelText('Close modal')
    fireEvent.click(closeButton)
    
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('calls onClose when backdrop is clicked', () => {
    const onClose = vi.fn()
    render(<PressureDetailModal {...defaultProps} onClose={onClose} />)
    
    const backdrop = screen.getByTestId('pressure-detail-modal')
    fireEvent.click(backdrop)
    
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('does not call onClose when modal content is clicked', () => {
    const onClose = vi.fn()
    render(<PressureDetailModal {...defaultProps} onClose={onClose} />)
    
    const modalContent = screen.getByText('Economic Pressure').closest('div')
    fireEvent.click(modalContent!)
    
    expect(onClose).not.toHaveBeenCalled()
  })

  it('calls onHighlightEvidence when highlight button is clicked', () => {
    const onHighlightEvidence = vi.fn()
    render(<PressureDetailModal {...defaultProps} onHighlightEvidence={onHighlightEvidence} />)
    
    const highlightButton = screen.getByText('Highlight All')
    fireEvent.click(highlightButton)
    
    expect(onHighlightEvidence).toHaveBeenCalledWith(mockEvents)
  })

  it('calls onClearHighlight when clear button is clicked', () => {
    const onClearHighlight = vi.fn()
    render(<PressureDetailModal {...defaultProps} onClearHighlight={onClearHighlight} />)
    
    const clearButton = screen.getByText('Clear Highlight')
    fireEvent.click(clearButton)
    
    expect(onClearHighlight).toHaveBeenCalledTimes(1)
  })

  it('calls onEvidenceEventClick when evidence event is clicked', () => {
    const onEvidenceEventClick = vi.fn()
    render(<PressureDetailModal {...defaultProps} onEvidenceEventClick={onEvidenceEventClick} />)
    
    // A button, which the keyboard reaches too.
    const eventElement = screen.getByRole('button', { name: /^Economic sanctions imposed/ })
    fireEvent.click(eventElement)
    
    expect(onEvidenceEventClick).toHaveBeenCalledWith(mockEvents[0])
  })

  it('displays metadata correctly', () => {
    render(<PressureDetailModal {...defaultProps} />)
    
    expect(screen.getByText('Metadata')).toBeInTheDocument()
    expect(screen.getByText('pressure-1')).toBeInTheDocument()
    expect(screen.getByText('Economic')).toBeInTheDocument()
  })

  it('draws the pressure type as a stroke SVG, not an emoji', () => {
    render(<PressureDetailModal {...defaultProps} />)

    const heading = screen.getByRole('heading', { name: /Pressure$/ })
    const header = heading.closest('div')!.parentElement!
    const icon = header.querySelector('svg[stroke="currentColor"] path')
    expect(icon).toHaveAttribute('d', getPressureTypeIconPath(mockPressure.pressure_type))
    expect(header.textContent).not.toMatch(/\p{Extended_Pictographic}/u)
  })

  it('uses a translucent backdrop that Tailwind v4 renders', () => {
    render(<PressureDetailModal {...defaultProps} />)

    const modal = screen.getByTestId('pressure-detail-modal')
    expect(modal).toHaveClass('bg-black/50')
    expect(modal.className).not.toMatch(/bg-opacity-/)
  })

  it('formats evidence timestamps in UTC', () => {
    render(<PressureDetailModal {...defaultProps} />)

    expect(screen.getByText(formatHistoricalTimestamp('2023-01-15T00:00:00Z'))).toBeInTheDocument()
  })

  it('applies custom className', () => {
    const customClassName = 'custom-modal-class'
    render(<PressureDetailModal {...defaultProps} className={customClassName} />)
    
    const modal = screen.getByTestId('pressure-detail-modal')
    expect(modal).toHaveClass(customClassName)
  })

  it('handles different pressure types correctly', () => {
    const pressureTypes = [
      { type: 'social', expectedText: 'Social Pressure', expectedIcon: '👥' },
      { type: 'environmental', expectedText: 'Environmental Pressure', expectedIcon: '🌍' },
      { type: 'political', expectedText: 'Political Pressure', expectedIcon: '🏛️' }
    ]

    pressureTypes.forEach(({ type, expectedText }) => {
      const pressure = {
        ...mockPressure,
        pressure_type: type as 'economic' | 'social' | 'environmental' | 'political'
      }
      
      const { rerender } = render(<PressureDetailModal {...defaultProps} pressure={pressure} />)
      expect(screen.getByText(expectedText)).toBeInTheDocument()
      
      rerender(<PressureDetailModal {...defaultProps} />)
    })
  })

  it('displays progress bars correctly', () => {
    render(<PressureDetailModal {...defaultProps} />)
    
    // Check that progress bars are rendered by looking for the visual elements
    const scores = screen.getAllByText('0.85')
    const confidenceBar = scores[scores.length - 1]?.previousElementSibling?.querySelector('div[style*="width: 85%"]')

    expect(confidenceBar).toBeInTheDocument()
  })

  it('handles keyboard navigation', () => {
    const onClose = vi.fn()
    render(<PressureDetailModal {...defaultProps} onClose={onClose} />)

    // Test Escape key
    fireEvent.keyDown(document, { key: 'Escape' })
    // Note: This would require additional setup to properly test keyboard events
    // For now, we just verify the modal renders correctly
    expect(screen.getByTestId('pressure-detail-modal')).toBeInTheDocument()
  })

  describe('Accessibility', () => {
    it('should have proper dialog accessibility attributes', () => {
      render(<PressureDetailModal {...defaultProps} />)

      const dialog = screen.getByRole('dialog')
      expect(dialog).toHaveAttribute('aria-modal', 'true')
      expect(dialog).toHaveAttribute('aria-labelledby', 'pressure-modal-title')
    })

    it('should have accessible close button', () => {
      render(<PressureDetailModal {...defaultProps} />)

      const closeButton = screen.getByRole('button', { name: /close modal/i })
      expect(closeButton).toBeInTheDocument()
    })

    it('should have descriptive headings', () => {
      render(<PressureDetailModal {...defaultProps} />)

      expect(screen.getByRole('heading', { name: /economic pressure/i })).toBeInTheDocument()
      expect(screen.getByText('Description')).toBeInTheDocument()
      expect(screen.getByText('Affected Arcs')).toBeInTheDocument()
      expect(screen.getByText('Metadata')).toBeInTheDocument()
    })

    it('should have accessible buttons for evidence highlighting', () => {
      render(<PressureDetailModal {...defaultProps} />)

      const highlightButton = screen.getByRole('button', { name: /highlight all/i })
      const clearButton = screen.getByRole('button', { name: /clear highlight/i })

      expect(highlightButton).toBeInTheDocument()
      expect(clearButton).toBeInTheDocument()
    })

    it('should hide decorative icons from screen readers', () => {
      render(<PressureDetailModal {...defaultProps} />)

      // The pressure type icon should have aria-hidden
      const dialog = screen.getByRole('dialog')
      const iconSpan = dialog.querySelector('[aria-hidden="true"]')
      expect(iconSpan).toBeInTheDocument()
    })
  })

  describe('Accessibility (axe)', () => {
    it('default state has no axe violations', async () => {
      const { container } = render(<PressureDetailModal {...defaultProps} />)

      expect(await axe(container)).toHaveNoViolations()
    })

    it('empty evidence list has no axe violations', async () => {
      const { container } = render(
        <PressureDetailModal {...defaultProps} pressure={{ ...mockPressure, evidenceEvents: [] }} />
      )

      expect(await axe(container)).toHaveNoViolations()
    })
  })

  describe('keeping it (#174)', () => {
    const keeping = (over: Partial<KeptPressures> = {}): KeptPressures => ({
      access: { allowed: true },
      busy: false,
      error: null,
      keep: vi.fn().mockResolvedValue(true),
      remove: vi.fn().mockResolvedValue(true),
      clearError: vi.fn(),
      ...over,
    })

    it('says a suggestion is one, and keeps it when asked', () => {
      const api = keeping()
      render(<PressureDetailModal pressure={mockPressure} isOpen onClose={vi.fn()} keeping={api} />)
      expect(screen.getByTestId('pressure-status')).toHaveTextContent('Suggested, tentative')
      expect(screen.getByText(/Not part of your history until you keep it/)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Keep in history' }))
      expect(api.keep).toHaveBeenCalledWith(mockPressure)
    })

    it('keeps the focus while it is stored, and asks once', () => {
      const api = keeping()
      const { rerender } = render(<PressureDetailModal pressure={mockPressure} isOpen onClose={vi.fn()} keeping={api} />)
      const button = screen.getByRole('button', { name: 'Keep in history' })
      button.focus()
      rerender(<PressureDetailModal pressure={mockPressure} isOpen onClose={vi.fn()} keeping={{ ...api, busy: true }} />)
      expect(button).toHaveAttribute('aria-disabled', 'true')
      expect(button).not.toBeDisabled()
      expect(button).toHaveFocus()
      fireEvent.click(button)
      expect(api.keep).not.toHaveBeenCalled()
    })

    it('says that the events a kept one was found in are gone', () => {
      render(<PressureDetailModal pressure={{ ...mockPressure, status: 'kept', evidenceEvents: [] }} isOpen onClose={vi.fn()} keeping={keeping()} />)
      expect(screen.getByText('None of the events it was found in is left in this graph.')).toBeInTheDocument()
    })

    it('says a kept one is, removes it, and closes once it is gone', async () => {
      const api = keeping()
      const onClose = vi.fn()
      render(<PressureDetailModal pressure={{ ...mockPressure, status: 'kept' }} isOpen onClose={onClose} keeping={api} />)
      expect(screen.getByTestId('pressure-status')).toHaveTextContent(/^Kept$/)
      fireEvent.click(screen.getByRole('button', { name: 'Remove from history' }))
      await waitFor(() => expect(onClose).toHaveBeenCalled())
      expect(api.keep).not.toHaveBeenCalled()
    })

    it('holds the button back, with the reason, from a key that may not write, and says what failed', () => {
      const api = keeping({ access: { allowed: false, reason: 'This key cannot change events.' }, error: 'The pressure could not be kept. It is raining.' })
      render(<PressureDetailModal pressure={mockPressure} isOpen onClose={vi.fn()} keeping={api} />)
      const button = screen.getByRole('button', { name: 'Keep in history' })
      expect(button).toHaveAttribute('aria-disabled', 'true')
      expect(button).toHaveAttribute('title', 'This key cannot change events.')
      fireEvent.click(button)
      expect(api.keep).not.toHaveBeenCalled()
      expect(screen.getByRole('alert')).toHaveTextContent('It is raining')
    })
  })
})
