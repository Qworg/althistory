import { useQuery } from '@tanstack/react-query'
import { apiClient } from '@/services/api'

/**
 * Whether the server has a language model set up; undefined until it says (or
 * if it cannot), so nothing is claimed either way.
 */
export function useModelConfigured(enabled = true): boolean | undefined {
  const { data } = useQuery({
    queryKey: ['server', 'health'],
    queryFn: () => apiClient.system.health(),
    staleTime: 60_000,
    retry: false,
    enabled,
  })
  return data?.languageModel?.configured
}
