/** Keeping a suggested pressure stores it, can be undone, and shows at once (#174). */
import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { setTabGraphId } from '@/services/activeGraph'
import { apiClient } from '@/services/api'
import type { InferredPressure } from '@/types'
import { useGraphEditHistory } from './useGraphEditHistory'
import { useKeptPressures } from './useKeptPressures'

const pressure: InferredPressure = { id: 'p1', description: 'Taxes', confidence_score: 0.7, pressure_type: 'economic', evidence_event_ids: ['a'] }
const queryClient = new QueryClient()
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
const setup = () => renderHook(() => ({ pressures: useKeptPressures(), history: useGraphEditHistory() }), { wrapper })
const failure = (status: number, message: string) => Object.assign(new Error(message), { status })

beforeEach(() => {
  vi.restoreAllMocks()
  setTabGraphId('g1')
})

it('keeps it in the open graph, reads the pressures again and can be undone', async () => {
  const keep = vi.spyOn(apiClient.inference, 'keepPressure').mockResolvedValue(pressure)
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
  const { result } = setup()
  await act(async () => expect(await result.current.pressures.keep(pressure)).toBe(true))
  expect(keep).toHaveBeenCalledWith(pressure, { graphId: 'g1' })
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['inference'] })
  expect(result.current.history.canUndo).toBe(true)
})

it('takes one that someone else kept or removed first for done, and leaves the undo of it to them', async () => {
  vi.spyOn(apiClient.inference, 'keepPressure').mockRejectedValue(failure(409, 'kept already'))
  vi.spyOn(apiClient.inference, 'getPressures').mockResolvedValue([{ ...pressure, status: 'kept' }])
  vi.spyOn(apiClient.inference, 'removePressure').mockRejectedValue(failure(404, 'not kept'))
  setTabGraphId('g2')
  const { result } = setup()
  await act(async () => expect(await result.current.pressures.keep(pressure)).toBe(true))
  await act(async () => expect(await result.current.pressures.remove(pressure)).toBe(true))
  expect(result.current.pressures.error).toBeNull()
  expect(result.current.history.canUndo).toBe(false)
})

it('says why it failed', async () => {
  vi.spyOn(apiClient.inference, 'keepPressure').mockRejectedValue(failure(500, 'It is raining.'))
  const { result } = setup()
  await act(async () => expect(await result.current.pressures.keep(pressure)).toBe(false))
  expect(result.current.pressures.error).toBe('The pressure could not be kept. It is raining.')
})

it.each([
  ['another kind', { pressure_type: 'political' as const }],
  ['other events', { evidence_event_ids: ['a', 'b'] }],
])('does not take a pressure of %s kept under its id for it', async (_what, other) => {
  vi.spyOn(apiClient.inference, 'keepPressure').mockRejectedValue(failure(409, 'Pressure p1 is kept already'))
  vi.spyOn(apiClient.inference, 'getPressures').mockResolvedValue([{ ...pressure, ...other, status: 'kept' }])
  const { result } = setup()
  await act(async () => expect(await result.current.pressures.keep(pressure)).toBe(false))
  expect(result.current.pressures.error).toMatch(/could not be kept/)
})
