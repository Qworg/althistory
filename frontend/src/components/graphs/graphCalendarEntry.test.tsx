import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { apiClient } from '@/services/api'
import { useGlobalStore } from '@/stores/globalStore'
import { answerGraphReads, testGraph } from '@/test/apiStubs'
import { VAEL } from '@/test/fixtures/worldCalendars'
import type { CalendarChangeReport, Graph } from '@/types'
import { GraphCalendarDialog } from './GraphCalendarDialog'
import { NoActiveGraph } from './NoActiveGraph'

const show = (ui: React.ReactElement) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>)
const NO_DATES: CalendarChangeReport = { dates: 0, events: 0, arcs: 0, changed: 0, examples: [], writtenDates: { possible: true, moved: 0, problemCount: 0, problems: [] } }
const notices = () => useGlobalStore.getState().errors.map((e) => e.message)

beforeEach(() => {
  vi.restoreAllMocks()
  useGlobalStore.setState({ errors: [] })
  answerGraphReads({ active: null })
  vi.spyOn(apiClient.graphs, 'previewCalendar').mockResolvedValue(NO_DATES)
})

// #164: only one of the three ways to make a graph offered a world calendar.
describe('a world calendar, from where a graph is made or used', () => {
  it('is offered on the first screen, with the name typed there', async () => {
    const user = userEvent.setup()
    const create = vi.spyOn(apiClient.graphs, 'create').mockImplementation(async (data) => testGraph({ id: 'new', name: data.name }))
    vi.spyOn(apiClient.graphs, 'switch').mockResolvedValue(undefined)
    show(<NoActiveGraph />)
    await user.type(screen.getByLabelText('New graph'), 'Vael')
    await user.click(screen.getByRole('button', { name: 'Set up its calendar' }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByLabelText(/^Name \*/)).toHaveValue('Vael')
    // The calendar is there to fill in, not behind another button.
    await user.click(within(dialog).getByRole('radio', { name: 'Twelve months of 30 days' }))
    await user.click(within(dialog).getByRole('button', { name: 'Create Graph' }))
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Vael', calendar: expect.objectContaining({ version: 2 }) })))
    await waitFor(() => expect(notices()).toContain('Created the graph “Vael”.'))
  })

  it('is set for the open graph from its own dialog, and says it was saved', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const update = vi.spyOn(apiClient.graphs, 'update').mockImplementation(async (id, data) => testGraph({ id, name: 'Vael', ...data } as Partial<Graph>))
    show(<GraphCalendarDialog graph={testGraph({ id: 'g', name: 'Vael' })} onClose={onClose} />)
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Calendar of “Vael”')
    // Not on a button that went as the form came.
    expect(screen.getByLabelText('Length of the world’s day')).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Save calendar' }))
    await waitFor(() => expect(update).toHaveBeenCalledWith('g', { calendar: expect.objectContaining({ version: 2 }) }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(notices()).toEqual(['Saved the calendar of “Vael”.'])
  })

  it('asks before it changes how the dates in the graph read (#177)', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const update = vi.spyOn(apiClient.graphs, 'update').mockImplementation(async (id, data) => testGraph({ id, name: 'Vael', ...data } as Partial<Graph>))
    vi.mocked(apiClient.graphs.previewCalendar).mockResolvedValue({
      dates: 3,
      events: 1,
      arcs: 0,
      changed: 1,
      examples: [{ type: 'event', id: 'e1', name: 'The flood', field: 'timestamp', before: 'Mar 4, 312', after: 'Thaw 4, 312 AR' }],
      writtenDates: { possible: true, moved: 1, problemCount: 0, problems: [] },
    })
    show(<GraphCalendarDialog graph={testGraph({ id: 'g', name: 'Vael' })} onClose={onClose} />)
    const save = screen.getByRole('button', { name: 'Save calendar' })
    await user.click(save)
    const question = await screen.findByRole('dialog', { name: 'This calendar changes dates' })
    await user.click(within(question).getByRole('button', { name: 'Keep editing' }))
    expect(update).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(save).toHaveFocus()

    await user.click(save)
    await user.click(await screen.findByRole('radio', { name: /The dates as written/ }))
    await user.click(within(screen.getByRole('dialog', { name: 'This calendar changes dates' })).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(update).toHaveBeenCalledWith('g', { calendar: expect.objectContaining({ version: 2 }), keepDates: 'written' })
  })

  it('asks before Escape throws away what was filled in, and not before (#170)', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    show(<GraphCalendarDialog graph={testGraph({ id: 'g', name: 'Vael' })} onClose={onClose} />)
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
    await user.type(screen.getByLabelText('Calendar name'), 'x')
    await user.keyboard('{Escape}')
    const question = await screen.findByText('Discard your changes?')
    expect(onClose).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(question).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(await screen.findByRole('button', { name: 'Discard' }))
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('gives the focus back to Save when the save is refused (#170)', async () => {
    const user = userEvent.setup()
    let refuse!: (error: Error) => void
    vi.spyOn(apiClient.graphs, 'update').mockReturnValue(new Promise((_, reject) => (refuse = reject)))
    show(<GraphCalendarDialog graph={testGraph({ id: 'g', name: 'Vael' })} onClose={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'Save calendar' }))
    const saving = await screen.findByRole('button', { name: 'Saving…' })
    // Not `disabled`: the browser would take the focus from it.
    expect(saving).toBeEnabled()
    expect(saving).toHaveAttribute('aria-disabled', 'true')
    await act(async () => refuse(new Error('The graph is busy')))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save calendar' })).toHaveFocus())
  })

  it('sends nothing when the calendar was not changed', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const update = vi.spyOn(apiClient.graphs, 'update')
    show(<GraphCalendarDialog graph={testGraph({ calendar: VAEL })} onClose={onClose} />)
    await user.click(screen.getByRole('button', { name: 'Save calendar' }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(update).not.toHaveBeenCalled()
  })
})
