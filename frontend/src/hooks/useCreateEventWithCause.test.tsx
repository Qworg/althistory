import { describe, it, expect, vi, beforeEach } from 'vitest'
import { DEFAULT_LINK_WEIGHT } from '@/utils/linkDefaults'
import { renderHook } from '@testing-library/react'
import { SKIPPED_CAUSE_LINK_NOTICE, useCreateEventWithCause } from './useCreateEventWithCause'
import { useGlobalStore } from '@/stores/globalStore'
import { APIError } from '@/services/api'
import * as api from './useAPI'

vi.mock('./useAPI')

const data = { description: 'New', actor: 'A', target: 'B', timestamp: '1866-06-01T00:00:00.000Z' }

describe('useCreateEventWithCause', () => {
  const createEvent = vi.fn()
  const createLink = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    createEvent.mockResolvedValue({ delivery: 'sent', value: { id: 'new-event' } })
    createLink.mockResolvedValue({})
    vi.mocked(api.useCreateEvent).mockReturnValue({ mutateAsync: createEvent } as unknown as ReturnType<typeof api.useCreateEvent>)
    vi.mocked(api.useCreateCausalLink).mockReturnValue({ mutateAsync: createLink } as unknown as ReturnType<typeof api.useCreateCausalLink>)
  })

  it('sends the evidence the form gave, trimmed, with the link', async () => {
    const { result } = renderHook(() => useCreateEventWithCause())
    await result.current(data, { cause: { eventId: 'e1', type: 'direct', evidence: '  The treaty cut its supply ' } })
    expect(createLink).toHaveBeenCalledWith(
      expect.objectContaining({
        causeId: 'e1',
        effectId: 'new-event',
        relationship: expect.objectContaining({ evidence: 'The treaty cut its supply' }),
      })
    )
  })

  it('gives the link the weight every new link starts with, whatever its type (#181)', async () => {
    const { result } = renderHook(() => useCreateEventWithCause())
    for (const type of ['direct', 'indirect', 'contributory'] as const) {
      await result.current(data, { cause: { eventId: 'e1', type, evidence: 'Seen' } })
      expect(createLink).toHaveBeenLastCalledWith(expect.objectContaining({ relationship: expect.objectContaining({ relationship_type: type, weight: DEFAULT_LINK_WEIGHT }) }))
    }
  })

  it('says so when, offline, the event is queued without its cause link (#100)', async () => {
    useGlobalStore.getState().clearErrors()
    createEvent.mockResolvedValue({ delivery: 'queued', mutation: { id: 'q1' } })
    const { result } = renderHook(() => useCreateEventWithCause())
    const outcome = await result.current(data, { cause: { eventId: 'e1', type: 'direct', evidence: 'Because' } })
    expect(outcome).toEqual({ status: 'queued', linkSkipped: true })
    expect(useGlobalStore.getState().errors.map((e) => e.message)).toEqual([SKIPPED_CAUSE_LINK_NOTICE])
  })

  it('does not create the event when its cause has no evidence', async () => {
    const { result } = renderHook(() => useCreateEventWithCause())
    await expect(result.current(data, { cause: { eventId: 'e1', type: 'direct', evidence: '   ' } })).rejects.toThrow(/evidence is required/i)
    expect(createEvent).not.toHaveBeenCalled()
    expect(createLink).not.toHaveBeenCalled()
  })

  it.each([
    ['a refusal of the key', new APIError('This browser’s key can’t change links (it needs write:relationships).', 403, 'PERMISSION_DENIED'), /was not made\. This browser’s key can’t change links \(it needs write:relationships\)\.$/],
    ['a conflict', new APIError('The link would close a loop', 409, 'CONFLICT'), /was not made\. The link would close a loop\. You can link them/],
    ['too many requests', new APIError('Too many requests', 429, 'RATE_LIMITED'), /was not made\. Too many requests were sent/],
    ['a server error', new APIError('', 500), /was not made\. The server reported an error \(500\)/],
    ['no answer', new APIError('Network error - please check your connection', 0, 'NETWORK_ERROR'), /may not have been made\. Network error/],
  ])('says the event was saved, and does not fail, when its link meets %s (#178)', async (_what, failure, says) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    useGlobalStore.getState().clearErrors()
    createLink.mockRejectedValue(failure)
    const { result } = renderHook(() => useCreateEventWithCause())
    const outcome = await result.current(data, { cause: { eventId: 'e1', type: 'direct', evidence: 'Because' } })
    expect(outcome).toMatchObject({ status: 'created', event: { id: 'new-event' }, linked: false })
    expect(createEvent).toHaveBeenCalledTimes(1)
    const [notice, ...rest] = useGlobalStore.getState().errors.map((e) => e.message)
    expect(rest).toEqual([])
    expect(notice).toMatch(/^The event “New” was saved, but the link to its cause /)
    expect(notice).toMatch(says)
  })

  it('fails when the event itself is not made, and makes no link', async () => {
    createEvent.mockRejectedValue(new APIError('no', 403, 'PERMISSION_DENIED'))
    const { result } = renderHook(() => useCreateEventWithCause())
    await expect(result.current(data, { cause: { eventId: 'e1', type: 'direct', evidence: 'Because' } })).rejects.toThrow('no')
    expect(createLink).not.toHaveBeenCalled()
  })

  it('makes an event with no cause and no link', async () => {
    const { result } = renderHook(() => useCreateEventWithCause())
    await expect(result.current(data)).resolves.toMatchObject({ status: 'created', linked: false })
    expect(createLink).not.toHaveBeenCalled()
  })
})
