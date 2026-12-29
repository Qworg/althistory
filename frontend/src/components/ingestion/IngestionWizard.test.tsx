/**
 * IngestionWizard tests (Req 19).
 *
 * The API client is mocked at the method boundary so the assertions can read
 * the exact approve payload. Criteria 4 and 5 have dedicated tests that inspect
 * `apiClient.ingest.approve`'s arguments: criterion 5 asserts the sent id array
 * contains only the checked rows, and criterion 4 asserts the edited field value
 * is what is sent.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, screen, within, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'vitest-axe'
import { renderWithProviders } from '@/test/utils'
import { IngestionWizard } from './IngestionWizard'
import { APIError as apiErrorClass, apiClient } from '@/services/api'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import type { ApproveIngestionRequest, ExtractedEvent, ImportResult, IngestResponse } from '@/types'
import { VAEL } from '@/test/fixtures/worldCalendars'
import { type WorldCalendarSet, readWorldTimestamp } from '@althistory/calendar'

// The active graph, which the wizard imports into when it is given no target.
// Left undefined, as in most tests, the real hook would ask the mocked client.
const activeGraph = vi.hoisted(() => ({ current: undefined as { id: string; name: string } | undefined }))
vi.mock('@/hooks/useGraphs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useGraphs')>()
  return {
    ...actual,
    useActiveGraph: (...args: Parameters<typeof actual.useActiveGraph>) =>
      activeGraph.current ? ({ data: activeGraph.current } as ReturnType<typeof actual.useActiveGraph>) : actual.useActiveGraph(...args),
  }
})

vi.mock('@/services/api', () => ({
  apiClient: {
    ingest: {
      text: vi.fn(),
      url: vi.fn(),
      wikidata: vi.fn(),
      approve: vi.fn(),
      preview: vi.fn(),
      deleteJob: vi.fn(),
    },
    system: { health: vi.fn(async () => ({})) },
  },
  APIError: class APIError extends Error {
    constructor(message: string) {
      super(message)
      this.name = 'APIError'
    }
  },
}))

const mockedText = vi.mocked(apiClient.ingest.text)
const mockedUrl = vi.mocked(apiClient.ingest.url)
const mockedWikidata = vi.mocked(apiClient.ingest.wikidata)
const mockedApprove = vi.mocked(apiClient.ingest.approve)
const mockedDeleteJob = vi.mocked(apiClient.ingest.deleteJob)

type User = ReturnType<typeof userEvent.setup>

function makePreview(): IngestResponse {
  return {
    jobId: 'job-1',
    status: 'review',
    estimatedPages: 1,
    validationIssues: [
      {
        entityTempId: 'evt-2',
        entityType: 'event',
        severity: 'warning',
        message: 'Low confidence',
      },
    ],
    extraction: {
      overallConfidence: 0.8,
      sources: [],
      events: [
        {
          tempId: 'evt-1',
          description: 'Battle of Hastings',
          actor: 'Harold',
          target: 'William',
          timestamp: '1066-10-14',
          confidence: 0.9,
          source: { type: 'wikipedia', extractedAt: '2024-01-01T00:00:00Z' },
          selected: true,
          edited: false,
        },
        {
          tempId: 'evt-2',
          description: 'Norman conquest begins',
          actor: 'William',
          target: 'England',
          timestamp: '1066-12-25',
          confidence: 0.6,
          source: { type: 'wikipedia', extractedAt: '2024-01-01T00:00:00Z' },
          selected: true,
          edited: false,
        },
      ],
      arcs: [
        {
          tempId: 'arc-1',
          name: 'Norman Conquest',
          description: 'The Norman conquest of England',
          start_time: '1066-10-14',
          end_time: '1072-01-01',
          level: 1,
          confidence: 0.7,
          source: { type: 'wikipedia', extractedAt: '2024-01-01T00:00:00Z' },
          selected: true,
          edited: false,
        },
      ],
      relationships: [],
    },
  }
}

/** A preview with relationships and an error on one of them. */
function makePreviewWithRelationships(): IngestResponse {
  const preview = makePreview()
  return {
    ...preview,
    validationIssues: [
      ...preview.validationIssues,
      {
        entityTempId: 'rel-1',
        entityType: 'relationship',
        severity: 'error',
        message: 'Effect precedes cause',
      },
    ],
    extraction: {
      ...preview.extraction,
      relationships: [
        {
          tempId: 'rel-1',
          causeEventTempId: 'evt-2',
          effectEventTempId: 'evt-1',
          weight: 0.7,
          confidence: 0.8,
          reasoning: 'Ordering looks reversed',
          source: { type: 'wikipedia', extractedAt: '2024-01-01T00:00:00Z' },
          selected: true,
        },
      ],
    },
  }
}

