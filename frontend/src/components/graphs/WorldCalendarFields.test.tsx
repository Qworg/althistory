import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { CreateGraphModal } from './CreateGraphModal'
import { GraphManagerModal } from './GraphManagerModal'
import { useGraphManagement, useGraphBranches, useGraphHeadVersion } from '@/hooks/useGraphs'
import { currentAnnouncements, resetAnnouncements } from '@/components/a11y/announcer'
import type { Graph } from '@/types'
import { apiClient } from '@/services/api'
import { VAEL } from '@/test/fixtures/worldCalendars'

vi.mock('@/hooks/useGraphs')

// These type whole calendars into the editor: slow under a full parallel run.
// Types a whole calendar, key by key: past 20 s on a busy machine.
vi.setConfig({ testTimeout: 60_000 })

const vael: Graph = {
  id: 'vael',
  name: 'Vael',
  status: 'active',
  version: 2,
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-02T00:00:00Z',
  metadata: {
    eventCount: 3,
    arcCount: 0,
    relationshipCount: 0,
    pressureCount: 0,
    temporalRange: { start: '1311-03-04T00:00:00Z', end: '1320-01-01T00:00:00Z' },
  },
  // Stored in the earlier form, as graphs made before calendar sets were.
  calendar: { epochYear: 1000, eraLabel: 'AR', name: 'the Reckoning of Vael' } as unknown as Graph['calendar'],
}

const earth: Graph = { ...vael, id: 'earth', name: 'Earth', calendar: undefined }

