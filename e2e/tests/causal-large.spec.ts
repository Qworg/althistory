import { test, expect, type Page, type Route } from '@playwright/test'
import { installApiStub, type TimelineEvent } from './support/api'

/**
 * The causal graph of a graph past the list route's thousand events, under a
 * filter (#106). The view draws a part of it, anchored on the server's first
 * fifty matches; the part's links lead to events the filter hides as well.
 * Handed those links, the canvas drew each hidden end as a "⚠ Missing" node,
 * and from forty events up (where the minimap is drawn) cytoscape threw
 * "Can not create edge … with nonexistant source/target", and the view showed
 * its error screen instead of the graph.
 *
 * This runs the real canvas (cytoscape), which the unit suites mock.
 */

const COUNT = 5000
/** Every twentieth event is a "Rome campaign": 250 matches, five pages of the fifty the view anchors on. */
const isRome = (n: number) => n % 20 === 0
const NEEDLE = COUNT - 7

function largeGraph(): { events: TimelineEvent[]; links: Array<{ id: string; cause: string; effect: string }> } {
  const actors = ['Rome', 'Carthage', 'Athens', 'Sparta', 'Persia', 'Egypt', 'Gaul', 'Macedon']
  const events = Array.from({ length: COUNT }, (_, n): TimelineEvent => ({
    id: `ev${n}`,
    description: n === NEEDLE ? 'The needle event Quokkafest' : isRome(n) ? `Rome campaign ${n}` : `Event number ${n}`,
    actor: actors[n % 8]!,
    target: actors[(n * 3 + 1) % 8]!,
    timestamp: `${1000 + Math.floor(n / 5)}-${String(1 + (n % 12)).padStart(2, '0')}-15T00:00:00.000Z`,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  }))
  const links: Array<{ id: string; cause: string; effect: string }> = []
  for (let k = 0; k < 3000; k++) {
    const a = (k * 3) % COUNT
    const b = (k * 3 + 1 + (k % 5)) % COUNT
    if (a !== b) links.push({ id: `l${k}`, cause: `ev${a}`, effect: `ev${b}` })
  }
  // Two pairs of campaigns, all among the first fifty matches, are linked to each other.
  links.push({ id: 'rome-pair-1', cause: 'ev20', effect: 'ev40' })
  links.push({ id: 'rome-pair-2', cause: 'ev60', effect: 'ev80' })
  // The needle is linked to two events the search hides.
  links.push({ id: 'needle-in', cause: 'ev100', effect: `ev${NEEDLE}` })
  links.push({ id: 'needle-out', cause: `ev${NEEDLE}`, effect: 'ev101' })
  return { events, links }
}

/** The list, actor summary and causal-part routes over the large graph, as the server answers them. */
async function serveLargeGraph(page: Page): Promise<void> {
  const { events, links } = largeGraph()
  const byId = new Map(events.map((event) => [event.id, event]))
  const relationship = (link: { id: string; cause: string; effect: string }) => ({
    id: link.id,
    cause_event_id: link.cause,
    effect_event_id: link.effect,
    weight: 0.7,
    confidence: 0.8,
    evidence: 'seeded',
    relationship_type: 'direct',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  })
  const json = (route: Route, body: unknown) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  /** A part of the graph: these events, the links between them, and how many of each one's lead out. */
  const part = (ids: Set<string>, extra: Record<string, unknown>) => {
    const linksOut: Record<string, number> = {}
    for (const link of links) {
      const inCause = ids.has(link.cause)
      const inEffect = ids.has(link.effect)
      if (inCause && !inEffect) linksOut[link.cause] = (linksOut[link.cause] ?? 0) + 1
      if (inEffect && !inCause) linksOut[link.effect] = (linksOut[link.effect] ?? 0) + 1
    }
    return {
      events: events.filter((event) => ids.has(event.id)),
      relationships: links.filter((link) => ids.has(link.cause) && ids.has(link.effect)).map(relationship),
      linksOut,
      totals: { events: events.length, relationships: links.length },
      ...extra,
    }
  }

  await page.route('**/api/events**', async (route) => {
    const url = new URL(route.request().url())
    if (route.request().method() !== 'GET') return route.fallback()
    const params = url.searchParams
    if (url.pathname === '/api/events/stats/actors') {
      const counts = new Map<string, number>()
      for (const event of events) {
        counts.set(event.actor, (counts.get(event.actor) ?? 0) + 1)
        counts.set(event.target, (counts.get(event.target) ?? 0) + 1)
      }
      const actors = [...counts].map(([name, n]) => ({
        name, events: n, asActor: n, asTarget: 0, first: events[0]!.timestamp, last: events[COUNT - 1]!.timestamp,
      }))
      return json(route, { success: true, data: actors, pagination: { total: actors.length } })
    }
    if (url.pathname !== '/api/events') return route.fallback()
    const q = params.get('q')?.toLowerCase()
    const matching = events.filter(
      (event) =>
        !q || [event.description, event.actor, event.target].some((text) => text.toLowerCase().includes(q)),
    )
    const offset = Number(params.get('offset') ?? 0)
    const limit = Number(params.get('limit') ?? 50)
    return json(route, {
      success: true,
      data: matching.slice(offset, offset + limit),
      pagination: { total: matching.length, hasMore: offset + limit < matching.length },
    })
  })

  await page.route('**/api/causal/overview**', async (route) => {
    const limit = Number(new URL(route.request().url()).searchParams.get('limit') ?? 150)
    const degree = new Map<string, number>()
    for (const link of links) {
      degree.set(link.cause, (degree.get(link.cause) ?? 0) + 1)
      degree.set(link.effect, (degree.get(link.effect) ?? 0) + 1)
    }
    const top = [...degree].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id]) => id)
    return json(route, { success: true, data: part(new Set(top), { complete: true }) })
  })

  await page.route('**/api/causal/neighbourhood**', async (route) => {
    const params = new URL(route.request().url()).searchParams
    const focus = params.getAll('eventId').filter((id) => byId.has(id))
    const depth = Number(params.get('depth') ?? 2)
    const limit = Number(params.get('limit') ?? 150)
    const ids = new Set(focus)
    let frontier = [...focus]
    for (let step = 0; step < depth && frontier.length > 0 && ids.size < limit; step++) {
      const next: string[] = []
      for (const link of links) {
        for (const [from, to] of [[link.cause, link.effect], [link.effect, link.cause]] as const) {
          if (frontier.includes(from) && !ids.has(to) && ids.size < limit) {
            ids.add(to)
            next.push(to)
          }
        }
      }
      frontier = next
    }
    return json(route, { success: true, data: part(ids, { complete: ids.size < limit, focus, depth }) })
  })
}

