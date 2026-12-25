import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ImportExecuteStep } from './ImportExecuteStep'
import { ImportResult } from '@/types'

// Mock successful import result
const successfulResult: ImportResult = {
  success: true,
  graphId: 'graph-123',
  graphVersion: 5,
  imported: {
    events: 10,
    arcs: 3,
    relationships: 5,
    pressures: 2,
  },
  skipped: {
    events: 2,
    arcs: 0,
    relationships: 1,
    pressures: 0,
  },
  deleted: {
    events: 0,
    arcs: 0,
    relationships: 0,
    pressures: 0,
  },
  errors: [],
  warnings: [
    { code: 'ORPHAN_REF', message: 'Orphan reference resolved', path: 'arcs[0]' },
  ],
}

const failedResult: ImportResult = {
  success: false,
  graphId: 'graph-123',
  graphVersion: 4,
  imported: {
    events: 0,
    arcs: 0,
    relationships: 0,
    pressures: 0,
  },
  skipped: {
    events: 0,
    arcs: 0,
    relationships: 0,
    pressures: 0,
  },
  deleted: {
    events: 0,
    arcs: 0,
    relationships: 0,
    pressures: 0,
  },
  errors: [
    { code: 'CONSTRAINT_VIOLATION', message: 'Temporal constraint violated', path: 'events[0]' },
    { code: 'DB_ERROR', message: 'Database write failed', path: 'arcs[1]' },
  ],
  warnings: [],
}

