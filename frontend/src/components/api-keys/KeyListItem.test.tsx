import { describe, it, expect, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { KeyListItem } from './KeyListItem'
import { apiClient } from '@/services/api'
import { setBrowserKey } from '@/test/browserKey'
import type { ApiKey } from '@/types'

vi.mock('@/services/api', () => ({
  apiClient: {
    keys: {
      getUsage: vi.fn().mockResolvedValue({
        keyId: 'key-1',
        rateLimit: {
          requestsPerMinute: 60,
          requestsPerHour: 1000,
          requestsPerDay: 10000,
          batchSizeLimit: 1000,
          concurrentStreams: 5,
        },
        currentUsage: {
          minute: { count: 12, resetAt: 1700000000000 },
          hour: { count: 340, resetAt: 1700000000000 },
          day: { count: 5600, resetAt: 1700000000000 },
        },
      }),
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
    permissions: ['read:events', 'write:events'],
    rateLimit,
    allowedGraphs: '*',
    createdAt: '2024-01-01T00:00:00.000Z',
    isActive: true,
    ...overrides,
  }
}

function renderItem(props: Partial<React.ComponentProps<typeof KeyListItem>> = {}) {
  const onRevoke = vi.fn()
  const onDelete = vi.fn()
  const utils = render(
    <KeyListItem
      apiKey={makeKey()}
      onRevoke={onRevoke}
      onDelete={onDelete}
      isRevoking={false}
      isDeleting={false}
      {...props}
    />
  )
  return { ...utils, onRevoke, onDelete }
}

describe('KeyListItem', () => {
  it('does not ask for the usage until it is opened', async () => {
    const user = userEvent.setup()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    render(
      <QueryClientProvider client={client}>
        <KeyListItem
          apiKey={makeKey()}
          onRevoke={vi.fn()}
          onDelete={vi.fn()}
          isRevoking={false}
          isDeleting={false}
        />
      </QueryClientProvider>
    )

    expect(apiClient.keys.getUsage).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Usage' }))

    await waitFor(() => {
      expect(apiClient.keys.getUsage).toHaveBeenCalledWith('key-1')
    })
    expect(await screen.findByText('12 / 60')).toBeInTheDocument()
  })

  it('shows the name, the prefix and the active status', () => {
    renderItem()

    expect(screen.getByText('Production Key')).toBeInTheDocument()
    expect(screen.getByText('alth_abc123...')).toBeInTheDocument()
    expect(screen.getByText('Active')).toBeInTheDocument()
  })

  it('labels an inactive key as revoked and hides the revoke action', () => {
    renderItem({ apiKey: makeKey({ isActive: false }) })

    expect(screen.getByText('Revoked')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument()
  })

  it('labels an expired key as expired and hides the revoke action', () => {
    renderItem({ apiKey: makeKey({ expiresAt: '2000-01-01T00:00:00.000Z' }) })

    expect(screen.getByText('Expired')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument()
  })

  it('asks to revoke the key', async () => {
    const user = userEvent.setup()
    const { onRevoke } = renderItem()

    await user.click(screen.getByRole('button', { name: 'Revoke' }))

    expect(onRevoke).toHaveBeenCalledWith('key-1')
  })

  it('asks to delete the key', async () => {
    const user = userEvent.setup()
    const { onDelete } = renderItem()

    await user.click(screen.getByRole('button', { name: 'Delete' }))

    expect(onDelete).toHaveBeenCalledWith('key-1')
  })

  it('disables the actions while the mutations are in flight', () => {
    renderItem({ isRevoking: true, isDeleting: true })

    expect(screen.getByRole('button', { name: 'Revoke' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled()
  })

  it('shows the permission labels', () => {
    renderItem({ apiKey: makeKey({ permissions: ['read:events', 'admin'] }) })

    expect(screen.getByText('Read Events')).toBeInTheDocument()
    expect(screen.getByText('Admin')).toBeInTheDocument()
  })

  it('summarises the permissions beyond the fifth one', () => {
    renderItem({
      apiKey: makeKey({
        permissions: [
          'read:events',
          'write:events',
          'read:arcs',
          'write:arcs',
          'read:relationships',
          'write:relationships',
        ],
      }),
    })

    expect(screen.getByText('+1 more')).toBeInTheDocument()
  })

  it('shows the creation date and the last usage', () => {
    renderItem({
      apiKey: makeKey({ lastUsedAt: '2024-03-01T00:00:00.000Z' }),
    })

    expect(screen.getByText(/^Created:/)).toBeInTheDocument()
    expect(screen.getByText(/^Last used:/)).toBeInTheDocument()
  })

  it('shows the graphs, the limits and which key made it (#178)', () => {
    renderItem({
      apiKey: makeKey({ allowedGraphs: ['g1', 'gone'], createdBy: 'boss', expiresAt: '2031-06-01T12:00:00.000Z' }),
      graphNames: new Map([['g1', 'The Engine Age']]),
      madeWith: 'Head archivist',
    })
    expect(screen.getByText('The Engine Age, gone (not in the list)')).toBeInTheDocument()
    expect(screen.getByText('60 a minute · 1,000 an hour · 10,000 a day')).toBeInTheDocument()
    expect(screen.getByText('Head archivist')).toBeInTheDocument()
    expect(screen.getByText(/Expires: .*2031/)).toBeInTheDocument()
  })

  it('says that the maker of a key may be one this key can’t see, or is gone (#178)', () => {
    setBrowserKey(['admin'], { allowedGraphs: ['g1'] })
    const { unmount } = renderItem({ apiKey: makeKey({ allowedGraphs: ['g1'], createdBy: 'boss' }) })
    expect(screen.getByText('A key this one can’t see')).toBeInTheDocument()
    unmount()
    setBrowserKey(['admin'])
    renderItem({ apiKey: makeKey({ createdBy: 'boss' }) })
    expect(screen.getByText('A key that is no longer in the list')).toBeInTheDocument()
    setBrowserKey(null)
  })

  it('marks this browser’s key and the server’s own, which no limit applies to (#178)', () => {
    renderItem({ apiKey: makeKey({ rateLimitExempt: true }), isOwn: true })
    expect(screen.getByText('This browser’s key')).toBeInTheDocument()
    expect(screen.getByText('Server’s own key')).toBeInTheDocument()
    expect(screen.getByText('None')).toBeInTheDocument()
    expect(screen.getByText('All graphs')).toBeInTheDocument()
  })
})
