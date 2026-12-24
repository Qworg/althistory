import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { Event, Arc, CausalRelationship, CreateArcRequest } from '@/types'

// Mock axios.create to return a mock instance
const mockAxiosInstance = {
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
  interceptors: {
    request: { use: vi.fn() },
    response: { use: vi.fn() }
  }
}

// Mock axios
vi.mock('axios', () => ({
  default: {
    create: vi.fn(() => mockAxiosInstance)
  }
}))

// Import after mocking
const { apiClient, APIError } = await import('@/services/api')

describe('APIClient', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('Event Operations', () => {
    const mockEvent: Event = {
      id: '1',
      description: 'Test event',
      actor: 'Test actor',
      target: 'Test target',
      timestamp: '2024-01-01T00:00:00Z',
      created_at: '2024-01-01T00:00:00Z',
      updated_at: '2024-01-01T00:00:00Z',
    }

    it('should fetch all events', async () => {
      const mockEvents = [mockEvent]
      mockAxiosInstance.get.mockResolvedValue({ data: { success: true, data: mockEvents } })

      const result = await apiClient.events.getAll()

      expect(mockAxiosInstance.get).toHaveBeenCalledWith('/events', { params: undefined })
      expect(result).toEqual(mockEvents)
    })

    it('should fetch all events with filters', async () => {
      const mockEvents = [mockEvent]
      const filters = { actor: 'Test actor' }
      mockAxiosInstance.get.mockResolvedValue({ data: { success: true, data: mockEvents } })

      const result = await apiClient.events.getAll(filters)

      expect(mockAxiosInstance.get).toHaveBeenCalledWith('/events', { params: filters })
      expect(result).toEqual(mockEvents)
    })

    it('should fetch event by id', async () => {
      mockAxiosInstance.get.mockResolvedValue({ data: { success: true, data: mockEvent } })

      const result = await apiClient.events.getById('1')

      expect(mockAxiosInstance.get).toHaveBeenCalledWith('/events/1', {})
      expect(result).toEqual(mockEvent)
    })

    it('should create an event', async () => {
      const createData = {
        description: 'Test event',
        actor: 'Test actor',
        target: 'Test target',
        timestamp: '2024-01-01T00:00:00Z',
      }
      mockAxiosInstance.post.mockResolvedValue({ data: { success: true, data: mockEvent } })

      const result = await apiClient.events.create(createData)

      expect(mockAxiosInstance.post).toHaveBeenCalledWith('/events', createData)
      expect(result).toEqual(mockEvent)
    })

    it('should update an event', async () => {
      const updateData = { description: 'Updated event' }
      const updatedEvent = { ...mockEvent, ...updateData }
      mockAxiosInstance.put.mockResolvedValue({ data: { success: true, data: updatedEvent } })

      const result = await apiClient.events.update('1', updateData)

      expect(mockAxiosInstance.put).toHaveBeenCalledWith('/events/1', updateData)
      expect(result).toEqual(updatedEvent)
    })

    it('should delete an event', async () => {
      mockAxiosInstance.delete.mockResolvedValue({})

      await apiClient.events.delete('1')

      expect(mockAxiosInstance.delete).toHaveBeenCalledWith('/events/1')
    })

    it('should handle API errors', async () => {
      const errorResponse = {
        response: {
          status: 404,
          data: { message: 'Event not found', code: 'NOT_FOUND' }
        }
      }
      mockAxiosInstance.get.mockRejectedValue(errorResponse)

      await expect(apiClient.events.getById('nonexistent')).rejects.toThrow(APIError)
      
      try {
        await apiClient.events.getById('nonexistent')
      } catch (error) {
        expect(error).toBeInstanceOf(APIError)
        expect((error as InstanceType<typeof APIError>).status).toBe(404)
        expect((error as InstanceType<typeof APIError>).code).toBe('NOT_FOUND')
        expect((error as InstanceType<typeof APIError>).message).toBe('Event not found')
      }
    })

    it('should handle network errors', async () => {
      const networkError = { request: {} }
      mockAxiosInstance.get.mockRejectedValue(networkError)

      await expect(apiClient.events.getAll()).rejects.toThrow(APIError)
      
      try {
        await apiClient.events.getAll()
      } catch (error) {
        expect(error).toBeInstanceOf(APIError)
        expect((error as InstanceType<typeof APIError>).status).toBe(0)
        expect((error as InstanceType<typeof APIError>).code).toBe('NETWORK_ERROR')
      }
    })

    it('says that the server stopped a request at its limit, and tells that from one the client gave up on (#171)', async () => {
      mockAxiosInstance.get.mockRejectedValue({
        response: { status: 408, data: { error: { code: 'REQUEST_TIMEOUT', message: 'Request timeout', timeout: 2000 } } }
      })
      await expect(apiClient.events.getAll()).rejects.toMatchObject({
        status: 408,
        message: 'The server stopped this because it took longer than its limit of 2 seconds. Nothing was changed.'
      })

      mockAxiosInstance.get.mockRejectedValue({ request: {}, code: 'ECONNABORTED', message: 'timeout of 10000ms exceeded' })
      await expect(apiClient.events.getAll()).rejects.toMatchObject({ status: 0, code: 'TIMEOUT', message: 'The server did not answer in time.' })
    })
  })

  describe('whole graphs on a slow connection (#171)', () => {
    type Sent = { timeout: number; signal: AbortSignal; onDownloadProgress: (at: { loaded: number; total?: number }) => void; onUploadProgress: () => void }
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    /** A server whose answer comes only when the test says so, or never once the request is called off. */
    const held = (mock: typeof mockAxiosInstance.get) => {
      const sent: { config?: Sent; answer?: (data: unknown) => void } = {}
      mock.mockImplementation((...args: unknown[]) => {
        const config = args[args.length - 1] as Sent
        sent.config = config
        return new Promise((resolve, reject) => {
          sent.answer = (data) => resolve({ data })
          config.signal.addEventListener('abort', () => reject(new Error('canceled')))
        })
      })
      return sent
    }

    it('lets a download take as long as it takes while something comes, and says how far it is', async () => {
      const sent = held(mockAxiosInstance.get)
      const progress = vi.fn()
      const file = apiClient.export.downloadJob('job-1', progress)
      for (let minute = 1; minute <= 10; minute++) {
        await vi.advanceTimersByTimeAsync(60_000)
        sent.config!.onDownloadProgress({ loaded: minute * 1000, total: 10_000 })
      }
      expect(sent.config).toMatchObject({ timeout: 0, responseType: 'blob' })
      expect(progress).toHaveBeenLastCalledWith({ loaded: 10_000, total: 10_000 })
      sent.answer!('the file')
      await expect(file).resolves.toBe('the file')
    })

    it.each([
      ['a download', () => apiClient.export.downloadJob('job-1'), 'get'],
      ['a file sent to be checked', () => apiClient.import.validate({} as never), 'post'],
      ['its preview', () => apiClient.import.preview({} as never), 'post'],
      ['its import', () => apiClient.import.execute({} as never, { mode: 'create-new', conflictResolution: 'overwrite' }), 'post'],
    ] as const)('gives up on %s only when nothing moves for two minutes', async (_what, ask, method) => {
      const sent = held(mockAxiosInstance[method])
      const failed = vi.fn()
      void ask().catch(failed)
      await vi.advanceTimersByTimeAsync(110_000)
      sent.config!.onUploadProgress()
      await vi.advanceTimersByTimeAsync(110_000)
      expect(failed).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(failed).toHaveBeenCalledWith(expect.objectContaining({ status: 0, code: 'TIMEOUT' }))
    })
  })

  describe('the span of a graph\'s events', () => {
    const at = (id: string, timestamp: string) => ({ id, description: id, actor: 'a', target: 'b', timestamp, created_at: timestamp, updated_at: timestamp })

    it('reads the first and the last event, oldest first, and the whole count, in two one-item pages', async () => {
      const events = Array.from({ length: 2500 }, (_, i) => at(`e${i}`, `${1000 + i}-01-01T00:00:00.000Z`))
      mockAxiosInstance.get.mockImplementation(async (_url: string, config: { params: { limit: number; offset: number } }) => {
        const { limit, offset } = config.params
        return { data: { success: true, data: events.slice(offset, offset + limit), pagination: { limit, offset, total: events.length, hasMore: offset + limit < events.length } } }
      })

      const span = await apiClient.events.getSpan({ graphId: 'g1' })

      expect(span.total).toBe(2500)
      expect(span.first?.id).toBe('e0')
      expect(span.last?.id).toBe('e2499')
      expect(mockAxiosInstance.get).toHaveBeenNthCalledWith(1, '/events', { params: { limit: 1, offset: 0 }, headers: { 'X-Graph-Id': 'g1' } })
      expect(mockAxiosInstance.get).toHaveBeenNthCalledWith(2, '/events', { params: { limit: 1, offset: 2499 }, headers: { 'X-Graph-Id': 'g1' } })
    })

    it('asks again when events were deleted between its two requests', async () => {
      const answers = [
        { data: [at('e0', '1000-01-01T00:00:00.000Z')], pagination: { total: 3 } },
        { data: [], pagination: { total: 2 } },
        { data: [at('e0', '1000-01-01T00:00:00.000Z')], pagination: { total: 2 } },
        { data: [at('e1', '1001-01-01T00:00:00.000Z')], pagination: { total: 2 } },
      ]
      mockAxiosInstance.get.mockImplementation(async () => ({ data: { success: true, ...answers.shift()! } }))
      const span = await apiClient.events.getSpan()
      expect([span.first?.id, span.last?.id, span.total]).toEqual(['e0', 'e1', 2])
    })

    it('says it could not read the span, rather than give a wrong one, when the events keep changing', async () => {
      mockAxiosInstance.get.mockImplementation(async (_url: string, config: { params: { offset: number } }) => ({
        data: { success: true, data: config.params.offset === 0 ? [at('e0', '1000-01-01T00:00:00.000Z')] : [], pagination: { total: 3 } },
      }))
      await expect(apiClient.events.getSpan()).rejects.toMatchObject({ code: 'INCONSISTENT_SPAN' })
      expect(mockAxiosInstance.get).toHaveBeenCalledTimes(4)
    })

    it('is empty for a graph without events', async () => {
      mockAxiosInstance.get.mockResolvedValue({ data: { success: true, data: [], pagination: { total: 0, hasMore: false } } })
      expect(await apiClient.events.getSpan()).toEqual({ first: null, last: null, total: 0 })
    })
  })

  describe('Arc Operations', () => {
    const mockArc: Arc = {
      id: '1',
      name: 'Test arc',
      description: 'Test arc description',
      start_time: '2024-01-01T00:00:00Z',
      end_time: '2024-01-02T00:00:00Z',
      level: 0,
      parent_arc_id: null,
      created_at: '2024-01-01T00:00:00Z',
      updated_at: '2024-01-01T00:00:00Z',
    }

    it('should fetch all arcs', async () => {
      const mockArcs = [mockArc]
      mockAxiosInstance.get.mockResolvedValue({ data: { success: true, data: mockArcs } })

      const result = await apiClient.arcs.getAll()

      expect(mockAxiosInstance.get).toHaveBeenCalledWith('/arcs', { params: { limit: 1000, offset: 0 } })
      expect(result).toEqual(mockArcs)
    })

    it('pages through every arc instead of stopping at the first page (#94)', async () => {
      const arcs = Array.from({ length: 1001 }, (_, i) => ({ ...mockArc, id: `a${i}` }))
      mockAxiosInstance.get.mockImplementation(async (_url: string, config: { params: { limit: number; offset: number } }) => {
        const { limit, offset } = config.params
        return { data: { success: true, data: arcs.slice(offset, offset + limit), pagination: { limit, offset, total: arcs.length, hasMore: offset + limit < arcs.length } } }
      })

      const result = await apiClient.arcs.getAll(undefined, { graphId: 'g1' })

      expect(result).toHaveLength(1001)
      expect(mockAxiosInstance.get).toHaveBeenCalledTimes(2)
      expect(mockAxiosInstance.get).toHaveBeenLastCalledWith('/arcs', { params: { limit: 1000, offset: 1000 }, headers: { 'X-Graph-Id': 'g1' } })
    })

    it('fails, rather than return part of the list, when a server ignores the offset (#94)', async () => {
      const page = Array.from({ length: 1000 }, (_, i) => ({ ...mockArc, id: `a${i}` }))
      mockAxiosInstance.get.mockResolvedValue({ data: { success: true, data: page, pagination: { total: 5000, hasMore: true } } })
      await expect(apiClient.arcs.getAll()).rejects.toMatchObject({ code: 'INCOMPLETE_LIST' })
      expect(mockAxiosInstance.get).toHaveBeenCalledTimes(2)
    })

    it('stops at a short page even if the server says there is more', async () => {
      mockAxiosInstance.get.mockResolvedValue({ data: { success: true, data: [mockArc], pagination: { total: 5000, hasMore: true } } })
      expect(await apiClient.arcs.getAll()).toHaveLength(1)
      expect(mockAxiosInstance.get).toHaveBeenCalledTimes(1)
    })

    it('lists every graph, page by page, unless a page is asked for (#94)', async () => {
      const graphs = Array.from({ length: 1050 }, (_, i) => ({ id: `g${i}` }))
      mockAxiosInstance.get.mockImplementation(async (_url: string, config: { params: { limit: number; offset: number } }) => {
        const { limit, offset } = config.params
        return { data: { success: true, data: graphs.slice(offset, offset + limit), pagination: { limit, offset, total: graphs.length, hasMore: offset + limit < graphs.length } } }
      })

      const all = await apiClient.graphs.getAll()
      expect(all.graphs).toHaveLength(1050)
      expect(all.total).toBe(1050)

      const page = await apiClient.graphs.getAll({ limit: 10, offset: 20 })
      expect(page.graphs.map((graph) => graph.id)).toEqual(graphs.slice(20, 30).map((graph) => graph.id))
      expect(page.total).toBe(1050)
    })

    it('should fetch arc by id', async () => {
      mockAxiosInstance.get.mockResolvedValue({ data: { success: true, data: mockArc } })

      const result = await apiClient.arcs.getById('1')

      expect(mockAxiosInstance.get).toHaveBeenCalledWith('/arcs/1', {})
      expect(result).toEqual(mockArc)
    })

    it('should create an arc', async () => {
      const createData: CreateArcRequest = {
        name: 'Test arc',
        description: 'Test arc description',
        start_time: '2024-01-01T00:00:00Z',
        end_time: '2024-01-02T00:00:00Z',
        level: 0,
      }
      mockAxiosInstance.post.mockResolvedValue({ data: { success: true, data: mockArc } })

      const result = await apiClient.arcs.create(createData)

      expect(mockAxiosInstance.post).toHaveBeenCalledWith('/arcs', createData)
      expect(result).toEqual(mockArc)
    })
  })

  describe('Causal Operations', () => {
    const mockRelationship: CausalRelationship = {
      id: '1',
      cause_event_id: 'event1',
      effect_event_id: 'event2',
      weight: 0.8,
      evidence: 'Test evidence',
      confidence: 0.9,
      relationship_type: 'direct',
      created_at: '2024-01-01T00:00:00Z',
      updated_at: '2024-01-01T00:00:00Z',
    }

    it('should fetch causal relationships', async () => {
      const mockRelationships = [mockRelationship]
      mockAxiosInstance.get.mockResolvedValue({ data: { success: true, data: mockRelationships } })

      const result = await apiClient.causal.getRelationships()

      expect(mockAxiosInstance.get).toHaveBeenCalledWith('/causal/relationships', {})
      expect(result).toEqual(mockRelationships)
    })

    it('should create causal link', async () => {
      const relationshipData = {
        weight: 0.8,
        evidence: 'Test evidence',
        confidence: 0.9,
        relationship_type: 'direct' as const,
      }
      // Mock the response from the backend format
      mockAxiosInstance.post.mockResolvedValue({ 
        data: { 
          success: true, 
          data: { 
            cause: { id: 'event1' }, 
            effect: { id: 'event2' }, 
            relationship: {
              strength: 0.8,
              evidence: 'Test evidence',
              confidence: 0.9,
              type: 'direct',
              created_at: '2024-01-01T00:00:00Z',
              updated_at: '2024-01-01T00:00:00Z'
            }
          } 
        } 
      })

      const result = await apiClient.causal.createLink('event1', 'event2', relationshipData)

      expect(mockAxiosInstance.post).toHaveBeenCalledWith('/causal/link', {
        causeEventId: 'event1',
        effectEventId: 'event2',
        relationship: {
          type: 'direct',
          strength: 0.8,
          confidence: 0.9,
          evidence: 'Test evidence'
        }
      })
      expect(result.cause_event_id).toBe('event1')
      expect(result.effect_event_id).toBe('event2')
      expect(result.weight).toBe(0.8)
    })

    it('should find causal chain', async () => {
      const mockChain = [{
        events: [],
        relationships: [mockRelationship],
        totalWeight: 0.8,
        confidence: 0.9
      }]

      // The route answers `{ startEvent, causalPaths, maxDepth }`, not a bare
      // array: the client has to unwrap `causalPaths`.
      mockAxiosInstance.get.mockResolvedValue({
        status: 200,
        data: {
          success: true,
          data: { startEvent: { id: 'event1' }, causalPaths: mockChain, maxDepth: 3 }
        }
      })

      const result = await apiClient.causal.findChain('event1', 3)

      // The route reads `maxDepth`; `max_depth` was silently ignored.
      expect(mockAxiosInstance.get).toHaveBeenCalledWith('/causal/chain/event1', {
        params: { maxDepth: 3 },
        signal: undefined
      })
      expect(result).toEqual(mockChain)
    })

    it('should reject an answer without a causalPaths array', async () => {
      mockAxiosInstance.get.mockResolvedValue({
        status: 200,
        data: { success: true, data: { startEvent: { id: 'event1' }, maxDepth: 3 } }
      })

      await expect(apiClient.causal.findChain('event1', 3)).rejects.toThrow(/causalPaths/)
    })

    it('should get causal suggestions in the app\'s shape from the server\'s', async () => {
      // What GET /causal/suggestions sends: no id, and the scores inside
      // `suggested_relationship` (#65).
      const fromServer = [
        {
          cause_event_id: 'event1',
          effect_event_id: 'event2',
          suggested_relationship: { weight: 0.7, confidence: 0.8, relationship_type: 'contributory', evidence: 'Close in time' },
          reasoning: 'Test reasoning'
        },
        {
          cause_event_id: 'event1',
          effect_event_id: 'event3',
          suggested_relationship: { weight: 0.5, confidence: 0.6, relationship_type: 'indirect', evidence: 'Close in time' },
          reasoning: 'Other reasoning'
        },
        // Malformed, or a pair already given: left out rather than shown wrong.
        { cause_event_id: 'event1', effect_event_id: 'event4', suggested_relationship: { confidence: 0.9 }, reasoning: 'No weight' },
        {
          cause_event_id: 'event1',
          effect_event_id: 'event2',
          suggested_relationship: { weight: 0.1, confidence: 0.1, relationship_type: 'direct', evidence: '' },
          reasoning: 'Twice'
        }
      ]
      mockAxiosInstance.get.mockResolvedValue({ data: { success: true, data: fromServer } })

      const result = await apiClient.causal.getSuggestions('event1', undefined, undefined, { minConfidence: 0.3, limit: 50 })

      expect(mockAxiosInstance.get).toHaveBeenCalledWith('/causal/suggestions', {
        params: { eventId: 'event1', minConfidence: 0.3, limit: 50 },
        signal: undefined
      })
      expect(result).toEqual([
        {
          id: 'event1->event2',
          cause_event_id: 'event1',
          effect_event_id: 'event2',
          suggested_weight: 0.7,
          confidence: 0.8,
          relationship_type: 'contributory',
          reasoning: 'Test reasoning'
        },
        {
          id: 'event1->event3',
          cause_event_id: 'event1',
          effect_event_id: 'event3',
          suggested_weight: 0.5,
          confidence: 0.6,
          relationship_type: 'indirect',
          reasoning: 'Other reasoning'
        }
      ])
    })

    it('refuses a suggestions answer that is not a list', async () => {
      mockAxiosInstance.get.mockResolvedValue({ status: 200, data: { success: true, data: { suggestions: [] } } })
      await expect(apiClient.causal.getSuggestions('event1')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    })

    it('should send feedback on a suggestion', async () => {
      mockAxiosInstance.post.mockResolvedValue({ data: { success: true } })
      await apiClient.causal.sendSuggestionFeedback({ causeEventId: 'event1', effectEventId: 'event2', rejected: true })
      expect(mockAxiosInstance.post).toHaveBeenCalledWith(
        '/causal/suggestions/feedback',
        { causeEventId: 'event1', effectEventId: 'event2', rejected: true },
        {}
      )
    })
  })

  describe('Graph Operations', () => {
    const mockCopyResult = {
      id: 'copy1',
      name: 'Test Copy',
      status: 'completed' as const,
      progress: 100,
      created_at: '2024-01-01T00:00:00Z'
    }

    it('should copy full graph', async () => {
      mockAxiosInstance.post.mockResolvedValue({ data: { success: true, data: mockCopyResult } })

      const result = await apiClient.graph.copyFull('Test Copy')

      expect(mockAxiosInstance.post).toHaveBeenCalledWith('/graphs/copy', {
        targetName: 'Test Copy',
        copyType: 'full'
      })
      expect(result).toEqual(mockCopyResult)
    })

    it('should copy graph by time range', async () => {
      const timeRange = {
        start: new Date('2024-01-01'),
        end: new Date('2024-01-02')
      }
      mockAxiosInstance.post.mockResolvedValue({ data: { success: true, data: mockCopyResult } })

      const result = await apiClient.graph.copyByTimeRange(timeRange, 'Test Copy')

      expect(mockAxiosInstance.post).toHaveBeenCalledWith('/graphs/copy', {
        targetName: 'Test Copy',
        copyType: 'time_range',
        timeRange: {
          start: timeRange.start.toISOString(),
          end: timeRange.end.toISOString()
        }
      })
      expect(result).toEqual(mockCopyResult)
    })

    // A copy runs as a job on the server (#47): its POST answers at once, with the default budget.
    it('sends a filtered copy with the default budget, as the others', async () => {
      mockAxiosInstance.post.mockResolvedValue({ data: { success: true, data: mockCopyResult } })

      await apiClient.graph.copyByFilter({ actors: ['A'], targets: [] }, 'Test Copy')

      expect(mockAxiosInstance.post).toHaveBeenCalledWith('/graphs/copy', expect.objectContaining({ copyType: 'filtered' }))
    })

    // The confidence was never sent, and the copy was the whole graph (#166).
    it('sends what a filtered copy was given, and nothing that was not chosen', async () => {
      mockAxiosInstance.post.mockResolvedValue({ data: { success: true, data: mockCopyResult } })

      await apiClient.graph.copyByFilter({ actors: ['A'], targets: [], confidence_threshold: 0.7 }, 'Test Copy')

      expect(mockAxiosInstance.post).toHaveBeenCalledWith(
        '/graphs/copy',
        expect.objectContaining({ filter: { actors: ['A'], minConfidence: 0.7 } })
      )
    })

    // The copy dialog describes the graph this tab shows; the copy is made
    // from that graph, not from whichever the server has active.
    it('names the tab\'s graph as the source of every kind of copy', async () => {
      const { setTabGraphId } = await import('@/services/activeGraph')
      setTabGraphId('graph-shown')
      mockAxiosInstance.post.mockResolvedValue({ data: { success: true, data: mockCopyResult } })

      await apiClient.graph.copyFull('A')
      await apiClient.graph.copyByTimeRange({ start: new Date('2024-01-01'), end: new Date('2024-01-02') }, 'B')
      await apiClient.graph.copyByFilter({ actors: ['A'], targets: [] }, 'C')

      const bodies = mockAxiosInstance.post.mock.calls.map(([, body]) => body as { sourceGraphId?: string })
      expect(bodies.map((body) => body.sourceGraphId)).toEqual(['graph-shown', 'graph-shown', 'graph-shown'])
    })

    it('should get copy status', async () => {
      mockAxiosInstance.get.mockResolvedValue({ data: { success: true, data: mockCopyResult } })

      const result = await apiClient.graph.getCopyStatus('copy1')

      expect(mockAxiosInstance.get).toHaveBeenCalledWith('/graphs/copy/copy1')
      expect(result).toEqual(mockCopyResult)
    })

    it('asks the server to cancel a copy (#47)', async () => {
      mockAxiosInstance.post.mockResolvedValue({ data: { success: true, data: { ...mockCopyResult, cancelling: true } } })

      const result = await apiClient.graph.cancelCopy('copy1')

      expect(mockAxiosInstance.post).toHaveBeenCalledWith('/graphs/copy/copy1/cancel')
      expect(result).toMatchObject({ accepted: true, copy: { cancelling: true } })
    })

    it('reads a 409 to a cancel as the copy having ended first, with its status (#47)', async () => {
      mockAxiosInstance.post.mockRejectedValue({ response: { status: 409, data: { success: false, data: { ...mockCopyResult, status: 'completed' } } } })

      await expect(apiClient.graph.cancelCopy('copy1')).resolves.toMatchObject({ accepted: false, copy: { status: 'completed' } })
    })
  })
})