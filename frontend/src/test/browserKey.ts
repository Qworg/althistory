/** Sets what the app knows of the browser's key, for tests of what it holds back. */
import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import type { ApiKey, Permission } from '@/types'

export const READS: Permission[] = ['read:events', 'read:arcs', 'read:relationships', 'read:graphs']

export function keyInfo(permissions: Permission[] = READS, overrides: Partial<ApiKey> = {}): ApiKey {
  return {
    id: 'own-key',
    name: 'Reading room',
    keyPrefix: 'ak_reading0',
    permissions,
    rateLimit: { requestsPerMinute: 60, requestsPerHour: 1000, requestsPerDay: 10000, batchSizeLimit: 100, concurrentStreams: 5 },
    allowedGraphs: '*',
    createdAt: '2026-01-01T00:00:00.000Z',
    isActive: true,
    ...overrides,
  }
}

/** The browser's key may do this much; null: nothing is known of it. */
export function setBrowserKey(permissions: Permission[] | null, overrides?: Partial<ApiKey>): void {
  useBrowserKeyStore.setState({ info: permissions && keyInfo(permissions, overrides), refused: false, dialogOpen: false })
}
