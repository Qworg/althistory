/** Viewing a version and branching from it, with the real hooks over a small server (#184). */
import { beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { type WorldCalendarSet, readWorldTimestamp } from '@althistory/calendar'
import { VersionHistoryPanel } from './VersionHistoryPanel'
import { APIError, apiClient, type GraphVersionWithEntities } from '@/services/api'
import { getTabGraphId, setTabGraphId } from '@/services/activeGraph'
import { READS, setBrowserKey } from '@/test/browserKey'
import type { Arc, CausalRelationship, Event, Graph, GraphContents, GraphVersion } from '@/types'

const event = (id: string, description: string, year: number, rest: Partial<Event> = {}): Event =>
  ({ id, description, actor: 'Babbage', target: 'Parliament', timestamp: `${year}-03-01T00:00:00.000Z`, confidence_score: 1, created_at: '', updated_at: '', ...rest }) as Event
const arc = (name: string): Arc =>
  ({ id: 'a1', name, description: '', start_time: '1830-01-01T00:00:00.000Z', end_time: '1850-01-01T00:00:00.000Z', level: 0, parent_arc_id: null }) as Arc
const link = { id: 'l1', cause_event_id: 'e1', effect_event_id: 'e2', weight: 0.5, evidence: '', confidence: 1, relationship_type: 'direct', created_at: '', updated_at: '' } as CausalRelationship

const THEN: GraphContents = {
  events: [event('e1', 'The engine is funded', 1834), event('e2', 'The engine is cancelled', 1842)],
  arcs: [arc('The Engine')],
  relationships: [link],
}
const NOW: GraphContents = {
  events: [event('e1', 'The engine is paid for', 1834, { actor: 'Peel' }), event('e3', 'The engine runs', 1848)],
  arcs: [arc('The Engine Age')],
  relationships: [],
}

const version = (number: number, rest: Partial<GraphVersion> = {}): GraphVersion =>
  ({ graphId: 'engine', version: number, timestamp: '2026-01-01T00:00:00Z', treeHash: '', commitHash: `c${number}`, changes: {}, ...rest }) as unknown as GraphVersion

const engine = {
  id: 'engine',
  name: 'The Engine Age',
  status: 'active',
  version: 9,
  metadata: { eventCount: 2, arcCount: 1, relationshipCount: 0, pressureCount: 0 },
} as Graph
let contents: Record<number, GraphContents>

function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <VersionHistoryPanel hideHeader />
    </QueryClientProvider>
  )
  return userEvent.setup()
}

beforeEach(() => {
  vi.restoreAllMocks()
  setTabGraphId('engine')
  contents = { 3: THEN, 7: NOW }
  const api = apiClient.graphs
  vi.spyOn(api, 'getActive').mockResolvedValue(engine)
  vi.spyOn(api, 'getById').mockResolvedValue(engine)
  vi.spyOn(api, 'getAll').mockResolvedValue({ graphs: [engine], total: 1 })
  const versions = [version(7), version(3, { label: 'Before the strike' })] as GraphVersionWithEntities[]
  vi.spyOn(api, 'getVersions').mockResolvedValue(versions)
  vi.spyOn(api, 'getVersionPage').mockResolvedValue({ versions, total: 2 })
  vi.spyOn(api, 'getContents').mockImplementation(async (_id, number) => contents[number]!)
  vi.spyOn(apiClient.events, 'getAll').mockResolvedValue([])
  vi.spyOn(apiClient.arcs, 'getAll').mockResolvedValue([])
  vi.spyOn(apiClient.causal, 'getRelationships').mockResolvedValue([])
})

