import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderWithProviders } from '@/test/utils'
import { ApiKeyDashboard } from './ApiKeyDashboard'
import { localDateTimeToIso, localDateTimeValue } from './expiry'
import type { ApiKey } from '@/types'

const { mockGetAll, mockGetStats, mockCreate, mockRevoke, mockDelete, mockUpdate, mockGraphs, mockUsage, mockStoreKey } = vi.hoisted(() => ({
  mockUsage: vi.fn(),
  mockStoreKey: vi.fn(),
  mockUpdate: vi.fn(),
  mockGraphs: vi.fn(),
  mockGetAll: vi.fn(),
  mockGetStats: vi.fn(),
  mockCreate: vi.fn(),
  mockRevoke: vi.fn(),
  mockDelete: vi.fn(),
}))

vi.mock('@/services/api', () => ({
  storeApiKey: mockStoreKey,
  apiClient: {
    keys: {
      getAll: mockGetAll,
      getStats: mockGetStats,
      create: mockCreate,
      revoke: mockRevoke,
      delete: mockDelete,
      update: mockUpdate,
      getUsage: mockUsage,
    },
    graphs: {
      getAll: mockGraphs,
    },
  },
}))

const rateLimit = {
  requestsPerMinute: 60,
  requestsPerHour: 1000,
  requestsPerDay: 10000,
  batchSizeLimit: 100,
  concurrentStreams: 5,
}

function makeKey(overrides: Partial<ApiKey> = {}): ApiKey {
  return {
    id: 'key-1',
    name: 'Production Key',
    keyPrefix: 'alth_abc123',
    permissions: ['read:events'],
    rateLimit,
    allowedGraphs: '*',
    createdAt: '2024-01-01T00:00:00.000Z',
    isActive: true,
    ...overrides,
  }
}

