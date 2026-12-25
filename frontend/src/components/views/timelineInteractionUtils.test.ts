import { describe, it, expect } from 'vitest'
import {
  isWithinBounds,
  findContainingArcs,
  findCauseOrderViolations,
  findExcludedContainingArcs,
  findExcludedContainedEvents,
  findExcludedChildArcs,
  findEscapedParentArc,
  descendantArcIds,
  possibleParentArcs,
  parentArcRefusal,
} from './timelineInteractionUtils'
import type { Arc, CausalRelationship, Event } from '@/types'
import { toInstant } from '@althistory/calendar'

const arc = (overrides: Partial<Arc> = {}): Arc => ({
  id: 'a1',
  name: 'Norman Conquest',
  description: 'William takes England',
  start_time: '1066-09-01T00:00:00.000Z',
  end_time: '1067-01-01T00:00:00.000Z',
  level: 0,
  parent_arc_id: null,
  created_at: '2024-01-01T00:00:00.000Z',
  updated_at: '2024-01-01T00:00:00.000Z',
  ...overrides,
})

const event = (overrides: Partial<Event> = {}): Event => ({
  id: 'e1',
  description: 'Battle of Hastings',
  actor: 'William',
  target: 'Harold',
  timestamp: '1066-10-14T09:00:00.000Z',
  created_at: '2024-01-01T00:00:00.000Z',
  updated_at: '2024-01-01T00:00:00.000Z',
  ...overrides,
})

describe('isWithinBounds', () => {
  it('is inclusive at both edges', () => {
    expect(isWithinBounds('1066-09-01T00:00:00.000Z', '1066-09-01T00:00:00.000Z', '1067-01-01T00:00:00.000Z')).toBe(true)
    expect(isWithinBounds('1067-01-01T00:00:00.000Z', '1066-09-01T00:00:00.000Z', '1067-01-01T00:00:00.000Z')).toBe(true)
  })

  it('rejects timestamps outside the window', () => {
    expect(isWithinBounds('1065-12-31T23:59:00.000Z', '1066-09-01T00:00:00.000Z', '1067-01-01T00:00:00.000Z')).toBe(false)
    expect(isWithinBounds('1067-01-01T00:00:01.000Z', '1066-09-01T00:00:00.000Z', '1067-01-01T00:00:00.000Z')).toBe(false)
  })
})

describe('findContainingArcs', () => {
  const inside = event()
  const outside = event({ id: 'e2', timestamp: '1064-01-10T08:00:00.000Z' })

  it('returns the arcs whose window contains the event', () => {
    expect(findContainingArcs(inside, [arc()]).map((a) => a.id)).toEqual(['a1'])
  })

  it('returns nothing when the event is outside every arc', () => {
    expect(findContainingArcs(outside, [arc()])).toEqual([])
  })
})

describe('findExcludedContainingArcs', () => {
  it('flags an arc when the new timestamp leaves its window', () => {
    const excluded = findExcludedContainingArcs(
      event(),
      new Date('1068-01-01T00:00:00.000Z'),
      [arc()]
    )
    expect(excluded.map((a) => a.name)).toEqual(['Norman Conquest'])
  })

  it('returns empty when the new timestamp stays inside the arc', () => {
    expect(
      findExcludedContainingArcs(event(), new Date('1066-11-01T00:00:00.000Z'), [arc()])
    ).toEqual([])
  })

  it('does not constrain events that are outside every arc', () => {
    const outside = event({ timestamp: '1064-01-10T08:00:00.000Z' })
    expect(
      findExcludedContainingArcs(outside, new Date('1200-01-01T00:00:00.000Z'), [arc()])
    ).toEqual([])
  })
})

