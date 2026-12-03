/**
 * The arc the server sends, read as the app reads it (#63).
 *
 * The server's arc (`timeline/src/models/Arc.ts`) has no parent field: its
 * `toJSON` sends the parent in `metadata.parentArcId`. The app read
 * `parent_arc_id`, so against a real server every nested arc was drawn at the
 * top level. This test serialises arcs with the server's own model and feeds
 * the JSON through the API client, so the two cannot drift apart unnoticed.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Arc as ServerArc } from '../../../timeline/src/models/Arc'
import { apiClient, arcFromServer } from './api'
import type { Arc } from '@/types'
import { processArcsWithUIState } from '@/components/timeline/arcHierarchyUtils'

/** An arc as it crosses the wire: the server model's JSON, parsed. */
function wire(arc: ServerArc): Arc {
  return JSON.parse(JSON.stringify(arc.toJSON())) as Arc
}

const offices = new ServerArc({
  id: 'arc_offices',
  name: 'Telegraph offices',
  start_time: new Date('1840-01-01T00:00:00Z'),
  end_time: new Date('1900-01-01T00:00:00Z'),
  level: 0,
})
const telegraph = new ServerArc({
  id: 'arc_telegraph',
  name: 'The telegraph',
  start_time: new Date('1850-01-01T00:00:00Z'),
  end_time: new Date('1860-01-01T00:00:00Z'),
  level: 1,
  metadata: { parentArcId: 'arc_offices' },
})

describe('an arc from the server', () => {
  it('is sent with its parent in the metadata, not a field', () => {
    const sent = wire(telegraph)
    expect(sent).not.toHaveProperty('parent_arc_id')
    expect(sent.metadata?.parentArcId).toBe('arc_offices')
  })

  it('is read with its parent', () => {
    expect(arcFromServer(wire(telegraph)).parent_arc_id).toBe('arc_offices')
    expect(arcFromServer(wire(offices)).parent_arc_id).toBeNull()
  })

  it('keeps a parent field a server does send', () => {
    expect(arcFromServer({ ...wire(offices), parent_arc_id: 'elsewhere' }).parent_arc_id).toBe('elsewhere')
  })

  it('nests under its parent once listed through the API client', async () => {
    const get = vi.fn().mockResolvedValue({ data: { success: true, data: [wire(offices), wire(telegraph)] } })
    ;(apiClient as unknown as { client: { get: unknown } }).client.get = get
    const arcs = processArcsWithUIState(await apiClient.arcs.getAll(), [], new Set(), new Set())
    const byId = new Map(arcs.map((arc) => [arc.id, arc]))
    expect(byId.get('arc_offices')!.childArcs.map((child) => child.id)).toEqual(['arc_telegraph'])
    expect(byId.get('arc_telegraph')!.parentArc?.id).toBe('arc_offices')
  })

  beforeEach(() => vi.restoreAllMocks())
})
