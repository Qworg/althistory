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
import { DEMO_UNSUPPORTED, NOT_IN_DEMO_TITLE } from './flag'
import recording from './recording.json'
import { GraphManagerModal } from '@/components/graphs/GraphManagerModal'
import { VersionHistoryPanel } from '@/components/graphs/VersionHistoryPanel'
import { IngestionWizard } from '@/components/ingestion/IngestionWizard'
import { UserProfileMenu } from '@/components/layout/UserProfileMenu'
import { GraphCopyModal } from '@/components/modals/GraphCopyModal'
import { NotificationCenter } from '@/components/notifications/NotificationCenter'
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
    const held = [...Object.keys(TOOLBAR_NEEDS), 'graph-calendar', 'version-history'].filter(
      (id) => !toolbarAccess(null, id, true).allowed
    )
    expect(held.sort()).toEqual(['export-data', 'graph-calendar', 'import-data', 'simulate-forward'])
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

  it('is held back in the Graph Manager, where branching still works', async () => {
    renderWithProviders(<GraphManagerModal isOpen onClose={vi.fn()} />)
    heldBack(await screen.findByRole('button', { name: /New Graph/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: /Branch this graph/ })).toBeEnabled())
    expect(screen.getByRole('button', { name: /Branch this graph/ })).not.toHaveAttribute('aria-disabled')
  })

  it('is held back in the version history, where branching from a version still works', async () => {
    renderWithProviders(<VersionHistoryPanel hideHeader maxVersions={100} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Show \d+ earlier edit/ }))
    const restore = await screen.findAllByRole('button', { name: /^Restore version/ })
    restore.forEach(heldBack)
    for (const branch of screen.getAllByRole('button', { name: /^Branch/ })) expect(branch).not.toHaveAttribute('aria-disabled')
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

  it('is listed in the banner at every width', () => {
    renderWithProviders(<DemoBanner />)
    const limits = screen.getByText(/bringing in history, new graphs, copies, exporting, merging, simulating/)
    // jsdom has no layout: a width that hides it would be a class on it or above it.
    for (let node: HTMLElement | null = limits; node; node = node.parentElement) expect(node.className).not.toMatch(/\bhidden\b/)
  })
})
