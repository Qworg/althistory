/**
 * Answers for the requests the app makes in the background, for tests that
 * render the shell or a view without caring about them: the graph menu, the
 * active graph, the feedback settings, the live feed's token, a graph's
 * contents. Each spies on the real API client, so a test sees what a server
 * would have said and never reaches one (setup.ts fails a test that does,
 * see networkGuard.ts).
 *
 * Call them in `beforeEach`, after any `vi.restoreAllMocks()`.
 */
import { vi } from 'vitest'
import { apiClient } from '@/services/api'
import type { Graph } from '@/types'

/** A graph, as the server describes one. */
export function testGraph(overrides: Partial<Graph> = {}): Graph {
  return {
    id: 'graph-test',
    name: 'Test graph',
    status: 'active',
    version: 1,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    metadata: { eventCount: 0, arcCount: 0, relationshipCount: 0, pressureCount: 0 },
    ...overrides,
  }
}

/**
 * The graph reads: the list, the server's active graph, one graph by id (any
 * id is a graph of that id) and its versions (none).
 */
export function answerGraphReads({ active = testGraph(), graphs }: { active?: Graph | null; graphs?: Graph[] } = {}): void {
  const list = graphs ?? (active ? [active] : [])
  vi.spyOn(apiClient.graphs, 'getAll').mockResolvedValue({ graphs: list, total: list.length })
  vi.spyOn(apiClient.graphs, 'getActive').mockResolvedValue(active)
  vi.spyOn(apiClient.graphs, 'getById').mockImplementation(async (id: string) =>
    list.find((graph) => graph.id === id) ?? testGraph({ id, name: id })
  )
  vi.spyOn(apiClient.graphs, 'getVersions').mockResolvedValue([])
  vi.spyOn(apiClient.graphs, 'getVersionPage').mockResolvedValue({ versions: [], total: 0 })
}

type FeedbackConfig = Awaited<ReturnType<typeof apiClient.feedback.getConfig>>

/** The in-app feedback settings (the Help menu and the dialog read them): off, unless given. */
export function answerFeedbackConfig(config: FeedbackConfig = { enabled: false, serverFiling: false, repo: null }): void {
  vi.spyOn(apiClient.feedback, 'getConfig').mockResolvedValue(config)
}

/** The live feed is unavailable: its token is refused, so no socket opens. */
export function refuseStreamTokens(): void {
  const refused = () => Promise.reject(new Error('The live feed is not available in this test'))
  vi.spyOn(apiClient.stream, 'getToken').mockImplementation(refused)
  vi.spyOn(apiClient.stream, 'getGraphListToken').mockImplementation(refused)
}

/** The graph holds nothing: no events (and so no span), arcs, links or pressures. */
export function answerEmptyGraphContent(): void {
  vi.spyOn(apiClient.events, 'getAll').mockResolvedValue([])
  vi.spyOn(apiClient.events, 'getSpan').mockResolvedValue({ first: null, last: null, total: 0 })
  vi.spyOn(apiClient.arcs, 'getAll').mockResolvedValue([])
  vi.spyOn(apiClient.causal, 'getRelationships').mockResolvedValue([])
  vi.spyOn(apiClient.inference, 'getPressures').mockResolvedValue([])
}

/** Everything the shell reads in the background, answered. */
export function answerShellReads(options: Parameters<typeof answerGraphReads>[0] = {}): void {
  answerGraphReads(options)
  answerFeedbackConfig()
  refuseStreamTokens()
  answerEmptyGraphContent()
}
