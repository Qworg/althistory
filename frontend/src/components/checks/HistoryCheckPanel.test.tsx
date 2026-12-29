import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'vitest-axe'
import { renderWithProviders } from '@/test/utils'
import { apiClient } from '@/services/api'
import { useGlobalStore } from '@/stores/globalStore'
import type { Finding, HistoryCheck } from '@/types/historyCheck'
import { HistoryCheckPanel } from './HistoryCheckPanel'
import { itemText, refName, wordsFor } from './findingText'

const answer = (findings: Finding[] = [], checked = { events: 3, arcs: 1, relationships: 2 }, notJudged: HistoryCheck['notJudged'] = []): HistoryCheck => ({
  graphId: 'graph_1',
  checked,
  totals: {
    problem: findings.filter((f) => f.level === 'problem').reduce((sum, f) => sum + f.total, 0),
    thin: findings.filter((f) => f.level === 'thin').reduce((sum, f) => sum + f.total, 0),
    idea: findings.filter((f) => f.level === 'idea').reduce((sum, f) => sum + f.total, 0),
  },
  findings,
  notJudged,
})

const late: Finding = {
  kind: 'causal_order',
  level: 'problem',
  total: 1,
  items: [
    {
      message: 'event_9 is after event_8',
      entities: [
        { type: 'event', id: 'event_9', name: 'The fleet sails', timestamp: '1851-05-01T00:00:00.000Z' },
        { type: 'event', id: 'event_8', name: 'The fleet is built', timestamp: '1849-03-02T00:00:00.000Z' },
      ],
    },
  ],
}

const show = () => {
  const onLeave = vi.fn()
  const { container } = renderWithProviders(<HistoryCheckPanel graphId="graph_1" graphName="The Engine Age" onLeave={onLeave} />)
  return { onLeave, container }
}

