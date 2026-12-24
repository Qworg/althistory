/**
 * Saving a world calendar on a graph with events (#177): the form asks before
 * any date reads differently, over the real hooks and API client.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { apiClient } from '@/services/api'
import type { CalendarChangeReport, Graph } from '@/types'
import { graphKeys } from '@/hooks/graphKeys'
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
    expect(dialog).toHaveTextContent('7 dates of 26 in “Vael” would read differently')
    const rows = within(within(dialog).getByRole('list', { name: 'Dates that would change' })).getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('The founding1 AR → becomes 1 YR')
    expect(rows[1]).toHaveTextContent('The Age of Salt (end)200 AR → becomes 200 YR')
    expect(dialog).toHaveTextContent('and 5 more')

    await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }))
    expect(screen.queryByRole('dialog', { name: 'This calendar changes dates' })).not.toBeInTheDocument()
    expect(apiClient.graphs.update).not.toHaveBeenCalled()
    // Back in the form, with the change still in it.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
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
})
