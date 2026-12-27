/**
 * Saving a world calendar on a graph with events (#177): the form asks before
 * any date reads differently, over the real hooks and API client.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { currentAnnouncements } from '@/components/a11y/announcer'
import { apiClient, APIError } from '@/services/api'
import type { CalendarChangeReport, Graph } from '@/types'
import { graphKeys } from '@/hooks/graphKeys'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import { useGlobalStore } from '@/stores/globalStore'
import { keyInfo, READS } from '@/test/browserKey'
import { GraphManagerModal } from './GraphManagerModal'

const vael = {
  id: 'vael',
  name: 'Vael',
  status: 'active',
  version: 1,
  metadata: { eventCount: 24, arcCount: 1, relationshipCount: 0, pressureCount: 0 },
  calendar: { epochYear: 1000, eraLabel: 'AR' },
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
} as unknown as Graph

const report: CalendarChangeReport = {
  dates: 26,
  changed: 7,
  events: 5,
  arcs: 1,
  examples: [
    { type: 'event', id: 'e1', name: 'The founding', field: 'timestamp', before: '1 AR', after: '1 YR' },
    { type: 'arc', id: 'a1', name: 'The Age of Salt', field: 'end_time', before: '200 AR', after: '200 YR' },
  ],
  writtenDates: { possible: true, moved: 7, problemCount: 0, problems: [] },
}

async function editCalendar() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const invalidated = vi.spyOn(client, 'invalidateQueries')
  render(
    <QueryClientProvider client={client}>
      <GraphManagerModal isOpen onClose={vi.fn()} />
    </QueryClientProvider>
  )
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'Vael' }))
  await user.click(screen.getByRole('button', { name: 'Edit' }))
  await user.click(screen.getByRole('button', { name: 'Remove the calendars' }))
  await user.click(screen.getByRole('button', { name: 'Save' }))
  return { user, invalidated }
}

describe('a calendar that changes dates', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    useGlobalStore.setState({ errors: [] })
    vi.spyOn(apiClient.graphs, 'getAll').mockResolvedValue({ graphs: [vael], total: 1 } as never)
    vi.spyOn(apiClient.graphs, 'getActive').mockResolvedValue(vael)
    vi.spyOn(apiClient.graphs, 'getById').mockResolvedValue(vael)
    vi.spyOn(apiClient.graphs, 'getVersions').mockResolvedValue({ versions: [], total: 0 } as never)
    vi.spyOn(apiClient.graphs, 'update').mockResolvedValue(vael)
    vi.spyOn(apiClient.graphs, 'previewCalendar').mockResolvedValue(report)
  })

  it('says how many and shows examples, and sends nothing until the author chooses', async () => {
    const { user } = await editCalendar()
    const dialog = await screen.findByRole('dialog', { name: 'This calendar changes dates' })
    expect(apiClient.graphs.previewCalendar).toHaveBeenCalledWith('vael', null)
    expect(dialog).toHaveTextContent('7 of the 26 dates in “Vael” would read differently')
    const rows = within(within(dialog).getByRole('list', { name: 'Dates that would change' })).getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('The founding1 AR → becomes 1 YR')
    expect(rows[1]).toHaveTextContent('The Age of Salt (end)200 AR → becomes 200 YR')
    expect(dialog).toHaveTextContent('and 5 more')

    await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }))
    expect(screen.queryByRole('dialog', { name: 'This calendar changes dates' })).not.toBeInTheDocument()
    expect(apiClient.graphs.update).not.toHaveBeenCalled()
    // Back in the form, with the change still in it.
    expect(screen.getByRole('button', { name: 'Save' })).toHaveFocus()
    expect(screen.getByLabelText('Graph name')).toBeInTheDocument()
  })

  it('keeps the moments unless told otherwise, and refreshes what the calendar writes', async () => {
    const { user, invalidated } = await editCalendar()
    const dialog = await screen.findByRole('dialog', { name: 'This calendar changes dates' })
    expect(within(dialog).getByRole('radio', { name: /The place on the timeline/ })).toBeChecked()
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByLabelText('Graph name')).not.toBeInTheDocument())
    expect(apiClient.graphs.update).toHaveBeenCalledWith('vael', { calendar: null, confirmDateChanges: true })
    expect(invalidated).toHaveBeenCalledWith({ queryKey: ['events'] })
    expect(invalidated).toHaveBeenCalledWith({ queryKey: graphKeys.versions('vael') })
  })

  it('keeps the dates as written when chosen', async () => {
    const { user } = await editCalendar()
    const dialog = await screen.findByRole('dialog', { name: 'This calendar changes dates' })
    await user.click(within(dialog).getByRole('radio', { name: /The dates as written/ }))
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(apiClient.graphs.update).toHaveBeenCalledWith('vael', { calendar: null, keepDates: 'written' })
    )
  })

  it('says why the dates cannot be kept, and does not offer it', async () => {
    vi.mocked(apiClient.graphs.previewCalendar).mockResolvedValue({
      ...report,
      writtenDates: {
        possible: false,
        moved: 0,
        problemCount: 3,
        problems: [{ type: 'event', id: 'e1', message: '“The founding” (Thaw 1, 1 AR): there is no month “Thaw”' }],
      },
    })
    await editCalendar()
    const choice = await screen.findByRole('radio', { name: 'The dates as written' })
    expect(choice).toBeDisabled()
    expect(choice).toHaveAccessibleDescription(/Not possible with this calendar: “The founding”.*no month “Thaw” and 2 more/)
  })

  it('does not ask when every date reads the same', async () => {
    vi.mocked(apiClient.graphs.previewCalendar).mockResolvedValue({ ...report, changed: 0, examples: [] })
    await editCalendar()
    await waitFor(() => expect(apiClient.graphs.update).toHaveBeenCalledWith('vael', { calendar: null }))
    expect(screen.queryByRole('dialog', { name: 'This calendar changes dates' })).not.toBeInTheDocument()
  })

  const DIALOG = { name: 'This calendar changes dates' }
  const save = async (user: Awaited<ReturnType<typeof editCalendar>>['user']) =>
    user.click(within(await screen.findByRole('dialog', DIALOG)).getByRole('button', { name: 'Save' }))

  it('has one choice, and says so, where the dates are only written another way', async () => {
    vi.mocked(apiClient.graphs.previewCalendar).mockResolvedValue({
      ...report,
      writtenDates: { possible: true, moved: 0, problemCount: 0, problems: [] },
    })
    const { user } = await editCalendar()
    const dialog = await screen.findByRole('dialog', { name: 'This calendar writes dates in another way' })
    expect(within(dialog).queryByRole('radio')).not.toBeInTheDocument()
    expect(dialog).toHaveTextContent('They stay the same dates, and no event moves on the timeline.')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(apiClient.graphs.update).toHaveBeenCalledWith('vael', { calendar: null, confirmDateChanges: true }))
  })

  it('stays until the change is saved, and says that it is still working', async () => {
    let done!: (graph: Graph) => void
    vi.mocked(apiClient.graphs.update).mockReturnValue(new Promise((resolve) => (done = resolve)))
    const { user } = await editCalendar()
    await save(user)
    const dialog = screen.getByRole('dialog', DIALOG)
    expect(within(dialog).getByRole('button', { name: 'Saving…' })).toBeDisabled()
    expect(within(dialog).getByRole('button', { name: 'Keep editing' })).toBeDisabled()
    // The button pressed is disabled now: the keyboard stays in the dialog (#177, L7).
    await waitFor(() => expect(within(dialog).getByTestId('calendar-save-progress')).toHaveFocus())
    expect(within(dialog).getByTestId('calendar-save-progress')).toHaveTextContent('Saving…')
    await waitFor(() => expect(within(dialog).getByText(/Still working/)).toBeInTheDocument(), { timeout: 5000 })
    await waitFor(() =>
      expect(currentAnnouncements().map((line) => line.text)).toEqual(['Still working. A large graph can take a minute.'])
    )
    act(() => done(vael))
    await waitFor(() => expect(screen.queryByRole('dialog', DIALOG)).not.toBeInTheDocument())
    expect(screen.queryByLabelText('Graph name')).not.toBeInTheDocument()
  }, 10_000)

  it('looks at the graph when no answer came: the change may have been made', async () => {
    vi.mocked(apiClient.graphs.update).mockRejectedValue(new APIError('The server did not answer in time.', 0, 'TIMEOUT'))
    const { user } = await editCalendar()
    const changed = { ...vael, calendar: undefined } as unknown as Graph
    vi.mocked(apiClient.graphs.getById).mockResolvedValue(changed)
    await save(user)
    await waitFor(() => expect(screen.queryByLabelText('Graph name')).not.toBeInTheDocument())
    // Said as done, and nothing as failed.
    expect(useGlobalStore.getState().errors.map(({ message }) => message)).toEqual(['Removed the calendar of “Vael”.'])
  })

  it('says that it is not known when the graph does not have it yet', async () => {
    vi.mocked(apiClient.graphs.update).mockRejectedValue(new APIError('Bad gateway', 504))
    const { user } = await editCalendar()
    await save(user)
    await waitFor(() => expect(useGlobalStore.getState().errors.map(({ message }) => message)).toEqual([
      expect.stringContaining('it is not known yet whether the calendar was changed'),
    ]), { timeout: 12_000 })
    expect(screen.getByLabelText('Graph name')).toBeInTheDocument()
  }, 20_000)

  it('does not save for a key that may not change graphs', async () => {
    const { user } = await editCalendar()
    const dialog = await screen.findByRole('dialog', DIALOG)
    act(() => useBrowserKeyStore.setState({ info: keyInfo(READS) }))
    const button = within(dialog).getByRole('button', { name: 'Save' })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    await user.click(button)
    expect(apiClient.graphs.update).not.toHaveBeenCalled()
    act(() => useBrowserKeyStore.setState({ info: null }))
  })
})