describe('Check this history', () => {
  const before = useGlobalStore.getState()
  beforeEach(() => vi.restoreAllMocks())
  afterEach(() => useGlobalStore.setState(before, true))

  it('names what it found by description and date, never by id, and goes to it', async () => {
    vi.spyOn(apiClient.checks, 'ofGraph').mockResolvedValue(answer([late]))
    useGlobalStore.getState().setFilters({ ...before.activeFilters, searchQuery: 'steam' })
    const { onLeave, container } = show()

    const problems = await screen.findByRole('region', { name: 'Problems' })
    expect(within(problems).getByRole('heading', { name: /Causes that come after their effects/ })).toBeInTheDocument()
    expect(problems).toHaveTextContent('Cause · May 1, 1851')
    expect(problems).toHaveTextContent('Effect · Mar 2, 1849')
    expect(document.body.textContent).not.toMatch(/event_\d/)
    expect(await axe(container)).toHaveNoViolations()

    // ` ?`: jsdom drops the space before the visually hidden words; browsers keep it.
    await userEvent.click(within(problems).getByRole('button', { name: /The fleet sails.*Show ?on the timeline/ }))
    expect(onLeave).toHaveBeenCalledTimes(1)
    const store = useGlobalStore.getState()
    expect(store.selectedEvents).toEqual(['event_9'])
    // A filter would have hidden it; clearing one is said.
    expect(store.activeFilters.searchQuery).toBe('')
    expect(store.errors.map((notice) => notice.message)).toContain('The filters were cleared, to show the event.')
  })

  // The button was disabled while it checked, and "Show more" goes once pressed.
  it('keeps the keyboard’s place, and takes it along to what is shown', async () => {
    const seven: Finding = { ...late, total: 7, items: Array.from({ length: 7 }, (_, n) => ({ message: '', entities: [{ type: 'event', id: `e${n}`, name: `Find ${n + 1}` }] })) }
    let answerNow: (check: HistoryCheck) => void = () => {}
    vi.spyOn(apiClient.checks, 'ofGraph').mockResolvedValueOnce(answer([seven])).mockReturnValue(new Promise((resolve) => (answerNow = resolve)))
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Show 2 more' }))
    expect(screen.getByRole('button', { name: /Find 6/ })).toHaveFocus()

    const again = screen.getByRole('button', { name: 'Check again' })
    await userEvent.click(again)
    expect(again).toHaveAttribute('aria-disabled', 'true')
    expect(again).toHaveFocus()
    await userEvent.click(again)
    expect(apiClient.checks.ofGraph).toHaveBeenCalledTimes(2)
    answerNow(answer())
    await waitFor(() => expect(again).not.toHaveAttribute('aria-disabled'))
    expect(again).toHaveFocus()
  })

  it('says so when nothing is found, and when there is nothing to check', async () => {
    const check = vi.spyOn(apiClient.checks, 'ofGraph').mockResolvedValue(answer())
    show()
    expect(await screen.findByText(/Nothing found in/)).toHaveTextContent('Nothing found in The Engine Age (3 events, 1 arc and 2 links).')

    check.mockResolvedValue(answer([], { events: 0, arcs: 0, relationships: 0 }))
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await screen.findByText(/is empty, so there is nothing to check yet/)).toBeInTheDocument()
  })

  it('says what it could not judge, and not that it found nothing', async () => {
    const unsure = [{ kind: 'long_gap', message: '' }, { kind: 'arc_uneven', message: '', count: 2 }]
    vi.spyOn(apiClient.checks, 'ofGraph').mockResolvedValue(answer([], undefined, unsure))
    show()
    expect(await screen.findByText(/Nothing found by what could be checked/)).toHaveTextContent(
      'in The Engine Age (3 events, 1 arc and 2 links). There are too few events to say whether a silence is long and whether 2 arcs have a long empty stretch.'
    )
  })

  it('says in plain words that a check took too long', async () => {
    vi.spyOn(apiClient.checks, 'ofGraph').mockRejectedValue(Object.assign(new Error('Request timeout'), { status: 408 }))
    show()
    expect(await screen.findByRole('alert')).toHaveTextContent('It took longer than the server allows, so the server stopped. Try again in a moment')
  })

  it('shows a few of many, then the rest it was sent, then how many it was not', async () => {
    const items = Array.from({ length: 7 }, (_, i) => ({
      message: '',
      entities: [{ type: 'event' as const, id: `e${i}`, name: `Lone ${i}`, timestamp: '1850-01-01T00:00:00.000Z' }],
    }))
    vi.spyOn(apiClient.checks, 'ofGraph').mockResolvedValue(answer([{ kind: 'event_unlinked', level: 'thin', total: 1207, items }]))
    show()
    await screen.findByText('Lone 0')
    expect(screen.queryByText('Lone 6')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Show 2 more' }))
    expect(screen.getByText('Lone 6')).toBeInTheDocument()
    expect(screen.getByText(/And 1,200 more like these/)).toBeInTheDocument()
  })

  it('does not take a failed check for a clean one', async () => {
    vi.spyOn(apiClient.checks, 'ofGraph').mockRejectedValue(new Error('boom'))
    show()
    expect(await screen.findByRole('alert')).toHaveTextContent('The history couldn’t be checked.')
    expect(screen.queryByText(/Nothing found/)).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled())
  })
})

describe('the words of a finding', () => {
  it('says how long a silence is, in years past counting by Date too', () => {
    const item = { message: '', entities: [], start: '-232999999-01-01T00:00:00.000Z', end: '-201600000-01-01T00:00:00.000Z' }
    expect(itemText('long_gap', item, null)).toBe('Nothing for 31,399,999 years.')
  })

  it('gives a long stretch by its years and a short one by its days', () => {
    const over = (start: string, end: string) => itemText('arc_uneven', { message: '', entities: [], start, end }, null)
    expect(over('1800-05-02T00:00:00.000Z', '1900-05-02T00:00:00.000Z')).toBe('1800 to 1900 (100 years).')
    expect(over('1800-05-02T00:00:00.000Z', '1800-06-02T00:00:00.000Z')).toBe('May 2, 1800 to Jun 2, 1800 (1 month).')
  })

  it('has no id to show for what is gone, and the server’s words for a kind it doesn’t know', () => {
    expect(refName({ type: 'arc', id: 'arc_1', missing: true })).toBe('An arc that was deleted')
    expect(wordsFor('something_new').says?.({ message: 'As the server put it.', entities: [] }, null)).toBe('As the server put it.')
  })
})
