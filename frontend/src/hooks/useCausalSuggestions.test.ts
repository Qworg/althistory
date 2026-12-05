import { createElement, type ReactNode } from 'react'
import { renderHook, act, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'
import { useCausalSuggestions, type SuggestionGraph } from './useCausalSuggestions'
import { queryKeys } from './useAPI'
import { apiClient } from '@/services/api'
import { resetTabGraphForTests, setTabGraphId } from '@/services/activeGraph'
import { useGlobalStore } from '@/stores/globalStore'
import { CausalRelationship, CausalSuggestion, Event } from '@/types'

vi.mock('@/services/api', () => ({
  APIError: class APIError extends Error {
    constructor(message: string, public status: number) {
      super(message)
    }
  },
  apiClient: {
    causal: {
      getSuggestions: vi.fn(),
      createLink: vi.fn(),
      sendSuggestionFeedback: vi.fn(),
      removeSuggestionFeedback: vi.fn()
    }
  }
}))

const getSuggestions = vi.mocked(apiClient.causal.getSuggestions)
const createLink = vi.mocked(apiClient.causal.createLink)
const sendSuggestionFeedback = vi.mocked(apiClient.causal.sendSuggestionFeedback)
const removeSuggestionFeedback = vi.mocked(apiClient.causal.removeSuggestionFeedback)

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

function setUp(
  graph: SuggestionGraph = { events, causalRelationships: [] },
  // Accepting saves through a mutation hook (useCreateCausalLink): a query client
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
) {
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
  return renderHook(({ g }) => useCausalSuggestions(g), { initialProps: { g: graph }, wrapper })
}

describe('useCausalSuggestions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // The store holds no copy of the graph (#95): the hook reads the one it
    // is given.
    useGlobalStore.setState({ errors: [] })
    getSuggestions.mockResolvedValue([suggestion('a', 'b'), suggestion('a', 'c', 0.6)])
    createLink.mockResolvedValue(link)
    sendSuggestionFeedback.mockResolvedValue(undefined)
    removeSuggestionFeedback.mockResolvedValue(undefined)
    setTabGraphId('graph-1')
  })

  afterEach(() => {
    resetTabGraphForTests()
  })

  it('asks the server for the event, at the confidence it filters by', async () => {
    const { result } = setUp()
    await act(() => result.current.loadSuggestions('a'))
    expect(getSuggestions).toHaveBeenCalledWith('a', expect.any(AbortSignal), { graphId: 'graph-1' }, { minConfidence: 0.3, limit: 50 })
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

  it('accepts through the app\'s mutation, which has the graph\'s links read again', async () => {
    // The links as a view would hold them: accepting must mark them stale itself
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    const links = queryKeys.causal.relationships('graph-1')
    client.setQueryData(links, [])
    const { result } = setUp(undefined, client)
    await act(() => result.current.loadSuggestions('a'))

    await act(async () => {
      await result.current.acceptSuggestion(result.current.suggestions[0]!)
    })

    expect(client.getQueryState(links)?.isInvalidated).toBe(true)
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
    }, { graphId: 'graph-1' })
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
    }, { graphId: 'graph-1' })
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

  it('leaves a failed accept in the list, says why, and lets it be tried again', async () => {
    createLink.mockRejectedValueOnce(new Error('The server is down'))
    const { result } = setUp()
    await act(() => result.current.loadSuggestions('a'))
    const first = result.current.suggestions[0]!

    await act(async () => {
      await expect(result.current.acceptSuggestion(first)).rejects.toThrow('The server is down')
    })
    expect(result.current.suggestions.map(s => s.id)).toEqual(['a->b', 'a->c'])
    expect(result.current.suggestions[0]!.isProcessing).toBe(false)
    expect(result.current.error).toBe('The server is down')
    expect(useGlobalStore.getState().errors.length).toBeGreaterThan(0)

    await act(async () => {
      await result.current.acceptSuggestion(result.current.suggestions[0]!)
    })
    expect(createLink).toHaveBeenCalledTimes(2)
    expect(result.current.suggestions.map(s => s.id)).toEqual(['a->c'])
  })

  it('does not reject a suggestion while it is being accepted', async () => {
    let finish: (value: CausalRelationship) => void = () => undefined
    createLink.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const { result } = setUp()
    await act(() => result.current.loadSuggestions('a'))
    const first = result.current.suggestions[0]!

    let accepting: Promise<unknown> = Promise.resolve()
    act(() => { accepting = result.current.acceptSuggestion(first) })
    act(() => result.current.rejectSuggestion(first))
    expect(sendSuggestionFeedback).not.toHaveBeenCalled()
    expect(result.current.recentlyRejected).toBeNull()

    // The mutation sends the request a tick after it starts
    await waitFor(() => expect(createLink).toHaveBeenCalledTimes(1))
    await act(async () => {
      finish(link)
      await accepting
    })
    // Nor once it was accepted.
    act(() => result.current.rejectSuggestion(first))
    expect(sendSuggestionFeedback).not.toHaveBeenCalled()
    expect(result.current.allSuggestions.find(s => s.id === first.id)).toMatchObject({ isAccepted: true, isRejected: false })
  })

  it('keeps an accept in flight across a reload, so it is not made twice', async () => {
    let finish: (value: CausalRelationship) => void = () => undefined
    createLink.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const { result } = setUp()
    await act(() => result.current.loadSuggestions('a'))
    const first = result.current.suggestions[0]!

    let accepting: Promise<unknown> = Promise.resolve()
    act(() => { accepting = result.current.acceptSuggestion(first) })
    // The suggestions come back while the link is being made.
    await act(() => result.current.loadSuggestions('a', true))
    expect(result.current.suggestions.find(s => s.id === first.id)?.isProcessing).toBe(true)
    await act(async () => {
      await result.current.acceptSuggestion(result.current.suggestions.find(s => s.id === first.id)!)
    })
    expect(createLink).toHaveBeenCalledTimes(1)

    // The mutation sends the request a tick after it starts
    await waitFor(() => expect(createLink).toHaveBeenCalledTimes(1))
    await act(async () => {
      finish(link)
      await accepting
    })
    expect(result.current.suggestions.map(s => s.id)).toEqual(['a->c'])
  })

  it('undoes a rejection: the server forgets it, after it was saved, and the suggestion is back', async () => {
    let saved: () => void = () => undefined
    sendSuggestionFeedback.mockImplementationOnce(() => new Promise<void>(resolve => { saved = resolve }))
    const { result } = setUp()
    await act(() => result.current.loadSuggestions('a'))
    act(() => result.current.rejectSuggestion(result.current.suggestions[0]!))
    expect(result.current.recentlyRejected?.id).toBe('a->b')

    let undoing: Promise<boolean> = Promise.resolve(false)
    act(() => { undoing = result.current.undoRejection(result.current.recentlyRejected!) })
    // Not before the rejection it undoes has reached the server.
    expect(removeSuggestionFeedback).not.toHaveBeenCalled()
    await act(async () => {
      saved()
      expect(await undoing).toBe(true)
    })
    expect(removeSuggestionFeedback).toHaveBeenCalledWith('a', 'b', { graphId: 'graph-1' })
    expect(result.current.recentlyRejected).toBeNull()
    expect(result.current.suggestions.map(s => s.id)).toEqual(['a->b', 'a->c'])
  })

  it('keeps a rejection it could not undo, with the Undo offered again, and undoes it on a retry', async () => {
    removeSuggestionFeedback.mockRejectedValueOnce(new Error('offline'))
    const { result } = setUp()
    await act(() => result.current.loadSuggestions('a'))
    act(() => result.current.rejectSuggestion(result.current.suggestions[0]!))
    await act(async () => {
      expect(await result.current.undoRejection(result.current.recentlyRejected!)).toBe(false)
    })
    expect(result.current.suggestions.map(s => s.id)).toEqual(['a->c'])
    expect(useGlobalStore.getState().errors.map(e => e.message)).toContainEqual(expect.stringMatching(/could not be undone/))
    expect(result.current.recentlyRejected?.id).toBe('a->b')

    await act(async () => {
      expect(await result.current.undoRejection(result.current.recentlyRejected!)).toBe(true)
    })
    expect(removeSuggestionFeedback).toHaveBeenCalledTimes(2)
    expect(result.current.recentlyRejected).toBeNull()
    expect(result.current.suggestions.map(s => s.id)).toEqual(['a->b', 'a->c'])
  })

  it('keeps a rejection still on its way hidden when the suggestions come back meanwhile', async () => {
    let saved: () => void = () => undefined
    sendSuggestionFeedback.mockImplementationOnce(() => new Promise<void>(resolve => { saved = resolve }))
    const { result } = setUp()
    await act(() => result.current.loadSuggestions('a'))
    act(() => result.current.rejectSuggestion(result.current.suggestions[0]!))

    // The server has not had the rejection yet, so it still suggests the pair.
    await act(() => result.current.loadSuggestions('a', true))
    expect(result.current.suggestions.map(s => s.id)).toEqual(['a->c'])
    expect(result.current.allSuggestions.find(s => s.id === 'a->b')).toMatchObject({ isRejected: true })
    await act(async () => { saved() })
  })

  it('keeps the rating given before a rejection, and after it is taken back', async () => {
    const { result } = setUp()
    await act(() => result.current.loadSuggestions('a'))
    act(() => result.current.addFeedback(result.current.suggestions[0]!, { rating: 'helpful', comment: 'Plausible' }))
    act(() => result.current.rejectSuggestion(result.current.suggestions[0]!, 'Wrong actors'))
    expect(result.current.allSuggestions.find(s => s.id === 'a->b')!.userFeedback).toEqual({ rating: 'helpful', comment: 'Plausible' })

    await act(async () => {
      expect(await result.current.undoRejection(result.current.recentlyRejected!)).toBe(true)
    })
    expect(result.current.suggestions.find(s => s.id === 'a->b')!.userFeedback).toEqual({ rating: 'helpful', comment: 'Plausible' })
  })

  it('belongs to the open graph: another graph drops what was held, and loads the same event again', async () => {
    const { result } = setUp()
    await act(() => result.current.loadSuggestions('a'))
    expect(getSuggestions).toHaveBeenLastCalledWith('a', expect.any(AbortSignal), { graphId: 'graph-1' }, expect.anything())

    // A request for the first graph still out when the second opens.
    let answerLate: (value: CausalSuggestion[]) => void = () => undefined
    getSuggestions.mockImplementationOnce(() => new Promise(resolve => { answerLate = resolve }))
    let late: Promise<void> = Promise.resolve()
    act(() => { late = result.current.loadSuggestions('a', true) })

    act(() => setTabGraphId('graph-2'))
    expect(result.current.suggestions).toEqual([])

    getSuggestions.mockResolvedValueOnce([suggestion('a', 'c')])
    // The same event id (a branch has it too) is loaded again, for the new graph.
    await act(() => result.current.loadSuggestions('a'))
    expect(getSuggestions).toHaveBeenLastCalledWith('a', expect.any(AbortSignal), { graphId: 'graph-2' }, expect.anything())
    await act(async () => {
      answerLate([suggestion('a', 'b')])
      await late
    })
    expect(result.current.suggestions.map(s => s.id)).toEqual(['a->c'])
  })
})
