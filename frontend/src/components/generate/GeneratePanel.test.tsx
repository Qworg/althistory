import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'vitest-axe'
import { renderWithProviders } from '@/test/utils'
import { READS, setBrowserKey } from '@/test/browserKey'
import { answerEmptyGraphContent, answerGraphReads } from '@/test/apiStubs'
import { apiClient } from '@/services/api'
import { currentAnnouncements, resetAnnouncements } from '@/components/a11y/announcer'
import { useGlobalStore } from '@/stores/globalStore'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import type { GenerationJob } from '@/types/generation'
import type { Event } from '@/types'
import { GeneratePanel } from './GeneratePanel'
import { resetRuns } from './generationJobs'
import { resetDraft } from './generateDraft'

const job = (values: Partial<GenerationJob> = {}): GenerationJob => ({
  id: 'gen_1',
  kind: 'timeline',
  status: 'running',
  progress: 25,
  phase: 'drafting',
  message: 'Drafting the events',
  dryRun: false,
  written: { events: 0, arcs: 0, relationships: 0 },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...values,
})

const turning = {
  id: 'event_7',
  description: 'Babbage completes the engine',
  actor: 'Babbage',
  target: 'The Engine',
  timestamp: '1834-12-15T00:00:00.000Z',
} as unknown as Event

const show = (graphId: string | null = 'graph_1') => {
  const onLeave = vi.fn()
  const { container } = renderWithProviders(<GeneratePanel graphId={graphId} graphName="The Engine Age" onLeave={onLeave} />)
  return { onLeave, container }
}
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const press = (name: string | RegExp) => userEvent.click(screen.getByRole('button', { name }))
const date = async (label: string, value: string) => {
  const field = screen.getByLabelText(label)
  await userEvent.clear(field)
  await userEvent.type(field, `${value}{Tab}`)
}
const choose = (name: string | RegExp) => userEvent.click(screen.getByRole('radio', { name }))