describe('ImportExecuteStep', () => {
  const user = userEvent.setup()
  const mockOnExecute = vi.fn()
  const mockOnBack = vi.fn()
  const mockOnComplete = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  const renderComponent = (props = {}) => {
    return render(
      <ImportExecuteStep
        isExecuting={false}
        progress={0}
        result={null}
        error={null}
        onExecute={mockOnExecute}
        onBack={mockOnBack}
        onComplete={mockOnComplete}
        {...props}
      />
    )
  }

  describe('Initial State (Ready to Import)', () => {
    it('should display ready to import header', () => {
      renderComponent()
      
      // There are two "Ready to Import" texts - one in header, one in banner
      const readyTexts = screen.getAllByText('Ready to Import')
      expect(readyTexts.length).toBeGreaterThan(0)
      expect(screen.getByText('Click the button below to start the import process')).toBeInTheDocument()
    })

    it('should show information banner', () => {
      renderComponent()
      
      expect(screen.getByText(/saves it as a new version\. The current state stays in Version history/)).toBeInTheDocument()
    })

    it('says what replacing deletes and where the current state is kept (#180)', async () => {
      renderComponent({
        replaces: {
          graphName: 'The Engine Age',
          deletes: { events: 19, arcs: 4, relationships: 26, pressures: 0 },
          currentVersion: 50,
        },
      })
      expect(screen.getByRole('heading', { name: 'Replace “The Engine Age”?' })).toBeInTheDocument()
      expect(screen.getByText('This deletes 19 events, 4 arcs and 26 links that are not in the file.')).toBeInTheDocument()
      expect(screen.getByText(/The current state stays in Version history \(version 50\)\./)).toBeInTheDocument()
      expect(screen.queryByText(/All validations passed/)).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Start Import' })).not.toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Replace graph' }))
      expect(mockOnExecute).toHaveBeenCalledTimes(1)
    })

    it('warns again after a cancelled replace, which the button would do all the same', () => {
      renderComponent({
        isCancelled: true,
        replaces: {
          graphName: 'The Engine Age',
          deletes: { events: 1, arcs: 0, relationships: 0, pressures: 0 },
          currentVersion: 4,
        },
      })
      expect(screen.getByRole('heading', { name: 'Import Cancelled' })).toBeInTheDocument()
      expect(screen.getByText('This deletes 1 event that is not in the file.')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Replace graph' })).toBeInTheDocument()
    })

    it('names version 0 too: a branch or an imported graph is all in it', () => {
      renderComponent({
        replaces: {
          graphName: 'The Engine Age',
          deletes: { events: 1, arcs: 0, relationships: 0, pressures: 0 },
          currentVersion: 0,
        },
      })
      expect(screen.getByText(/The current state stays in Version history \(version 0\)\./)).toBeInTheDocument()
    })

    it('should show Start Import button', () => {
      renderComponent()
      
      expect(screen.getByRole('button', { name: 'Start Import' })).toBeInTheDocument()
    })

    it('should call onExecute when Start Import clicked', async () => {
      renderComponent()
      
      const startButton = screen.getByRole('button', { name: 'Start Import' })
      await user.click(startButton)
      
      expect(mockOnExecute).toHaveBeenCalled()
    })

    it('should show Back button', () => {
      renderComponent()
      
      expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument()
    })

    it('should call onBack when Back clicked', async () => {
      renderComponent()
      
      const backButton = screen.getByRole('button', { name: 'Back' })
      await user.click(backButton)
      
      expect(mockOnBack).toHaveBeenCalled()
    })
  })

  describe('Executing State', () => {
    it('should display importing header', () => {
      renderComponent({ isExecuting: true })
      
      expect(screen.getByText('Importing...')).toBeInTheDocument()
      expect(screen.getByText('Please wait while your data is being imported')).toBeInTheDocument()
    })

    it('should show progress bar', () => {
      renderComponent({ isExecuting: true, progress: 45 })
      
      expect(screen.getByText('Progress')).toBeInTheDocument()
      expect(screen.getByText('45%')).toBeInTheDocument()
    })

    it('should update progress bar width', () => {
      const { container } = renderComponent({ isExecuting: true, progress: 60 })
      
      const progressBar = container.querySelector('.bg-baseline')
      expect(progressBar).toHaveStyle({ width: '60%' })
    })

    it('should show processing message', () => {
      renderComponent({ isExecuting: true })
      
      expect(screen.getByText('Processing entities...')).toBeInTheDocument()
    })

    it('should disable back button while executing', () => {
      renderComponent({ isExecuting: true })
      
      const backButton = screen.getByRole('button', { name: 'Back' })
      expect(backButton).toBeDisabled()
    })

    it('should not show Start Import button while executing', () => {
      renderComponent({ isExecuting: true })
      
      expect(screen.queryByRole('button', { name: 'Start Import' })).not.toBeInTheDocument()
    })
  })

  describe('Success State', () => {
    it('should display import complete header', () => {
      renderComponent({ result: successfulResult })
      
      expect(screen.getByText('Import Complete')).toBeInTheDocument()
      expect(screen.getByText('Your data has been successfully imported')).toBeInTheDocument()
    })

    it('should show success banner with graph info', () => {
      renderComponent({ result: successfulResult })
      
      expect(screen.getByText('Import Successful')).toBeInTheDocument()
      expect(screen.getByText(/^Saved as version 5 of the open graph\./)).toBeInTheDocument()
      expect(screen.queryByText(/graph-123/)).not.toBeInTheDocument()
    })

    it('should show import summary', () => {
      renderComponent({ result: successfulResult })
      
      expect(screen.getByText('Import Summary')).toBeInTheDocument()
      expect(screen.getByText('Imported')).toBeInTheDocument()
      expect(screen.getByText('Skipped')).toBeInTheDocument()
    })

    it('says how to add causes when the file brought events and no links (#164)', () => {
      const none = { ...successfulResult, imported: { ...successfulResult.imported, relationships: 0 }, skipped: { ...successfulResult.skipped, relationships: 0 } }
      const { rerender } = render(<ImportExecuteStep isExecuting={false} progress={100} error={null} result={none} onExecute={vi.fn()} onBack={vi.fn()} onComplete={vi.fn()} />)
      expect(screen.getByText(/No causes came with these events.*Add cause or Add effect/)).toBeInTheDocument()
      rerender(<ImportExecuteStep isExecuting={false} progress={100} error={null} result={successfulResult} onExecute={vi.fn()} onBack={vi.fn()} onComplete={vi.fn()} />)
      expect(screen.queryByText(/No causes came/)).not.toBeInTheDocument()
    })

    it('should display imported counts', () => {
      renderComponent({ result: successfulResult })
      
      expect(screen.getByText('10 events, 3 arcs, 5 links and 2 pressures')).toBeInTheDocument()
    })

    it('tells what was created from what was updated, one as one (#185)', () => {
      const none = { events: 0, arcs: 0, relationships: 0, pressures: 0 }
      const { container } = renderComponent({
        result: {
          ...successfulResult,
          imported: { ...none, events: 3 },
          created: { ...none, events: 1 },
          updated: { ...none, events: 2 },
          skipped: { ...none, relationships: 1 },
        },
      })
      expect(screen.queryByText('Imported')).not.toBeInTheDocument()
      const said = [...container.querySelectorAll('dl > div')].map((row) => row.textContent)
      expect(said).toEqual(['Created1 event', 'Updated2 events', 'Skipped1 link'])
    })

    it('says before it starts what it will do to the graph, and why it would be refused (#185)', () => {
      const none = { events: 0, arcs: 0, relationships: 0, pressures: 0 }
      const { container } = renderComponent({
        changes: {
          toCreate: { ...none, events: 1 },
          toUpdate: { ...none, events: 2 },
          toDelete: none,
          toSkip: { ...none, arcs: 4 },
          errors: [{ code: 'CAUSAL_PARADOX', message: 'x', path: '$.data.causalRelationships[0]' }],
        },
      })
      const said = [...container.querySelectorAll('dl > div')].map((row) => row.textContent)
      expect(said).toEqual(['To Create1 event', 'To Update2 events', 'Already in the Graph, Kept4 arcs'])
      expect(screen.getByRole('region', { name: 'This import would be refused' })).toHaveTextContent(
        '1 link has a cause that is later than its effect.'
      )
    })

    it('should display warnings when present', () => {
      renderComponent({ result: successfulResult })
      
      expect(screen.getByText('Warnings (1)')).toBeInTheDocument()
      expect(screen.getByText(/^Orphan reference resolved/)).toBeInTheDocument()
    })

    it('should show Done button', () => {
      renderComponent({ result: successfulResult })
      
      expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument()
    })

    it('should call onComplete when Done clicked', async () => {
      renderComponent({ result: successfulResult })
      
      const doneButton = screen.getByRole('button', { name: 'Done' })
      await user.click(doneButton)
      
      expect(mockOnComplete).toHaveBeenCalled()
    })

    it('should show Start Over button', () => {
      renderComponent({ result: successfulResult })
      
      expect(screen.getByRole('button', { name: 'Start Over' })).toBeInTheDocument()
    })

    it('should call onBack when Start Over clicked', async () => {
      renderComponent({ result: successfulResult })
      
      const startOverButton = screen.getByRole('button', { name: 'Start Over' })
      await user.click(startOverButton)
      
      expect(mockOnBack).toHaveBeenCalled()
    })
  })

  describe('Failed State', () => {
    it('should display import failed header', () => {
      renderComponent({ result: failedResult })
      
      // Multiple "Import Failed" texts may exist
      const failedTexts = screen.getAllByText('Import Failed')
      expect(failedTexts.length).toBeGreaterThan(0)
      expect(screen.getByText('There was an error during the import process')).toBeInTheDocument()
    })

    it('should show error banner', () => {
      renderComponent({ result: failedResult })
      
      // Check for the failed banner title
      const failedTexts = screen.getAllByText('Import Failed')
      expect(failedTexts.length).toBeGreaterThan(0)
    })

    it('should display error message when error prop provided', () => {
      renderComponent({ error: 'Network connection lost' })
      
      expect(screen.getByText('Network connection lost')).toBeInTheDocument()
    })

    it('should display detailed errors from result', () => {
      renderComponent({ result: failedResult })
      
      expect(screen.getByText('Database write failed')).toBeInTheDocument()
      expect(screen.queryByText(/CONSTRAINT_VIOLATION/)).not.toBeInTheDocument()
      expect(screen.getByText('Temporal constraint violated')).toBeInTheDocument()
    })

    it('should show Retry Import button', () => {
      renderComponent({ result: failedResult })
      
      expect(screen.getByRole('button', { name: 'Retry Import' })).toBeInTheDocument()
    })

    it('should call onExecute when Retry Import clicked', async () => {
      renderComponent({ result: failedResult })
      
      const retryButton = screen.getByRole('button', { name: 'Retry Import' })
      await user.click(retryButton)
      
      expect(mockOnExecute).toHaveBeenCalled()
    })

    it('offers Back, not Start Over, on failure: the button goes back one step (sixth review)', () => {
      renderComponent({ result: failedResult })
      
      expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Start Over' })).not.toBeInTheDocument()
    })
  })

  describe('Error Only State (no result)', () => {
    it('should show failed state with error message only', () => {
      renderComponent({ error: 'Something went wrong' })
      
      const failedTexts = screen.getAllByText('Import Failed')
      expect(failedTexts.length).toBeGreaterThan(0)
      expect(screen.getByText('Something went wrong')).toBeInTheDocument()
    })

    it('should show Retry Import button', () => {
      renderComponent({ error: 'Something went wrong' })
      
      expect(screen.getByRole('button', { name: 'Retry Import' })).toBeInTheDocument()
    })
  })

  describe('Edge Cases', () => {
    it('should handle result with no warnings', () => {
      const resultNoWarnings = { ...successfulResult, warnings: [] }
      renderComponent({ result: resultNoWarnings })
      
      expect(screen.queryByText(/Warnings \(/)).not.toBeInTheDocument()
    })

    it('should handle result with zero imported counts', () => {
      const resultZeroCounts: ImportResult = {
        ...successfulResult,
        imported: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
      }
      renderComponent({ result: resultZeroCounts })
      
      // Should not show Imported section if all zeros
      expect(screen.getByText('Import Summary')).toBeInTheDocument()
    })

    it('should handle result with zero skipped counts', () => {
      const resultZeroSkipped: ImportResult = {
        ...successfulResult,
        skipped: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
      }
      renderComponent({ result: resultZeroSkipped })
      
      // Should still show summary
      expect(screen.getByText('Import Summary')).toBeInTheDocument()
    })

    it('should show 100% progress at completion', () => {
      renderComponent({ isExecuting: false, progress: 100, result: successfulResult })
      
      // Should show success state, not progress
      expect(screen.getByText('Import Complete')).toBeInTheDocument()
    })
  })
})