describe('findCauseOrderViolations', () => {
  const cause = event({ id: 'c', description: 'Landing', timestamp: '1066-09-28T00:00:00.000Z' })
  const effect = event({ id: 'f', description: 'Crowning', timestamp: '1066-12-25T00:00:00.000Z' })
  const link = (cause_event_id: string, effect_event_id: string) =>
    ({ id: `${cause_event_id}-${effect_event_id}`, cause_event_id, effect_event_id }) as CausalRelationship
  const links = [link('c', 'e1'), link('e1', 'f')]
  const to = (iso: string) => findCauseOrderViolations(event(), toInstant(iso), links, [cause, event(), effect]).map(({ role, other }) => [role, other.id])

  it('names the cause a move would go before, or the effect it would go after', () => {
    expect(to('1066-09-01T00:00:00.000Z')).toEqual([['cause', 'c']])
    expect(to('1067-01-01T00:00:00.000Z')).toEqual([['effect', 'f']])
  })

  it('allows the same moment, a move between them, and a link already out of order', () => {
    expect(to(cause.timestamp)).toEqual([])
    expect(to('1066-11-01T00:00:00.000Z')).toEqual([])
    const late = { ...cause, timestamp: '1068-01-01T00:00:00.000Z' }
    expect(findCauseOrderViolations(event(), toInstant('1066-09-01T00:00:00.000Z'), [link('c', 'e1')], [late])).toEqual([])
  })
})

describe('findExcludedContainedEvents', () => {
  const e1 = event()
  const e2 = event({ id: 'e2', timestamp: '1066-12-25T12:00:00.000Z' })
  const outside = event({ id: 'e3', timestamp: '1064-01-10T08:00:00.000Z' })

  it('returns the contained events a shrink would exclude', () => {
    const excluded = findExcludedContainedEvents(
      arc(),
      { start: new Date('1066-12-26T00:00:00.000Z'), end: new Date('1067-01-01T00:00:00.000Z') },
      [e1, e2, outside]
    )
    expect(excluded.map((e) => e.id).sort()).toEqual(['e1', 'e2'])
  })

  it('returns empty when the new bounds still contain every contained event', () => {
    expect(
      findExcludedContainedEvents(
        arc(),
        { start: new Date('1066-09-01T00:00:00.000Z'), end: new Date('1067-06-01T00:00:00.000Z') },
        [e1, e2, outside]
      )
    ).toEqual([])
  })
})

// parent window '1066-09-01'..'1067-01-01', child window '1066-10-01'..'1066-11-01'
const parent = arc()
const child = arc({
  id: 'a2',
  name: 'Succession Crisis',
  parent_arc_id: 'a1',
  start_time: '1066-10-01T00:00:00.000Z',
  end_time: '1066-11-01T00:00:00.000Z',
})
const unrelated = arc({ id: 'a3', name: 'Unrelated', parent_arc_id: null })

describe('findExcludedChildArcs', () => {
  it('flags a child the shrink would drop outside the parent window', () => {
    const excluded = findExcludedChildArcs(
      parent,
      { start: new Date('1066-11-01T00:00:00.000Z'), end: new Date('1067-01-01T00:00:00.000Z') },
      [parent, child, unrelated]
    )
    expect(excluded.map((a) => a.name)).toEqual(['Succession Crisis'])
  })

  it('returns empty when the new bounds still contain the child', () => {
    expect(
      findExcludedChildArcs(
        parent,
        { start: new Date('1066-09-15T00:00:00.000Z'), end: new Date('1066-12-01T00:00:00.000Z') },
        [parent, child, unrelated]
      )
    ).toEqual([])
  })

  it('does not constrain on children that are already outside the parent', () => {
    const alreadyOutside = arc({
      id: 'a4',
      name: 'Pre-existing outlier',
      parent_arc_id: 'a1',
      start_time: '1060-01-01T00:00:00.000Z',
      end_time: '1060-06-01T00:00:00.000Z',
    })
    expect(
      findExcludedChildArcs(
        parent,
        { start: new Date('1066-10-15T00:00:00.000Z'), end: new Date('1067-01-01T00:00:00.000Z') },
        [parent, alreadyOutside]
      )
    ).toEqual([])
  })
})

describe('findEscapedParentArc', () => {
  it('returns the parent a child resize would escape', () => {
    expect(
      findEscapedParentArc(
        child,
        { start: new Date('1066-08-01T00:00:00.000Z'), end: new Date('1066-11-01T00:00:00.000Z') },
        [parent, child]
      )?.name
    ).toBe('Norman Conquest')
  })

  it('returns null when the resized child stays inside its parent', () => {
    expect(
      findEscapedParentArc(
        child,
        { start: new Date('1066-10-01T00:00:00.000Z'), end: new Date('1066-12-15T00:00:00.000Z') },
        [parent, child]
      )
    ).toBeNull()
  })

  it('returns null for a root arc', () => {
    expect(
      findEscapedParentArc(
        parent,
        { start: new Date('1000-01-01T00:00:00.000Z'), end: new Date('1200-01-01T00:00:00.000Z') },
        [parent]
      )
    ).toBeNull()
  })
})

