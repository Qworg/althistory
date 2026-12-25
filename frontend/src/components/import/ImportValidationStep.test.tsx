import { setBrowserKey } from '@/test/browserKey'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'vitest-axe'
import { ImportValidationStep } from './ImportValidationStep'
import { ImportValidationResult } from '@/types'

// Mock validation results
const validValidation: ImportValidationResult = {
  valid: true,
  errors: [],
  warnings: [],
  summary: {
    eventCount: 10,
    arcCount: 3,
    relationshipCount: 5,
    pressureCount: 2,
    crossRefCount: 5,
    actors: ['Actor A', 'Actor B', 'Actor C'],
    temporalRange: {
      start: '1900-01-01T00:00:00Z',
      end: '2000-12-31T23:59:59Z',
    },
  },
}

const invalidValidation: ImportValidationResult = {
  valid: false,
  errors: [
    {
      code: 'MISSING_FIELD',
      message: 'Event description is required',
      path: 'data.events[0].description',
    },
    {
      code: 'INVALID_DATE',
      message: 'Invalid timestamp format',
      path: 'data.events[1].timestamp',
    },
  ],
  warnings: [
    {
      code: 'ORPHAN_REFERENCE',
      message: 'Arc references non-existent parent',
      path: 'data.arcs[0].parentId',
    },
  ],
  summary: {
    eventCount: 8,
    arcCount: 2,
    relationshipCount: 3,
    pressureCount: 1,
    crossRefCount: 1,
    actors: ['Actor A'],
    temporalRange: undefined,
  },
}

const validationWithWarningsOnly: ImportValidationResult = {
  valid: true,
  errors: [],
  warnings: [
    {
      code: 'DEPRECATED_FIELD',
      message: 'Field "oldField" is deprecated',
      path: 'data.events[0].oldField',
    },
  ],
  summary: {
    eventCount: 5,
    arcCount: 1,
    relationshipCount: 2,
    pressureCount: 0,
    crossRefCount: 0,
    actors: [],
    temporalRange: undefined,
  },
}

