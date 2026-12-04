import { renderHook, act, waitFor } from '@testing-library/react'
import { vi, describe, it, expect, beforeEach } from 'vitest'
import { useCausalSuggestions, type SuggestionGraph } from './useCausalSuggestions'
import { apiClient } from '@/services/api'
import { useGlobalStore } from '@/stores/globalStore'
import { CausalRelationship, CausalSuggestion, Event } from '@/types'

vi.mock('@/services/api', () => ({
  apiClient: {
    causal: {
      getSuggestions: vi.fn(),
      createLink: vi.fn(),
      sendSuggestionFeedback: vi.fn()
    }
  }
}))

const getSuggestions = vi.mocked(apiClient.causal.getSuggestions)
const createLink = vi.mocked(apiClient.causal.createLink)
const sendSuggestionFeedback = vi.mocked(apiClient.causal.sendSuggestionFeedback)

const event = (id: string, day: number): Event => ({
  id,
  description: `Event ${id}`,
  actor: 'A',
  target: 'B',
  timestamp: `2023-01-0${day}T00:00:00Z`,
  created_at: '2023-01-01T00:00:00Z',
  updated_at: '2023-01-01T00:00:00Z'
})

const events = [event('a', 1), event('b', 2), event('c', 3)]

const suggestion = (cause: string, effect: string, confidence = 0.8): CausalSuggestion => ({
  id: `${cause}->${effect}`,
  cause_event_id: cause,
  effect_event_id: effect,
  suggested_weight: 0.65,
  confidence,
  relationship_type: 'contributory',
  reasoning: `Why ${cause} led to ${effect}`
})

const link: CausalRelationship = {
  id: 'link-1',
  cause_event_id: 'a',
  effect_event_id: 'b',
  weight: 0.65,
  confidence: 0.8,
  evidence: 'Why a led to b',
  relationship_type: 'contributory',
  created_at: '2023-01-01T00:00:00Z',
  updated_at: '2023-01-01T00:00:00Z'
}

function setUp(graph: SuggestionGraph = { events, causalRelationships: [] }) {
  return renderHook(({ g }) => useCausalSuggestions(g), { initialProps: { g: graph } })
}

describe('useCausalSuggestions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // The store's copy of the graph is empty, as it always is (#95): the hook
    // must not need it.
    useGlobalStore.setState({ events: [], causalRelationships: [], errors: [] })
    getSuggestions.mockResolvedValue([suggestion('a', 'b'), suggestion('a', 'c', 0.6)])
    createLink.mockResolvedValue(link)
    sendSuggestionFeedback.mockResolvedValue(undefined)
  })

  it('asks the server for the event, at the confidence it filters by', async () => {
    const { result } = setUp()
    await act(() => result.current.loadSuggestions('a'))
    expect(getSuggestions).toHaveBeenCalledWith('a', expect.any(AbortSignal), undefined, { minConfidence: 0.3, limit: 50 })
    expect(result.current.suggestions.map(s => s.id)).toEqual(['a->b', 'a->c'])
  })

  it('accepts with the events it is given, creating the link once with the suggestion\'s own values', async () => {
    const { result } = setUp()
    await act(() => result.current.loadSuggestions('a'))
    const first = result.current.suggestions[0]!

    await act(async () => {
      // A second click while the first is saving sends nothing more.
      await Promise.all([result.current.acceptSuggestion(first), result.current.acceptSuggestion(first)])
    })

    expect(createLink).toHaveBeenCalledTimes(1)
    expect(createLink).toHaveBeenCalledWith('a', 'b', {
      weight: 0.65,
      confidence: 0.8,
      relationship_type: 'contributory',
      evidence: 'Why a led to b'
    })
    // Only the accepted one leaves the list.
    expect(result.current.suggestions.map(s => s.id)).toEqual(['a->c'])
  })

  it('refuses a link the graph already has', async () => {
    const { result } = setUp({ events, causalRelationships: [link] })
    await act(() => result.current.loadSuggestions('a'))
    await act(async () => {
      await expect(result.current.acceptSuggestion(result.current.suggestions[0]!)).rejects.toThrow(/already exists/)
    })
    expect(createLink).not.toHaveBeenCalled()
  })

  it('rejects one suggestion, and tells the server so it is not suggested again', async () => {
    const { result } = setUp()
    await act(() => result.current.loadSuggestions('a'))
    act(() => result.current.rejectSuggestion(result.current.suggestions[0]!, 'Unrelated'))

    expect(result.current.suggestions.map(s => s.id)).toEqual(['a->c'])
    expect(sendSuggestionFeedback).toHaveBeenCalledWith({
      causeEventId: 'a',
      effectEventId: 'b',
      rejected: true,
      comment: 'Unrelated'
    })
  })

  it('sends feedback to the server', async () => {
    const { result } = setUp()
    await act(() => result.current.loadSuggestions('a'))
    act(() => result.current.addFeedback(result.current.suggestions[1]!, { rating: 'needs_improvement', comment: ' close ', improvementSuggestion: '' }))
    expect(sendSuggestionFeedback).toHaveBeenCalledWith({
      causeEventId: 'a',
      effectEventId: 'c',
      rating: 'needs_improvement',
      comment: 'close'
    })
    expect(result.current.suggestions[1]!.userFeedback?.rating).toBe('needs_improvement')
  })

  it('reports a rejection the server could not keep', async () => {
    sendSuggestionFeedback.mockRejectedValue(new Error('offline'))
    const { result } = setUp()
    await act(() => result.current.loadSuggestions('a'))
    act(() => result.current.rejectSuggestion(result.current.suggestions[0]!))
    await waitFor(() =>
      expect(useGlobalStore.getState().errors.map(e => e.message)).toContainEqual(
        expect.stringMatching(/rejection could not be saved/)
      )
    )
  })

  it('lists only suggestions between events the view shows', async () => {
    getSuggestions.mockResolvedValue([suggestion('a', 'b'), suggestion('a', 'elsewhere')])
    const { result } = setUp()
    await act(() => result.current.loadSuggestions('a'))
    expect(result.current.suggestions.map(s => s.id)).toEqual(['a->b'])
  })

  it('keeps the answer for the event asked about last', async () => {
    let answerFirst: (value: CausalSuggestion[]) => void = () => undefined
    getSuggestions
      .mockImplementationOnce(() => new Promise(resolve => { answerFirst = resolve }))
      .mockResolvedValueOnce([suggestion('b', 'c')])
    const { result } = setUp()

    let first: Promise<void> = Promise.resolve()
    act(() => { first = result.current.loadSuggestions('a') })
    await act(() => result.current.loadSuggestions('b'))
    await act(async () => {
      answerFirst([suggestion('a', 'b')])
      await first
    })

    expect(result.current.suggestions.map(s => s.id)).toEqual(['b->c'])
  })
})