describe('World calendars section: creating a graph', () => {
  const user = userEvent.setup()

  async function openForm() {
    const onCreate = vi.fn().mockResolvedValue(undefined)
    render(<CreateGraphModal isOpen onClose={vi.fn()} onCreate={onCreate} />)
    await user.type(screen.getByLabelText(/^Name/), 'The Vael Chronicle')
    return onCreate
  }

  /** The calendar set the form sent. */
  const sent = (onCreate: ReturnType<typeof vi.fn>) => onCreate.mock.calls[0]![0].calendar

  it('sends no calendar unless one is added', async () => {
    const onCreate = await openForm()
    await user.click(screen.getByRole('button', { name: 'Create Graph' }))
    expect(onCreate).toHaveBeenCalledWith({ name: 'The Vael Chronicle', description: undefined })
  })

  it('starts from the Gregorian shape, and sends the months, festivals, eras and day it is changed to', async () => {
    const onCreate = await openForm()
    await user.click(screen.getByRole('button', { name: 'Add a world calendar' }))
    const day = screen.getByLabelText('Length of the world’s day')
    expect(day).toHaveFocus()
    expect(day).toHaveValue('24')
    await user.clear(day)
    await user.type(day, '30')

    const name = screen.getByLabelText('Calendar name')
    await user.clear(name)
    await user.type(name, 'the Reckoning of the Rising')
    const first = screen.getByLabelText('Month 1 name')
    await user.clear(first)
    await user.type(first, 'Lowtide')
    await user.click(screen.getByRole('button', { name: 'Add festival days' }))
    await user.type(screen.getByLabelText('Festival 13 name'), 'The Drowned Days')
    const festivalDays = screen.getByLabelText('The Drowned Days: days')
    await user.clear(festivalDays)
    await user.type(festivalDays, '4')
    await user.type(screen.getByLabelText('Era 1 label'), 'AR')

    await user.click(screen.getByRole('button', { name: 'Create Graph' }))
    const calendar = sent(onCreate)
    expect(calendar.dayLength).toBe(30 * 3600)
    const [definition] = calendar.calendars
    expect(definition.name).toBe('the Reckoning of the Rising')
    expect(definition.parts[0]).toEqual({ name: 'Lowtide', days: 31 })
    expect(definition.parts[12]).toEqual({ name: 'The Drowned Days', days: 4, intercalary: true })
    expect(definition.eras).toEqual([{ label: 'AR', from: 1 }])
    expect(calendar.primary).toBe(definition.id)
  })

  // #164: twelve names, twelve lengths and three leap rules to undo before a simple calendar.
  it('starts from twelve months of 30 days when asked, until the months are changed', async () => {
    const onCreate = await openForm()
    await user.click(screen.getByRole('button', { name: 'Add a world calendar' }))
    expect(screen.getByLabelText('Year 1 begins on')).toHaveValue('0001-01-01')
    expect(screen.getByRole('radio', { name: 'The Gregorian calendar' })).toBeChecked()
    await user.click(screen.getByRole('radio', { name: 'Twelve months of 30 days' }))
    const first = screen.getByLabelText('Month 1 name')
    expect(first).toHaveValue('First Month')
    await user.clear(first)
    await user.type(first, 'Thaw')
    // Typed months are not one click from being thrown away.
    expect(screen.queryByRole('radio', { name: 'The Gregorian calendar' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Create Graph' }))
    const [definition] = sent(onCreate).calendars
    expect(definition.parts).toHaveLength(12)
    expect(definition.parts[0]).toEqual({ name: 'Thaw', days: 30 })
    expect(definition.leapRules).toBeUndefined()
    expect(definition.epoch).toBe(-719162)
  })

  it('keeps the leap rules on their month when a month before it is removed', async () => {
    const onCreate = await openForm()
    await user.click(screen.getByRole('button', { name: 'Add a world calendar' }))
    await user.click(screen.getByRole('button', { name: 'Remove Jan' }))
    await user.click(screen.getByRole('button', { name: 'Create Graph' }))
    const [definition] = sent(onCreate).calendars
    expect(definition.parts[0].name).toBe('Feb')
    expect(definition.leapRules.map((rule: { part: number }) => rule.part)).toEqual([0, 0, 0])
  })

  it('says which leap rules went with a removed month (#177)', async () => {
    await openForm()
    await user.click(screen.getByRole('button', { name: 'Add a world calendar' }))
    const said = () => screen.getByRole('status', { name: 'Leap rules removed' })
    expect(said()).toBeEmptyDOMElement()
    // The Gregorian shape's three rules are all February's.
    await user.click(screen.getByRole('button', { name: 'Remove Feb' }))
    expect(said()).toHaveTextContent('3 leap rules for Feb were removed with it.')
    expect(screen.queryByLabelText('Rule 1: every how many years')).toBeNull()
    // A month without rules says nothing.
    await user.click(screen.getByRole('button', { name: 'Remove Jan' }))
    expect(said()).toBeEmptyDOMElement()
  })

  it('refuses what the API would refuse, says why, and sends nothing', async () => {
    const onCreate = await openForm()
    await user.click(screen.getByRole('button', { name: 'Add a world calendar' }))
    const days = screen.getByLabelText('Jan: days')
    await user.clear(days)
    await user.type(days, 'many')
    expect(screen.getByText('Must be a whole number from 1 to 1000.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Create Graph' }))
    expect(onCreate).not.toHaveBeenCalled()
    expect(days).toHaveAttribute('aria-invalid', 'true')
  })

  it('keeps several calendars, and the one dates are shown in', async () => {
    const onCreate = await openForm()
    await user.click(screen.getByRole('button', { name: 'Add a world calendar' }))
    await user.click(screen.getByRole('button', { name: 'Add another calendar' }))
    await user.selectOptions(screen.getByLabelText('Dates are shown in'), 'Calendar 2')
    await user.click(screen.getByRole('button', { name: 'Create Graph' }))
    const calendar = sent(onCreate)
    expect(calendar.calendars).toHaveLength(2)
    expect(calendar.primary).toBe(calendar.calendars[1].id)
  })

  it('takes a whole set pasted as JSON, without another click', async () => {
    const onCreate = await openForm()
    await user.click(screen.getByRole('button', { name: 'Add a world calendar' }))
    await user.click(screen.getByRole('button', { name: 'Edit as JSON' }))
    const json = screen.getByLabelText(/The calendars as JSON/)
    await user.clear(json)
    await user.click(json)
    await user.paste(JSON.stringify(VAEL))
    await user.click(screen.getByRole('button', { name: 'Create Graph' }))
    expect(sent(onCreate)).toEqual(VAEL)
  })

  it('keeps the focus with a month that is moved, and in the list when a row is removed (#170)', async () => {
    await openForm()
    await user.click(screen.getByRole('button', { name: 'Add a world calendar' }))
    await user.click(screen.getByRole('button', { name: 'Move Mar earlier' }))
    expect(screen.getByRole('button', { name: 'Move Mar earlier' })).toHaveFocus()
    await user.keyboard('{Enter}')
    // The first can go no further up: the way back.
    expect(screen.getByRole('button', { name: 'Move Mar earlier' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Move Mar later' })).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Remove Dec' }))
    expect(screen.getByRole('button', { name: 'Remove Nov' })).toHaveFocus()
    for (const rule of [3, 2, 1]) await user.click(screen.getByRole('button', { name: `Remove leap rule ${rule}` }))
    expect(screen.getByRole('button', { name: 'Add a leap rule' })).toHaveFocus()
    resetAnnouncements()
    await user.keyboard('{Enter}')
    // The preview speaks once the edits above hold still, which on a slow machine is after the reset.
    const said = currentAnnouncements().map((line) => line.text)
    expect(said.filter((text) => !text.startsWith('Year 1 begins on '))).toEqual(['Rule 1 added.'])
  })

  it('leads to the first field that stops the form, each time it is sent (#170)', async () => {
    await openForm()
    await user.click(screen.getByRole('button', { name: 'Add a world calendar' }))
    const name = screen.getByLabelText('Calendar name')
    await user.clear(name)
    for (let time = 0; time < 2; time++) {
      await user.click(screen.getByRole('button', { name: 'Create Graph' }))
      expect(name).toHaveFocus()
      await user.tab()
    }
  })

  it('says what the calendar looks like once the typing pauses, not on every letter (#170)', async () => {
    await openForm()
    await user.click(screen.getByRole('button', { name: 'Add a world calendar' }))
    resetAnnouncements()
    await user.type(screen.getByLabelText('Month 1 name'), 'uary')
    await waitFor(() => expect(currentAnnouncements().map((line) => line.text)).toEqual([expect.stringMatching(/^Year 1 begins on January /)]), { timeout: 3000 })
  })

  it('will not send while the JSON is not a set, and says why', async () => {
    const onCreate = await openForm()
    await user.click(screen.getByRole('button', { name: 'Add a world calendar' }))
    await user.click(screen.getByRole('button', { name: 'Edit as JSON' }))
    const json = screen.getByLabelText(/The calendars as JSON/)
    await user.clear(json)
    await user.type(json, 'not json')
    expect(screen.getByText('That is not JSON yet.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Create Graph' }))
    expect(onCreate).not.toHaveBeenCalled()
    // Back to the form: what was last taken is the draft, and it sends.
    await user.click(screen.getByRole('button', { name: 'Edit with the form' }))
    await user.click(screen.getByRole('button', { name: 'Create Graph' }))
    expect(onCreate).toHaveBeenCalled()
  })

  it('says, when the JSON opens, that the draft does not check out', async () => {
    const onCreate = await openForm()
    await user.click(screen.getByRole('button', { name: 'Add a world calendar' }))
    await user.clear(screen.getByLabelText('Calendar name'))
    await user.click(screen.getByRole('button', { name: 'Edit as JSON' }))
    expect(screen.getByLabelText(/The calendars as JSON/)).toHaveAttribute('aria-invalid', 'true')
    expect(screen.queryByText(/Taken as typed/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Create Graph' }))
    expect(onCreate).not.toHaveBeenCalled()
  })

  it('keeps focus in the section when it is added and removed, and sends nothing once removed', async () => {
    const onCreate = await openForm()
    await user.click(screen.getByRole('button', { name: 'Add a world calendar' }))
    expect(screen.getByLabelText('Length of the world’s day')).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Remove the calendars' }))
    expect(screen.getByRole('button', { name: 'Add a world calendar' })).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Create Graph' }))
    expect(onCreate).toHaveBeenCalledWith({ name: 'The Vael Chronicle', description: undefined })
  })
})

describe('World calendars section: editing a graph', () => {
  const user = userEvent.setup()
  const updateGraph = vi.fn()

  beforeEach(() => {
    updateGraph.mockReset()
    // No date reads differently, so the form does not ask (see GraphManagerModal.calendar.test.tsx).
    vi.spyOn(apiClient.graphs, 'previewCalendar').mockResolvedValue({
      dates: 0,
      changed: 0,
      events: 0,
      arcs: 0,
      examples: [],
      writtenDates: { possible: true, moved: 0, problemCount: 0, problems: [] },
    })
    vi.mocked(useGraphManagement).mockReturnValue({
      activeGraphId: 'vael',
      activeGraph: vael,
      graphs: [vael, earth],
      updateGraph,
    } as unknown as ReturnType<typeof useGraphManagement>)
    vi.mocked(useGraphHeadVersion).mockReturnValue(null)
    vi.mocked(useGraphBranches).mockReturnValue({ data: [], isLoading: false } as unknown as ReturnType<
      typeof useGraphBranches
    >)
  })

  async function edit(name: string) {
    render(<GraphManagerModal isOpen onClose={vi.fn()} />)
    const row = screen.getByRole('heading', { level: 4, name }).closest('[data-graph-row]') as HTMLElement
    await user.click(row)
    await user.click(within(row).getByRole('button', { name: 'Edit' }))
    return row
  }

  it("starts from the graph's calendar (stored in the earlier form), previews its history, and leaves it out unchanged", async () => {
    await edit('Vael')
    expect(screen.getByLabelText('Calendar name')).toHaveValue('the Reckoning of Vael')
    expect(screen.getByLabelText('Era 1 label')).toHaveValue('AR')
    expect(screen.getByText(/The history begins on/)).toHaveTextContent('The history begins on Mar 4, 312 AR')
    await user.type(screen.getByLabelText('Graph name'), ' II')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(updateGraph).toHaveBeenCalledWith({
      id: 'vael',
      data: { name: 'Vael II' },
    })
  })

  it('sends a changed calendar as a set', async () => {
    await edit('Vael')
    const label = screen.getByLabelText('Era 1 label')
    await user.clear(label)
    await user.type(label, 'NR')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(updateGraph).toHaveBeenCalled())
    const data = updateGraph.mock.calls[0]![0].data
    expect(data.calendar.version).toBe(2)
    expect(data.calendar.calendars[0].eras).toEqual([{ label: 'NR', from: 1 }])
  })

  it('sends null to remove the calendars', async () => {
    await edit('Vael')
    await user.click(screen.getByRole('button', { name: 'Remove the calendars' }))
    expect(screen.getByText(/Saving removes the calendars/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(updateGraph).toHaveBeenCalledWith({ id: 'vael', data: expect.objectContaining({ calendar: null }) })
    )
  })

  it('adds a calendar to a graph without one', async () => {
    await edit('Earth')
    await user.click(screen.getByRole('button', { name: 'Add a world calendar' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(updateGraph).toHaveBeenCalled())
    const data = updateGraph.mock.calls[0]![0].data
    expect(data.calendar.calendars).toHaveLength(1)
  })

  it('keeps the form open while the calendar is invalid', async () => {
    await edit('Vael')
    const day = screen.getByLabelText('Length of the world’s day')
    await user.clear(day)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(updateGraph).not.toHaveBeenCalled()
    expect(screen.getByText(/A day must last a whole number of seconds/)).toBeInTheDocument()
  })
})
