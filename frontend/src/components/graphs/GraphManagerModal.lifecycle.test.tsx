/** Deleting, restoring and switching from the Graph Manager, with the real hooks over a small server (#167). */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { GraphManagerModal } from './GraphManagerModal'
import { apiClient } from '@/services/api'
import { getTabGraphId, setTabGraphId } from '@/services/activeGraph'
import { setWaitingSwitch } from '@/services/dialogHold'
import { useGlobalStore } from '@/stores/globalStore'
import { READS, setBrowserKey } from '@/test/browserKey'
import { currentAnnouncements, resetAnnouncements } from '@/components/a11y/announcer'
import type { Graph } from '@/types'

const graph = (id: string, name: string, rest: Partial<Graph> = {}): Graph =>
  ({
    id,
    name,
    description: '',
    status: 'active',
    version: 1,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    metadata: { eventCount: 22, arcCount: 4, relationshipCount: 17, pressureCount: 0 },
    ...rest,
  }) as Graph

let graphs: Graph[]
let active: string | null
const onClose = vi.fn()

function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <GraphManagerModal isOpen onClose={onClose} />
    </QueryClientProvider>
  )
  return userEvent.setup()
}

const row = (name: string) => screen.getByRole('heading', { name }).closest<HTMLElement>('[data-graph-row]')!

/** What the manager says came of it: focused by name, while the status inside says the words, so they are heard once (#170). */
const result = () => screen.getByRole('group', { name: 'Result' })

beforeEach(() => {
  vi.restoreAllMocks()
  resetAnnouncements()
  onClose.mockReset()
  graphs = [
    graph('engine', 'The Engine Age'),
    graph('clerks', 'Clerks Prevail', { parentGraphId: 'engine', branchPoint: 3 }),
    graph('vael', 'Vael', { updatedAt: '2026-02-01T00:00:00Z' }),
  ]
  active = 'engine'
  setTabGraphId('engine')

  const withParents = (list: Graph[]) =>
    list.map((each) => {
      const parent = graphs.find((other) => other.id === each.parentGraphId)
      return parent?.status === 'deleted'
        ? { ...each, deletedParent: { id: parent.id, name: parent.name, restorable: true } }
        : each
    })
  const api = apiClient.graphs
  vi.spyOn(api, 'getAll').mockImplementation(async (params) => {
    const list = withParents(graphs.filter((each) => (params?.status === 'deleted') === (each.status === 'deleted')))
    return { graphs: list, total: list.length }
  })
  vi.spyOn(api, 'getActive').mockImplementation(async () => graphs.find((each) => each.id === active) as Graph)
  vi.spyOn(api, 'getById').mockImplementation(async (id) => {
    const found = graphs.find((each) => each.id === id && each.status !== 'deleted')
    if (!found) throw new Error('Graph not found')
    return found
  })
  vi.spyOn(api, 'getBranches').mockResolvedValue([])
  vi.spyOn(api, 'getVersions').mockResolvedValue([])
  vi.spyOn(api, 'countVersions').mockResolvedValue(48)
  vi.spyOn(api, 'switch').mockImplementation(async (id) => {
    active = id
    return undefined as never
  })
  vi.spyOn(api, 'delete').mockImplementation(async (id) => {
    graphs = graphs.map((each) =>
      each.id === id ? { ...each, status: 'deleted', deleted: { at: '2026-03-01T00:00:00Z', from: 'active' } } : each
    )
  })
  vi.spyOn(api, 'restore').mockImplementation(async (id) => {
    graphs = graphs.map((each) => (each.id === id ? { ...each, status: 'active', deleted: undefined } : each))
    return graphs.find((each) => each.id === id)!
  })
  vi.spyOn(api, 'deletePermanently').mockImplementation(async (id) => {
    graphs = graphs.filter((each) => each.id !== id)
    return true
  })
})

it.each([
  ['a key that only reads', READS, [true, true]],
  ['a key that changes graphs and is no admin', [...READS, 'write:graphs' as const], [null, true]],
  ['an admin key', ['admin' as const], [null, null]],
])('offers %s what it may do with a deleted graph', async (_key, permissions, [restore, remove]) => {
  graphs = graphs.map((each) => (each.id === 'vael' ? { ...each, status: 'deleted' } : each))
  setBrowserKey([...permissions])
  try {
    const user = open()
    await user.click(await screen.findByRole('tab', { name: 'deleted' }))
    const heldBack = (name: string) => screen.getByRole('button', { name }).getAttribute('aria-disabled')
    await screen.findByRole('button', { name: 'Restore Vael' })
    expect(heldBack('Restore Vael')).toBe(restore && 'true')
    expect(heldBack('Delete permanently: Vael')).toBe(remove && 'true')
  } finally {
    act(() => setBrowserKey(null))
  }
})

