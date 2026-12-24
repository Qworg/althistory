import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@/test/utils'
import { keyInfo, READS, setBrowserKey } from '@/test/browserKey'
import { APIError, apiClient, storeApiKey } from '@/services/api'
import { noteKeyRefused, announceBrowserKey } from '@/services/currentApiKey'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import { useLiveChangesStore } from '@/stores/liveChangesStore'
import { useBrowserKeySync } from './useBrowserKeySync'

function Shell() {
  useBrowserKeySync()
  return null
}

describe('useBrowserKeySync', () => {
  beforeEach(() => {
    localStorage.setItem('api_key', 'ak_reading0_x')
    vi.spyOn(apiClient.keys, 'getMe').mockResolvedValue(keyInfo(READS))
  })
  afterEach(() => {
    localStorage.clear()
    setBrowserKey(null)
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('asks what the key may do, again for another key, and reopens the live feed with that', async () => {
    renderWithProviders(<Shell />)
    await waitFor(() => expect(useBrowserKeyStore.getState().info?.name).toBe('Reading room'))
    const { retries } = useLiveChangesStore.getState()
    vi.mocked(apiClient.keys.getMe).mockResolvedValue(keyInfo(['admin'], { name: 'Head archivist' }))
    act(() => storeApiKey('ak_another0_x'))
    await waitFor(() => expect(useBrowserKeyStore.getState().info?.name).toBe('Head archivist'))
    expect(useLiveChangesStore.getState().retries).toBe(retries + 1)
  })

  it('says a key refused while the app is in use is refused, and keeps what was known of it', async () => {
    renderWithProviders(<Shell />)
    await waitFor(() => expect(useBrowserKeyStore.getState().info).not.toBeNull())
    act(() => noteKeyRefused('ak_reading0_x'))
    expect(useBrowserKeyStore.getState()).toMatchObject({ refused: true, info: { name: 'Reading room' } })
  })

  it('hears from another tab that the key was refused, and that it was accepted again', async () => {
    renderWithProviders(<Shell />)
    await waitFor(() => expect(useBrowserKeyStore.getState().info).not.toBeNull())
    const { retries } = useLiveChangesStore.getState()
    // Another tab writes the storage; this one is told by the event.
    const fromAnotherTab = (value: string | null) =>
      act(() => {
        const oldValue = localStorage.getItem('api_key_refused')
        if (value === null) localStorage.removeItem('api_key_refused')
        else localStorage.setItem('api_key_refused', value)
        window.dispatchEvent(new StorageEvent('storage', { key: 'api_key_refused', oldValue, newValue: value }))
      })
    fromAnotherTab('ak_someone0')
    expect(useBrowserKeyStore.getState().refused).toBe(false)
    fromAnotherTab('ak_reading0')
    expect(useBrowserKeyStore.getState()).toMatchObject({ refused: true, info: { name: 'Reading room' } })
    fromAnotherTab(null)
    expect(useBrowserKeyStore.getState().refused).toBe(false)
    expect(useLiveChangesStore.getState().retries).toBe(retries + 1)
  })

  it('a refusal for want of a permission asks again: the key was narrowed meanwhile', async () => {
    renderWithProviders(<Shell />)
    await waitFor(() => expect(useBrowserKeyStore.getState().info).not.toBeNull())
    vi.useFakeTimers({ now: Date.now() + 10_000, toFake: ['Date'] })
    act(() => {
      announceBrowserKey('denied')
      announceBrowserKey('denied')
    })
    expect(apiClient.keys.getMe).toHaveBeenCalledTimes(2)
  })

  it('an unreachable server takes nothing away of what is known', async () => {
    renderWithProviders(<Shell />)
    await waitFor(() => expect(useBrowserKeyStore.getState().info).not.toBeNull())
    vi.mocked(apiClient.keys.getMe).mockRejectedValue(new APIError('Network error', 0, 'NETWORK_ERROR'))
    await act(() => useBrowserKeyStore.getState().refresh())
    expect(useBrowserKeyStore.getState().info?.name).toBe('Reading room')
  })
})