/** The main canvas's nodes (by label) and edge count, read from cytoscape itself. */
async function canvas(page: Page): Promise<{ labels: string[]; edges: number }> {
  return page.evaluate(() => {
    type Cy = { nodes(): { map<T>(fn: (node: { id(): string; data(key: string): unknown }) => T): T[] }; edges(): { length: number } }
    const holders = [...document.querySelectorAll('div')] as Array<HTMLDivElement & { _cyreg?: { cy?: Cy } }>
    const main = holders
      .filter((div) => div._cyreg?.cy)
      .sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0]
    const cy = main!._cyreg!.cy!
    return { labels: cy.nodes().map((node) => String(node.data('label') ?? node.id())), edges: cy.edges().length }
  })
}

/** The header's "N events · M links" as numbers. */
async function header(page: Page): Promise<{ events: number; links: number }> {
  const text = await page.getByText(/\d[\d,]* events? · \d[\d,]* links?/).first().innerText()
  const [, events, links] = /([\d,]+) events? · ([\d,]+) links?/.exec(text)!
  return { events: Number(events!.replace(/,/g, '')), links: Number(links!.replace(/,/g, '')) }
}

test.describe('the causal graph of a large graph, filtered (#106)', () => {
  test('draws more than forty matches without the error screen, and only what the header counts', async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    const state = await installApiStub(page)
    await serveLargeGraph(page)

    await page.goto('/causal-graph')
    await expect(page.getByTestId('causal-part-notice')).toContainText('most-linked of its 5,000 events')

    await page.getByRole('button', { name: 'Show Filters' }).click()
    await page.getByPlaceholder(/Search events/).first().fill('Rome campaign')

    await expect(page.getByTestId('causal-part-notice')).toContainText('The filters match 250 events across the graph')
    await expect(page.getByText('This view could not be shown')).toHaveCount(0)
    const counted = await header(page)
    // The first fifty matches: past forty, the minimap is drawn as well.
    expect(counted.events).toBe(50)
    await expect.poll(async () => (await canvas(page)).labels.length).toBe(counted.events)
    const drawn = await canvas(page)
    // The links between two matches are drawn and counted; those to a hidden event are neither.
    expect(counted.links).toBe(2)
    expect(drawn.edges).toBe(counted.links)
    expect(drawn.labels.filter((label) => label.includes('Missing'))).toEqual([])

    // One match whose links lead only to events the search hides: one node, no edge.
    await page.getByPlaceholder(/Search events/).first().fill('Quokkafest')
    await expect(page.getByTestId('causal-part-notice')).toContainText('The filters match one event across the graph')
    await expect.poll(async () => (await canvas(page)).labels.length).toBe(1)
    expect(await header(page)).toEqual({ events: 1, links: 0 })
    expect((await canvas(page)).edges).toBe(0)

    expect(errors.filter((message) => /nonexistant|nonexistent/.test(message))).toEqual([])
    expect(state.unhandled).toEqual([])
  })
})