describe('deleting a graph (#167)', () => {
  it('says what goes, what stays, what opens next and how to get it back; then opens the next graph', async () => {
    const user = open()
    await user.click(await screen.findByRole('button', { name: 'The Engine Age' }))
    await user.click(within(row('The Engine Age')).getByRole('button', { name: 'Delete' }))

    const dialog = screen.getByRole('dialog', { name: 'Delete “The Engine Age”?' })
    await waitFor(() => expect(dialog).toHaveTextContent('Its 22 events, 4 arcs, 17 causal links and 48 versions go with it.'))
    expect(dialog).toHaveTextContent('Its branch “Clerks Prevail” stays, but can’t be compared or merged with it while it is deleted.')
    expect(dialog).toHaveTextContent('This graph is open: “Vael” opens in its place.')
    expect(dialog).toHaveTextContent('You can restore it from Deleted in the Graph Manager.')
    expect(dialog).not.toHaveTextContent(/cannot be undone/i)

    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText(/“The Engine Age” was deleted\. You can restore it from Deleted\. “Vael” is open now\./)).toHaveAttribute('role', 'status')
    expect(result()).toHaveFocus()
    expect(getTabGraphId()).toBe('vael')
    expect(active).toBe('vael')
    await waitFor(() => expect(row('Clerks Prevail')).toHaveTextContent('Branch of “The Engine Age”, which was deleted'))
    // The line said which graph is open: "Now showing Vael" would say it again.
    expect(currentAnnouncements()).toEqual([])
  })

  it('leaves no graph open when it was the only one', async () => {
    graphs = [graphs[0]!]
    const user = open()
    await user.click(await screen.findByRole('button', { name: 'The Engine Age' }))
    await user.click(within(row('The Engine Age')).getByRole('button', { name: 'Delete' }))
    const dialog = screen.getByRole('dialog', { name: 'Delete “The Engine Age”?' })
    expect(dialog).toHaveTextContent('no other is there to open in its place')
    vi.mocked(apiClient.graphs.getActive).mockResolvedValue(null as never)
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText(/No graph is open now\./)).toBeInTheDocument()
    expect(getTabGraphId()).toBeNull()
  })
})