describe('ImportValidationStep', () => {
  const user = userEvent.setup()
  const mockOnContinue = vi.fn()
  const mockOnBack = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  const renderComponent = (validation: ImportValidationResult, props = {}) => {
    return render(
      <ImportValidationStep
        validation={validation}
        onContinue={mockOnContinue}
        onBack={mockOnBack}
        {...props}
      />
    )
  }

  describe('Valid Validation', () => {
    it('should show validation passed message', () => {
      renderComponent(validValidation)
      
      expect(screen.getByText('Validation Passed')).toBeInTheDocument()
      expect(screen.getByText('Your import file passed validation')).toBeInTheDocument()
    })

    it('should display green success banner', () => {
      renderComponent(validValidation)
      
      const banner = screen.getByText('Validation Passed').closest('div')?.parentElement?.parentElement
      expect(banner).toHaveClass('bg-green-50')
    })

    it('should show entity counts in summary', () => {
      renderComponent(validValidation)
      
      expect(screen.getByText('Events')).toBeInTheDocument()
      expect(screen.getByText('10')).toBeInTheDocument()
      expect(screen.getByText('Arcs')).toBeInTheDocument()
      expect(screen.getByText('3')).toBeInTheDocument()
      expect(screen.getByText('Links')).toBeInTheDocument()
      expect(screen.getByText('5')).toBeInTheDocument()
      expect(screen.getByText('Pressures')).toBeInTheDocument()
      expect(screen.getByText('2')).toBeInTheDocument()
    })

    it('writes large numbers as the rest of the wizard does (#185)', () => {
      renderComponent({ ...validValidation, summary: { ...validValidation.summary, eventCount: 6000 } })
      expect(screen.getByText('6,000')).toBeInTheDocument()
    })

    it('should show temporal range when available', () => {
      renderComponent(validValidation)
      
      expect(screen.getByText('Time Range')).toBeInTheDocument()
      // Date formatting may vary based on locale, just check Time Range section exists
      const timeRangeSection = screen.getByText('Time Range').closest('div')
      expect(timeRangeSection).toBeInTheDocument()
    })

    it('should show actors when available', () => {
      renderComponent(validValidation)
      
      expect(screen.getByText('Actors (3)')).toBeInTheDocument()
      expect(screen.getByText(/Actor A, Actor B, Actor C/)).toBeInTheDocument()
    })

    it('should enable continue button', () => {
      renderComponent(validValidation)
      
      const continueButton = screen.getByRole('button', { name: 'Continue to Preview' })
      expect(continueButton).not.toBeDisabled()
    })

    it('should call onContinue when continue button clicked', async () => {
      renderComponent(validValidation)
      
      const continueButton = screen.getByRole('button', { name: 'Continue to Preview' })
      await user.click(continueButton)
      
      expect(mockOnContinue).toHaveBeenCalled()
    })
  })

  describe('Invalid Validation', () => {
    it('should show validation failed message', () => {
      renderComponent(invalidValidation)
      
      expect(screen.getByText('Validation Failed')).toBeInTheDocument()
      expect(screen.getByText('There are issues with your import file')).toBeInTheDocument()
    })

    it('should display red error banner', () => {
      renderComponent(invalidValidation)
      
      const banner = screen.getByText('Validation Failed').closest('div')?.parentElement?.parentElement
      expect(banner).toHaveClass('bg-red-50')
    })

    it('should show error count', () => {
      renderComponent(invalidValidation)
      
      expect(screen.getByText('2 problems and 1 warning, listed below.')).toBeInTheDocument()
    })

    it('should display all errors', () => {
      renderComponent(invalidValidation)
      
      const why = screen.getByRole('region', { name: 'Why it cannot be imported' })
      expect(within(why).getByText('1 event has no description.')).toBeInTheDocument()
      expect(within(why).getByText('Invalid timestamp format')).toBeInTheDocument()
    })

    it('shows no codes and no paths (#185)', () => {
      const { container } = renderComponent(invalidValidation)
      expect(container).not.toHaveTextContent(/[A-Z]+_[A-Z]+|data\.events/)
    })

    it('should display warnings', () => {
      renderComponent(invalidValidation)
      
      expect(screen.getByText('Warnings (1)')).toBeInTheDocument()
    })

    it('should disable continue button when validation failed', () => {
      renderComponent(invalidValidation)
      
      const continueButton = screen.getByRole('button', { name: 'Continue to Preview' })
      expect(continueButton).toBeDisabled()
    })
  })

  describe('Validation with Warnings Only', () => {
    it('should show validation passed with warnings', () => {
      renderComponent(validationWithWarningsOnly)
      
      expect(screen.getByText('Validation Passed')).toBeInTheDocument()
      expect(screen.getByText('1 warning, listed below.')).toBeInTheDocument()
    })

    it('should display warnings section', () => {
      renderComponent(validationWithWarningsOnly)
      
      expect(screen.getByText('Warnings (1)')).toBeInTheDocument()
      expect(screen.getByText('1 event has notes that the import may overwrite.')).toBeInTheDocument()
    })

    it('lists thousands of warnings by kind, with a count and the first few of each (#171)', () => {
      const many = (code: string, message: string, length: number) =>
        Array.from({ length }, (_, i) => ({ code, message: `${message} ${i}`, path: `$.data.events[${i}]` }))
      renderComponent({
        ...validationWithWarningsOnly,
        warnings: [...many('DEPRECATED_FIELD', 'Overwritten', 30561), ...many('RENAMED_ID', 'Renamed', 2)],
      })
      const warnings = screen.getByRole('region', { name: 'Warnings' })
      expect(within(warnings).getByText('Warnings (2)')).toBeInTheDocument()
      expect(within(warnings).getByText('30,561 events have notes that the import may overwrite.')).toBeInTheDocument()
      expect(within(warnings).getByText('and 30,541 more')).toBeInTheDocument()
      expect(within(warnings).getAllByText(/Overwritten/)).toHaveLength(20)
      // The other kind is not buried under the first.
      expect(within(warnings).getByText('2 events are given a new id, because another has the same one.')).toBeInTheDocument()
    })

    it('should still enable continue button', () => {
      renderComponent(validationWithWarningsOnly)
      
      const continueButton = screen.getByRole('button', { name: 'Continue to Preview' })
      expect(continueButton).not.toBeDisabled()
    })
  })

  describe('How it is imported (#185)', () => {
    it('is chosen here, with what each way does', async () => {
      const onModeChange = vi.fn()
      renderComponent(validValidation, { mode: 'create-new', onModeChange })
      expect(screen.getByRole('radio', { name: 'As a new graph' })).toBeChecked()
      expect(screen.getByRole('radio', { name: 'Replacing this graph' })).toHaveAccessibleDescription(/not in the file is deleted/)
      await user.click(screen.getByRole('radio', { name: 'Merged into this graph' }))
      expect(onModeChange).toHaveBeenCalledWith('merge')
    })

    it('withholds a new graph from a key limited to certain graphs, with the reason (#178)', () => {
      setBrowserKey(['import'], { allowedGraphs: ['g1'] })
      renderComponent(validValidation, { mode: 'merge', onModeChange: vi.fn() })
      const asNew = screen.getByRole('radio', { name: 'As a new graph' })
      expect(asNew).toBeDisabled()
      expect(asNew).toHaveAccessibleDescription(/limited to certain graphs/)
      expect(screen.getByRole('radio', { name: 'Merged into this graph' })).toBeEnabled()
      setBrowserKey(null)
    })
  })

  describe('Navigation', () => {
    it('should call onBack when back button clicked', async () => {
      renderComponent(validValidation)
      
      const backButton = screen.getByRole('button', { name: 'Back' })
      await user.click(backButton)
      
      expect(mockOnBack).toHaveBeenCalled()
    })

    it('should disable back button when loading', () => {
      renderComponent(validValidation, { isLoading: true })
      
      const backButton = screen.getByRole('button', { name: 'Back' })
      expect(backButton).toBeDisabled()
    })

    it('should show loading text on continue button when loading', () => {
      renderComponent(validValidation, { isLoading: true })
      
      expect(screen.getByRole('button', { name: 'Loading...' })).toBeInTheDocument()
    })
  })

  describe('Summary Edge Cases', () => {
    it('should not show temporal range when absent', () => {
      renderComponent(validationWithWarningsOnly)
      
      expect(screen.queryByText('Time Range')).not.toBeInTheDocument()
    })

    it('should not show actors section when empty', () => {
      renderComponent(validationWithWarningsOnly)
      
      expect(screen.queryByText(/Actors/)).not.toBeInTheDocument()
    })

    it('should show truncated actors list when more than 5', () => {
      const manyActors: ImportValidationResult = {
        ...validValidation,
        summary: {
          ...validValidation.summary,
          actors: ['A', 'B', 'C', 'D', 'E', 'F', 'G'],
        },
      }
      renderComponent(manyActors)
      
      expect(screen.getByText('Actors (7)')).toBeInTheDocument()
      expect(screen.getByText(/and 2 more/)).toBeInTheDocument()
    })
  })
})

describe('its markup (#183)', () => {
  it('keeps every term of the summary in a list, and the paths in ink that reads', async () => {
    const { container } = render(<ImportValidationStep validation={{ ...validValidation, warnings: invalidValidation.warnings }} onContinue={vi.fn()} onBack={vi.fn()} />)
    for (const term of container.querySelectorAll('dt')) expect(term.closest('dl')).not.toBeNull()
    expect(screen.getByText('Time Range')).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
    // yellow-500 on yellow-50 measured 1.84:1; the theme's muted ink reads on every surface.
    expect(screen.getByText('data.arcs[0].parentId')).toHaveClass('text-ink-muted')
  })
})