// Two moments a second apart near 200 million years BCE: one double, so
// getTime() calls them the same moment (docs/specs/deep-time.md, Req 3).
const EARLIER = '-200000001-12-31T23:59:59.500Z'
const LATER = '-200000000-01-01T00:00:00.500Z'

describe('bounds near 200 million years BCE, where a double holds no whole seconds', () => {
  it('puts a moment a second past the end outside, and the end itself inside', () => {
    expect(isWithinBounds(LATER, '-200000002-01-01T00:00:00.000Z', EARLIER)).toBe(false)
    expect(isWithinBounds(EARLIER, '-200000002-01-01T00:00:00.000Z', EARLIER)).toBe(true)
    expect(isWithinBounds(EARLIER, LATER, '-199999999-01-01T00:00:00.000Z')).toBe(false)
  })

  it('refuses a drag that leaves its arc by a second', () => {
    const holding = arc({ id: 'deep', start_time: '-200000002-01-01T00:00:00.000Z', end_time: EARLIER })
    const ev = { id: 'e', description: 'e', actor: 'a', target: 'b', timestamp: EARLIER, created_at: EARLIER, updated_at: EARLIER } as Event
    expect(findExcludedContainingArcs(ev, toInstant(LATER), [holding]).map(a => a.id)).toEqual(['deep'])
  })
})

describe('choosing an arc\'s parent', () => {
  const era = arc({ id: 'era', name: 'Era', start_time: '1000-01-01T00:00:00.000Z', end_time: '1200-01-01T00:00:00.000Z' })
  const war = arc({ id: 'war', name: 'War', level: 1, parent_arc_id: 'era', start_time: '1066-01-01T00:00:00.000Z', end_time: '1070-01-01T00:00:00.000Z' })
  const battle = arc({ id: 'battle', name: 'Battle', level: 2, parent_arc_id: 'war', start_time: '1066-10-14T00:00:00.000Z', end_time: '1066-10-15T00:00:00.000Z' })
  const other = arc({ id: 'other', name: 'Other', start_time: '1300-01-01T00:00:00.000Z', end_time: '1400-01-01T00:00:00.000Z' })
  const arcs = [era, war, battle, other]
  const span = (a: Arc) => ({ start: toInstant(a.start_time), end: toInstant(a.end_time) })

  it('finds every descendant, and survives a stored cycle', () => {
    expect([...descendantArcIds('era', arcs)].sort()).toEqual(['battle', 'war'])
    const looped = [arc({ id: 'x', parent_arc_id: 'y' }), arc({ id: 'y', parent_arc_id: 'x' })]
    expect([...descendantArcIds('x', looped)]).toEqual(['y'])
  })

  it('offers every arc but the arc itself and its descendants', () => {
    expect(possibleParentArcs('war', arcs).map((a) => a.id)).toEqual(['era', 'other'])
    expect(possibleParentArcs(null, arcs).map((a) => a.id)).toEqual(['era', 'war', 'battle', 'other'])
  })

  it('refuses itself, a descendant, a missing arc and a parent that does not span the arc', () => {
    expect(parentArcRefusal('war', 'war', span(war), arcs)).toMatch(/its own parent/)
    expect(parentArcRefusal('era', 'battle', span(battle), arcs)).toMatch(/own sub-arcs/)
    expect(parentArcRefusal('war', 'gone', span(war), arcs)).toMatch(/no longer an arc/)
    expect(parentArcRefusal('war', 'other', span(war), arcs)).toMatch(/outside its parent arc "Other"/)
  })

  it('accepts a parent whose span holds the arc, edges included, and no parent at all', () => {
    expect(parentArcRefusal('battle', 'era', span(battle), arcs)).toBeNull()
    expect(parentArcRefusal(null, 'era', span(era), arcs)).toBeNull()
    expect(parentArcRefusal('war', null, span(war), arcs)).toBeNull()
  })
})