describe('the Deleted section (#167)', () => {
  beforeEach(() => {
    graphs = graphs.map((each) => (each.id === 'vael' ? { ...each, status: 'deleted', deleted: { at: '2026-03-01T00:00:00Z', from: 'active' } } : each))
  })

  it('restores a graph', async () => {
    const user = open()
    await screen.findByRole('button', { name: 'The Engine Age' })
    expect(screen.queryByRole('heading', { name: 'Vael' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: 'deleted' }))
    await user.click(await screen.findByRole('button', { name: 'Restore Vael' }))
    expect(await screen.findByText('“Vael” was restored. It is in Graphs again.')).toBeInTheDocument()
    expect(result()).toHaveFocus()
    expect(await screen.findByText('No deleted graphs.')).toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: 'graphs' }))
    expect(await screen.findByRole('heading', { name: 'Vael' })).toBeInTheDocument()
  })

  it('says why a restore failed, beside the graph', async () => {
    vi.mocked(apiClient.graphs.restore).mockRejectedValue(new Error('Its files could not be read.'))
    const user = open()
    await user.click(screen.getByRole('tab', { name: 'deleted' }))
    await user.click(await screen.findByRole('button', { name: 'Restore Vael' }))
    expect(await within(row('Vael')).findByRole('alert')).toHaveTextContent('Couldn’t restore it: Its files could not be read.')
    expect(screen.getByRole('button', { name: 'Restore Vael' })).toHaveFocus()
  })

  it('never disables the button that holds the focus while a graph is restored (#170)', async () => {
    let refuse: () => void = () => undefined
    vi.mocked(apiClient.graphs.restore).mockReturnValue(new Promise((_, reject) => (refuse = () => reject(new Error('No.')))))
    const user = open()
    await user.click(screen.getByRole('tab', { name: 'deleted' }))
    const button = await screen.findByRole('button', { name: 'Restore Vael' })
    await user.click(button)
    await waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'))
    expect(button).toBeEnabled()
    await user.click(button)
    expect(apiClient.graphs.restore).toHaveBeenCalledTimes(1)
    await act(async () => refuse())
    expect(button).toHaveFocus()
  })

  it('deletes for good only once its name is typed, and shows a refusal in the dialog', async () => {
    const user = open()
    await user.click(screen.getByRole('tab', { name: 'deleted' }))
    await user.click(await screen.findByRole('button', { name: 'Delete permanently: Vael' }))
    let dialog = screen.getByRole('dialog', { name: 'Permanently delete “Vael”?' })
    expect(dialog).toHaveTextContent('This cannot be undone.')
    expect(within(dialog).getByRole('textbox')).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: 'Delete permanently: Vael' })).toHaveFocus()
    await user.keyboard('{Enter}')
    dialog = screen.getByRole('dialog', { name: 'Permanently delete “Vael”?' })
    const confirm = within(dialog).getByRole('button', { name: 'Delete permanently' })
    expect(confirm).toBeDisabled()
    await user.type(within(dialog).getByRole('textbox'), 'Vae')
    expect(confirm).toBeDisabled()
    await user.type(within(dialog).getByRole('textbox'), 'l')

    vi.mocked(apiClient.graphs.deletePermanently).mockRejectedValueOnce(new Error('This needs a key with admin permission'))
    await user.click(confirm)
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('This needs a key with admin permission')

    await user.click(confirm)
    expect(await screen.findByText('“Vael” was permanently deleted.')).toBeInTheDocument()
    expect(apiClient.graphs.deletePermanently).toHaveBeenLastCalledWith('vael', 'Vael')
    expect(await screen.findByText('No deleted graphs.')).toBeInTheDocument()
    // Not lost with the row its button was in.
    expect(result()).toHaveFocus()
  })

  it('takes a name with a run of spaces as it can be typed, and says what goes with it', async () => {
    graphs = graphs.map((each) => (each.id === 'vael' ? { ...each, name: 'Vael,  as it was' } : each))
    const user = open()
    await user.click(screen.getByRole('tab', { name: 'deleted' }))
    await user.click(await screen.findByRole('button', { name: /^Delete permanently: Vael/ }))
    const dialog = screen.getByRole('dialog', { name: /^Permanently delete/ })
    expect(dialog).toHaveTextContent('are removed for good, with the server’s backups and exports of it. Files you downloaded stay.')
    await user.type(within(dialog).getByRole('textbox'), 'Vael, as it was')
    expect(within(dialog).getByRole('button', { name: 'Delete permanently' })).toBeEnabled()
  })

  it('does not say that what is done there applies to the open graph, when that changes elsewhere', async () => {
    const user = open()
    await user.click(screen.getByRole('tab', { name: 'deleted' }))
    await user.click(await screen.findByRole('button', { name: 'Delete permanently: Vael' }))
    act(() => setWaitingSwitch({ id: 'clerks', name: 'Clerks Prevail' }))
    // Neither in the dialog nor over the list behind it.
    expect(screen.queryByTestId('graph-changed-notice')).not.toBeInTheDocument()
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('tab', { name: 'graphs' }))
    expect(screen.getByTestId('graph-changed-notice')).toBeInTheDocument()
    act(() => setWaitingSwitch(null))
  })

  it('tells two deleted graphs of one name apart by when they were deleted', async () => {
    graphs = [
      ...graphs,
      graph('vael-2', 'Vael', { status: 'deleted', deleted: { at: '2026-03-01T00:00:07Z', from: 'active' } }),
      graph('ash', 'Ash', { status: 'deleted', deleted: { at: '2026-03-01T00:00:00Z', from: 'active' } }),
    ]
    const user = open()
    await user.click(screen.getByRole('tab', { name: 'deleted' }))
    const restores = await screen.findAllByRole('button', { name: /^Restore Vael, deleted .*2026/ })
    expect(new Set(restores.map((button) => button.getAttribute('aria-label'))).size).toBe(2)
    expect(screen.getAllByRole('button', { name: /^Delete permanently: Vael, deleted .*2026/ })).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Restore Ash' })).toBeInTheDocument()
  })

  it('says when some of the files of a graph deleted for good are still there', async () => {
    vi.mocked(apiClient.graphs.deletePermanently).mockResolvedValue(false)
    const user = open()
    await user.click(screen.getByRole('tab', { name: 'deleted' }))
    await user.click(await screen.findByRole('button', { name: 'Delete permanently: Vael' }))
    const dialog = within(screen.getByRole('dialog', { name: /^Permanently delete/ }))
    await user.type(dialog.getByRole('textbox'), 'Vael')
    await user.click(dialog.getByRole('button', { name: 'Delete permanently' }))
    expect(await screen.findByText(/^“Vael” was permanently deleted\. Some of its files could not be removed/)).toBeInTheDocument()
    expect(result()).toHaveFocus()
  })
})

