import type { ReactNode } from 'react'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, it, vi } from 'vitest'
import { apiClient } from '@/services/api'
import type { ExportJob } from '@/types'
import { useExportJob, useExportJobs } from './useExport'

it('reads the list of exports again once the job it follows has ended (#171)', async () => {
  const at = (status: string) => ({ id: 'job-1', status, progress: 50 }) as unknown as ExportJob
  // The list was read when the job had not reached it yet, and has nothing to poll for.
  const list = vi.spyOn(apiClient.export, 'getJobs').mockResolvedValueOnce([]).mockResolvedValue([at('completed')])
  vi.spyOn(apiClient.export, 'getJob').mockResolvedValue(at('completed'))
  const client = new QueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const { result, rerender } = renderHook(({ id }: { id: string | null }) => ({ list: useExportJobs(), job: useExportJob(id) }), {
    wrapper,
    initialProps: { id: null as string | null },
  })
  await waitFor(() => expect(result.current.list.data).toEqual([]))
  rerender({ id: 'job-1' })
  await waitFor(() => expect(result.current.list.data).toHaveLength(1))
  expect(list).toHaveBeenCalledTimes(2)
})