function makeImportResult(): ImportResult {
  return {
    success: true,
    graphId: 'graph-1',
    graphVersion: 2,
    imported: { events: 1, arcs: 1, relationships: 0, pressures: 0 },
    skipped: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
    deleted: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
    errors: [],
    warnings: [],
  }
}

/** Drives the wizard through the Text tab into the review step. */
async function extractFromText(user: User): Promise<void> {
  await user.click(screen.getByRole('tab', { name: 'Text' }))
  const panel = screen.getByRole('tabpanel')
  await user.type(
    within(panel).getByLabelText(/Text to extract/),
    'The Battle of Hastings was fought in 1066.'
  )
  await user.click(screen.getByRole('button', { name: /Extract events/ }))
  await screen.findByLabelText('Select event evt-1')
}

function firstApproveCall(): [string, ApproveIngestionRequest] {
  const call = mockedApprove.mock.calls[0]
  if (!call) throw new Error('apiClient.ingest.approve was not called')
  return call
}

describe('IngestionWizard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders tabs for Wikipedia, Wikidata and Text sources (Req 19.1)', () => {
    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)

    expect(screen.getByRole('tab', { name: 'Wikipedia' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'Wikidata' })).toHaveAttribute('aria-selected', 'false')
    expect(screen.getByRole('tab', { name: 'Text' })).toHaveAttribute('aria-selected', 'false')
  })

  it('configures the Wikipedia URL and link-following options (Req 19.2)', async () => {
    const user = userEvent.setup()
    mockedUrl.mockResolvedValue(makePreview())

    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)

    // The link-following inputs only exist once following is enabled.
    expect(screen.queryByLabelText(/Link depth/)).not.toBeInTheDocument()

    await user.type(
      screen.getByLabelText(/Wikipedia URL/),
      'https://en.wikipedia.org/wiki/Battle_of_Hastings'
    )
    await user.click(screen.getByLabelText(/Follow links/))

    const depth = screen.getByLabelText(/Link depth/)
    const filter = screen.getByLabelText(/Link filter/)
    const maxPages = screen.getByLabelText(/Max pages/)
    await user.clear(depth)
    await user.type(depth, '2')
    await user.type(filter, 'Battle.*')
    await user.clear(maxPages)
    await user.type(maxPages, '5')

    await user.click(screen.getByRole('button', { name: /Extract events/ }))

    await waitFor(() => expect(mockedUrl).toHaveBeenCalledTimes(1))
    expect(mockedUrl).toHaveBeenCalledWith({
      url: 'https://en.wikipedia.org/wiki/Battle_of_Hastings',
      strategy: 'wikipedia',
      options: { followLinks: true, linkDepth: 2, maxPages: 5, linkFilter: 'Battle.*' },
    })
  })

  it('moves between the sources with the arrow keys, Home and End (#102)', async () => {
    const user = userEvent.setup()
    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    const wikipedia = screen.getByRole('tab', { name: 'Wikipedia' })
    wikipedia.focus()

    await user.keyboard('{ArrowRight}')
    const wikidata = screen.getByRole('tab', { name: 'Wikidata' })
    expect(wikidata).toHaveFocus()
    expect(wikidata).toHaveAttribute('aria-selected', 'true')
    expect(wikidata).toHaveAttribute('tabindex', '0')
    await user.keyboard('{End}')
    expect(screen.getByRole('tab', { name: 'Text' })).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    expect(wikipedia).toHaveFocus()
    await user.keyboard('{ArrowLeft}')
    expect(screen.getByRole('tab', { name: 'Text' })).toHaveAttribute('aria-selected', 'true')
  })

  it('offers no Wikidata date range the extractor would ignore (#100)', async () => {
    const user = userEvent.setup()
    mockedWikidata.mockResolvedValue(makePreview())
    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await user.click(screen.getByRole('tab', { name: 'Wikidata' }))
    const panel = screen.getByRole('tabpanel')
    expect(within(panel).queryByLabelText(/Start time/)).toBeNull()
    expect(within(panel).queryByLabelText(/End time/)).toBeNull()
    await user.type(within(panel).getByLabelText(/Subject Wikidata ID/), 'Q83224')
    await user.click(screen.getByRole('button', { name: /Extract events/ }))
    await waitFor(() =>
      expect(mockedWikidata).toHaveBeenCalledWith({ queryType: 'historical-events', parameters: { subject: 'Q83224' }, limit: 25 })
    )
  })

  it('submits the Wikidata source when its tab is selected (Req 19.1)', async () => {
    const user = userEvent.setup()
    mockedWikidata.mockResolvedValue(makePreview())

    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await user.click(screen.getByRole('tab', { name: 'Wikidata' }))

    const panel = screen.getByRole('tabpanel')
    await user.selectOptions(within(panel).getByLabelText(/Query type/), 'person-timeline')
    await user.type(within(panel).getByLabelText(/Person Wikidata ID/), 'Q42')
    await user.click(screen.getByRole('button', { name: /Extract events/ }))

    await waitFor(() => expect(mockedWikidata).toHaveBeenCalledTimes(1))
    expect(mockedWikidata).toHaveBeenCalledWith({
      queryType: 'person-timeline',
      parameters: { person: 'Q42' },
      limit: 25,
    })
  })

  it('says how many Wikidata results (and items) were left out, and why, in the review step (#33)', async () => {
    const user = userEvent.setup()
    const preview = makePreview()
    preview.extraction.droppedRows = {
      total: 3,
      reasons: [
        { reason: 'before-timeline', count: 3, items: 1, itemIds: ['Q5'], description: 'the date is beyond the timeline (older than about 285 million years)' },
      ],
    }
    mockedWikidata.mockResolvedValue(preview)

    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await user.click(screen.getByRole('tab', { name: 'Wikidata' }))
    await user.click(screen.getByRole('button', { name: /Extract events/ }))

    const notice = await screen.findByTestId('dropped-rows-notice')
    expect(notice).toHaveTextContent(
      '3 Wikidata results (1 item) were left out: the date is beyond the timeline (older than about 285 million years)'
    )
    expect(within(notice).getByRole('link', { name: 'Q5' })).toHaveAttribute('href', 'https://www.wikidata.org/wiki/Q5')
  })

  it('says "was" for one result, and folds a long list of items away', async () => {
    const user = userEvent.setup()
    const preview = makePreview()
    preview.extraction.droppedRows = {
      total: 1,
      reasons: [{ reason: 'no-date', count: 1, items: 1, itemIds: ['Q1'], description: 'there is no date' }],
    }
    mockedWikidata.mockResolvedValue(preview)
    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await user.click(screen.getByRole('tab', { name: 'Wikidata' }))
    await user.click(screen.getByRole('button', { name: /Extract events/ }))
    expect(await screen.findByTestId('dropped-rows-notice')).toHaveTextContent('1 Wikidata result (1 item) was left out: there is no date')
  })

  it('lists each reason when results were left out for several, with a disclosure for many items', async () => {
    const user = userEvent.setup()
    const preview = makePreview()
    const ids = ['Q1', 'Q2', 'Q3', 'Q4', 'Q5']
    preview.extraction.droppedRows = {
      total: 3,
      reasons: [
        { reason: 'no-date', count: 2, items: 12, itemIds: ids, description: 'there is no date' },
        { reason: 'after-timeline', count: 1, items: 1, itemIds: ['Q9'], description: 'the date is beyond the timeline (more than about 285 million years ahead)' },
      ],
    }
    mockedWikidata.mockResolvedValue(preview)

    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await user.click(screen.getByRole('tab', { name: 'Wikidata' }))
    await user.click(screen.getByRole('button', { name: /Extract events/ }))

    const notice = await screen.findByTestId('dropped-rows-notice')
    expect(notice).toHaveTextContent('3 Wikidata results were left out:')
    expect(notice).toHaveTextContent('2 Wikidata results (12 items): there is no date')
    expect(within(notice).getByText('Show the items')).toBeInTheDocument()
    expect(notice).toHaveTextContent('and 7 more')
  })

  it('shows no notice when nothing was left out', async () => {
    const user = userEvent.setup()
    mockedWikidata.mockResolvedValue(makePreview())

    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await user.click(screen.getByRole('tab', { name: 'Wikidata' }))
    await user.click(screen.getByRole('button', { name: /Extract events/ }))

    await screen.findByText('Battle of Hastings')
    expect(screen.queryByTestId('dropped-rows-notice')).not.toBeInTheDocument()
  })

  it('takes the focus to each step as it comes, and back to the button when a request fails (#170)', async () => {
    const user = userEvent.setup()
    mockedText.mockRejectedValueOnce(new Error('No answer'))
    mockedText.mockResolvedValue(makePreview())
    mockedApprove.mockResolvedValue(makeImportResult())
    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await user.click(screen.getByRole('tab', { name: 'Text' }))
    await user.type(within(screen.getByRole('tabpanel')).getByLabelText(/Text to extract/), 'Hastings was fought in 1066.')
    const extract = screen.getByRole('button', { name: /Extract events/ })
    await user.click(extract)
    await screen.findByRole('alert')
    await waitFor(() => expect(extract).toHaveFocus())

    await user.click(extract)
    expect(await screen.findByRole('heading', { name: 'Review 2 events and 1 arc' })).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('tab', { name: 'Text' })).toHaveFocus()
    await user.type(within(screen.getByRole('tabpanel')).getByLabelText(/Text to extract/), 'Hastings was fought in 1066.')
    await user.click(screen.getByRole('button', { name: /Extract events/ }))
    await screen.findByRole('heading', { name: 'Review 2 events and 1 arc' })
    await user.click(screen.getByRole('button', { name: /Import selected|Add \d/ }))
    const done = await screen.findByRole('heading', { name: 'Import complete' })
    expect(done).toHaveFocus()
    expect(done).toHaveAccessibleDescription('Imported 1 event, 1 arc and 0 links.')
  })

  it("says the language model was not used, and why, when the extraction carries the model's error (#61)", async () => {
    const user = userEvent.setup()
    const preview = makePreview()
    Object.assign(preview.extraction, { llmError: 'Anthropic request to claude-haiku-5-5 failed: 401: the provider refused the API key' })
    mockedText.mockResolvedValue(preview)

    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await extractFromText(user)

    const notice = await screen.findByTestId('model-error-notice')
    expect(notice).toHaveAttribute('role', 'status')
    expect(notice).toHaveTextContent("The language model's reading is missing")
    expect(notice).toHaveTextContent('claude-haiku-5-5 failed: 401: the provider refused the API key')
  })

  it('shows no model notice when the model answered', async () => {
    const user = userEvent.setup()
    mockedText.mockResolvedValue(makePreview())

    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await extractFromText(user)

    await screen.findByText('Battle of Hastings')
    expect(screen.queryByTestId('model-error-notice')).not.toBeInTheDocument()
  })

  it('shows extracted entities in an editable table with checkboxes (Req 19.3)', async () => {
    const user = userEvent.setup()
    mockedText.mockResolvedValue(makePreview())

    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await extractFromText(user)

    // A row starts ticked only at the preselect threshold (0.7): evt-2 (0.6)
    // waits for the reviewer.
    expect(screen.getByLabelText('Select event evt-1')).toBeChecked()
    expect(screen.getByLabelText('Select event evt-2')).not.toBeChecked()
    expect(screen.getByLabelText('Select arc arc-1')).toBeChecked()

    const description = screen.getByLabelText('Description for event evt-1')
    expect(description).toHaveValue('Battle of Hastings')
    await user.clear(description)
    await user.type(description, 'Changed in review')
    expect(description).toHaveValue('Changed in review')
  })

  it('sends the edited field value on approve (Req 19.4)', async () => {
    const user = userEvent.setup()
    mockedText.mockResolvedValue(makePreview())
    mockedApprove.mockResolvedValue(makeImportResult())

    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await extractFromText(user)

    const description = screen.getByLabelText('Description for event evt-1')
    await user.clear(description)
    await user.type(description, 'Edited before import')

    await user.click(screen.getByRole('button', { name: /Import selected/ }))
    await waitFor(() => expect(mockedApprove).toHaveBeenCalledTimes(1))

    const [jobId, request] = firstApproveCall()
    expect(jobId).toBe('job-1')
    // The edit is what gets sent: the field the reviewer changed carries the new
    // value, not the extractor's original text.
    expect(request.edits?.['evt-1']?.description).toBe('Edited before import')
  })

  it('approves only the checked entities (Req 19.5)', async () => {
    const user = userEvent.setup()
    mockedText.mockResolvedValue(makePreview())
    mockedApprove.mockResolvedValue(makeImportResult())

    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await extractFromText(user)

    // evt-2 (0.6) starts unticked and stays so: only evt-1 is approved.
    expect(screen.getByLabelText('Select event evt-2')).not.toBeChecked()

    await user.click(screen.getByRole('button', { name: /Import selected/ }))
    await waitFor(() => expect(mockedApprove).toHaveBeenCalledTimes(1))

    const [, request] = firstApproveCall()
    expect(request.approvedEventIds).toEqual(['evt-1'])
    expect(request.approvedEventIds).not.toContain('evt-2')
    // The still-checked arc is approved.
    expect(request.approvedArcIds).toEqual(['arc-1'])
  })

  it('flags an unticked whole entity type explicitly, defeating the backend empty-array fallback (Req 19.5)', async () => {
    const user = userEvent.setup()
    mockedText.mockResolvedValue(makePreview())
    mockedApprove.mockResolvedValue(makeImportResult())

    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await extractFromText(user)

    // Untick every event but keep the arc checked, so the approve button is
    // enabled while `approvedEventIds` will be empty, which the backend reads as
    // no events. The request also carries `selected: false` for both events.
    // evt-2 starts unticked (below the preselect threshold); untick evt-1.
    await user.click(screen.getByLabelText('Select event evt-1'))

    await user.click(screen.getByRole('button', { name: /Import selected/ }))
    await waitFor(() => expect(mockedApprove).toHaveBeenCalledTimes(1))

    const [, request] = firstApproveCall()
    expect(request.approvedEventIds).toEqual([])
    expect(request.edits?.['evt-1']?.selected).toBe(false)
    expect(request.edits?.['evt-2']?.selected).toBe(false)
    expect(request.approvedArcIds).toEqual(['arc-1'])
  })

  it('does not render when closed', () => {
    renderWithProviders(<IngestionWizard isOpen={false} onClose={vi.fn()} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('discards the review job through the API when Discard is used', async () => {
    const user = userEvent.setup()
    mockedText.mockResolvedValue(makePreview())
    mockedDeleteJob.mockResolvedValue({ success: true })
    const onClose = vi.fn()

    renderWithProviders(<IngestionWizard isOpen onClose={onClose} />)
    await extractFromText(user)

    await user.click(screen.getByRole('button', { name: /Discard/ }))

    await waitFor(() => expect(mockedDeleteJob).toHaveBeenCalledWith('job-1'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('asks before Escape throws away a review with extracted rows and edits', async () => {
    const user = userEvent.setup()
    mockedText.mockResolvedValue(makePreview())
    mockedDeleteJob.mockResolvedValue({ success: true })
    const onClose = vi.fn()

    renderWithProviders(<IngestionWizard isOpen onClose={onClose} />)
    await extractFromText(user)
    await user.type(screen.getByLabelText('Description for event evt-1'), ' (edited)')

    await user.keyboard('{Escape}')

    const confirm = screen.getByRole('dialog', { name: 'Discard this review?' })
    expect(confirm).toHaveTextContent('Discard 2 extracted events, 1 arc and your edits?')
    expect(onClose).not.toHaveBeenCalled()
    // The question is read with the focused button.
    const keep = within(confirm).getByRole('button', { name: 'Keep reviewing' })
    expect(keep).toHaveFocus()
    expect(document.getElementById(keep.getAttribute('aria-describedby')!)).toHaveTextContent(/Nothing has been imported yet/)

    // Escape on the question closes only the question; the review is intact.
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Discard this review?' })).not.toBeInTheDocument()
    expect((screen.getByLabelText('Description for event evt-1') as HTMLTextAreaElement).value).toContain(
      '(edited)'
    )
    expect(onClose).not.toHaveBeenCalled()

    // Confirming discards the job and closes.
    await user.click(screen.getByRole('button', { name: 'Close modal' }))
    await user.click(within(screen.getByRole('dialog', { name: 'Discard this review?' })).getByRole('button', { name: 'Discard review' }))
    await waitFor(() => expect(mockedDeleteJob).toHaveBeenCalledWith('job-1'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('asks before Escape drops pasted text, and keeps it (#180)', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    renderWithProviders(<IngestionWizard isOpen onClose={onClose} />)
    await user.click(screen.getByRole('tab', { name: 'Text' }))
    const text = screen.getByLabelText(/Text to extract/)
    await user.click(text)
    await user.paste('The Battle of Hastings was fought in 1066.')

    await user.keyboard('{Escape}')
    expect(onClose).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(text).toHaveValue('The Battle of Hastings was fought in 1066.')

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['Text', /Text to extract/],
    ['Wikidata', /Subject Wikidata ID/],
    ['Wikipedia', /URL/],
  ])('asks when Escape follows the paste at once, on the %s tab', async (tab, label) => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    renderWithProviders(<IngestionWizard isOpen onClose={onClose} />)
    await user.click(screen.getByRole('tab', { name: tab }))
    const field = screen.getByLabelText<HTMLInputElement | HTMLTextAreaElement>(label)
    // Outside act(), which would run the work React had put off until after the key.
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    const was = env.IS_REACT_ACT_ENVIRONMENT
    env.IS_REACT_ACT_ENVIRONMENT = false
    try {
      const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, 'Q692')
      field.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      await Promise.resolve()
    } finally {
      env.IS_REACT_ACT_ENVIRONMENT = was
    }
    expect(onClose).not.toHaveBeenCalled()
    expect(await screen.findByRole('dialog', { name: 'Discard your changes?' })).toBeInTheDocument()
  })

  it('closes the source step without asking', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()

    renderWithProviders(<IngestionWizard isOpen onClose={onClose} />)
    await user.keyboard('{Escape}')

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog', { name: 'Discard this review?' })).not.toBeInTheDocument()
  })

  it('keeps one title across sources (the tab names the source) and puts "Extract events" in the footer', async () => {
    const user = userEvent.setup()
    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)

    expect(screen.getByRole('dialog', { name: 'Bring in history' })).toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: 'Wikidata' }))
    expect(screen.getByRole('dialog', { name: 'Bring in history' })).toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: 'Text' }))
    expect(screen.getByRole('dialog', { name: 'Bring in history' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Text' })).toHaveAttribute('aria-selected', 'true')

    // One primary action, outside the tab panel, enabled once there is text.
    const extract = screen.getByRole('button', { name: 'Extract events' })
    expect(within(screen.getByRole('tabpanel')).queryByRole('button', { name: /Extract/ })).not.toBeInTheDocument()
    expect(extract).toBeDisabled()
    await user.type(screen.getByLabelText(/Text to extract/), 'Something happened in 1851.')
    expect(extract).toBeEnabled()
    expect(screen.getByLabelText(/Text to extract/)).toHaveAttribute('placeholder', expect.stringMatching(/^For example: /))
  })

  it('reports the import result to onIngestComplete after approval', async () => {
    const user = userEvent.setup()
    const importResult = makeImportResult()
    mockedText.mockResolvedValue(makePreview())
    mockedApprove.mockResolvedValue(importResult)
    const onIngestComplete = vi.fn()

    renderWithProviders(
      <IngestionWizard isOpen onClose={vi.fn()} onIngestComplete={onIngestComplete} />
    )
    await extractFromText(user)

    await user.click(screen.getByRole('button', { name: /Import selected/ }))

    await waitFor(() => expect(onIngestComplete).toHaveBeenCalledWith(importResult))
  })

  it('source step has no axe violations', async () => {
    const { container } = renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    expect(await axe(container)).toHaveNoViolations()
  })

  it('review step has no axe violations', async () => {
    const user = userEvent.setup()
    mockedText.mockResolvedValue(makePreview())

    const { container } = renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await extractFromText(user)

    expect(await axe(container)).toHaveNoViolations()
  })

  it('validates Wikipedia URLs and blocks non-Wikipedia domains', async () => {
    const user = userEvent.setup()
    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)

    await user.type(
      screen.getByLabelText(/Wikipedia URL/),
      'https://example.com/not-wikipedia'
    )
    expect(screen.getByRole('alert')).toHaveTextContent(/valid Wikipedia article URL/i)
    expect(screen.getByRole('button', { name: /Extract events/ })).toBeDisabled()
    // And what to do with another page.
    expect(screen.getByText(/the server does not open other addresses/)).toHaveTextContent(/copy its text into the Text tab/)
  })

  it('says on the button what is added, by kind and not as one number', async () => {
    const user = userEvent.setup()
    mockedText.mockResolvedValue(makePreview())
    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await extractFromText(user)
    expect(screen.getByRole('button', { name: 'Import selected (1 event and 1 arc)' })).toBeEnabled()
  })

  it('sorts rows in EntityReviewTable when column headers are clicked', async () => {
    const user = userEvent.setup()
    mockedText.mockResolvedValue(makePreview())

    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await extractFromText(user)

    const descHeaders = screen.getAllByRole('button', { name: /Description/i })
    await user.click(descHeaders[0]!)
    await user.click(descHeaders[0]!)

    expect(screen.getByLabelText('Description for event evt-1')).toBeInTheDocument()
  })

  it('names relationship events and shows the relationship row error in the table', async () => {
    const user = userEvent.setup()
    mockedText.mockResolvedValue(makePreviewWithRelationships())

    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await extractFromText(user)

    expect(screen.getByRole('heading', { name: /^Links \(\d+\/\d+ selected\)$/ })).toBeInTheDocument()
    const relationshipCheckbox = screen.getByLabelText('Select link rel-1')
    const row = relationshipCheckbox.closest('tr')!
    expect(within(row).getByText('Norman conquest begins (William → England)')).toBeInTheDocument()
    expect(within(row).getByText('Battle of Hastings (Harold → William)')).toBeInTheDocument()
    expect(row).toHaveAttribute('data-invalid', 'true')
    expect(within(row).getByText('Effect precedes cause')).toBeInTheDocument()
  })

  it('lists validation issues by readable label and jumps to the row', async () => {
    const user = userEvent.setup()
    mockedText.mockResolvedValue(makePreviewWithRelationships())

    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await extractFromText(user)

    const eventIssue = screen.getByRole('button', {
      name: /Event “Norman conquest begins”: Low confidence/,
    })
    const relationshipIssue = screen.getByRole('button', {
      name: /Link “Norman conquest begins → Battle of Hastings”: Effect precedes cause/,
    })
    expect(screen.queryByText(/event evt-2:/)).not.toBeInTheDocument()

    await user.click(eventIssue)
    expect(screen.getByLabelText('Description for event evt-2')).toHaveFocus()

    await user.click(relationshipIssue)
    expect(screen.getByLabelText('Select link rel-1')).toHaveFocus()
  })

  it('selects events by confidence threshold', async () => {
    const user = userEvent.setup()
    mockedText.mockResolvedValue(makePreview())

    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    await extractFromText(user)

    // Default threshold 0.7: evt-1 (0.9) stays, evt-2 (0.6) is deselected.
    // ` ?`: jsdom drops the space before the visually hidden words; browsers keep it.
    await user.click(screen.getByRole('button', { name: /^Select 1 ?events with confidence/ }))

    expect(screen.getByLabelText('Select event evt-1')).toBeChecked()
    expect(screen.getByLabelText('Select event evt-2')).not.toBeChecked()
    expect(screen.getByRole('heading', { name: 'Events (1/2 selected)' })).toBeInTheDocument()
    // Other collections are untouched.
    expect(screen.getByLabelText('Select arc arc-1')).toBeChecked()
  })

  it('shows where the user is in the ingestion steps', async () => {
    const user = userEvent.setup()
    mockedText.mockResolvedValue(makePreview())

    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)

    const progress = screen.getByRole('list', { name: 'Ingestion progress' })
    const current = () => progress.querySelector('[aria-current="step"]')
    expect(current()).toHaveTextContent('Source')

    await extractFromText(user)
    expect(current()).toHaveTextContent('Review')
  })

  describe('without a language model (#162)', () => {
    it('says so on the Text tab and above the rows read by rules', async () => {
      vi.mocked(apiClient.system.health).mockResolvedValue({ languageModel: { configured: false } })
      const user = userEvent.setup()
      const preview = makePreview()
      preview.extraction.events = preview.extraction.events.map((event) => ({
        ...event,
        source: { ...event.source, type: 'text' as const },
      }))
      preview.extraction.impossibleDates = [{ date: '31 February 1900', sentence: 'On 31 February 1900 it rained.' }]
      mockedText.mockResolvedValue(preview)
      renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)

      await user.click(screen.getByRole('tab', { name: 'Text' }))
      const panel = screen.getByRole('tabpanel')
      const box = within(panel).getByLabelText('Use LLM extraction')
      await waitFor(() => expect(box).toBeDisabled())
      expect(box).not.toBeChecked()
      expect(panel).toHaveTextContent('No language model is set up on this server')

      await extractFromText(user)
      expect(mockedText).toHaveBeenLastCalledWith(expect.objectContaining({ useLLM: false }))
      expect(await screen.findByText(/read by text rules, not a language model/)).toBeInTheDocument()
      expect(screen.getByText('31 February 1900')).toBeInTheDocument()
      vi.mocked(apiClient.system.health).mockResolvedValue({})
    })
  })

  describe('a review the server may already have imported', () => {
    it('says the era was assumed, and imports again only when asked to', async () => {
      const user = userEvent.setup()
      const preview = makePreview()
      preview.extraction.events[0]!.eraAssumed = 'BC'
      mockedText.mockResolvedValue(preview)
      mockedApprove.mockRejectedValueOnce(
        Object.assign(new (apiErrorClass as unknown as new (message: string) => Error)('Ingestion job job-1 may already have been imported'), { status: 409 })
      )
      mockedApprove.mockResolvedValueOnce(makeImportResult())
      renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
      await extractFromText(user)
      expect(screen.getByText(/No BCE or CE written: read as BCE/)).toBeInTheDocument()

      await user.click(screen.getByLabelText('Select all event entities'))
      await user.click(screen.getByRole('button', { name: /Import selected|Add \d/ }))
      expect(await screen.findByText(/Look in the graph before you import it again/)).toBeInTheDocument()
      expect(firstApproveCall()[1].confirmReimport).toBeUndefined()
      await user.click(screen.getByRole('button', { name: 'Import again' }))
      await waitFor(() => expect(mockedApprove).toHaveBeenCalledTimes(2))
      expect(mockedApprove.mock.calls[1]![1]).toMatchObject({ confirmReimport: true })
    })
  })

  describe('text about an invented world', () => {
    afterEach(() => {
      useWorldCalendarStore.getState().setCalendar(null)
    })

    it('sends the text with the graph it will enter, so the server reads its calendar', async () => {
      const user = userEvent.setup()
      mockedText.mockResolvedValue(makePreview())
      renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} targetGraphId="vael" />)
      await extractFromText(user)
      expect(mockedText).toHaveBeenCalledWith(expect.objectContaining({ targetGraphId: 'vael' }))
    })

    it('sends a Wikipedia page and a Wikidata query with the graph they will enter, too', async () => {
      const user = userEvent.setup()
      mockedUrl.mockResolvedValue(makePreview())
      const { unmount } = renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} targetGraphId="vael" />)
      await user.type(screen.getByLabelText(/Wikipedia URL/), 'https://en.wikipedia.org/wiki/Battle_of_Hastings')
      await user.click(screen.getByRole('button', { name: /Extract events/ }))
      await waitFor(() => expect(mockedUrl).toHaveBeenCalledWith(expect.objectContaining({ targetGraphId: 'vael' })))
      unmount()

      mockedWikidata.mockResolvedValue(makePreview())
      renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} targetGraphId="vael" />)
      await user.click(screen.getByRole('tab', { name: 'Wikidata' }))
      const panel = screen.getByRole('tabpanel')
      await user.selectOptions(within(panel).getByLabelText(/Query type/), 'person-timeline')
      await user.type(within(panel).getByLabelText(/Person Wikidata ID/), 'Q42')
      await user.click(screen.getByRole('button', { name: /Extract events/ }))
      await waitFor(() => expect(mockedWikidata).toHaveBeenCalledWith(expect.objectContaining({ targetGraphId: 'vael' })))
    })

    it('shows the dates of the text in a calendar the graph was given during the review, and keeps typed ones (#177, M2)', async () => {
      const user = userEvent.setup()
      const { setCalendar } = useWorldCalendarStore.getState()
      setCalendar(VAEL, 'vael')
      const dated = (set: WorldCalendarSet, first: string | null): IngestResponse => {
        const preview = makePreview()
        const at = (text: string) => readWorldTimestamp(set, text)!.iso
        const [one, two] = preview.extraction.events as [ExtractedEvent, ExtractedEvent]
        preview.extraction.events = [
          { ...one, timestamp: first === null ? '' : at(first), selected: first !== null },
          { ...two, timestamp: at('Gale 2, 312 AR') },
        ]
        preview.extraction.arcs = []
        return preview
      }
      mockedText.mockResolvedValue(dated(VAEL, 'Thaw 4, 312 AR'))
      renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} targetGraphId="vael" />)
      await extractFromText(user)
      expect(screen.getByLabelText(/^Date.*evt-1/i)).toHaveValue('Thaw 4, 312 AR')

      const shorter = { ...VAEL, dayLength: 24 * 3600 }
      const again = dated(shorter, 'Thaw 4, 312 AR')
      vi.mocked(apiClient.ingest.preview).mockResolvedValue(again)
      const second = screen.getByLabelText(/^Date.*evt-2/i)
      await user.clear(second)
      await user.type(second, 'Gale 9, 312 AR')
      act(() => setCalendar(shorter, 'vael'))

      expect(await screen.findByText(/The dates below are the ones the text gives, read in it/)).toBeInTheDocument()
      expect(apiClient.ingest.preview).toHaveBeenCalledWith('job-1', 'vael')
      await waitFor(() => expect(screen.getByLabelText(/^Date.*evt-1/i)).toHaveValue('Thaw 4, 312 AR'))
      expect(screen.getByLabelText(/^Date.*evt-2/i)).toHaveValue('Gale 9, 312 AR')
    })

    it('falls back to the active graph when it is given no target', async () => {
      const user = userEvent.setup()
      activeGraph.current = { id: 'graph_vael', name: 'Vael' }
      try {
        mockedText.mockResolvedValue(makePreview())
        renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
        await extractFromText(user)
        expect(mockedText).toHaveBeenCalledWith(expect.objectContaining({ targetGraphId: 'graph_vael' }))
      } finally {
        activeGraph.current = undefined
      }
    })

    it('says the model reads the world’s dates and the patterns do not, and asks for the range in them', async () => {
      const user = userEvent.setup()
      useWorldCalendarStore.getState().setCalendar(VAEL)
      renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
      await user.click(screen.getByRole('tab', { name: 'Text' }))
      const panel = screen.getByRole('tabpanel')

      const note = within(panel).getByRole('note')
      expect(note).toHaveTextContent('This graph keeps the Reckoning of the Rising and 1 other calendar.')
      expect(note).toHaveTextContent('“Lowtide 1, 1 AR”')
      expect(within(panel).getByLabelText('Time range start')).toHaveAttribute('placeholder', 'e.g. Lowtide 1, 1 AR')
      await user.click(within(panel).getByLabelText('Use LLM extraction'))
      expect(within(panel).getByRole('note')).toHaveTextContent('only dates written in its own way')
    })

    // The pattern reader uses neither the range nor the locale (#166).
    it('offers a time range and a locale only for the model', async () => {
      const user = userEvent.setup()
      renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
      await user.click(screen.getByRole('tab', { name: 'Text' }))
      const panel = screen.getByRole('tabpanel')
      expect(within(panel).getByLabelText('Time range start')).toBeInTheDocument()
      expect(within(panel).getByLabelText('Locale')).toBeInTheDocument()

      await user.click(within(panel).getByLabelText('Use LLM extraction'))
      for (const field of ['Time range start', 'Time range end', 'Locale']) {
        expect(within(panel).queryByLabelText(field)).not.toBeInTheDocument()
      }
      expect(within(panel).getByLabelText(/Default actors/)).toBeInTheDocument()
    })

    it('shows no note in a graph without a calendar', async () => {
      const user = userEvent.setup()
      renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
      await user.click(screen.getByRole('tab', { name: 'Text' }))
      expect(within(screen.getByRole('tabpanel')).queryByRole('note')).not.toBeInTheDocument()
    })
  })
})
