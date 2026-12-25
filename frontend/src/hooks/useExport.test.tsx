import type { ReactNode } from 'react'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, it, vi } from 'vitest'
import { apiClient } from '@/services/api'
import type { ExportJob } from '@/types'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { useExportCount, useExportJob, useExportJobs, useExportStats } from './useExport'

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

it('counts the exports again once the job it follows has ended (#185)', async () => {
  const counted = (completed: number) => ({ export: { total: 1, pending: 0, processing: 0, completed, failed: 0 } })
  vi.spyOn(apiClient.export, 'getStats').mockResolvedValueOnce(counted(0)).mockResolvedValue(counted(1))
  vi.spyOn(apiClient.export, 'getJob').mockResolvedValue({ id: 'job-2', status: 'completed' } as ExportJob)
  const client = new QueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const { result, rerender } = renderHook(({ id }: { id: string | null }) => ({ stats: useExportStats(), job: useExportJob(id) }), {
    wrapper,
    initialProps: { id: null as string | null },
  })
  await waitFor(() => expect(result.current.stats.data?.export.completed).toBe(0))
  rerender({ id: 'job-2' })
  await waitFor(() => expect(result.current.stats.data?.export.completed).toBe(1))
})

it('counts what matches again when the graph is given another calendar, which can move its dates (#177)', async () => {
  const of = (events: number) => ({ events, arcs: 0, relationships: 0, pressures: 0 })
  vi.spyOn(apiClient.export, 'count').mockResolvedValueOnce(of(1)).mockResolvedValue(of(2))
  const client = new QueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const range = { timeRange: { start: '1312-01-01T00:00:00.000Z' } }
  const { result } = renderHook(() => useExportCount('g1', range), { wrapper })
  await waitFor(() => expect(result.current.data?.events).toBe(1))
  act(() => useWorldCalendarStore.getState().setCalendar({ epochYear: 1000, eraLabel: 'AR' }))
  await waitFor(() => expect(result.current.data?.events).toBe(2))
  act(() => useWorldCalendarStore.getState().setCalendar(null))
})
