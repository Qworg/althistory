import type { GraphStatus } from '@/types'

/** Query keys of the graphs themselves (their contents: `queryKeys` in useAPI). */
export const graphKeys = {
  all: ['graphs'] as const,
  lists: () => [...graphKeys.all, 'list'] as const,
  list: (filters: { status?: GraphStatus }) => [...graphKeys.lists(), filters] as const,
  /** The server's active graph (GET /graphs/active). */
  active: () => [...graphKeys.all, 'active'] as const,
  details: () => [...graphKeys.all, 'detail'] as const,
  detail: (id: string) => [...graphKeys.details(), id] as const,
  versions: (id: string) => [...graphKeys.detail(id), 'versions'] as const,
  branches: (id: string) => [...graphKeys.detail(id), 'branches'] as const,
}