describe('Generate', () => {
  const before = useGlobalStore.getState()
  const start = vi.spyOn(apiClient.generation, 'start')
  const get = vi.spyOn(apiClient.generation, 'get')
  const cancel = vi.spyOn(apiClient.generation, 'cancel')
  const health = vi.spyOn(apiClient.system, 'health')

  const modelIs = (configured: boolean) =>
    health.mockResolvedValue({ languageModel: { configured } } as Awaited<ReturnType<typeof apiClient.system.health>>)

  beforeEach(() => {
    answerGraphReads()
    answerEmptyGraphContent()
    vi.spyOn(apiClient.generation, 'list').mockResolvedValue([])
    vi.spyOn(apiClient.events, 'getById').mockResolvedValue(turning)
    start.mockReset().mockResolvedValue(job())
    get.mockReset().mockResolvedValue(job())
    cancel.mockReset()
    modelIs(false)
  })
  afterEach(() => {
    resetRuns()
    resetDraft()
    setBrowserKey(null)
    useWorldCalendarStore.setState({ calendar: null })
    useGlobalStore.setState(before, true)
  })

  it('starts a new history from what was written, shows its progress and cancels it', async () => {
    cancel.mockResolvedValue(job({ status: 'cancelled' }))
    const { container } = show()
    type('What is different', '  The engine works  ')
    type('Where history turns', 'In 1843 it runs')
    type('Events (3 to 30)', '500')
    await press('Generate the history')

    // A number past the bound is the bound; what was left out is not sent.
    expect(start).toHaveBeenCalledWith({
      kind: 'timeline',
      body: { premise: 'The engine works', divergencePoint: 'In 1843 it runs', eventCount: 30, depth: 1, style: 'narrative' },
    })
    expect(await screen.findByRole('progressbar', { name: 'Generating The engine works' })).toHaveAttribute('aria-valuenow', '25')
    expect(screen.getByText('Drafting the events…')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'The engine works' })).toHaveFocus()
    expect(await axe(container)).toHaveNoViolations()

    await press(/^Cancel/)
    expect(await screen.findByText('Cancelled. Nothing was written.')).toBeInTheDocument()
  })

  it('stays with a cancelled run until it has stopped, and says why it still counts', async () => {
    cancel.mockResolvedValue(job({ status: 'cancelled', unwinding: true }))
    get.mockResolvedValue(job({ status: 'cancelled', unwinding: true }))
    show()
    type('What is different', 'The engine works')
    type('Where history turns', 'In 1843')
    await press('Generate the history')
    await userEvent.click(await screen.findByRole('button', { name: /^Cancel/ }))
    expect(await screen.findByText('Cancelling…')).toBeInTheDocument()
    expect(screen.getByText(/Until then it counts as one of your runs/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Cancel/ })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.queryByText(/Nothing was written/)).not.toBeInTheDocument()
    get.mockResolvedValue(job({ status: 'cancelled' }))
    expect(await screen.findByText('Cancelled. Nothing was written.', undefined, { timeout: 3000 })).toBeInTheDocument()
  })

  // Each of these buttons was disabled, or went, with the focus on it.
  describe('keeps the keyboard’s place', () => {
    const said = () => currentAnnouncements().map((line) => line.text)
    const begin = async () => {
      show()
      type('What is different', 'The engine works')
      type('Where history turns', 'In 1843')
      await press('Generate the history')
    }
    beforeEach(() => resetAnnouncements())

    it('through a start that is refused', async () => {
      let refuse: (reason: Error) => void = () => {}
      start.mockReturnValue(new Promise((_, reject) => (refuse = reject)))
      await begin()
      const button = screen.getByRole('button', { name: 'Starting…' })
      expect(button).toHaveFocus()
      expect(button).toBeEnabled()
      await userEvent.click(button)
      expect(start).toHaveBeenCalledTimes(1)
      refuse(new Error('No'))
      expect(await screen.findByRole('alert')).toHaveTextContent('Nothing was started.')
      expect(screen.getByRole('button', { name: 'Generate the history' })).toHaveFocus()
    })

    it('through a cancel, whose end is said once, and a dismissal', async () => {
      cancel.mockResolvedValue(job({ status: 'cancelled', unwinding: true }))
      get.mockResolvedValue(job({ status: 'cancelled' }))
      await begin()
      await press(/^Cancel/)
      const outcome = await screen.findByText('Cancelled. Nothing was written.', undefined, { timeout: 5000 })
      expect(outcome).not.toHaveAttribute('role')
      expect(screen.getByRole('heading', { name: 'The engine works' })).toHaveFocus()
      expect(said()).toEqual(['Cancelled. Nothing was written.'])
      await press(/^Dismiss/)
      expect(screen.getByRole('radio', { name: /A new history/ })).toHaveFocus()
    })

    it('to the next run when one is dismissed, and to the first of the earlier ones when they are shown', async () => {
      const ended = (n: number) => job({ id: `gen_${n}`, status: 'cancelled', createdAt: `2026-01-01T00:00:0${9 - n}.000Z`, updatedAt: new Date().toISOString() })
      vi.spyOn(apiClient.generation, 'list').mockResolvedValue([1, 2, 3, 4].map(ended))
      get.mockImplementation((id) => Promise.resolve(ended(Number(id.slice(4)))))
      show()
      await userEvent.click(await screen.findByRole('button', { name: 'Show 2 earlier' }))
      const headings = () => within(screen.getByRole('region', { name: 'Runs' })).getAllByRole('heading')
      expect(headings()).toHaveLength(4)
      expect(headings()[2]).toHaveFocus()
      await userEvent.click(screen.getAllByRole('button', { name: /^Dismiss/ })[3]!)
      expect(headings()).toHaveLength(3)
      expect(headings()[2]).toHaveFocus()
      // They had ended before: nothing of them is said.
      expect(said()).toEqual([])
    })
  })

  it('takes the number of a year as the invented world’s, and shows one in its calendar', async () => {
    useWorldCalendarStore.setState({
      calendar: { version: 2, dayLength: 108_000, primary: 'r', calendars: [{ id: 'r', name: 'Reckoning', parts: [{ name: 'Thaw', days: 60 }], epoch: 0, eras: [{ label: 'AR', from: 1 }] }] },
    } as never)
    show()
    await choose(/An invented world/)
    expect(screen.getByLabelText('From (optional)')).toHaveAccessibleDescription('Such as 312 AR, or just 312. Left out: year 1.')
    type('The world', 'A drowned land')
    type('From (optional)', '312')
    type('To (optional)', 'Thaw 4, 400 AR')
    await press('Generate the history')
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ body: expect.objectContaining({ startDate: '312 AR', endDate: 'Thaw 4, 400 AR' }) }))

    // Without that calendar its years are numbered.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Generate the history' })).not.toHaveAttribute('aria-disabled'))
    await userEvent.click(screen.getByRole('checkbox', { name: /Use the open graph’s calendar/ }))
    type('The world', 'A drowned land')
    type('From (optional)', '1')
    await press('Generate the history')
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ body: expect.objectContaining({ startDate: 'Year 1' }) }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Generate the history' })).not.toHaveAttribute('aria-disabled'))
    type('The world', 'A drowned land')
    type('From (optional)', 'long ago')
    await press('Generate the history')
    expect(screen.getByRole('alert')).toHaveTextContent(/^From: .*long ago/)
    expect(start).toHaveBeenCalledTimes(2)
  })

  it('says when to try again after the key’s own rate was passed', async () => {
    start.mockRejectedValue(
      Object.assign(new Error('Starting a generation was refused. Try again shortly.'), { status: 429, refusal: 'Starting a generation was refused.', retryAfter: 90 })
    )
    show()
    type('What is different', 'The engine works')
    type('Where history turns', 'In 1843')
    await press('Generate the history')
    expect(await screen.findByRole('alert')).toHaveTextContent('Starting a generation was refused. Try again in 2 minutes. Nothing was started.')
  })

  it('names the graph that filled-in events went to when another is open', async () => {
    vi.spyOn(apiClient.graphs, 'getAll').mockResolvedValue({ graphs: [{ id: 'graph_9', name: 'Tide War' }], total: 1 } as never)
    start.mockResolvedValue(
      job({
        kind: 'expand',
        status: 'completed',
        graphId: 'graph_9',
        written: { events: 3, arcs: 1, relationships: 0 },
        result: { graphId: 'graph_9', graphName: 'Expanded Timeline', eventCount: 3, arcCount: 1, relationshipCount: 0, arcs: [{ id: 'arc_1', name: 'New' }] },
      })
    )
    show()
    await choose(/Fill in a stretch/)
    await press('Add the events')
    expect(await screen.findByRole('button', { name: 'Show on the timeline in “Tide War”' })).toBeInTheDocument()
    expect(screen.getByText(/Undo \(Ctrl\+Z\) doesn’t take these back/)).toBeInTheDocument()
  })

  it('asks for what is missing before it asks the server', async () => {
    show()
    await press('Generate the history')
    expect(screen.getByRole('alert')).toHaveTextContent('Say what is different first.')
    await choose(/An invented world/)
    await press('Generate the history')
    expect(screen.getByRole('alert')).toHaveTextContent('Describe the world first.')
    expect(start).not.toHaveBeenCalled()
  })

  it('leaves the later events out of a branch, visibly, unless told to keep them', async () => {
    useGlobalStore.getState().setSelectedEvents(['event_7'])
    show()
    await choose(/A branch from an event/)
    // The event selected in the view, by its description.
    expect(await screen.findByText('Babbage completes the engine')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Leave it out of the branch' })).toBeChecked()
    type('What happens instead', 'It is never finished')
    await press('Generate the branch')
    const sent = {
      divergeAtEventId: 'event_7',
      counterfactualPrompt: 'It is never finished',
      branchName: 'The Engine Age — after: Babbage completes the engine',
      eventCount: 6,
    }
    expect(start).toHaveBeenLastCalledWith({ kind: 'branch', graphId: 'graph_1', body: { ...sent, keepLaterEvents: false } })

    await waitFor(() => expect(screen.getByRole('button', { name: 'Generate the branch' })).not.toHaveAttribute('aria-disabled'))
    type('What happens instead', 'It is never finished')
    await choose('Keep it beside the new events')
    await press('Generate the branch')
    expect(start).toHaveBeenLastCalledWith({ kind: 'branch', graphId: 'graph_1', body: { ...sent, keepLaterEvents: true } })
  })

  it('fills in between two dates, the last one to its end', async () => {
    show()
    await choose(/Fill in a stretch/)
    expect(screen.getByText(/No language model is used for this/)).toBeInTheDocument()
    await choose('Between two dates')
    for (const button of screen.getAllByRole('button', { name: /Type the date instead/ })) await userEvent.click(button)
    await date('From', '1850')
    await date('To', '1840')
    await press('Add the events')
    expect(screen.getByRole('alert')).toHaveTextContent('The last date must be after the first.')
    await date('To', '1860')
    await press('Add the events')
    expect(start).toHaveBeenCalledWith({
      kind: 'expand',
      graphId: 'graph_1',
      body: { eventCount: 3, timeWindow: '1850-01-01T00:00:00.000Z..1860-12-31T23:59:59.999Z' },
    })
  })

  it('says who will write it: templates without a model, a paid request with one', async () => {
    show()
    expect(await screen.findByText(/No language model is set up on this server, so the text comes from templates/)).toBeInTheDocument()
  })

  it('says a model’s run is usually one request, that the server’s owner pays for, and that its price is not known', async () => {
    modelIs(true)
    show()
    expect(await screen.findByText(/usually one request to it for each run, up to three if it fails, paid for by whoever runs the server.*doesn’t report the price/)).toBeInTheDocument()
  })

  it.each([
    [503, 'GRAPH_BUSY', 'Another change to this graph is still running.'],
    [429, 'GENERATION_LIMITED', 'This key already runs 2 generations.'],
    [403, 'FORBIDDEN', 'Insufficient permissions.'],
  ])('keeps what was typed when the server refuses with %i', async (status, code, message) => {
    start.mockRejectedValue(Object.assign(new Error(message), { status, code }))
    show()
    type('What is different', 'The engine works')
    type('Where history turns', 'In 1843')
    await press('Generate the history')
    expect(await screen.findByRole('alert')).toHaveTextContent(/Nothing was started\.$/)
    expect(screen.getByLabelText('What is different')).toHaveValue('The engine works')
    expect(screen.queryByRole('region', { name: 'Runs' })).not.toBeInTheDocument()
  })

  it('shows a run that waits for an import as waiting', async () => {
    start.mockResolvedValue(job({ kind: 'expand', message: 'Waiting for another change to this graph to finish' }))
    show()
    await choose(/Fill in a stretch/)
    await press('Add the events')
    expect(await screen.findByText('Waiting for another change to this graph to finish…')).toBeInTheDocument()
  })

  it('folds the runs that ended past the first two, and never one that runs', async () => {
    const ended = (id: string) => job({ id, status: 'completed', updatedAt: new Date().toISOString(), createdAt: `2026-01-0${id}T00:00:00.000Z` })
    vi.spyOn(apiClient.generation, 'list').mockResolvedValue([ended('5'), ended('4'), ended('3'), job({ id: '2', createdAt: '2026-01-02T00:00:00.000Z' })])
    get.mockImplementation(async (id) => (id === '2' ? job({ id }) : ended(id)))
    show()
    expect(await screen.findAllByRole('article')).toHaveLength(3)
    expect(screen.getByRole('progressbar')).toBeInTheDocument()
    await press('Show 1 earlier')
    expect(screen.getAllByRole('article')).toHaveLength(4)
  })

  it('says that a restarted server forgot a run, and what is known of it', async () => {
    start.mockResolvedValue(job({ kind: 'expand' }))
    get.mockRejectedValue(Object.assign(new Error('gone'), { status: 404 }))
    show()
    await choose(/Fill in a stretch/)
    await press('Add the events')
    expect(await screen.findByRole('heading', { name: 'New events in The Engine Age' })).toBeInTheDocument()
    expect(await screen.findByText(/it was restarted\. It had written nothing when last heard of/)).toBeInTheDocument()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('opens what a run made', async () => {
    start.mockResolvedValue(
      job({ status: 'completed', graphId: 'graph_2', source: 'template', written: { events: 8, arcs: 1, relationships: 13 } })
    )
    const open = vi.spyOn(apiClient.graphs, 'switch').mockResolvedValue(undefined as never)
    const { onLeave } = show()
    type('What is different', 'The engine works')
    type('Where history turns', 'In 1843')
    await press('Generate the history')
    const runs = await screen.findByRole('region', { name: 'Runs' })
    expect(runs).toHaveTextContent('Wrote 8 events, 1 arc and 13 links.')
    await userEvent.click(within(runs).getByRole('button', { name: 'Open the history' }))
    await waitFor(() => expect(onLeave).toHaveBeenCalled())
    expect(open).toHaveBeenCalledWith('graph_2', expect.anything())
  })

  it('offers only a new history with no graph open', () => {
    show(null)
    expect(screen.getByRole('radio', { name: /A new history/ })).toBeChecked()
    expect(screen.getByRole('radio', { name: /A branch from an event/ })).toBeDisabled()
    expect(screen.getByRole('radio', { name: /Fill in a stretch/ })).toBeDisabled()
  })

  it('opens on what the key may do, and holds back the rest with the reason', async () => {
    // Writes in some graphs only: it cannot make one.
    setBrowserKey([...READS, 'write:events', 'write:arcs'], { allowedGraphs: ['graph_1'] })
    show()
    expect(screen.getByRole('radio', { name: /Fill in a stretch/ })).toBeChecked()
    await choose(/A new history/)
    const button = screen.getByRole('button', { name: 'Generate the history' })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(button)
    expect(start).not.toHaveBeenCalled()
  })
})