describe('switching from the manager (#167)', () => {
  it('waits for the answer, then closes', async () => {
    let answer: () => void = () => undefined
    vi.mocked(apiClient.graphs.switch).mockReturnValue(new Promise((resolve) => (answer = () => resolve(undefined as never))))
    const user = open()
    await user.click(await screen.findByRole('button', { name: 'Vael' }))
    await user.click(screen.getByRole('button', { name: 'Switch to Graph' }))
    expect(await screen.findByRole('button', { name: 'Switching…' })).toBeDisabled()
    expect(onClose).not.toHaveBeenCalled()
    answer()
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(getTabGraphId()).toBe('vael')
  })

  it('says a refusal in the notices when the manager was closed meanwhile, and closes nothing later', async () => {
    let refuse: () => void = () => undefined
    vi.mocked(apiClient.graphs.switch).mockReturnValue(new Promise((_, reject) => (refuse = () => reject(new Error('Graph not found')))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    const at = (isOpen: boolean) => (
      <QueryClientProvider client={client}>
        <GraphManagerModal isOpen={isOpen} onClose={onClose} />
      </QueryClientProvider>
    )
    const { rerender } = render(at(true))
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Vael' }))
    await user.click(screen.getByRole('button', { name: 'Switch to Graph' }))
    rerender(at(false))
    rerender(at(true))
    refuse()
    await waitFor(() =>
      expect(useGlobalStore.getState().errors.map((each) => each.message)).toContain('Couldn’t switch to “Vael”: Graph not found')
    )
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByText(/Couldn’t switch/, { selector: 'p[role="alert"]' })).not.toBeInTheDocument()
  })

  it('stays open and says why when it is refused', async () => {
    vi.mocked(apiClient.graphs.switch).mockRejectedValue(new Error('Graph not found'))
    const user = open()
    await user.click(await screen.findByRole('button', { name: 'Vael' }))
    await user.click(screen.getByRole('button', { name: 'Switch to Graph' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t switch to “Vael”: Graph not found')
    expect(onClose).not.toHaveBeenCalled()
    expect(getTabGraphId()).toBe('engine')
  })
})

describe('a branch whose first request got no answer (#171)', () => {
  const askFor = async (user: ReturnType<typeof open>, name: string) => {
    await user.click(await screen.findByRole('button', { name: /Branch this graph/ }))
    const dialog = screen.getByRole('dialog', { name: 'Create branch' })
    await user.type(within(dialog).getByLabelText('Branch name'), name)
    await user.click(within(dialog).getByRole('button', { name: 'Create branch' }))
    return dialog
  }

  it('is said to have been made already, from which version, when it lacks later changes', async () => {
    vi.mocked(apiClient.graphs.getVersions).mockResolvedValue([])
    const branch = vi.spyOn(apiClient.graphs, 'branch').mockRejectedValueOnce(Object.assign(new Error('no answer'), { status: 0 }))
    const user = open()
    const dialog = await askFor(user, 'What if')
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('it is not known yet whether the branch was made')
    vi.mocked(apiClient.graphs.getVersions).mockResolvedValue([{ version: 7 }] as never)
    branch.mockResolvedValue(graph('b1', 'What if', { parentGraphId: 'engine', branchPoint: 5 }))
    await user.click(within(dialog).getByRole('button', { name: 'Create branch' }))
    expect(await screen.findByText(/Branch “What if” had been made already, from version 5 of The Engine Age\./)).toBeInTheDocument()
    expect(branch.mock.calls[1]![2]).toBe(branch.mock.calls[0]![2])
  })

  it('is opened under the name it has now', async () => {
    vi.spyOn(apiClient.graphs, 'branch').mockRejectedValue(
      Object.assign(new Error('x'), { status: 409, code: 'IDEMPOTENCY_KEY_REUSED', details: { branch: { id: 'vael', name: 'Vael', deleted: false } } })
    )
    const user = open()
    const dialog = await askFor(user, 'Renamed one')
    await user.click(await within(dialog).findByRole('button', { name: 'Open “Vael”' }))
    await waitFor(() => expect(getTabGraphId()).toBe('vael'))
    expect(screen.queryByRole('dialog', { name: 'Create branch' })).not.toBeInTheDocument()
  })
})