describe('ApiKeyDashboard', () => {
  const onClose = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    mockGraphs.mockResolvedValue({
      graphs: [
        { id: 'g1', name: 'The Engine Age' },
        { id: 'g2', name: 'Vael' },
      ],
      total: 2,
    })
    mockGetAll.mockResolvedValue({ keys: [makeKey()], total: 1 })
    mockGetStats.mockResolvedValue({ total: 2, active: 1, inactive: 1, expired: 0 })
    mockCreate.mockResolvedValue({
      id: 'key-2',
      key: 'alth_secret_value',
      keyPrefix: 'alth_secret',
      name: 'New Key',
      permissions: ['read:events'],
      rateLimit,
      createdAt: '2024-02-01T00:00:00.000Z',
    })
    mockRevoke.mockResolvedValue(undefined)
    mockDelete.mockResolvedValue(undefined)
    mockUsage.mockResolvedValue({ keyId: 'key-1', rateLimit, currentUsage: { minute: { count: 0, resetAt: null }, hour: { count: 0, resetAt: null }, day: { count: 0, resetAt: null } } })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.removeItem('api_key')
  })

  function renderDashboard() {
    return renderWithProviders(<ApiKeyDashboard isOpen onClose={onClose} />)
  }

  it('shows the key list and the usage stats', async () => {
    renderDashboard()

    expect(screen.getByText('API Key Management')).toBeInTheDocument()
    expect(await screen.findByText('Production Key')).toBeInTheDocument()
    // The stats come from their own query, so they are awaited rather than
    // read synchronously.
    expect(await screen.findByText('1 active / 2 total keys')).toBeInTheDocument()
  })

  it('shows the empty state when there is no key', async () => {
    mockGetAll.mockResolvedValue({ keys: [], total: 0 })

    renderDashboard()

    expect(await screen.findByText('No API keys yet')).toBeInTheDocument()
  })

  it('shows the error state when the keys cannot be loaded', async () => {
    mockGetAll.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }))

    renderDashboard()

    expect(await screen.findByText(/Couldn.t load the API keys/)).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('boom')
    expect(screen.queryByText('No API keys yet')).not.toBeInTheDocument()

    mockGetAll.mockResolvedValue({ keys: [], total: 0 })
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('No API keys yet')).toBeInTheDocument()
  })

  it('creates a key and shows the secret only once', async () => {
    const user = userEvent.setup()
    renderDashboard()

    await user.click(await screen.findByRole('button', { name: 'Create New Key' }))
    await user.type(screen.getByPlaceholderText('e.g., Production API Key'), 'New Key')
    await user.click(screen.getByRole('button', { name: 'Create API Key' }))

    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'New Key' })
    )
    expect(await screen.findByText('API Key Created')).toBeInTheDocument()
    expect(
      screen.getByText("This is the only time you'll see the full API key. Copy it and store it securely.")
    ).toBeInTheDocument()
    expect(screen.getByDisplayValue('alth_secret_value')).toBeInTheDocument()

    // Not copied yet: Done asks first (#178).
    await user.click(screen.getByRole('button', { name: 'Done' }))
    await user.click(within(screen.getByRole('dialog', { name: 'Have you saved the key?' })).getByRole('button', { name: 'Close' }))

    expect(screen.queryByDisplayValue('alth_secret_value')).not.toBeInTheDocument()
    expect(screen.getByText('API Key Management')).toBeInTheDocument()
  })

  it('copies the new key to the clipboard', async () => {
    const user = userEvent.setup()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    renderDashboard()

    await user.click(await screen.findByRole('button', { name: 'Create New Key' }))
    await user.type(screen.getByPlaceholderText('e.g., Production API Key'), 'New Key')
    await user.click(screen.getByRole('button', { name: 'Create API Key' }))

    await user.click(await screen.findByRole('button', { name: 'Copy' }))

    expect(writeText).toHaveBeenCalledWith('alth_secret_value')
    expect(await screen.findByRole('button', { name: 'Copied!' })).toBeInTheDocument()
  })

  // Revoke and delete ask in the app's own dialog, not window.confirm (#100).
  it('revokes a key once the user confirmed', async () => {
    const user = userEvent.setup()
    const confirmSpy = vi.spyOn(window, 'confirm')

    renderDashboard()

    await user.click(await screen.findByRole('button', { name: 'Revoke' }))

    // The message matters: a confirmation that says the wrong thing is a
    // confirmation the user cannot act on.
    const dialog = screen.getByRole('dialog', { name: /Revoke “Production Key”/ })
    expect(dialog).toHaveAccessibleDescription(expect.stringContaining('revoke this API key'))
    await user.click(within(dialog).getByRole('button', { name: 'Revoke key' }))
    expect(mockRevoke).toHaveBeenCalledWith('key-1')
    expect(confirmSpy).not.toHaveBeenCalled()
  })

  it('does not revoke a key when the user declines', async () => {
    const user = userEvent.setup()
    renderDashboard()

    await user.click(await screen.findByRole('button', { name: 'Revoke' }))
    await user.click(within(screen.getByRole('dialog', { name: /Revoke/ })).getByRole('button', { name: 'Cancel' }))

    expect(mockRevoke).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog', { name: /Revoke/ })).not.toBeInTheDocument()
  })

  it('deletes a key once the user confirmed', async () => {
    const user = userEvent.setup()
    renderDashboard()

    await user.click(await screen.findByRole('button', { name: 'Delete' }))

    const dialog = screen.getByRole('dialog', { name: /Delete “Production Key”/ })
    expect(dialog).toHaveAccessibleDescription(expect.stringContaining('permanently delete'))
    await user.click(within(dialog).getByRole('button', { name: 'Delete key' }))
    expect(mockDelete).toHaveBeenCalledWith('key-1')
  })

  it('does not delete a key when the user declines', async () => {
    const user = userEvent.setup()
    renderDashboard()

    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    // Escape closes the confirmation only, not the dashboard.
    await user.keyboard('{Escape}')

    // The delete is irreversible, so the confirmation has to gate it.
    expect(mockDelete).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'API Key Management' })).toBeInTheDocument()
  })

  it('edits a key: its permissions, graphs and rate limits, sending only what changed (#110)', async () => {
    const user = userEvent.setup()
    mockUpdate.mockResolvedValue(makeKey())
    renderDashboard()

    await user.click(await screen.findByRole('button', { name: 'Edit Production Key' }))
    // The form starts from the key as it is.
    expect(screen.getByLabelText(/Key name/)).toHaveValue('Production Key')
    expect(screen.getByLabelText('Permission set')).toHaveValue('custom')
    expect(screen.getByLabelText('Read Events')).toBeChecked()
    expect(screen.getByLabelText('Requests per minute')).toHaveValue('60')
    expect(screen.getByLabelText('All graphs')).toBeChecked()

    await user.click(screen.getByLabelText('Write Events'))
    await user.click(screen.getByLabelText('Only the graphs chosen below'))
    await user.click(await screen.findByLabelText('Vael'))
    await user.clear(screen.getByLabelText('Requests per minute'))
    await user.type(screen.getByLabelText('Requests per minute'), '30')
    await user.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() =>
      expect(mockUpdate).toHaveBeenCalledWith('key-1', {
        permissions: ['read:events', 'write:events'],
        allowedGraphs: ['g2'],
        rateLimit: { requestsPerMinute: 30 },
      })
    )
    // Saved: back to the list.
    expect(await screen.findByRole('button', { name: 'Create New Key' })).toBeInTheDocument()
  })

  it('keeps the edit form, with its changes, when the save is refused (#110)', async () => {
    const user = userEvent.setup()
    mockUpdate.mockRejectedValue(new Error('allowedGraphs must be "*" or a non-empty array of graph ids'))
    renderDashboard()

    await user.click(await screen.findByRole('button', { name: 'Edit Production Key' }))
    await user.clear(screen.getByLabelText(/Key name/))
    await user.type(screen.getByLabelText(/Key name/), 'Renamed')
    await user.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith('key-1', { name: 'Renamed' }))
    expect(screen.getByLabelText(/Key name/)).toHaveValue('Renamed')
  })

  it('cancels the create view without creating a key', async () => {
    const user = userEvent.setup()
    renderDashboard()

    await user.click(await screen.findByRole('button', { name: 'Create New Key' }))
    expect(screen.getByRole('button', { name: 'Create API Key' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Create API Key' })).not.toBeInTheDocument()
    })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  // The browser's own key, by its prefix: 'alth_abc123' is the listed key's.
  describe("changing the key this browser uses (review)", () => {
    const adminKey = () => makeKey({ permissions: ['admin'] })

    it('asks before taking admin from it, and sends nothing if declined', async () => {
      localStorage.setItem('api_key', 'alth_abc123_rest_of_the_secret')
      mockGetAll.mockResolvedValue({ keys: [adminKey()], total: 1 })
      mockUpdate.mockResolvedValue(makeKey())
      const user = userEvent.setup()
      renderDashboard()

      await user.click(await screen.findByRole('button', { name: 'Edit Production Key' }))
      await user.selectOptions(screen.getByLabelText('Permission set'), 'full')
      await user.click(screen.getByRole('button', { name: 'Save changes' }))

      const warning = screen.getByRole('dialog', { name: 'Change the key this browser uses?' })
      expect(warning).toHaveAccessibleDescription(/can no longer manage keys/)
      await user.click(within(warning).getByRole('button', { name: 'Cancel' }))
      expect(mockUpdate).not.toHaveBeenCalled()

      await user.click(screen.getByRole('button', { name: 'Save changes' }))
      await user.click(within(screen.getByRole('dialog', { name: 'Change the key this browser uses?' })).getByRole('button', { name: 'Save anyway' }))
      await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(1))
    })

    it('asks before narrowing its graphs', async () => {
      localStorage.setItem('api_key', 'alth_abc123_rest_of_the_secret')
      const user = userEvent.setup()
      renderDashboard()

      await user.click(await screen.findByRole('button', { name: 'Edit Production Key' }))
      await user.click(screen.getByLabelText('Only the graphs chosen below'))
      await user.click(await screen.findByLabelText('Vael'))
      await user.click(screen.getByRole('button', { name: 'Save changes' }))

      expect(screen.getByRole('dialog', { name: 'Change the key this browser uses?' })).toHaveAccessibleDescription(/no longer reach every graph/)
      expect(mockUpdate).not.toHaveBeenCalled()
    })

    it('does not ask about another key', async () => {
      localStorage.setItem('api_key', 'alth_zzz999_another_secret')
      mockGetAll.mockResolvedValue({ keys: [adminKey()], total: 1 })
      mockUpdate.mockResolvedValue(makeKey())
      const user = userEvent.setup()
      renderDashboard()

      await user.click(await screen.findByRole('button', { name: 'Edit Production Key' }))
      await user.selectOptions(screen.getByLabelText('Permission set'), 'full')
      await user.click(screen.getByRole('button', { name: 'Save changes' }))

      expect(screen.queryByRole('dialog', { name: 'Change the key this browser uses?' })).not.toBeInTheDocument()
      await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(1))
    })
  })

  it("says the server's own key is exempt from rate limits (review)", async () => {
    mockUsage.mockResolvedValue({ keyId: 'key-1', rateLimit, rateLimitExempt: true, currentUsage: { minute: { count: 0, resetAt: null }, hour: { count: 0, resetAt: null }, day: { count: 0, resetAt: null } } })
    const user = userEvent.setup()
    renderDashboard()

    await user.click(await screen.findByRole('button', { name: 'Edit Production Key' }))
    await waitFor(() => expect(screen.getByLabelText('Requests per minute')).toHaveAccessibleDescription(/exempt from rate limits/))
  })

  it('opens a key stored with a limit of 0 and one graph as a string, and saves it unchanged (review)', async () => {
    const legacy = makeKey({
      rateLimit: { ...rateLimit, requestsPerMinute: 0 },
      allowedGraphs: 'g1' as unknown as string[],
    })
    mockGetAll.mockResolvedValue({ keys: [legacy], total: 1 })
    const user = userEvent.setup()
    renderDashboard()

    await user.click(await screen.findByRole('button', { name: 'Edit Production Key' }))
    const perMinute = screen.getByLabelText('Requests per minute')
    expect(perMinute).toHaveValue('')
    expect(perMinute).toHaveAccessibleDescription(/Stored as 0, which refuses every request/)
    expect(perMinute).not.toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByLabelText('Only the graphs chosen below')).toBeChecked()
    expect(await screen.findByLabelText('The Engine Age')).toBeChecked()

    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    // Nothing changed: nothing sent, back to the list.
    expect(await screen.findByRole('button', { name: 'Create New Key' })).toBeInTheDocument()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  describe('the one time a new key is shown (#178)', () => {
    async function createOne() {
      const user = userEvent.setup()
      renderDashboard()
      await user.click(await screen.findByRole('button', { name: 'Create New Key' }))
      await user.type(screen.getByPlaceholderText('e.g., Production API Key'), 'New Key')
      await user.click(screen.getByRole('button', { name: 'Create API Key' }))
      await screen.findByDisplayValue('alth_secret_value')
      return user
    }

    it('Escape asks before the key is gone for good', async () => {
      const user = await createOne()
      await user.keyboard('{Escape}')
      const ask = screen.getByRole('dialog', { name: 'Have you saved the key?' })
      expect(ask).toHaveAccessibleDescription(/has not been copied/)
      expect(screen.getByDisplayValue('alth_secret_value')).toBeInTheDocument()

      // Escape again only takes the question away.
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('dialog', { name: 'Have you saved the key?' })).not.toBeInTheDocument()
      expect(screen.getByDisplayValue('alth_secret_value')).toBeInTheDocument()
    })

    it('Done closes at once when the key was copied', async () => {
      const user = await createOne()
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true })
      await user.click(screen.getByRole('button', { name: 'Copy' }))
      await screen.findByRole('button', { name: 'Copied!' })
      await user.click(screen.getByRole('button', { name: 'Done' }))
      expect(screen.queryByDisplayValue('alth_secret_value')).not.toBeInTheDocument()
    })

    it('selects the key to copy by hand where the browser has no clipboard', async () => {
      const user = await createOne()
      Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
      await user.click(screen.getByRole('button', { name: 'Copy' }))
      expect(await screen.findByText(/did not allow copying/)).toBeInTheDocument()
      expect(screen.getByLabelText('API Key')).toHaveFocus()
    })

    it('is used in this browser when asked, saying what it replaces', async () => {
      localStorage.setItem('api_key', 'alth_abc123_rest_of_the_secret')
      const user = await createOne()
      await user.click(screen.getByRole('button', { name: 'Use it in this browser…' }))
      const ask = screen.getByRole('dialog', { name: 'Use this key in this browser?' })
      expect(ask).toHaveAccessibleDescription(/takes the place of the key this browser uses now/)
      expect(mockStoreKey).not.toHaveBeenCalled()
      await user.click(within(ask).getByRole('button', { name: 'Use this key' }))
      expect(mockStoreKey).toHaveBeenCalledWith('alth_secret_value')
      expect(onClose).toHaveBeenCalled()
    })
  })

  describe('the key this browser uses, in the list (#178)', () => {
    it('is marked, and revoking or deleting it warns instead of asking the server', async () => {
      localStorage.setItem('api_key', 'alth_abc123_rest_of_the_secret')
      mockGetAll.mockResolvedValue({ keys: [makeKey({ permissions: ['admin'] }), makeKey({ id: 'key-9', name: 'Other', keyPrefix: 'alth_other0' })], total: 2 })
      const user = userEvent.setup()
      renderDashboard()

      expect(await screen.findAllByText('This browser’s key')).toHaveLength(1)
      for (const action of ['Revoke', 'Delete']) {
        await user.click(screen.getAllByRole('button', { name: action })[0]!)
        const warning = screen.getByRole('dialog', { name: '“Production Key” is the key this browser uses' })
        expect(warning).toHaveAccessibleDescription(/would stop this page from working/)
        await user.click(within(warning).getByRole('button', { name: 'Keep it' }))
      }
      expect(mockRevoke).not.toHaveBeenCalled()
      expect(mockDelete).not.toHaveBeenCalled()

      await user.click(screen.getAllByRole('button', { name: 'Revoke' })[1]!)
      expect(screen.getByRole('dialog', { name: 'Revoke “Other”?' })).toHaveAccessibleDescription(
        /Revoke keeps the key and its usage history in the list; Delete removes both/
      )
    })
  })

  describe('expiry (#178)', () => {
    const stored = '2031-06-01T12:00:00.000Z'

    it('is shown in the edit form, changed, and taken away', async () => {
      mockGetAll.mockResolvedValue({ keys: [makeKey({ expiresAt: stored })], total: 1 })
      mockUpdate.mockResolvedValue(makeKey())
      const user = userEvent.setup()
      renderDashboard()

      await user.click(await screen.findByRole('button', { name: 'Edit Production Key' }))
      const field = screen.getByLabelText('Expiration (optional)')
      expect(field).toHaveValue(localDateTimeValue(Date.parse(stored)))
      fireEvent.change(field, { target: { value: '2032-01-02T03:04' } })
      await user.click(screen.getByRole('button', { name: 'Save changes' }))
      await waitFor(() => expect(mockUpdate).toHaveBeenLastCalledWith('key-1', { expiresAt: localDateTimeToIso('2032-01-02T03:04') }))

      await user.click(await screen.findByRole('button', { name: 'Edit Production Key' }))
      fireEvent.change(screen.getByLabelText('Expiration (optional)'), { target: { value: '' } })
      await user.click(screen.getByRole('button', { name: 'Save changes' }))
      await waitFor(() => expect(mockUpdate).toHaveBeenLastCalledWith('key-1', { expiresAt: null }))
    })

    it('a time gone by is refused in the form, and an untouched one is not sent', async () => {
      mockGetAll.mockResolvedValue({ keys: [makeKey({ expiresAt: '2020-01-01T00:00:00.000Z' })], total: 1 })
      mockUpdate.mockResolvedValue(makeKey())
      const user = userEvent.setup()
      renderDashboard()

      await user.click(await screen.findByRole('button', { name: 'Edit Production Key' }))
      fireEvent.change(screen.getByLabelText('Expiration (optional)'), { target: { value: '2021-01-01T00:00' } })
      await user.click(screen.getByRole('button', { name: 'Save changes' }))
      expect(screen.getByText('Give a time that is still to come. To stop the key now, revoke it.')).toBeInTheDocument()
      expect(mockUpdate).not.toHaveBeenCalled()

      fireEvent.change(screen.getByLabelText('Expiration (optional)'), { target: { value: localDateTimeValue(Date.parse('2020-01-01T00:00:00.000Z')) } })
      await user.type(screen.getByLabelText(/Key name/), ' 2')
      await user.click(screen.getByRole('button', { name: 'Save changes' }))
      await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith('key-1', { name: 'Production Key 2' }))
    })

    it('a sooner expiry of this browser’s own key is asked about', async () => {
      localStorage.setItem('api_key', 'alth_abc123_rest_of_the_secret')
      const user = userEvent.setup()
      renderDashboard()
      await user.click(await screen.findByRole('button', { name: 'Edit Production Key' }))
      fireEvent.change(screen.getByLabelText('Expiration (optional)'), { target: { value: '2032-01-02T03:04' } })
      await user.click(screen.getByRole('button', { name: 'Save changes' }))
      expect(screen.getByRole('dialog', { name: 'Change the key this browser uses?' })).toHaveAccessibleDescription(/It would expire on/)
      expect(mockUpdate).not.toHaveBeenCalled()
    })
  })
})
