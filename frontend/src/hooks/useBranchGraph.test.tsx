import type { ReactNode } from 'react'
import { act, cleanup, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from '@/services/api'
import { useBranchGraph } from './useGraphs'

const failed = (status: number) => Object.assign(new Error('failed'), { status })

describe('useBranchGraph: asking for the same branch again (#171)', () => {
  const branch = vi.spyOn(apiClient.graphs, 'branch')
  const versions = vi.spyOn(apiClient.graphs, 'getVersions')
  /** The newest version of the graph, as the server says it. */
  const headIs = (version: number) => versions.mockResolvedValue([{ version }] as never)
  const keys = () => branch.mock.calls.map((call) => call[2])

  beforeEach(() => {
    branch.mockReset()
    versions.mockReset()
    headIs(5)
  })

  const setup = () => {
    const client = new QueryClient()
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )
    const { result } = renderHook(() => useBranchGraph(), { wrapper })
    return (branchName: string) =>
      act(async () => {
        await result.current.mutateAsync({ id: 'g1', data: { branchName } }).catch(() => undefined)
      })
  }

  it('sends the same key after no answer or a server error, so that no second branch is made', async () => {
    const ask = setup()
    branch.mockRejectedValueOnce(failed(0)).mockRejectedValueOnce(failed(500)).mockResolvedValue({ id: 'b1' } as never)
    await ask('What if')
    await ask('What if')
    await ask('What if')
    expect(keys()[0]).toMatch(/^[\x21-\x7e]{8,200}$/)
    expect(new Set(keys()).size).toBe(1)
    // It was made: the next one is another branch, of the same name or not.
    await ask('What if')
    expect(keys()[3]).not.toBe(keys()[0])
  })

  it.each([408, 429, 503])('keeps the key after a %i: an earlier try may still be making the branch', async (status) => {
    const ask = setup()
    branch.mockRejectedValueOnce(failed(0)).mockRejectedValueOnce(failed(status)).mockResolvedValue({ id: 'b1' } as never)
    const name = `After a ${status}`
    await ask(name)
    await ask(name)
    await ask(name)
    expect(new Set(keys()).size).toBe(1)
  })

  it('keeps the key when the dialog that asked is closed and another asks for the same branch', async () => {
    branch.mockRejectedValueOnce(failed(0)).mockResolvedValue({ id: 'b1' } as never)
    await setup()('Asked twice')
    cleanup()
    await setup()('Asked twice')
    expect(keys()[1]).toBe(keys()[0])
  })

  describe('once the graph has changed since', () => {
    const ask = async (data: { branchName: string; version?: number }) => {
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
      )
      const { result } = renderHook(() => useBranchGraph(), { wrapper })
      let made: unknown = null
      await act(async () => {
        made = await result.current.mutateAsync({ id: 'g1', data }).catch(() => null)
      })
      return made
    }

    it('makes another branch, with what was changed', async () => {
      branch.mockRejectedValueOnce(failed(0)).mockResolvedValue({ id: 'b2', branchPoint: 6 } as never)
      await ask({ branchName: 'Changed since' })
      headIs(6)
      expect(await ask({ branchName: 'Changed since' })).toEqual({ id: 'b2', branchPoint: 6 })
      expect(keys()[1]).not.toBe(keys()[0])
    })

    it('says so of the branch it gets, when it could not know what the first one was made from', async () => {
      versions.mockRejectedValueOnce(failed(0))
      branch.mockRejectedValueOnce(failed(0)).mockResolvedValue({ id: 'b1', branchPoint: 5 } as never)
      await ask({ branchName: 'Not known' })
      headIs(7)
      expect(await ask({ branchName: 'Not known' })).toEqual({ id: 'b1', branchPoint: 5, madeFrom: 5 })
      expect(keys()[1]).toBe(keys()[0])
    })

    it('keeps the key of a branch from a past version, which does not change', async () => {
      branch.mockRejectedValueOnce(failed(0)).mockResolvedValue({ id: 'b1', branchPoint: 3 } as never)
      await ask({ branchName: 'From three', version: 3 })
      headIs(9)
      expect(await ask({ branchName: 'From three', version: 3 })).toEqual({ id: 'b1', branchPoint: 3 })
      expect(keys()[1]).toBe(keys()[0])
    })
  })

  it('sends a new key for another branch, and after a refusal', async () => {
    const ask = setup()
    branch.mockRejectedValueOnce(failed(0)).mockRejectedValueOnce(failed(409)).mockRejectedValueOnce(failed(409))
    await ask('What if')
    await ask('What if not')
    await ask('What if not')
    expect(new Set(keys()).size).toBe(3)
  })
})
