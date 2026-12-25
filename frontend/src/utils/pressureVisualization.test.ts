import { describe, it, expect } from 'vitest'
import {
  processPressuresWithContext,
  pressuresOnDrawnArcs,
  calculatePressureOpacity,
  generatePressureIndicators,
  formatPressureTooltip,
  getConfidenceLevel,
  formatPressureType,
  getPressureTypeIconPath,
  PRESSURE_TYPE_ICON_PATHS,
  UNKNOWN_PRESSURE_ICON_PATH,
  calculatePressurePositions,
  filterPressuresByConfidence,
  groupPressuresByType
} from './pressureVisualization'
import { InferredPressure, Arc, Event } from '@/types'
import { PressureWithContext, PressureIndicatorData } from '@/types/pressure'

describe('pressureVisualization utils', () => {
  const mockPressures: InferredPressure[] = [
    {
      id: 'pressure-1',
      description: 'Economic pressure from trade sanctions',
      confidence_score: 0.8,
      pressure_type: 'economic',
      evidence: ['Event: Test event (2023-01-15T00:00:00.000Z)'],
      evidence_event_ids: ['event-1'],
      time_range: { start: '2023-01-01T00:00:00.000Z', end: '2023-01-31T00:00:00.000Z' }
    },
    {
      id: 'pressure-2',
      description: 'Social unrest due to policy changes',
      confidence_score: 0.3,
      pressure_type: 'social',
      evidence: ['Event: Test event (2023-01-15T00:00:00.000Z)'],
      evidence_event_ids: ['event-1'],
      time_range: { start: '2023-01-01T00:00:00.000Z', end: '2023-01-31T00:00:00.000Z' }
    },
    {
      id: 'pressure-3',
      description: 'Environmental concerns',
      confidence_score: 0.05,
      pressure_type: 'environmental',
      created_at: '2023-01-03T00:00:00Z',
      updated_at: '2023-01-03T00:00:00Z'
    }
  ]

  const mockArcs: Arc[] = [
    {
      id: 'arc-1',
      name: 'Test Arc 1',
      description: 'First test arc',
      start_time: '2023-01-01T00:00:00Z',
      end_time: '2023-01-31T00:00:00Z',
      level: 0,
      parent_arc_id: null,
      created_at: '2023-01-01T00:00:00Z',
      updated_at: '2023-01-01T00:00:00Z'
    }
  ]

  const mockEvents: Event[] = [
    {
      id: 'event-1',
      description: 'Test event',
      actor: 'Actor 1',
      target: 'Target 1',
      timestamp: '2023-01-15T00:00:00Z',
      created_at: '2023-01-01T00:00:00Z',
      updated_at: '2023-01-01T00:00:00Z'
    }
  ]

  describe('processPressuresWithContext', () => {
    it('processes pressures with context correctly', () => {
      const result = processPressuresWithContext(mockPressures, mockArcs, mockEvents)
      
      expect(result).toHaveLength(3)
      expect(result[0]).toHaveProperty('affectedArcs')
      expect(result[0]).toHaveProperty('evidenceEvents')
      expect(result[0]).toHaveProperty('influenceStrength')
      expect(result[0]).toHaveProperty('isVisible')
      expect(result[0]).toHaveProperty('renderColor')
      expect(result[0]).toHaveProperty('renderOpacity')
    })

    it('takes the arcs from the period and the evidence from the ids', () => {
      const result = processPressuresWithContext(mockPressures, mockArcs, mockEvents)

      // The arc the pressure falls in: the period the backend inferred it
      // over overlaps the arc's.
      expect(result[0]?.affectedArcs.map(arc => arc.id)).toEqual(['arc-1'])

      // The evidence: the events the backend named, not every event that
      // happens to sit inside an arc.
      expect(result[0]?.evidenceEvents.map(event => event.id)).toEqual(['event-1'])
    })

    // The server's own answer: a kept pressure stays with the arcs it was kept for.
    it('takes the arcs the server names before those its period overlaps', () => {
      const other = { ...mockArcs[0]!, id: 'elsewhere', start_time: '1900-01-01T00:00:00Z', end_time: '1901-01-01T00:00:00Z' }
      const [named, none] = processPressuresWithContext(
        [{ ...mockPressures[0]!, affected_arc_ids: ['elsewhere'] }, { ...mockPressures[1]!, affected_arc_ids: [] }],
        [...mockArcs, other],
        mockEvents
      )
      expect(named?.affectedArcs.map(arc => arc.id)).toEqual(['elsewhere'])
      expect(none?.affectedArcs).toEqual([])
    })

    it('attaches a pressure beyond a Date\'s range to the arc it overlaps', () => {
      // The backend writes time_range with toISOString: an expanded year
      // here, which `new Date(text)` reads as NaN.
      const pressure: InferredPressure = {
        id: 'pressure-deep',
        description: 'Deep pressure',
        confidence_score: 0.8,
        pressure_type: 'economic',
        evidence: [],
        time_range: { start: '+300000-01-01T00:00:00.000Z', end: '+300000-06-01T00:00:00.000Z' }
      }
      const deepArc: Arc = { ...mockArcs[0]!, id: 'arc-deep', start_time: '+299990-01-01T00:00:00.000Z', end_time: '+300010-01-01T00:00:00.000Z' }
      const earlierArc: Arc = { ...mockArcs[0]!, id: 'arc-earlier', start_time: '+299000-01-01T00:00:00.000Z', end_time: '+299500-01-01T00:00:00.000Z' }

      const result = processPressuresWithContext([pressure], [deepArc, earlierArc], mockEvents)

      expect(result[0]?.affectedArcs.map(arc => arc.id)).toEqual(['arc-deep'])
    })

    it('gives a pressure no arcs and no evidence when the backend reported none', () => {
      const withoutStructure: InferredPressure[] = [
        {
          id: 'pressure-bare',
          description: 'No period, no evidence',
          confidence_score: 0.5,
          pressure_type: 'economic',
          evidence: []
        }
      ]

      const result = processPressuresWithContext(withoutStructure, mockArcs, mockEvents)

      expect(result[0]?.affectedArcs).toEqual([])
      expect(result[0]?.evidenceEvents).toEqual([])
    })

    it('filters out low confidence pressures', () => {
      const result = processPressuresWithContext(mockPressures, mockArcs, mockEvents)
      
      // Pressure with confidence 0.05 should not be visible
      const lowConfidencePressure = result.find(p => p.id === 'pressure-3')
      expect(lowConfidencePressure?.isVisible).toBe(false)
    })

    it('handles empty inputs', () => {
      const result = processPressuresWithContext([], [], [])
      expect(result).toHaveLength(0)
    })
  })

  describe('calculatePressureOpacity', () => {
    it('calculates opacity correctly for different confidence scores', () => {
      expect(calculatePressureOpacity(0)).toBe(0.2)
      expect(calculatePressureOpacity(1)).toBe(0.8)
      expect(calculatePressureOpacity(0.5)).toBe(0.5)
    })

    it('handles edge cases', () => {
      expect(calculatePressureOpacity(-0.1)).toBeLessThan(0.2)
      expect(calculatePressureOpacity(1.1)).toBeGreaterThan(0.8)
    })
  })

  describe('pressuresOnDrawnArcs', () => {
    const [top, mid, low] = ([['top', null], ['mid', 'top'], ['low', 'mid']] as const).map(([id, parent]) => ({ ...mockArcs[0]!, id, parent_arc_id: parent }))
    const on = (...arcs: Arc[]) => [{ ...processPressuresWithContext(mockPressures.slice(0, 1), mockArcs, [])[0]!, affectedArcs: arcs }]
    const idsOf = (list: PressureWithContext[]) => list[0]!.affectedArcs.map(arc => arc.id)

    it('leaves an arc that is drawn, and stands the nearest drawn one in for one that is not', () => {
      const all = [top!, mid!, low!]
      const given = on(low!)
      expect(pressuresOnDrawnArcs(given, all, new Map([['low', 2]]))).toBe(given)
      expect(idsOf(pressuresOnDrawnArcs(given, all, new Map([['top', 0], ['mid', 1]])))).toEqual(['mid'])
      expect(idsOf(pressuresOnDrawnArcs(on(top!, low!), all, new Map([['top', 0]])))).toEqual(['top'])
    })

    it('drops an arc with nothing drawn around it, and ends on a circle of parents', () => {
      const circle = [{ ...top!, parent_arc_id: 'mid' }, mid!]
      expect(idsOf(pressuresOnDrawnArcs(on(circle[0]!), circle, new Map([['other', 0]])))).toEqual([])
    })
  })

  describe('generatePressureIndicators', () => {
    const mockTimeScale = (date: Date) => date.getTime() / 1000000
    const mockYScale = (level: number) => level * 50
    const mockArcLevelMap = new Map([['arc-1', 0]])

    it('generates indicators for visible pressures', () => {
      const pressuresWithContext = processPressuresWithContext(mockPressures, mockArcs, mockEvents)
      const visiblePressures = pressuresWithContext.filter(p => p.isVisible)
      
      const result = generatePressureIndicators(
        visiblePressures,
        mockArcs,
        mockTimeScale,
        mockYScale,
        mockArcLevelMap
      )
      
      expect(result.length).toBeGreaterThan(0)
      result.forEach(indicator => {
        expect(indicator).toHaveProperty('id')
        expect(indicator).toHaveProperty('pressure')
        expect(indicator).toHaveProperty('arc')
        expect(indicator).toHaveProperty('x')
        expect(indicator).toHaveProperty('y')
        expect(indicator).toHaveProperty('width')
        expect(indicator).toHaveProperty('height')
        expect(indicator).toHaveProperty('color')
        expect(indicator).toHaveProperty('opacity')
      })
    })

    it('handles empty pressure list', () => {
      const result = generatePressureIndicators(
        [],
        mockArcs,
        mockTimeScale,
        mockYScale,
        mockArcLevelMap
      )
      
      expect(result).toHaveLength(0)
    })
  })

  describe('formatPressureTooltip', () => {
    it('formats tooltip data correctly', () => {
      const pressureWithContext: PressureWithContext = {
        ...mockPressures[0]!,
        affectedArcs: mockArcs,
        evidenceEvents: mockEvents,
        influenceStrength: 0.75,
        isVisible: true,
        isHighlighted: false,
        renderColor: '#10b981',
        renderOpacity: 0.6
      }

      const result = formatPressureTooltip(pressureWithContext, { x: 100, y: 200 })
      
      expect(result.pressure).toBe(pressureWithContext)
      expect(result.position).toEqual({ x: 100, y: 200 })
      expect(result.evidenceCount).toBe(1)
      expect(result.confidenceLevel).toBe('high')
      expect(result.formattedConfidence).toBe('80%')
    })
  })

  describe('getConfidenceLevel', () => {
    it('categorizes confidence levels correctly', () => {
      expect(getConfidenceLevel(0.1)).toBe('low')
      expect(getConfidenceLevel(0.5)).toBe('medium')
      expect(getConfidenceLevel(0.8)).toBe('high')
      expect(getConfidenceLevel(0.29)).toBe('low')
      expect(getConfidenceLevel(0.3)).toBe('medium')
      expect(getConfidenceLevel(0.69)).toBe('medium')
      expect(getConfidenceLevel(0.7)).toBe('high')
    })
  })

  describe('formatPressureType', () => {
    it('formats pressure types correctly', () => {
      expect(formatPressureType('economic')).toBe('Economic')
      expect(formatPressureType('social')).toBe('Social')
      expect(formatPressureType('environmental')).toBe('Environmental')
      expect(formatPressureType('political')).toBe('Political')
    })
  })

  describe('getPressureTypeIconPath', () => {
    it('returns the outline path for each known pressure type', () => {
      for (const type of ['economic', 'social', 'environmental', 'political'] as const) {
        expect(getPressureTypeIconPath(type)).toBe(PRESSURE_TYPE_ICON_PATHS[type])
        expect(getPressureTypeIconPath(type)).toMatch(/^M/)
      }
    })

    it('falls back to the unknown-type path, including for inherited keys', () => {
      expect(getPressureTypeIconPath('unknown')).toBe(UNKNOWN_PRESSURE_ICON_PATH)
      expect(getPressureTypeIconPath('toString')).toBe(UNKNOWN_PRESSURE_ICON_PATH)
    })

    it('never returns an emoji', () => {
      for (const type of ['economic', 'social', 'environmental', 'political', 'unknown']) {
        expect(getPressureTypeIconPath(type)).not.toMatch(/\p{Extended_Pictographic}/u)
      }
    })
  })

  describe('calculatePressurePositions', () => {
    it('adjusts positions to avoid overlaps', () => {
      const indicators: PressureIndicatorData[] = [
        {
          id: 'indicator-1',
          pressure: {} as PressureWithContext,
          arc: mockArcs[0]!,
          x: 100,
          y: 50,
          width: 50,
          height: 4,
          color: '#10b981',
          opacity: 0.6,
          strokeColor: 'none',
          strokeWidth: 0
        },
        {
          id: 'indicator-2',
          pressure: {} as PressureWithContext,
          arc: mockArcs[0]!,
          x: 120,
          y: 50,
          width: 50,
          height: 4,
          color: '#f59e0b',
          opacity: 0.4,
          strokeColor: 'none',
          strokeWidth: 0
        }
      ]

      const result = calculatePressurePositions(indicators)

      expect(result).toHaveLength(2)
      // Second indicator should be moved to avoid overlap
      expect(result[1]!.y).not.toBe(result[0]!.y)
    })
  })

  describe('filterPressuresByConfidence', () => {
    it('filters pressures by confidence threshold', () => {
      const pressuresWithContext = processPressuresWithContext(mockPressures, mockArcs, mockEvents)

      const filtered = filterPressuresByConfidence(pressuresWithContext, 0.5)

      expect(filtered.length).toBe(1) // Only the 0.8 confidence pressure should remain
      expect(filtered[0]!.confidence_score).toBe(0.8)
    })

    it('returns all pressures when threshold is 0', () => {
      const pressuresWithContext = processPressuresWithContext(mockPressures, mockArcs, mockEvents)
      
      const filtered = filterPressuresByConfidence(pressuresWithContext, 0)
      
      expect(filtered.length).toBe(pressuresWithContext.length)
    })
  })

  describe('groupPressuresByType', () => {
    it('groups pressures by type correctly', () => {
      const pressuresWithContext = processPressuresWithContext(mockPressures, mockArcs, mockEvents)
      
      const grouped = groupPressuresByType(pressuresWithContext)
      
      expect(grouped).toHaveProperty('economic')
      expect(grouped).toHaveProperty('social')
      expect(grouped).toHaveProperty('environmental')
      expect(grouped.economic).toHaveLength(1)
      expect(grouped.social).toHaveLength(1)
      expect(grouped.environmental).toHaveLength(1)
    })

    it('handles empty pressure list', () => {
      const grouped = groupPressuresByType([])
      expect(Object.keys(grouped)).toHaveLength(0)
    })
  })
})