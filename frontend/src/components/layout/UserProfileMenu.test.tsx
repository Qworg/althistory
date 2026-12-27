import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderWithProviders } from '../../test/utils'
import { UserProfileMenu } from './UserProfileMenu'
import { useGlobalStore } from '@/stores/globalStore'
import { useHelpStore } from '@/components/help/helpStore'
import { answerGraphReads } from '@/test/apiStubs'

// The dashboard itself is unit-tested separately; the api-key hooks are mocked
// so this test can assert the menu -> dashboard mount wiring without a network.
vi.mock('@/hooks/useApiKeys', () => ({
  useApiKeys: () => ({ data: { keys: [], total: 0 }, isLoading: false, error: null }),
  useApiKeyStats: () => ({ data: { active: 0, total: 0 } }),
  useCreateApiKey: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRevokeApiKey: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteApiKey: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useUpdateApiKey: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useApiKeyUsage: () => ({ data: undefined }),
}))

// The requests the app makes in the background are answered here, not by
// whatever server happens to be running (see src/test/apiStubs.ts).
beforeEach(() => {
  answerGraphReads()
})

describe('UserProfileMenu API key entry point', () => {
  it('opens the API key dashboard from the account menu (Req 20.1)', async () => {
    const user = userEvent.setup()
    renderWithProviders(<UserProfileMenu />)

    await user.click(screen.getByRole('button', { name: /^settings$/i }))

    const apiKeysItem = await screen.findByRole('menuitem', { name: 'API Keys' })
    await user.click(apiKeysItem)

    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeInTheDocument()
    })
    expect(screen.getByText('API Key Management')).toBeInTheDocument()
  })
})

describe('UserProfileMenu accessibility settings', () => {
  const preferences = useGlobalStore.getState().userPreferences
  afterEach(() => {
    useGlobalStore.setState({ userPreferences: preferences })
    vi.unstubAllGlobals()
  })
  const openMenu = () => {
    renderWithProviders(<UserProfileMenu />)
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
  }

  // #170: speech input and an unsteady hand send letters nobody meant.
  it('switches the single-key shortcuts off and on, and keeps the other choices', () => {
    useGlobalStore.setState({ userPreferences: { ...preferences, accessibility: { ...preferences.accessibility, highContrast: true } } })
    openMenu()
    const item = screen.getByRole('menuitemcheckbox', { name: 'Single-key shortcuts' })
    expect(item).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(item)
    expect(item).toHaveAttribute('aria-checked', 'false')
    expect(useGlobalStore.getState().userPreferences.accessibility).toMatchObject({ singleKeyShortcuts: false, highContrast: true })
    fireEvent.click(item)
    expect(useGlobalStore.getState().userPreferences.accessibility.singleKeyShortcuts).toBe(true)
  })

  it('has the shortcuts on for preferences saved before the setting', () => {
    const older = { ...preferences.accessibility }
    delete older.singleKeyShortcuts
    useGlobalStore.setState({ userPreferences: { ...preferences, accessibility: older } })
    openMenu()
    expect(screen.getByRole('menuitemcheckbox', { name: 'Single-key shortcuts' })).toHaveAttribute('aria-checked', 'true')
  })

  it('shows high contrast on, and why, when the system asks for it', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('prefers-contrast: more'), media: query, addEventListener() {}, removeEventListener() {} }))
    openMenu()
    const item = screen.getByRole('menuitemcheckbox', { name: 'High contrast' })
    expect(item).toHaveAttribute('aria-checked', 'true')
    expect(item).toHaveAccessibleDescription('On: your system asks for it')
    fireEvent.click(item)
    expect(useGlobalStore.getState().userPreferences.accessibility.highContrast).toBe(false)
  })

  it('closes on Escape with the focus on its button, and leaves the key to nobody else', () => {
    const view = vi.fn((event: KeyboardEvent) => event.defaultPrevented)
    document.addEventListener('keydown', view)
    openMenu()
    const item = screen.getByRole('menuitemcheckbox', { name: 'High contrast' })
    item.focus()
    fireEvent.keyDown(item, { key: 'Escape' })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Settings' })).toHaveFocus()
    // The view's own Escape, which clears the selection, stands aside for a handled key.
    expect(view).toHaveReturnedWith(true)
    document.removeEventListener('keydown', view)
  })

  it('hands the focus to the menu in its new place when the other layout is chosen', () => {
    function Shell() {
      const { layoutMode } = useGlobalStore((state) => state.userPreferences)
      return layoutMode === 'topbar' ? <header><UserProfileMenu /></header> : <aside><UserProfileMenu variant="sidebar" /></aside>
    }
    renderWithProviders(<Shell />)
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    const other = screen.getByRole('menuitemradio', { name: 'Top Bar' })
    other.focus()
    fireEvent.click(other)
    expect(screen.getByRole('banner')).toContainElement(document.activeElement as HTMLElement)
    expect(screen.getByRole('button', { name: 'Settings' })).toHaveFocus()
  })

  it('says which layout and theme are chosen', () => {
    openMenu()
    expect(screen.getAllByRole('menuitemradio', { checked: true }).map((item) => item.textContent?.trim())).toEqual(['Sidebar', expect.any(String)])
  })
})

describe('UserProfileMenu help entry point', () => {
  it('opens the help and reference dialog and closes the menu', async () => {
    useHelpStore.setState({ isOpen: false, tab: 'shortcuts' })
    const user = userEvent.setup()
    renderWithProviders(<UserProfileMenu />)

    await user.click(screen.getByRole('button', { name: /^settings$/i }))
    await user.click(await screen.findByRole('menuitem', { name: /Help & keyboard shortcuts/ }))

    expect(useHelpStore.getState().isOpen).toBe(true)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })
})
