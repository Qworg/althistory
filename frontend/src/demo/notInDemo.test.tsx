/**
 * What the demo cannot do is held back in the app's own controls, and named
 * the same way wherever it is refused (#187). The components are the real ones,
 * over the demo's own in-browser API.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'

vi.mock('@/demo/flag', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/demo/flag')>()),
  DEMO_MODE: true,
}))

// First, as main.tsx does: the API client takes the adapter when it is made.
import './install'
import { DemoBanner } from './DemoBanner'
import { DEMO_UNSUPPORTED, NOT_IN_DEMO_TITLE, VERSION_NOT_IN_DEMO } from './flag'
import recording from './recording.json'
import { GraphManagerModal } from '@/components/graphs/GraphManagerModal'
import { VersionHistoryPanel } from '@/components/graphs/VersionHistoryPanel'
import { VersionViewDialog } from '@/components/graphs/VersionViewDialog'
import { IngestionWizard } from '@/components/ingestion/IngestionWizard'
import { UserProfileMenu } from '@/components/layout/UserProfileMenu'
import { GraphCopyModal } from '@/components/modals/GraphCopyModal'
import { NotificationCenter } from '@/components/notifications/NotificationCenter'
import { PressureExploration } from '@/components/timeline/PressureExploration'
import { toolbarAccess, TOOLBAR_NEEDS } from '@/components/views/toolbarTools'
import { ViewToolbar } from '@/components/views/ViewToolbar'
import { apiClient } from '@/services/api'
import { reportApiError } from '@/services/rateLimitNotice'
import { useGlobalStore } from '@/stores/globalStore'
import { renderWithProviders } from '@/test/utils'

const GRAPH = recording.mainGraphId

beforeEach(() => {
  localStorage.setItem('active_graph_id', GRAPH)
  useGlobalStore.setState({ errors: [] })
})
afterEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

const heldBack = (control: HTMLElement) => {
  expect(control).toHaveAttribute('aria-disabled', 'true')
  expect(control).toHaveAttribute('title', expect.stringContaining(NOT_IN_DEMO_TITLE))
}

describe('what the demo cannot do', () => {
  it('is refused under its own heading, not as a network error', async () => {
    const refused = await apiClient.graphs.create({ name: 'Mine' }).then(
      () => null,
      (error: unknown) => error
    )
    expect(refused).toMatchObject({ code: DEMO_UNSUPPORTED })
    reportApiError('Failed to create the graph', refused)
    renderWithProviders(<NotificationCenter />)
    expect(await screen.findByText(NOT_IN_DEMO_TITLE)).toBeInTheDocument()
    expect(screen.queryByText(/network error|request refused/i)).not.toBeInTheDocument()
  })

  it('is held back on the toolbar, and nothing else is', () => {
    const held = [...Object.keys(TOOLBAR_NEEDS), 'generate-history', 'graph-calendar', 'version-history'].filter(
      (id) => !toolbarAccess(null, id, true).allowed
    )
    expect(held.sort()).toEqual([
      'check-history',
      'export-data',
      'generate-history',
      'graph-calendar',
      'import-data',
      'simulate-forward',
    ])
  })

  it('says why in the menu, and when pressed', () => {
    renderWithProviders(<ViewToolbar viewMode="timeline" />)
    fireEvent.click(screen.getByRole('button', { name: 'Bring in history' }))
    expect(screen.getByRole('menuitem', { name: /^extract from text/i })).not.toHaveAttribute('aria-disabled')
    const item = screen.getByRole('menuitem', { name: /^import an export file/i })
    heldBack(item)
    fireEvent.click(item)
    expect(useGlobalStore.getState().errors.map((notice) => notice.message)).toEqual([expect.stringContaining(NOT_IN_DEMO_TITLE)])
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('is not the keeping of a pressure, which works, and can be taken back', async () => {
    renderWithProviders(<PressureExploration arcs={[]} events={[]} defaultExpanded />)
    const status = await screen.findAllByText('Suggested, tentative')
    fireEvent.click(status[0]!.closest('button')!)
    const keep = await screen.findByRole('button', { name: 'Keep in history' })
    expect(keep).not.toHaveAttribute('aria-disabled')
    fireEvent.click(keep)
    const remove = await screen.findByRole('button', { name: 'Remove from history' })
    expect(await apiClient.inference.getPressures({ status: 'kept' }, { graphId: GRAPH })).toHaveLength(1)
    await waitFor(() => expect(remove).not.toHaveAttribute('aria-disabled'))
    fireEvent.click(remove)
    await waitFor(async () => expect(await apiClient.inference.getPressures({ status: 'kept' }, { graphId: GRAPH })).toHaveLength(0))
  })

  it('is held back in the Graph Manager, where branching still works', async () => {
    renderWithProviders(<GraphManagerModal isOpen onClose={vi.fn()} />)
    heldBack(await screen.findByRole('button', { name: /New Graph/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: /Branch this graph/ })).toBeEnabled())
    expect(screen.getByRole('button', { name: /Branch this graph/ })).not.toHaveAttribute('aria-disabled')
  })

  it('is held back in the version history, on every version but the newest', async () => {
    renderWithProviders(<VersionHistoryPanel hideHeader maxVersions={100} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Show \d+ earlier edit/ }))
    const [newest, ...older] = await screen.findAllByRole('button', { name: /^View version/ })
    const branches = screen.getAllByRole('button', { name: /^Branch from version/ })
    expect(older.length).toBeGreaterThan(40)
    expect(branches).toHaveLength(older.length + 1)
    for (const button of [...older, ...branches.slice(1), ...screen.getAllByRole('button', { name: /^Restore version/ })]) {
      heldBack(button)
      fireEvent.click(button)
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    }
    expect(useGlobalStore.getState().errors.map((notice) => notice.message)).toContain(VERSION_NOT_IN_DEMO.reason)

    // The newest is held: it can be looked at, and branched from in both places.
    fireEvent.click(newest!)
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText(/^19 events, /)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: /^Branch from version/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Create branch' }))
    expect(await screen.findByText(/is unchanged\.$/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Stay on/ }))
    fireEvent.click(branches[0]!)
    fireEvent.click(await screen.findByRole('button', { name: 'Create branch' }))
    expect(await screen.findByText(/is unchanged\.$/)).toBeInTheDocument()
  })

  it('is held back in the dialog of an older version', async () => {
    renderWithProviders(
      <VersionViewDialog
        graphId={GRAPH}
        graphName="The Engine Age"
        version={3}
        headVersion={46}
        onClose={vi.fn()}
        onRestore={vi.fn()}
        onBranch={vi.fn()}
      />
    )
    heldBack(await screen.findByRole('button', { name: /^Branch from version 3/ }))
    heldBack(screen.getByRole('button', { name: /^Restore version 3/ }))
  })

  it('leaves only the branch to choose among the copies', async () => {
    renderWithProviders(<GraphCopyModal isOpen onClose={vi.fn()} />)
    const kinds = await screen.findAllByRole('radio')
    expect(kinds.filter((kind) => !(kind as HTMLInputElement).disabled)).toHaveLength(1)
    expect(kinds.find((kind) => !(kind as HTMLInputElement).disabled)).toBeChecked()
    expect(screen.getAllByText(/not available in the demo/i)).toHaveLength(kinds.length - 1)
  })

  it('is said at the top of the extraction form, which still opens', () => {
    renderWithProviders(<IngestionWizard isOpen onClose={vi.fn()} />)
    expect(within(screen.getByRole('dialog')).getByRole('note')).toHaveTextContent(NOT_IN_DEMO_TITLE)
    // The demo's browser suite looks for this sentence in the refusal alone.
    expect(screen.queryByText(/needs the althistory server/)).not.toBeInTheDocument()
  })

  it('is said on the API Keys item', async () => {
    renderWithProviders(<UserProfileMenu />)
    fireEvent.click(screen.getByRole('button', { name: /^settings$/i }))
    const item = await screen.findByRole('menuitem', { name: /API Keys/ })
    heldBack(item)
    expect(item).toHaveTextContent(NOT_IN_DEMO_TITLE)
  })

  it('is listed in the banner, folded away on a narrow screen', () => {
    renderWithProviders(<DemoBanner />)
    const limits = screen.getByText(/bringing in history, generating, new graphs, copies, exporting, merging, simulating/)
    // jsdom has no layout: a width that hides it would be a class on it.
    expect(limits).toHaveClass('hidden', 'lg:inline')
    const fold = screen.getByRole('button', { name: 'What it can’t do' })
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(fold)
    expect(fold).toHaveAttribute('aria-expanded', 'true')
    expect(limits).not.toHaveClass('hidden')
  })
})
