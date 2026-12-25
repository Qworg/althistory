import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { apiClient } from '@/services/api'
import { useGlobalStore } from '@/stores/globalStore'
import { answerGraphReads, testGraph } from '@/test/apiStubs'
import { VAEL } from '@/test/fixtures/worldCalendars'
import type { Graph } from '@/types'
import { GraphCalendarDialog } from './GraphCalendarDialog'
import { NoActiveGraph } from './NoActiveGraph'

vi.setConfig({ testTimeout: 20_000 })

const show = (ui: React.ReactElement) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>)
const notices = () => useGlobalStore.getState().errors.map((e) => e.message)

beforeEach(() => {
  vi.restoreAllMocks()
  useGlobalStore.setState({ errors: [] })
  answerGraphReads({ active: null })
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
    await user.click(screen.getByRole('button', { name: 'Save calendar' }))
    await waitFor(() => expect(update).toHaveBeenCalledWith('g', { calendar: expect.objectContaining({ version: 2 }) }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(notices()).toEqual(['Saved the calendar of “Vael”.'])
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
