import { act, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { BranchMergeModal } from './BranchMergeModal'
import { renderWithProviders } from '@/test/utils'
import { READS, setBrowserKey } from '@/test/browserKey'
import { apiClient } from '@/services/api'
import { BULK_WRITE_EVENT } from '@/services/bulkWrites'
import type { Graph, MergeConflict } from '@/types'
import { storedCalendarSet } from '@althistory/calendar'

vi.mock('@/services/api', () => ({
  apiClient: {
    graphs: {
      mergeDetailed: vi.fn(),
      rollback: vi.fn(),
      getById: vi.fn(),
      update: vi.fn(),
    },
  },
}))

const mergeDetailedMock = vi.mocked(apiClient.graphs.mergeDetailed)
const rollbackMock = vi.mocked(apiClient.graphs.rollback)

const conflict: MergeConflict = {
  entityType: 'event',
  entityId: 'e1',
  targetVersion: {
    id: 'e1',
    description: 'Target version of the landing',
    actor: 'Allied Command',
    target: 'Normandy',
  },
  sourceVersion: {
    id: 'e1',
    description: 'Source version of the landing',
    actor: 'Allied Command',
    target: 'Normandy',
  },
  suggestedResolution: 'keep-target',
}

const secondConflict: MergeConflict = {
  entityType: 'arc',
  entityId: 'a1',
  targetVersion: { id: 'a1', name: 'Baseline arc' },
  sourceVersion: { id: 'a1', name: 'Branch arc' },
  suggestedResolution: 'keep-target',
}

function makeGraph(): Graph {
  return {
    id: 'graph-1',
    name: 'Prime Timeline',
    status: 'active',
    version: 2,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    metadata: { eventCount: 2, arcCount: 1, relationshipCount: 0, pressureCount: 0 },
  }
}

const defaultProps = {
  isOpen: true,
  onClose: vi.fn(),
  targetGraphId: 'graph-1',
  targetGraphName: 'Prime Timeline',
  sourceGraphId: 'graph-2',
  sourceGraphName: 'Halifax Branch',
}

describe('BranchMergeModal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('does not render when closed', () => {
    renderWithProviders(<BranchMergeModal {...defaultProps} isOpen={false} />)
    expect(screen.queryByText('Merge branch')).not.toBeInTheDocument()
  })

  describe('when a new calendar moved the dates of one graph (#177)', () => {
    const refused = (details: object) =>
      Object.assign(new Error('“Halifax Branch” was given another calendar. Give “Prime Timeline” the same calendar first.'), {
        status: 409,
        code: 'MERGE_CALENDARS_DIFFER',
        details,
      })
    const calendar = storedCalendarSet({ epochYear: 1000, eraLabel: 'AR' })

    it('gives the other graph that calendar, its dates as written, and previews again', async () => {
      const onStale = vi.fn()
      mergeDetailedMock
        .mockRejectedValueOnce(refused({ moved: ['graph-2'], calendarFrom: 'graph-2', giveCalendarTo: 'graph-1', keepDates: 'written' }))
        .mockResolvedValueOnce({ success: false, conflicts: [conflict], dryRun: true })
      vi.mocked(apiClient.graphs.getById).mockResolvedValue({ ...makeGraph(), id: 'graph-2', calendar } as Graph)
      vi.mocked(apiClient.graphs.update).mockResolvedValue(makeGraph())
      renderWithProviders(<BranchMergeModal {...defaultProps} onStale={onStale} />)
      fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))

      expect(await screen.findByRole('alert')).toHaveTextContent('Give “Prime Timeline” the same calendar first.')
      expect(screen.getByText(/“Prime Timeline” gets the same calendar, its dates read as they do now/)).toBeInTheDocument()
      const give = screen.getByRole('button', { name: 'Change its calendar and preview' })
      await waitFor(() => expect(give).toHaveFocus())
      fireEvent.click(give)

      await screen.findByTestId('merge-conflict-event:e1')
      expect(vi.mocked(apiClient.graphs.update)).toHaveBeenCalledWith('graph-1', { calendar, keepDates: 'written' })
      expect(onStale).toHaveBeenCalled()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('says why the calendar could not be given, and lets the person try again', async () => {
      mergeDetailedMock.mockRejectedValueOnce(refused({ moved: ['graph-1'], calendarFrom: 'graph-1', giveCalendarTo: 'graph-2', keepDates: 'written' }))
      vi.mocked(apiClient.graphs.getById).mockResolvedValue({ ...makeGraph(), calendar } as Graph)
      vi.mocked(apiClient.graphs.update).mockRejectedValue(
        Object.assign(new Error('“The flood” (Thaw 4): the Reckoning has no month "Thaw".'), { status: 409, code: 'CALENDAR_DATES_NOT_KEPT' })
      )
      renderWithProviders(<BranchMergeModal {...defaultProps} />)
      fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
      const give = await screen.findByRole('button', { name: 'Change its calendar and preview' })
      fireEvent.click(give)
      // Not `disabled` meanwhile, so it keeps the focus; a second press does nothing.
      expect(give).toHaveTextContent('Changing the calendar…')
      expect(give).toBeEnabled()
      expect(give).toHaveFocus()
      fireEvent.click(give)
      expect(vi.mocked(apiClient.graphs.getById)).toHaveBeenCalledTimes(1)
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('has no month "Thaw"'))
      expect(vi.mocked(apiClient.graphs.update).mock.calls[0]![0]).toBe('graph-2')
      expect(screen.getByRole('button', { name: 'Change its calendar and preview' })).toBeEnabled()
      expect(mergeDetailedMock).toHaveBeenCalledTimes(1)
    })
  })

  it('previews conflicts in a dry run and requires a resolution for each', async () => {
    mergeDetailedMock.mockResolvedValueOnce({
      success: false,
      conflicts: [conflict, secondConflict],
      dryRun: true,
    })

    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))

    await screen.findByTestId('merge-conflict-event:e1')
    expect(screen.getByTestId('merge-conflict-arc:a1')).toBeInTheDocument()
    expect(screen.getByText(/2 differences to resolve/)).toBeInTheDocument()
    expect(screen.getByText(/Differs on: description/)).toBeInTheDocument()

    // Unresolved conflicts cannot be committed.
    expect(screen.getByRole('button', { name: 'Merge branch' })).toBeDisabled()

    expect(mergeDetailedMock).toHaveBeenCalledWith('graph-1', {
      sourceGraphId: 'graph-2',
      conflictResolution: 'manual',
      dryRun: true,
    })
  })

  it('commits the selected resolutions keyed as the API expects', async () => {
    mergeDetailedMock
      .mockResolvedValueOnce({ success: false, conflicts: [conflict, secondConflict], dryRun: true })
      .mockResolvedValueOnce({ success: true, graph: makeGraph(), newVersion: 2 })

    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    await screen.findByTestId('merge-conflict-event:e1')

    fireEvent.click(screen.getByRole('button', { name: 'Keep original for all' }))
    const commitButton = screen.getByRole('button', { name: 'Merge branch' })
    await waitFor(() => expect(commitButton).toBeEnabled())
    fireEvent.click(commitButton)

    await screen.findByRole('heading', { name: 'Merged' })
    expect(mergeDetailedMock).toHaveBeenLastCalledWith('graph-1', {
      sourceGraphId: 'graph-2',
      conflictResolution: 'manual',
      manualResolutions: {
        'event:e1': 'keep-target',
        'arc:a1': 'keep-target',
      },
    })
  })

  it('records the per-conflict side the user picked', async () => {
    mergeDetailedMock
      .mockResolvedValueOnce({ success: false, conflicts: [conflict], dryRun: true })
      .mockResolvedValueOnce({ success: true, graph: makeGraph(), newVersion: 2 })

    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    await screen.findByTestId('merge-conflict-event:e1')

    fireEvent.click(screen.getByLabelText('Use branch'))
    fireEvent.click(screen.getByRole('button', { name: 'Merge branch' }))

    await screen.findByRole('heading', { name: 'Merged' })
    expect(mergeDetailedMock).toHaveBeenLastCalledWith('graph-1', {
      sourceGraphId: 'graph-2',
      conflictResolution: 'manual',
      manualResolutions: { 'event:e1': 'keep-source' },
    })
  })

  it('merges straight away when the preview finds no differences', async () => {
    mergeDetailedMock
      .mockResolvedValueOnce({ success: true, dryRun: true, graph: makeGraph() })
      .mockResolvedValueOnce({ success: true, graph: makeGraph(), newVersion: 2 })

    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))

    await screen.findByTestId('merge-summary')
    fireEvent.click(screen.getByRole('button', { name: 'Merge branch' }))

    await screen.findByRole('heading', { name: 'Merged' })
    expect(mergeDetailedMock).toHaveBeenLastCalledWith('graph-1', {
      sourceGraphId: 'graph-2',
      conflictResolution: 'manual',
      manualResolutions: {},
    })
  })

  it('states the consequences the server worked out, deletions included', async () => {
    const change = (entityType: 'event' | 'arc', entityId: string, kind: 'added' | 'modified' | 'deleted', label: string) =>
      ({ entityType, entityId, change: kind, label })
    mergeDetailedMock.mockResolvedValueOnce({
      success: true,
      dryRun: true,
      graph: makeGraph(),
      mode: 'three-way',
      targetVersion: 47,
      sourceVersion: 3,
      changes: [
        change('event', 'e2', 'added', 'Clerks strike'),
        change('event', 'e3', 'added', 'Engine burned'),
        change('arc', 'a2', 'modified', 'The Clerical Age'),
        change('event', 'e9', 'deleted', 'The Engine opens'),
      ],
    })

    renderWithProviders(<BranchMergeModal {...defaultProps} targetGraphName="The Engine Age" sourceGraphName="Clerks Prevail" />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))

    const summary = await screen.findByTestId('merge-summary')
    expect(summary).toHaveTextContent('Merging adds 2 events, changes 1 arc and deletes 1 event in “The Engine Age”.')
    expect(summary).not.toHaveTextContent('Nothing in')
    expect(summary).toHaveTextContent('This creates version 48; version 47 stays in Version history and can be restored.')
    // The deletion is first, in a list that is open because of it.
    const list = screen.getByTestId('merge-changes')
    expect(list.firstElementChild).toHaveTextContent('DeletedThe Engine opens (event)')
    expect(list.closest('details')).toHaveAttribute('open')

    // Nothing to pick, so no conflict instructions or controls.
    expect(screen.queryByText(/to resolve/)).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Keep original')).not.toBeInTheDocument()
  })

  it('offers no merge when the baseline has it all already', async () => {
    mergeDetailedMock.mockResolvedValueOnce({ success: true, dryRun: true, upToDate: true, changes: [], targetVersion: 4, sourceVersion: 2 })
    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    expect(await screen.findByTestId('merge-summary')).toHaveTextContent('there is nothing to merge')
    expect(screen.queryByRole('button', { name: 'Merge branch' })).not.toBeInTheDocument()
  })

  it('shows what the server warns of', async () => {
    mergeDetailedMock.mockResolvedValueOnce({
      success: true,
      dryRun: true,
      mode: 'two-way',
      changes: [],
      warnings: [{ code: 'CALENDAR_MISMATCH', message: 'The two graphs keep different world calendars.' }],
    })
    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    expect(await screen.findByRole('note')).toHaveTextContent('different world calendars')
  })

  it('sends the versions it previewed; if either moved, shows the merge as it is now and keeps the answers that still hold', async () => {
    const changed = { ...secondConflict, sourceVersion: { id: 'a1', name: 'Branch arc, renamed' } }
    const onStale = vi.fn()
    mergeDetailedMock
      .mockResolvedValueOnce({ success: false, dryRun: true, conflicts: [conflict, secondConflict], changes: [], targetVersion: 5, sourceVersion: 2 })
      // Worked out with the answers sent, one of which no longer holds.
      .mockResolvedValueOnce({
        success: false,
        stale: true,
        conflicts: [conflict, changed],
        changes: [{ entityType: 'arc', entityId: 'a1', change: 'modified', label: 'Branch arc, renamed' }],
        targetVersion: 5,
        sourceVersion: 3,
      })
      .mockResolvedValueOnce({ success: false, dryRun: true, conflicts: [conflict, changed], changes: [], targetVersion: 5, sourceVersion: 3 })
      .mockResolvedValueOnce({ success: true, graph: makeGraph(), newVersion: 6 })
    renderWithProviders(<BranchMergeModal {...defaultProps} onStale={onStale} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    await screen.findByTestId('merge-conflict-event:e1')
    fireEvent.click(screen.getByRole('button', { name: 'Use branch for all' }))
    fireEvent.click(screen.getByRole('button', { name: 'Merge branch' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Nothing was merged')
    expect(onStale).toHaveBeenCalledTimes(1)
    expect(mergeDetailedMock.mock.calls[1]![1]).toMatchObject({ expectedTargetVersion: 5, expectedSourceVersion: 2 })
    expect(mergeDetailedMock.mock.calls[2]![1]).toEqual({ sourceGraphId: 'graph-2', conflictResolution: 'manual', dryRun: true })
    expect(screen.queryByTestId('merge-changes')).not.toBeInTheDocument()
    expect(screen.getByTestId('merge-summary')).toHaveTextContent('Nothing changes in “Prime Timeline” but what you choose below.')
    expect(screen.getByText('1 of 2 resolved')).toBeInTheDocument()
    expect(within(screen.getByTestId('merge-conflict-event:e1')).getByLabelText('Use branch')).toBeChecked()
    const arc = within(screen.getByTestId('merge-conflict-arc:a1'))
    expect(arc.getByLabelText('Use branch')).not.toBeChecked()

    fireEvent.click(arc.getByLabelText('Keep original'))
    fireEvent.click(screen.getByRole('button', { name: 'Merge branch' }))
    await screen.findByRole('heading', { name: 'Merged' })
    expect(mergeDetailedMock.mock.calls[3]![1]).toMatchObject({ expectedTargetVersion: 5, expectedSourceVersion: 3 })
  })

  it('says what the merge does with the answers once each has one, and drops that when one changes', async () => {
    const deletes = { entityType: 'event' as const, entityId: 'e1', change: 'modified' as const, label: 'The landing' }
    mergeDetailedMock
      .mockResolvedValueOnce({ success: false, dryRun: true, conflicts: [conflict, secondConflict], changes: [], targetVersion: 5, sourceVersion: 2 })
      .mockResolvedValueOnce({ success: true, dryRun: true, conflicts: [conflict, secondConflict], changes: [deletes], targetVersion: 5, sourceVersion: 2 })
      .mockReturnValue(new Promise(() => {}))
    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    const event = within(await screen.findByTestId('merge-conflict-event:e1'))
    fireEvent.click(event.getByLabelText('Use branch'))
    fireEvent.click(within(screen.getByTestId('merge-conflict-arc:a1')).getByLabelText('Keep original'))
    await waitFor(() =>
      expect(screen.getByTestId('merge-summary')).toHaveTextContent('With your choices, merging changes 1 event in “Prime Timeline”.')
    )
    expect(mergeDetailedMock.mock.calls[1]![1]).toMatchObject({
      dryRun: true,
      manualResolutions: { 'event:e1': 'keep-source', 'arc:a1': 'keep-target' },
    })
    expect(screen.queryByText('Counting your choices…')).not.toBeInTheDocument()
    fireEvent.click(event.getByLabelText('Keep original'))
    expect(screen.getByTestId('merge-summary')).not.toHaveTextContent('With your choices')
    expect(screen.getByText('Counting your choices…')).toBeInTheDocument()
  })

  describe('when a graph changed since the preview, or a preview fails', () => {
    const change = (label: string) => ({ entityType: 'event' as const, entityId: label, change: 'added' as const, label })
    const plain = { success: false, dryRun: true, conflicts: [conflict], changes: [change('Before')], targetVersion: 5, sourceVersion: 2 }
    const now = { ...plain, changes: [change('Now, one'), change('Now, two')], sourceVersion: 3 }
    const withAnswers = { ...plain, success: true, changes: [change('One'), change('Two'), change('Three')] }
    const isDryRunWithAnswers = (body: { dryRun?: boolean; manualResolutions?: object }) => body.dryRun && body.manualResolutions

    /** Previewed and answered, with the summary that counts the answers there. */
    const answered = async () => {
      mergeDetailedMock.mockImplementation(async (_id, body) => (isDryRunWithAnswers(body) ? withAnswers : plain))
      renderWithProviders(<BranchMergeModal {...defaultProps} />)
      fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
      await screen.findByTestId('merge-conflict-event:e1')
      fireEvent.click(screen.getByRole('button', { name: 'Use branch for all' }))
      await waitFor(() => expect(screen.getByTestId('merge-summary')).toHaveTextContent('With your choices, merging adds 3 events'))
    }

    it('does not show the summary from before the change as the merge as it is now, and says when the new one cannot be loaded', async () => {
      await answered()
      let failing = true
      mergeDetailedMock.mockImplementation(async (_id, body) => {
        if (!body.dryRun) return { ...plain, stale: true }
        if (!isDryRunWithAnswers(body)) return now
        if (failing) throw new Error('boom')
        return { ...withAnswers, changes: [change('One')], sourceVersion: 3 }
      })
      fireEvent.click(screen.getByRole('button', { name: 'Merge branch' }))
      expect(await screen.findByText(/This is the merge as it would be now/)).toBeInTheDocument()
      const summary = screen.getByTestId('merge-summary')
      expect(summary).not.toHaveTextContent('With your choices, merging')
      expect(summary).toHaveTextContent('Merging adds 2 events in “Prime Timeline”.')

      await waitFor(() =>
        expect(summary).toHaveTextContent('What the merge does with your choices could not be loaded. This is the merge without them.')
      )
      failing = false
      fireEvent.click(within(summary).getByRole('button', { name: 'Try again' }))
      expect(screen.getByRole('heading', { name: 'What the merge does' })).toHaveFocus()
      await waitFor(() => expect(summary).toHaveTextContent('With your choices, merging adds 1 event in'))
      expect(within(summary).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
    })

    it('says when a graph changed before the choices could be counted, and previews again keeping them', async () => {
      let moved = true
      mergeDetailedMock.mockImplementation(async (_id, body) =>
        isDryRunWithAnswers(body) ? (moved ? { ...plain, stale: true } : withAnswers) : plain
      )
      renderWithProviders(<BranchMergeModal {...defaultProps} />)
      fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
      await screen.findByTestId('merge-conflict-event:e1')
      fireEvent.click(screen.getByRole('button', { name: 'Use branch for all' }))
      expect(
        await screen.findByText('“Prime Timeline” or “Halifax Branch” changed since this preview, so it does not count your choices.')
      ).toBeInTheDocument()
      moved = false
      fireEvent.click(screen.getByRole('button', { name: 'Preview again' }))
      await waitFor(() => expect(screen.getByTestId('merge-summary')).toHaveTextContent('With your choices, merging adds 3 events'))
      expect(screen.getByLabelText('Use branch')).toBeChecked()
    })

    it('says that nothing was merged when the preview after a refusal fails, and tries again with the choices kept', async () => {
      await answered()
      fireEvent.click(screen.getByLabelText('Combine fields'))
      fireEvent.change(screen.getByLabelText('Custom value for description'), { target: { value: 'Mine' } })
      let failing = true
      mergeDetailedMock.mockImplementation(async (_id, body) => {
        if (!body.dryRun) return { ...plain, stale: true }
        if (failing) throw new Error('boom')
        return isDryRunWithAnswers(body) ? { ...withAnswers, sourceVersion: 3 } : now
      })
      fireEvent.click(screen.getByRole('button', { name: 'Merge branch' }))
      const lost =
        'Nothing was merged: “Prime Timeline” or “Halifax Branch” changed since the preview. The merge as it would be now could not be loaded (boom). Your choices are kept.'
      expect(await screen.findByText(lost)).toBeInTheDocument()
      // Not the preview from before, nor a merge on the strength of it.
      expect(screen.queryByRole('heading', { name: 'What the merge does' })).not.toBeInTheDocument()
      expect(screen.queryByTestId('merge-changes')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Merge branch' })).not.toBeInTheDocument()
      await waitFor(() => expect(screen.getByRole('button', { name: 'Try again' })).toHaveFocus())

      // Failing once more says the same.
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
      expect(await screen.findByText(lost)).toBeInTheDocument()

      failing = false
      fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
      expect(await screen.findByText(/^Nothing was merged: .* This is the merge as it would be now/)).toBeInTheDocument()
      await waitFor(() => expect(screen.getByRole('heading', { name: 'What the merge does' })).toHaveFocus())
      expect(screen.getByLabelText('Combine fields')).toBeChecked()
      expect(screen.getByLabelText('Custom value for description')).toHaveValue('Mine')

      mergeDetailedMock.mockResolvedValue({ success: true, graph: makeGraph(), newVersion: 6 })
      fireEvent.click(screen.getByRole('button', { name: 'Merge branch' }))
      await screen.findByRole('heading', { name: 'Merged' })
      expect(mergeDetailedMock.mock.lastCall![1]).toMatchObject({
        expectedSourceVersion: 3,
        manualResolutions: { 'event:e1': { strategy: 'merged', value: { description: 'Mine' } } },
      })
    })
  })

  it('moves the focus to the preview, then to the outcome', async () => {
    mergeDetailedMock
      .mockResolvedValueOnce({ success: true, dryRun: true, conflicts: [], changes: [], targetVersion: 5, sourceVersion: 2 })
      .mockResolvedValueOnce({ success: true, graph: makeGraph(), newVersion: 6 })
    renderWithProviders(<BranchMergeModal {...defaultProps} presentation="inline" />)
    expect(screen.getByRole('heading', { name: 'Merge branch' })).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'What the merge does' })).toHaveFocus())
    expect(screen.getByTestId('merge-summary')).toHaveAttribute('role', 'status')
    fireEvent.click(screen.getByRole('button', { name: 'Merge branch' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Merged' })).toHaveFocus())
  })

  it('says once what is wrong with a date it cannot read', async () => {
    const at = (year: number) => ({ id: 'e1', description: 'Landing', timestamp: `${year}-01-01T00:00:00.000Z` })
    const calendar = storedCalendarSet({ epochYear: 1000, eraLabel: 'AR' })
    mergeDetailedMock.mockResolvedValueOnce({
      success: false,
      dryRun: true,
      conflicts: [{ ...conflict, targetVersion: at(1850), sourceVersion: at(1860) }],
    })
    renderWithProviders(<BranchMergeModal {...defaultProps} calendars={{ baseline: calendar, counterfactual: calendar }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    fireEvent.click(await screen.findByLabelText('Combine fields'))
    const date = screen.getByLabelText('Custom value for date')
    fireEvent.change(date, { target: { value: 'whenever' } })
    fireEvent.blur(date)
    expect(date).toHaveAccessibleDescription()
    expect(date.parentElement!.parentElement!.querySelectorAll('p')).toHaveLength(1)
  })

  it('answers for all clear what was found wrong with the answers before', async () => {
    mergeDetailedMock.mockResolvedValueOnce({
      success: false,
      dryRun: true,
      conflicts: [conflict],
      anomalies: [{ type: 'causal_cycle', message: 'Causal cycle detected' }],
    })
    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    await screen.findByText(/Causal cycle detected/)
    fireEvent.click(screen.getByRole('button', { name: 'Keep original for all' }))
    expect(screen.queryByText(/Causal cycle detected/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Merge branch' })).toBeEnabled()
  })

  it('puts an edit against a deletion as a choice of the two, with what rests on it', async () => {
    mergeDetailedMock.mockResolvedValueOnce({
      success: false,
      dryRun: true,
      conflicts: [
        { ...conflict, sourceVersion: null, reason: 'source-deleted' },
        {
          entityType: 'event',
          entityId: 'e7',
          targetVersion: null,
          sourceVersion: { id: 'e7', description: 'The Bank opens' },
          reason: 'target-deleted',
          dependents: [{ entityType: 'relationship', entityId: 'l1' }],
          suggestedResolution: 'keep-target',
        },
      ],
    } as never)
    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    const first = within(await screen.findByTestId('merge-conflict-event:e1'))
    expect(first.getByText('Deleted in the branch, but changed in the original since they last matched.')).toBeInTheDocument()
    expect(first.getAllByRole('radio')).toHaveLength(2)
    expect(first.getByLabelText('Delete it, as the branch did')).toBeInTheDocument()
    const second = within(screen.getByTestId('merge-conflict-event:e7'))
    expect(second.getByText('Deleted in the original, but the branch has since given it 1 causal link.')).toBeInTheDocument()
    expect(second.getByLabelText('Bring it back from the branch')).toBeInTheDocument()
  })

  it('calls events, links and what a refusal mentions by their names, not their ids', async () => {
    mergeDetailedMock.mockResolvedValueOnce({
      success: false,
      dryRun: true,
      conflicts: [
        {
          entityType: 'relationship',
          entityId: 'rel_1',
          targetVersion: { id: 'rel_1', cause_event_id: 'evt_1', effect_event_id: 'evt_2', weight: 0.5 },
          sourceVersion: { id: 'rel_1', cause_event_id: 'evt_1', effect_event_id: 'evt_2', weight: 0.8 },
          suggestedResolution: 'keep-target',
        },
      ],
      anomalies: [{ type: 'temporal_inversion', message: "Event 'evt_2' is before evt_1" }],
    })
    renderWithProviders(
      <BranchMergeModal
        {...defaultProps}
        targetData={{ events: [{ id: 'evt_1', description: 'Rain' }], arcs: [] }}
        sourceData={{ events: [{ id: 'evt_2', description: 'Flood' }], arcs: [] }}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    expect(within(await screen.findByTestId('merge-conflict-relationship:rel_1')).getByText('Rain → Flood')).toBeInTheDocument()
    expect(screen.getByText(/Event “Flood” is before “Rain”/)).toBeInTheDocument()
  })

  it('starts each combined field on the side that changed it, and refuses a date or number it cannot use', async () => {
    const base = { id: 'e1', description: 'Landing', actor: 'A', target: 'N', timestamp: '1944-06-06T00:00:00.000Z', metadata: {} }
    mergeDetailedMock
      .mockResolvedValueOnce({
        success: false,
        dryRun: true,
        conflicts: [
          {
            entityType: 'event',
            entityId: 'e1',
            baseVersion: base,
            targetVersion: { ...base, actor: 'Allied Command' },
            sourceVersion: { ...base, timestamp: '1944-07-01T00:00:00.000Z', metadata: { datePrecision: 'month' } },
            reason: 'both-changed',
            suggestedResolution: 'keep-target',
          },
        ],
      })
      .mockResolvedValueOnce({ success: true, graph: makeGraph(), newVersion: 2 })
    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    await screen.findByText('Differs on: actor, date')
    fireEvent.click(screen.getByLabelText('Combine fields'))

    // The month reads as a month, not as its first day.
    expect(screen.getByRole('button', { name: 'Branch: Jul 1944' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Original: Allied Command' })).toHaveAttribute('aria-pressed', 'true')
    const merge = screen.getByRole('button', { name: 'Merge branch' })
    expect(merge).toBeEnabled()

    const date = screen.getByLabelText('Custom value for date')
    fireEvent.change(date, { target: { value: '' } })
    expect(date).toHaveAttribute('aria-invalid', 'true')
    expect(merge).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Branch: Jul 1944' }))
    fireEvent.change(screen.getByLabelText('Custom value for actor'), { target: { value: '  ' } })
    expect(screen.getByText('The actor can’t be blank.')).toBeInTheDocument()
    expect(merge).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Original: Allied Command' }))
    fireEvent.click(merge)

    await screen.findByRole('heading', { name: 'Merged' })
    expect(mergeDetailedMock.mock.calls[1]![1].manualResolutions).toEqual({
      'event:e1': {
        strategy: 'merged',
        value: { ...base, actor: 'Allied Command', timestamp: '1944-07-01T00:00:00.000Z', metadata: { datePrecision: 'month' } },
      },
    })
  })

  it('keeps combined answers, and what was refused, when the merge is refused', async () => {
    const refused = { type: 'temporal_inversion' as const, message: 'The effect is before its cause' }
    mergeDetailedMock
      .mockResolvedValueOnce({ success: false, conflicts: [conflict], dryRun: true })
      .mockResolvedValueOnce({ success: false, conflicts: [{ ...conflict }], anomalies: [refused] })
    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    await screen.findByTestId('merge-conflict-event:e1')
    fireEvent.click(screen.getByLabelText('Combine fields'))
    fireEvent.change(screen.getByLabelText('Custom value for description'), { target: { value: 'Mine' } })
    fireEvent.click(screen.getByRole('button', { name: 'Merge branch' }))
    await screen.findByText(/would leave the history inconsistent \(1\)/)
    expect(screen.getByLabelText('Custom value for description')).toHaveValue('Mine')
  })

  it('says which merged records the app cannot show', async () => {
    mergeDetailedMock
      .mockResolvedValueOnce({ success: true, dryRun: true })
      .mockResolvedValueOnce({
        success: true,
        newVersion: 1,
        rebuild: { skipped: [{ type: 'event', id: 'e4', reason: 'it has no date' }] },
      } as never)
    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    await screen.findByTestId('merge-summary')
    fireEvent.click(screen.getByRole('button', { name: 'Merge branch' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('1 record of the merged version cannot be shown in the app:e4: it has no date')
    // The first version made over none still has one to go back to.
    expect(screen.getByRole('button', { name: 'Restore version 0' })).toBeInTheDocument()
  })

  it('says how many records differ when there are conflicts', async () => {
    mergeDetailedMock.mockResolvedValueOnce({ success: false, conflicts: [conflict, secondConflict], dryRun: true })

    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))

    const summary = await screen.findByTestId('merge-summary')
    expect(summary).toHaveTextContent('2 records exist in both and differ; choose below which version to keep.')
    // Without a readable head version the copy does not invent numbers.
    expect(summary).toHaveTextContent('This creates a new version; the current one stays in Version history')
  })

  it('restores the version the merge replaced, after confirming', async () => {
    const onRestored = vi.fn()
    mergeDetailedMock
      .mockResolvedValueOnce({ success: true, dryRun: true, graph: makeGraph() })
      .mockResolvedValueOnce({ success: true, graph: makeGraph(), newVersion: 48 })
    // A rollback commits a new version (49) with version 47's content
    rollbackMock.mockResolvedValueOnce({ ...makeGraph(), restoredAsVersion: 49 })

    renderWithProviders(<BranchMergeModal {...defaultProps} onRestored={onRestored} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    await screen.findByTestId('merge-summary')
    fireEvent.click(screen.getByRole('button', { name: 'Merge branch' }))

    expect(await screen.findByTestId('merge-outcome')).toHaveTextContent(
      '“Prime Timeline” is now at version 48.'
    )

    fireEvent.click(screen.getByRole('button', { name: 'Restore version 47' }))
    // Asking is not restoring.
    expect(rollbackMock).not.toHaveBeenCalled()
    expect(screen.getByText(/Restore “Prime Timeline” to version 47\? This undoes the merge/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Yes, restore version 47' }))

    await screen.findByRole('heading', { name: 'Merge undone' })
    expect(screen.getByRole('status')).toHaveTextContent(
      '“Prime Timeline” has the content of version 47 again, saved as version 49. The merged version 48 is still in Version history'
    )
    expect(rollbackMock).toHaveBeenCalledWith('graph-1', 47)
    expect(onRestored).toHaveBeenCalledWith(47)
  })

  it('holds the preview, the merge and the restore back from a key that may not change graphs (#178)', async () => {
    mergeDetailedMock
      .mockResolvedValueOnce({ success: true, dryRun: true, graph: makeGraph() })
      .mockResolvedValueOnce({ success: true, graph: makeGraph(), newVersion: 48 })
    /** Pressed with a key for reading, which does nothing and says why, then with one that may. */
    const press = (name: string) => {
      act(() => setBrowserKey(READS))
      const button = screen.getByRole('button', { name })
      expect(button).toHaveAttribute('aria-disabled', 'true')
      expect(button).toHaveAttribute('title', expect.stringContaining('write:graphs'))
      fireEvent.click(button)
      act(() => setBrowserKey(null))
    }
    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    press('Preview merge')
    expect(mergeDetailedMock).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    await screen.findByTestId('merge-summary')
    press('Merge branch')
    expect(mergeDetailedMock).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Merge branch' }))
    await screen.findByTestId('merge-outcome')
    press('Restore version 47')
    fireEvent.click(screen.getByRole('button', { name: 'Restore version 47' }))
    press('Yes, restore version 47')
    expect(rollbackMock).not.toHaveBeenCalled()
  })

  it('keeps the merge when the restore is cancelled', async () => {
    mergeDetailedMock
      .mockResolvedValueOnce({ success: true, dryRun: true, graph: makeGraph() })
      .mockResolvedValueOnce({ success: true, graph: makeGraph(), newVersion: 48 })

    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    await screen.findByTestId('merge-summary')
    fireEvent.click(screen.getByRole('button', { name: 'Merge branch' }))
    await screen.findByTestId('merge-outcome')

    fireEvent.click(screen.getByRole('button', { name: 'Restore version 47' }))
    // Each button goes when pressed: the focus goes on to what took its place.
    expect(screen.getByRole('group', { name: /^Restore “Prime Timeline” to version 47\?/ })).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Keep the merge' }))

    expect(rollbackMock).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Restore version 47' })).toHaveFocus()
  })

  it('reports a failed restore and lets the user try again', async () => {
    mergeDetailedMock
      .mockResolvedValueOnce({ success: true, dryRun: true, graph: makeGraph() })
      .mockResolvedValueOnce({ success: true, graph: makeGraph(), newVersion: 48 })
    rollbackMock.mockRejectedValueOnce(new Error('version not found'))

    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    await screen.findByTestId('merge-summary')
    fireEvent.click(screen.getByRole('button', { name: 'Merge branch' }))
    await screen.findByTestId('merge-outcome')
    fireEvent.click(screen.getByRole('button', { name: 'Restore version 47' }))
    fireEvent.click(screen.getByRole('button', { name: 'Yes, restore version 47' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not restore version 47: version not found')
    expect(screen.getByRole('button', { name: 'Yes, restore version 47' })).toBeEnabled()
  })

  it('is a labelled modal dialog that closes on Escape', () => {
    const onClose = vi.fn()
    renderWithProviders(<BranchMergeModal {...defaultProps} onClose={onClose} />)

    expect(screen.getByRole('dialog', { name: 'Merge branch' })).toHaveAttribute('aria-modal', 'true')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('surfaces an analysis failure instead of staying in the spinner', async () => {
    mergeDetailedMock.mockRejectedValueOnce(new Error('graph not found'))
    renderWithProviders(<BranchMergeModal {...defaultProps} />)

    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('graph not found')
    expect(screen.getByRole('button', { name: 'Preview merge' })).toBeInTheDocument()
  })

  it('takes an empty answer to a preview as an error, and asks once', async () => {
    mergeDetailedMock.mockResolvedValue(undefined as never)
    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The server’s answer was empty')
    expect(screen.getByRole('button', { name: 'Preview merge' })).toBeEnabled()
    expect(mergeDetailedMock).toHaveBeenCalledTimes(1)
  })

  describe('on a large graph (#171)', () => {
    const clean = { success: true, dryRun: true, conflicts: [], changes: [], targetVersion: 4, sourceVersion: 1, upToDate: false }
    const noAnswer = Object.assign(new Error('The server did not answer in time.'), { status: 0, code: 'TIMEOUT' })

    it('says that it is still working when the preview takes long', async () => {
      vi.useFakeTimers()
      try {
        mergeDetailedMock.mockReturnValueOnce(new Promise(() => undefined))
        renderWithProviders(<BranchMergeModal {...defaultProps} />)
        fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
        expect(screen.getByRole('status')).toHaveTextContent('Checking what the merge would change…')
        expect(screen.queryByText(/Still working/)).not.toBeInTheDocument()
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5000)
        })
        expect(screen.getByRole('status')).toHaveTextContent(/Still working\. Large graphs can take a minute/)
      } finally {
        vi.useRealTimers()
      }
    })

    const mergeUnheard = async (then: object | Error) => {
      const onMerged = vi.fn()
      mergeDetailedMock.mockResolvedValueOnce(clean).mockRejectedValueOnce(noAnswer)
      if (then instanceof Error) mergeDetailedMock.mockRejectedValueOnce(then)
      else mergeDetailedMock.mockResolvedValueOnce(then as never)
      renderWithProviders(<BranchMergeModal {...defaultProps} onMerged={onMerged} />)
      fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Merge branch' }))
      await waitFor(() => expect(mergeDetailedMock).toHaveBeenCalledTimes(3))
      expect(mergeDetailedMock.mock.calls[2]![1]).toMatchObject({ dryRun: true })
      return onMerged
    }

    it('finds out whether a merge it had no answer to was made: it was', async () => {
      const heard = vi.fn()
      window.addEventListener(BULK_WRITE_EVENT, heard, { once: true })
      const onMerged = await mergeUnheard({ ...clean, upToDate: true, targetVersion: 5 })
      expect(await screen.findByRole('heading', { name: 'Merged' })).toBeInTheDocument()
      // The edit history is told, as by the answer that was lost.
      expect((heard.mock.calls[0]![0] as CustomEvent).detail).toEqual({ what: 'Merged a graph into this one', graphId: defaultProps.targetGraphId, saidThere: true })
      expect(screen.getByTestId('merge-summary')).toHaveTextContent('The merge was made')
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Merge branch' })).not.toBeInTheDocument()
      expect(onMerged).toHaveBeenCalledTimes(1)
    })

    it('finds out whether a merge it had no answer to was made: it was not', async () => {
      const onMerged = await mergeUnheard(clean)
      expect(await screen.findByRole('alert')).toHaveTextContent('the merge has not been made')
      expect(screen.getByRole('button', { name: 'Merge branch' })).toBeEnabled()
      expect(onMerged).not.toHaveBeenCalled()
    })

    it('does not say that the merge was not made while a change to the graph still runs (#193)', async () => {
      const busy = Object.assign(new Error('busy'), { status: 503, code: 'GRAPH_BUSY', details: { retryAfterSeconds: 0.2 } })
      const onMerged = await mergeUnheard(busy)
      expect(mergeDetailedMock.mock.calls[2]![1]).toMatchObject({ dryRun: true, afterWrites: true })
      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent(/a change to .* is still running: it may be the merge/)
      expect(alert).not.toHaveTextContent('has not been made')
      expect(screen.getByRole('status')).toHaveTextContent('Finding out whether the merge was made…')
      mergeDetailedMock.mockResolvedValueOnce({ ...clean, upToDate: true, targetVersion: 5 })
      expect(await screen.findByRole('heading', { name: 'Merged' })).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(onMerged).toHaveBeenCalledTimes(1)
    })

    it('stops asking what became of a merge once it is closed', async () => {
      const busy = Object.assign(new Error('busy'), { status: 503, code: 'GRAPH_BUSY', details: { retryAfterSeconds: 0.05 } })
      await mergeUnheard(busy)
      cleanup()
      // On a slow machine it may have asked again before it was closed.
      const asked = mergeDetailedMock.mock.calls.length
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(mergeDetailedMock).toHaveBeenCalledTimes(asked)
    })

    it('does not say that nothing was merged while it cannot know', async () => {
      await mergeUnheard(noAnswer)
      const alert = await screen.findByRole('alert')
      await waitFor(() => expect(alert).toHaveTextContent('it is not known yet whether the merge was made'))
      expect(alert).not.toHaveTextContent(/nothing was/i)
      mergeDetailedMock.mockResolvedValueOnce({ ...clean, upToDate: true, targetVersion: 5 })
      fireEvent.click(await screen.findByRole('button', { name: 'Check again' }))
      expect(await screen.findByRole('heading', { name: 'Merged' })).toBeInTheDocument()
    })
  })

  it('supports harmonized compromise with field-level overrides', async () => {
    mergeDetailedMock
      .mockResolvedValueOnce({ success: false, conflicts: [conflict], dryRun: true })
      .mockResolvedValueOnce({ success: true, graph: makeGraph(), newVersion: 2 })

    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    await screen.findByTestId('merge-conflict-event:e1')

    fireEvent.click(screen.getByLabelText('Combine fields'))

    // Field-level picker appears
    expect(screen.getByRole('heading', { name: 'Choose each field' })).toBeInTheDocument()
    const baselineBtn = screen.getByRole('button', { name: /Original: Target version of the landing/ })
    fireEvent.click(baselineBtn)

    fireEvent.click(screen.getByRole('button', { name: 'Merge branch' }))
    await screen.findByRole('heading', { name: 'Merged' })

    expect(mergeDetailedMock).toHaveBeenLastCalledWith('graph-1', {
      sourceGraphId: 'graph-2',
      conflictResolution: 'manual',
      manualResolutions: {
        'event:e1': {
          strategy: 'merged',
          value: {
            id: 'e1',
            actor: 'Allied Command',
            target: 'Normandy',
            description: 'Target version of the landing',
          },
        },
      },
    })
  })

  it('accepts a value of the user\'s own for a field', async () => {
    mergeDetailedMock
      .mockResolvedValueOnce({ success: false, conflicts: [conflict], dryRun: true })
      .mockResolvedValueOnce({ success: true, graph: makeGraph(), newVersion: 2 })

    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    await screen.findByTestId('merge-conflict-event:e1')

    fireEvent.click(screen.getByLabelText('Combine fields'))
    fireEvent.change(screen.getByLabelText('Custom value for description'), {
      target: { value: 'Neither side exactly' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Merge branch' }))
    await screen.findByRole('heading', { name: 'Merged' })

    expect(mergeDetailedMock).toHaveBeenLastCalledWith('graph-1', {
      sourceGraphId: 'graph-2',
      conflictResolution: 'manual',
      manualResolutions: {
        'event:e1': {
          strategy: 'merged',
          value: expect.objectContaining({ description: 'Neither side exactly' }),
        },
      },
    })
  })

  it('surfaces the server\'s refusal of an unusable merged payload', async () => {
    mergeDetailedMock
      .mockResolvedValueOnce({ success: false, conflicts: [conflict], dryRun: true })
      .mockRejectedValueOnce(
        new Error(
          "The merge was refused: The merged event 'e1' is not usable: timestamp must stay a string"
        )
      )

    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    await screen.findByTestId('merge-conflict-event:e1')

    fireEvent.click(screen.getByLabelText('Combine fields'))
    fireEvent.click(screen.getByRole('button', { name: 'Merge branch' }))

    // The message names the field, so the user knows what to change.
    expect(await screen.findByRole('alert')).toHaveTextContent('timestamp must stay a string')
  })

  it('displays pre-merge anomalies and blocks commit', async () => {
    mergeDetailedMock.mockResolvedValueOnce({
      success: false,
      conflicts: [conflict],
      anomalies: [
        {
          type: 'causal_cycle',
          message: 'Causal cycle detected: e1 -> e2 -> e1',
        },
      ],
      dryRun: true,
    })

    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))

    await screen.findByTestId('merge-conflict-event:e1')
    expect(screen.getByText(/This merge would leave the history inconsistent \(1\)/)).toBeInTheDocument()
    expect(screen.getByText(/Causal cycle detected: e1 -> e2 -> e1/)).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('Keep original'))

    // Changing an answer invalidates the analysis that produced the
    // anomalies, so they are cleared and the commit can be attempted again.
    // The backend re-checks the candidate graph on every commit, so a merge
    // that still has anomalies is refused there with the reason.
    expect(screen.queryByText(/This merge would leave the history inconsistent/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Merge branch' })).not.toBeDisabled()
  })

  it('reflows for a phone-width sheet: conflicts as one list, footer stacked with the primary last', async () => {
    mergeDetailedMock.mockResolvedValueOnce({ success: false, conflicts: [conflict, secondConflict], dryRun: true })
    renderWithProviders(<BranchMergeModal {...defaultProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))

    // Each difference is an item of one rule-separated list, not a card.
    const first = await screen.findByTestId('merge-conflict-event:e1')
    expect(first.tagName).toBe('LI')
    expect(first.parentElement).toBe(screen.getByTestId('merge-conflict-arc:a1').parentElement)
    expect(first.className).not.toContain('border')

    const merge = screen.getByRole('button', { name: 'Merge branch' })
    expect(merge.parentElement?.className).toContain('flex-col')
    expect(merge.parentElement?.lastElementChild).toBe(merge)

    // A field's custom value fills the sheet's width below sm.
    fireEvent.click(screen.getAllByLabelText('Combine fields')[0]!)
    expect(screen.getByLabelText('Custom value for description').className).toContain('w-full')
  })
})
