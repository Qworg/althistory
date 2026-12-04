import { describe, it, expect, vi } from 'vitest'
import { render, screen, within, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { KeyUsageHistory } from './KeyUsageHistory'
import { KeyUsagePanel } from './KeyUsagePanel'
import { apiClient } from '@/services/api'

vi.mock('@/services/api', () => ({
  apiClient: { keys: { getUsage: vi.fn() } },
  APIError: class APIError extends Error {},
}))

const HOUR = 60 * 60 * 1000
const start = Date.UTC(2026, 0, 1, 0)
const history = Array.from({ length: 24 }, (_, hour) => ({ start: start + hour * HOUR, count: hour === 23 ? 6 : hour === 20 ? 3 : 0 }))

describe('KeyUsageHistory (Req 20.4)', () => {
  it('shows the last 24 hours of requests, with the numbers in a table', () => {
    render(<KeyUsageHistory history={history} />)
    const figure = screen.getByRole('figure', { name: /requests, last 24 hours/i })
    expect(within(figure).getByText('9 requests in all')).toBeInTheDocument()
    expect(screen.getAllByTestId('usage-hour')).toHaveLength(24)

    const rows = within(screen.getByRole('table')).getAllByRole('row')
    // A header row, then one row per hour, oldest first.
    expect(rows).toHaveLength(25)
    expect(within(rows[24]!).getAllByRole('cell')[1]).toHaveTextContent('6')
    expect(within(rows[21]!).getAllByRole('cell')[1]).toHaveTextContent('3')
  })

  it('says an hour’s count on hover', () => {
    render(<KeyUsageHistory history={history} />)
    fireEvent.mouseEnter(screen.getAllByTestId('usage-hour')[20]!)
    expect(screen.getByText(/: 3 requests$/)).toBeInTheDocument()
  })

  it('is part of a key’s usage when the server keeps it', async () => {
    vi.mocked(apiClient.keys.getUsage).mockResolvedValue({
      keyId: 'key-1',
      rateLimit: { requestsPerMinute: 60, requestsPerHour: 1000, requestsPerDay: 10000, batchSizeLimit: 100, concurrentStreams: 5 },
      currentUsage: { minute: { count: 0, resetAt: null }, hour: { count: 0, resetAt: null }, day: { count: 0, resetAt: null } },
      history,
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <KeyUsagePanel keyId="key-1" />
      </QueryClientProvider>
    )
    expect(await screen.findByRole('figure', { name: /requests, last 24 hours/i })).toBeInTheDocument()
  })
})
