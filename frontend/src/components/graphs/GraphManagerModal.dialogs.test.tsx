/**
 * The Graph Manager with the real ModalBase: its sub-dialogs keep the dialog
 * keyboard contract (#101), its rows are reachable by keyboard and its edit
 * form is labelled (#102), and a failed edit or delete is shown, not only
 * logged, with the edit form kept open (#100).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { GraphManagerModal } from './GraphManagerModal'
import { useGraphManagement, useGraphBranches, useGraphHeadVersion } from '@/hooks/useGraphs'
import { useGlobalStore } from '@/stores/globalStore'
import type { Graph } from '@/types'

vi.mock('@/hooks/useGraphs')

const graphs: Graph[] = [
  {
    id: 'graph1',
    name: 'Main Timeline',
    description: 'Primary',
    status: 'active',
    version: 3,
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-15T00:00:00Z',
    metadata: { eventCount: 1, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
  },
  {
    id: 'graph2',
    name: 'Alternative Branch',
    description: 'What-if',
    status: 'active',
    version: 1,
    createdAt: '2024-01-10T00:00:00Z',
    updatedAt: '2024-01-14T00:00:00Z',
    metadata: { eventCount: 1, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
  },
]

type GraphManagement = ReturnType<typeof useGraphManagement>

function management(overrides: Partial<GraphManagement> = {}): GraphManagement {
  return {
    activeGraphId: 'graph1',
    activeGraph: graphs[0],
    graphs,
    totalGraphs: graphs.length,
    isLoading: false,
    isLoadingGraphs: false,
    isLoadingActive: false,
    error: null,
    createGraph: vi.fn(),
    updateGraph: vi.fn().mockResolvedValue(graphs[0]),
    deleteGraph: vi.fn().mockResolvedValue(undefined),
    branchGraph: vi.fn(),
    mergeGraph: vi.fn(),
    rollbackGraph: vi.fn(),
    switchGraph: vi.fn(),
    switchGraphAsync: vi.fn().mockResolvedValue(undefined),
    isCreating: false,
    isUpdating: false,
    isDeleting: false,
    isBranching: false,
    isMerging: false,
    isRollingBack: false,
    isSwitching: false,
    switchError: null,
    switchTargetId: null,
    clearSwitchError: vi.fn(),
    ...overrides,
  } as GraphManagement
}

function Harness() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open it
      </button>
      <GraphManagerModal isOpen={open} onClose={() => setOpen(false)} />
    </>
  )
}

describe('GraphManagerModal dialogs and keyboard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useGlobalStore.getState().clearErrors()
    vi.mocked(useGraphManagement).mockReturnValue(management())
    vi.mocked(useGraphBranches).mockReturnValue({ data: [], isLoading: false } as unknown as ReturnType<typeof useGraphBranches>)
    vi.mocked(useGraphHeadVersion).mockReturnValue(null)
  })

  it('has no height of its own on a phone, where it left the foot of the screen blank (#182)', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'Open it' }))
    const body = screen.getByRole('tablist', { name: 'Graph Manager sections' }).parentElement!
    expect(body.className.split(/\s+/).filter((name) => name.includes('max-h'))).toEqual(['lg:max-h-[70vh]'])
  })

  it('Create branch: focus in, trapped, Escape closes it and not the manager, focus restored', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'Open it' }))
    const branchButton = screen.getByRole('button', { name: 'Branch this graph' })
    await user.click(branchButton)

    const dialog = screen.getByRole('dialog', { name: 'Create branch' })
    expect(document.activeElement).toBe(screen.getByLabelText('Branch name'))
    await user.tab({ shift: true })
    await user.tab({ shift: true })
    expect(dialog).toContainElement(document.activeElement as HTMLElement)

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Create branch' })).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Graph Manager' })).toBeInTheDocument()
    expect(document.activeElement).toBe(branchButton)
  })

  it('Delete graph: focus on Cancel, Escape closes only the confirmation, focus restored', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'Open it' }))
    await user.click(screen.getByRole('button', { name: 'Alternative Branch' }))
    const deleteButton = screen.getByRole('button', { name: 'Delete' })
    await user.click(deleteButton)

    const dialog = screen.getByRole('dialog', { name: 'Delete “Alternative Branch”?' })
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }))
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Delete “Alternative Branch”?' })).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Graph Manager' })).toBeInTheDocument()
    expect(document.activeElement).toBe(deleteButton)
  })

  it('reaches a graph row by keyboard and opens its actions with Enter (#102)', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'Open it' }))

    const rowButton = screen.getByRole('button', { name: 'Alternative Branch' })
    expect(rowButton).toHaveAttribute('aria-expanded', 'false')
    rowButton.focus()
    await user.keyboard('{Enter}')
    expect(rowButton).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: 'Switch to Graph' })).toBeInTheDocument()
  })

  it('labels the edit form fields (#102) and keeps the form open when the save fails (#100)', async () => {
    const updateGraph = vi.fn().mockRejectedValue(new Error('Name already taken'))
    vi.mocked(useGraphManagement).mockReturnValue(management({ updateGraph }))
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'Open it' }))
    await user.click(screen.getByRole('button', { name: 'Alternative Branch' }))
    await user.click(screen.getByRole('button', { name: 'Edit' }))

    const name = screen.getByLabelText('Graph name')
    expect(screen.getByLabelText('Description')).toBeInTheDocument()
    expect(screen.getByLabelText('Status')).toBeInTheDocument()
    await user.clear(name)
    await user.type(name, 'Renamed')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(updateGraph).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(useGlobalStore.getState().errors.map((e) => e.message)).toContain(
        `Couldn't save "Renamed": Name already taken`
      )
    )
    expect(screen.getByLabelText('Graph name')).toHaveValue('Renamed')
  })

  it('sends only the fields that were changed (#158)', async () => {
    const updateGraph = vi.fn().mockResolvedValue(graphs[1])
    vi.mocked(useGraphManagement).mockReturnValue(management({ updateGraph }))
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'Open it' }))
    await user.click(screen.getByRole('button', { name: 'Alternative Branch' }))
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await user.type(screen.getByLabelText('Description'), '!')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(updateGraph).toHaveBeenCalledWith({ id: 'graph2', data: { description: 'What-if!' } })
  })

  it('asks before Escape drops an inline edit, and keeps it when told to (#180)', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'Open it' }))
    await user.click(screen.getByRole('button', { name: 'Alternative Branch' }))
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await user.type(screen.getByLabelText('Graph name'), ' II')
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(screen.getByLabelText('Graph name')).toHaveValue('Alternative Branch II')
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('asks before Escape drops a new graph with a world calendar (#180)', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'Open it' }))
    await user.click(screen.getByRole('button', { name: 'New Graph' }))
    await user.click(screen.getByRole('button', { name: 'Add a world calendar' }))
    // Said on leaving a name never begun, the message moved the button being pressed.
    expect(screen.queryByText('Name is required')).not.toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.getByText('Discard your changes?')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(screen.getByLabelText('Calendar name')).toBeInTheDocument()
  })

  it('closes the edit form only once the save has landed', async () => {
    let resolve: (value: Graph) => void = () => {}
    const updateGraph = vi.fn(() => new Promise<Graph>((r) => (resolve = r)))
    vi.mocked(useGraphManagement).mockReturnValue(management({ updateGraph }))
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'Open it' }))
    await user.click(screen.getByRole('button', { name: 'Alternative Branch' }))
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await user.type(screen.getByLabelText('Graph name'), ' II')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(screen.getByLabelText('Graph name')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Saving…' })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('button', { name: 'Saving…' })).toHaveFocus()
    resolve(graphs[1]!)
    await waitFor(() => expect(screen.queryByLabelText('Graph name')).not.toBeInTheDocument())
    expect(updateGraph).toHaveBeenCalledTimes(1)
  })

  it('shows a failed delete in the notification center (#100)', async () => {
    const deleteGraph = vi.fn().mockRejectedValue(new Error('Graph is locked'))
    vi.mocked(useGraphManagement).mockReturnValue(management({ deleteGraph }))
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'Open it' }))
    await user.click(screen.getByRole('button', { name: 'Alternative Branch' }))
    await user.click(screen.getByRole('button', { name: 'Delete' }))
    await user.click(within(screen.getByRole('dialog', { name: 'Delete “Alternative Branch”?' })).getByRole('button', { name: 'Delete' }))

    await waitFor(() =>
      expect(useGlobalStore.getState().errors.map((e) => e.message)).toContain(
        `Couldn't delete "Alternative Branch": Graph is locked`
      )
    )
  })

  it('shows a failed graph create, and keeps the form with its name (#100)', async () => {
    const createGraph = vi.fn().mockRejectedValue(new Error('Name already taken'))
    vi.mocked(useGraphManagement).mockReturnValue(management({ createGraph }))
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'Open it' }))
    await user.click(screen.getByRole('button', { name: 'New Graph' }))
    await user.type(screen.getByLabelText(/^Name/), 'Vael')
    await user.click(screen.getByRole('button', { name: 'Create Graph' }))

    await waitFor(() =>
      expect(useGlobalStore.getState().errors.map((e) => e.message)).toContain('Failed to create graph: Name already taken')
    )
    expect(screen.getByLabelText(/^Name/)).toHaveValue('Vael')
  })

  it('New Graph: focus in on its name, and back on New Graph after Escape (review)', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'Open it' }))
    const newGraph = screen.getByRole('button', { name: 'New Graph' })
    await user.click(newGraph)
    expect(document.activeElement).toBe(screen.getByLabelText(/^Name/))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByLabelText(/^Name/)).not.toBeInTheDocument())
    expect(document.activeElement).toBe(newGraph)
  })
})