describe('a history longer than one page (#171)', () => {
  const all = Array.from({ length: 23 }, (_, i) =>
    version(23 - i, {
      message: 23 - i === 2 ? 'Edited event “THE SALT TREATY is torn up”' : `Edit ${23 - i}`,
      changes: { eventsAdded: 1 } as GraphVersion['changes'],
    })
  ) as GraphVersionWithEntities[]
  let read: MockInstance<typeof apiClient.graphs.getVersionPage>

  beforeEach(() => {
    vi.spyOn(apiClient.graphs, 'getVersions').mockImplementation(async (_id, limit) => all.slice(0, limit))
    read = vi.spyOn(apiClient.graphs, 'getVersionPage').mockImplementation(async (_id, { limit = 50, offset = 0, q = '' }) => {
      const matching = all.filter((one) => (one.message ?? '').toLowerCase().includes(q.toLowerCase()))
      return { versions: matching.slice(offset, offset + limit), total: matching.length }
    })
  })

  it('says how much of it is listed, and loads the rest', async () => {
    const user = open()
    expect(await screen.findByText('Newest 20 of 23')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'View version 1' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Load older versions' }))
    await user.click(await screen.findByRole('button', { name: 'Show 20 earlier edits in this session' }))
    expect(await screen.findByRole('button', { name: 'View version 1' })).toBeInTheDocument()
    expect(screen.queryByText(/^Newest/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Load older versions' })).not.toBeInTheDocument()
    expect(read.mock.calls.map(([, page]) => page.offset)).toEqual([0, 20])
  })

  it('keeps the list and offers another try when the older ones do not come', async () => {
    const user = open()
    const button = await screen.findByRole('button', { name: 'Load older versions' })
    read.mockRejectedValueOnce(new APIError('No answer', 0))
    await user.click(button)
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load older versions.')
    expect(screen.getByRole('button', { name: 'View version 23' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(screen.queryByText(/^Newest/)).not.toBeInTheDocument()
  })

  it('finds a version that is not listed yet, and says what restoring it undoes', async () => {
    const user = open()
    await user.type(await screen.findByRole('searchbox', { name: 'Find a version' }), 'salt treaty')
    expect(screen.queryByText(/No version matches/)).not.toBeInTheDocument()
    expect(await screen.findByText('Edited event “THE SALT TREATY is torn up”')).toBeInTheDocument()
    expect(read).toHaveBeenLastCalledWith('engine', { limit: 20, offset: 0, q: 'salt treaty' })
    await user.click(screen.getByRole('button', { name: 'Restore version 2…' }))
    expect(await screen.findByText('Removes 21 events')).toBeInTheDocument()
  })

  it('adds up a restore over more versions than the server gives at once, and says while it does or cannot', async () => {
    const many = Array.from({ length: 2300 }, (_, i) =>
      version(2300 - i, { message: i === 2298 ? 'The first draft' : `Edit ${2300 - i}`, changes: { eventsAdded: 1 } as GraphVersion['changes'] })
    ) as GraphVersionWithEntities[]
    vi.mocked(apiClient.graphs.getVersions).mockImplementation(async (_id, limit) => many.slice(0, limit))
    let fail = true
    read.mockImplementation(async (_id, { limit = 50, offset = 0, q = '' }) => {
      if (offset === 1000 && fail) throw new APIError('No answer', 0)
      const matching = many.filter((one) => one.message.includes(q))
      return { versions: matching.slice(offset, offset + limit), total: matching.length }
    })
    const user = open()
    const restoreOldest = async () => {
      await user.click(await screen.findByRole('button', { name: 'Restore version 2…' }))
      return screen.getByRole('dialog', { name: 'Restore version 2?' })
    }
    await user.type(await screen.findByRole('searchbox', { name: 'Find a version' }), 'first draft')
    expect(await within(await restoreOldest()).findByText(/could not be added up/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    fail = false
    expect(await within(await restoreOldest()).findByText('Removes 2298 events')).toBeInTheDocument()
    expect(screen.queryByText(/could not be added up/)).not.toBeInTheDocument()
  })

  it('says that nothing matches only once all of it was searched', async () => {
    const user = open()
    await user.type(await screen.findByRole('searchbox', { name: 'Find a version' }), 'nowhere')
    expect(screen.getByText('Searching all 23 versions…')).toBeInTheDocument()
    expect(screen.queryByText(/No version matches/)).not.toBeInTheDocument()
    expect(await screen.findByText('No version matches “nowhere”.')).toBeInTheDocument()
  })
})

describe('viewing a version (#184)', () => {
  it('holds back branching and restoring for a key that may not', async () => {
    setBrowserKey(READS)
    try {
      const user = open()
      expect(await screen.findByRole('button', { name: 'Branch from version 3…' })).toHaveAttribute('aria-disabled', 'true')
      await user.click(screen.getByRole('button', { name: 'View version 3' }))
      const dialog = within(screen.getByRole('dialog', { name: 'Version 3: Before the strike' }))
      expect(dialog.getByRole('button', { name: 'Branch from version 3…' })).toHaveAttribute('aria-disabled', 'true')
      expect(dialog.getByRole('button', { name: 'Restore version 3…' })).toHaveAttribute('aria-disabled', 'true')
    } finally {
      act(() => setBrowserKey(null))
    }
  })

  it('shows what differs from now, in events, arcs and links, then what it holds', async () => {
    const user = open()
    await user.click(await screen.findByRole('button', { name: 'View version 3' }))
    const dialog = screen.getByRole('dialog', { name: 'Version 3: Before the strike' })
    expect(await within(dialog).findByText(/Since version 3: 1 added, 2 changed and 2 deleted\./)).toBeInTheDocument()

    const rows = within(within(dialog).getByRole('list', { name: 'What differs from now' })).getAllByRole('listitem')
    const text = rows.map((row) => row.textContent)
    expect(text).toEqual([
      expect.stringMatching(/Changed since.*The engine is paid for.*Was “The engine is funded” · Actor: Babbage → Peel/),
      expect.stringMatching(/Deleted since.*The engine is cancelled/),
      expect.stringMatching(/Added since.*The engine runs/),
      expect.stringMatching(/Changed since.*The Engine Age.*\(arc\).*Name: The Engine → The Engine Age/),
      expect.stringMatching(/Deleted since.*The engine is paid for → The engine is cancelled.*\(causal link\)/),
    ])

    await user.type(within(dialog).getByRole('searchbox'), 'cancelled')
    await waitFor(() => expect(within(dialog).getAllByRole('listitem')).toHaveLength(2))
    // Said once typing stops, inside the dialog (#170).
    await waitFor(() => expect(within(dialog).getByRole('status')).toHaveTextContent('2 of 5 rows match.'), { timeout: 3000 })
    await user.clear(within(dialog).getByRole('searchbox'))

    await user.click(within(dialog).getByRole('button', { name: 'What it holds' }))
    expect(within(dialog).getByText('2 events, 1 arc and 1 causal link.')).toBeInTheDocument()
    expect(within(within(dialog).getByRole('list', { name: 'Events' })).getAllByRole('listitem')[0]).toHaveTextContent('The engine is funded')
    // Nothing was restored by looking.
    await user.click(within(dialog).getByRole('button', { name: 'Restore version 3…' }))
    expect(screen.getByRole('dialog', { name: 'Restore version 3?' })).toBeInTheDocument()
  })

  it('keeps the focus in the list when the last page of rows takes "Show more" away (#170)', async () => {
    contents[7] = { ...NOW, events: Array.from({ length: 201 }, (_, i) => event(`many-${i}`, `Event ${i}`, 1800)) }
    const user = open()
    await user.click(await screen.findByRole('button', { name: 'View version 7' }))
    const dialog = within(screen.getByRole('dialog', { name: 'Version 7' }))
    await user.click(await dialog.findByRole('button', { name: 'Show 1 more of 201' }))
    expect(dialog.queryByRole('button', { name: /^Show/ })).not.toBeInTheDocument()
    expect(dialog.getByRole('list', { name: 'Events' })).toHaveFocus()
  })

  it('shows each side in the calendar it had, and a date both write the same as no difference (#177)', async () => {
    const world = (dayLength: number): WorldCalendarSet => ({
      version: 2,
      dayLength,
      primary: 'vael',
      calendars: [{ id: 'vael', name: 'the Reckoning', parts: ['Lowtide', 'Thaw'].map((name) => ({ name, days: 30 })), epoch: 0, eras: [{ label: 'AR', from: 1 }] }],
    })
    const [LONG, SHORT] = [world(108_000), world(86_400)]
    const at = (set: WorldCalendarSet, date: string) => ({ timestamp: readWorldTimestamp(set, date)!.iso })
    const age = (set: WorldCalendarSet): Arc => ({ ...arc('The Age of Salt'), start_time: at(set, 'Lowtide 1, 300 AR').timestamp, end_time: at(set, 'Thaw 9, 312 AR').timestamp })
    contents[3] = {
      calendar: LONG,
      events: [event('e1', 'The flood', 1, at(LONG, 'Thaw 4, 312 AR')), event('e2', 'The census', 1, at(LONG, 'Thaw 5, 312 AR')), event('e4', 'The fire', 1, at(LONG, 'Thaw 7, 312 AR'))],
      arcs: [age(LONG)],
      relationships: [],
    }
    contents[7] = {
      calendar: SHORT,
      events: [event('e1', 'The flood', 1, at(SHORT, 'Thaw 4, 312 AR')), event('e2', 'The census', 1, at(SHORT, 'Thaw 6, 312 AR')), event('e3', 'The rise', 1, at(SHORT, 'Thaw 8, 312 AR'))],
      arcs: [age(SHORT)],
      relationships: [],
    }
    const user = open()
    await user.click(await screen.findByRole('button', { name: 'View version 3' }))
    const dialog = screen.getByRole('dialog')
    expect(await within(dialog).findByText(/Since version 3: 1 added, 1 changed and 1 deleted\./)).toBeInTheDocument()
    expect(dialog).toHaveTextContent('The graph has another calendar now.')
    const text = within(dialog).getAllByRole('listitem').map((row) => row.textContent)
    expect(text).toEqual([
      expect.stringMatching(/Changed since.*Thaw 6, 312 AR.*The census.*Thaw 5, 312 AR → Thaw 6, 312 AR/),
      expect.stringMatching(/Deleted since.*Thaw 7, 312 AR.*The fire/),
      expect.stringMatching(/Added since.*Thaw 8, 312 AR.*The rise/),
    ])
    await user.click(within(dialog).getByRole('button', { name: 'What it holds' }))
    expect(within(dialog).getByText('Thaw 4, 312 AR')).toBeInTheDocument()
    expect(within(dialog).getByText('Lowtide 1, 300 AR – Thaw 9, 312 AR')).toBeInTheDocument()
  })

  it('shows only what it holds for the current version, which is not restored', async () => {
    const user = open()
    await user.click(await screen.findByRole('button', { name: 'View version 7' }))
    const dialog = screen.getByRole('dialog', { name: 'Version 7' })
    expect(await within(dialog).findByText('2 events, 1 arc and 0 causal links.')).toBeInTheDocument()
    expect(dialog).toHaveTextContent('This is the current version')
    expect(within(dialog).queryByRole('button', { name: /Restore/ })).not.toBeInTheDocument()
  })

  it('says so when the version cannot be read', async () => {
    vi.mocked(apiClient.graphs.getContents).mockRejectedValue(new APIError('A record of version 3 cannot be read', 422))
    const user = open()
    await user.click(await screen.findByRole('button', { name: 'View version 3' }))
    expect(await within(screen.getByRole('dialog')).findByText(/A record of version 3 cannot be read/)).toBeInTheDocument()
    expect(screen.queryByText(/Since version 3/)).not.toBeInTheDocument()
  })

  it('shows inferred pressures that differ, though nothing else does', async () => {
    const pressure = (id: string, description: string, confidence_score = 0.5) => ({ id, description, confidence_score, pressure_type: 'economic' as const })
    contents[3] = { ...NOW, pressures: [pressure('p1', 'Debt'), pressure('p2', 'Unrest')] }
    contents[7] = { ...NOW, pressures: [pressure('p1', 'Debt', 0.9), pressure('p3', 'Reform')] }
    const user = open()
    await user.click(await screen.findByRole('button', { name: 'View version 3' }))
    const dialog = screen.getByRole('dialog')
    expect(await within(dialog).findByText(/Since version 3: 1 added, 1 changed and 1 deleted\./)).toBeInTheDocument()
    expect(within(dialog).queryByText(/Nothing differs/)).not.toBeInTheDocument()
    const rows = within(dialog).getAllByRole('listitem').map((row) => row.textContent)
    expect(rows).toEqual([
      expect.stringMatching(/Changed since.*Debt.*\(inferred pressure\).*Confidence: .*0\.5.* → .*0\.9/),
      expect.stringMatching(/Added since.*Reform/),
      expect.stringMatching(/Deleted since.*Unrest/),
    ])
  })

  it('names the records of a damaged version, compares the rest, and does not offer to restore it', async () => {
    contents[3] = { ...THEN, events: [THEN.events[1]!], unreadable: [{ type: 'event', id: 'e1' }] }
    const user = open()
    await user.click(await screen.findByRole('button', { name: 'View version 3' }))
    const dialog = screen.getByRole('dialog')
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      '1 record of version 3 can’t be read: the event “The engine is paid for”. It is left out below, and the version can’t be restored or branched from.'
    )
    // Neither "added since" nor "changed since": nothing is known of it.
    const rows = within(dialog).getAllByRole('listitem').map((row) => row.textContent)
    expect(rows.filter((row) => /The engine is paid for(?! →)/.test(row ?? ''))).toEqual([])
    expect(dialog).not.toHaveTextContent('Restoring it undoes all of this.')
    expect(within(dialog).getByRole('button', { name: 'Restore version 3…' })).toBeDisabled()
    expect(within(dialog).getByRole('button', { name: 'Branch from version 3…' })).toBeDisabled()
  })

  it('says before a restore that the version is damaged', async () => {
    contents[3] = { ...THEN, events: [THEN.events[1]!], unreadable: [{ type: 'event', id: 'e1' }] }
    const user = open()
    await user.click(await screen.findByRole('button', { name: /Restore.*version 3/ }))
    const dialog = screen.getByRole('dialog', { name: 'Restore version 3?' })
    await waitFor(() =>
      expect(within(dialog).getByRole('alert')).toHaveTextContent(
        'Version 3 can’t be restored: 1 record of it can’t be read, the event “The engine is paid for”.'
      )
    )
    expect(within(dialog).getByRole('button', { name: 'Restore version 3' })).toBeDisabled()
  })

  it('draws a large version a page at a time', async () => {
    contents[3] = { events: Array.from({ length: 5000 }, (_, i) => event(`x${i}`, `Event ${i}`, 1000 + (i % 900))), arcs: [], relationships: [] }
    contents[7] = { events: [], arcs: [], relationships: [] }
    const user = open()
    await user.click(await screen.findByRole('button', { name: 'View version 3' }))
    const dialog = screen.getByRole('dialog')
    const list = await within(dialog).findByRole('list', { name: 'What differs from now' })
    expect(list.children).toHaveLength(200)
    await user.click(within(dialog).getByRole('button', { name: 'Show 200 more of 5000' }))
    expect(list.children).toHaveLength(400)
  })
})

describe('branching from a version (#184)', () => {
  it('gives focus back to the button that opened it, from the list and from the version’s own dialog', async () => {
    const user = open()
    const button = await screen.findByRole('button', { name: 'Branch from version 3…' })
    await user.click(button)
    expect(screen.getByLabelText('Branch name')).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(button).toHaveFocus()

    const view = screen.getByRole('button', { name: 'View version 3' })
    await user.click(view)
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Branch from version 3…' }))
    expect(screen.getByLabelText('Branch name')).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(view).toHaveFocus()
  })

  it('says that the branch was deleted since, then makes a new one with a new key (#171)', async () => {
    const deleted = new APIError('x', 409, 'IDEMPOTENCY_KEY_REUSED', { branch: { id: 'b0', name: 'What if', deleted: true } })
    const send = vi
      .spyOn(apiClient.graphs, 'branch')
      .mockRejectedValueOnce(deleted)
      .mockResolvedValue({ ...engine, id: 'b1', name: 'What if', branchPoint: 3 } as Graph)
    const user = open()
    await user.click(await screen.findByRole('button', { name: 'Branch from version 3…' }))
    const dialog = screen.getByRole('dialog', { name: 'Branch from version 3' })
    await user.click(within(dialog).getByRole('button', { name: 'Create branch' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('It was made, and deleted since. Create it again to make a new one.')
    expect(within(dialog).queryByRole('button', { name: /^Open/ })).not.toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Create branch' }))
    expect(await within(dialog).findByRole('status')).toHaveTextContent('Branch What if created. The Engine Age is unchanged.')
    expect(send.mock.calls[1]![2]).not.toBe(send.mock.calls[0]![2])
  })

  it('sends the version, and opens the branch when asked', async () => {
    const branch = { ...engine, id: 'b1', name: 'What if', parentGraphId: 'engine', branchPoint: 3 } as Graph
    const send = vi.spyOn(apiClient.graphs, 'branch').mockResolvedValue(branch)
    vi.spyOn(apiClient.graphs, 'switch').mockRejectedValueOnce(new Error('The server is busy')).mockResolvedValue(undefined as never)
    const user = open()
    await user.click(await screen.findByRole('button', { name: 'Branch from version 3…' }))
    const dialog = screen.getByRole('dialog', { name: 'Branch from version 3' })
    expect(dialog).toHaveTextContent('The branch starts as The Engine Age was at version 3 (“Before the strike”), without what was changed since.')
    const name = within(dialog).getByLabelText('Branch name')
    expect(name).toHaveValue('The Engine Age — from “Before the strike”')
    await user.clear(name)
    await user.type(name, 'What if')
    await user.click(within(dialog).getByRole('button', { name: 'Create branch' }))
    const asked = {
      branchName: 'What if',
      description: 'Branched from version 3 (“Before the strike”).',
      version: 3,
    }
    // With the key that makes sending it again safe (#171).
    expect(send).toHaveBeenCalledWith('engine', asked, expect.any(String))
    await user.click(await within(dialog).findByRole('button', { name: 'Switch to branch' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Couldn’t switch to “What if”: The server is busy.')
    await user.click(within(dialog).getByRole('button', { name: 'Switch to branch' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(getTabGraphId()).toBe('b1')
  })
})
