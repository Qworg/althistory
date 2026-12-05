import { describe, it, expect, afterEach } from 'vitest'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '../../test/utils'
import { ActorStats, ActorStatsData } from './ActorStats'
import { instantOfAxisTime, axisTimeOfIso } from '@althistory/calendar'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { VAEL, vael } from '@/test/fixtures/worldCalendars'

const mockStatsWithTimeSpan: ActorStatsData = {
  eventCount: 10,
  timeSpan: {
    start: new Date('2024-01-01T00:00:00Z'),
    end: new Date('2024-01-31T23:59:59Z')
  },
  relationshipMetrics: {
    asActor: 6,
    asTarget: 4,
    uniqueTargets: 3,
    uniqueActors: 2
  }
}

const mockStatsWithoutTimeSpan: ActorStatsData = {
  eventCount: 0,
  timeSpan: null,
  relationshipMetrics: {
    asActor: 0,
    asTarget: 0,
    uniqueTargets: 0,
    uniqueActors: 0
  }
}

const mockStatsLongTimeSpan: ActorStatsData = {
  eventCount: 50,
  timeSpan: {
    start: new Date('2020-01-01T00:00:00Z'),
    end: new Date('2024-01-01T00:00:00Z')
  },
  relationshipMetrics: {
    asActor: 30,
    asTarget: 20,
    uniqueTargets: 10,
    uniqueActors: 8
  }
}

const mockStatsSameDay: ActorStatsData = {
  eventCount: 5,
  timeSpan: {
    start: new Date('2024-01-01T10:00:00Z'),
    end: new Date('2024-01-01T18:00:00Z')
  },
  relationshipMetrics: {
    asActor: 3,
    asTarget: 2,
    uniqueTargets: 2,
    uniqueActors: 1
  }
}

describe('ActorStats', () => {
  describe('Basic Rendering', () => {
    it('renders actor name and basic statistics', () => {
      renderWithProviders(<ActorStats actor="Alice" stats={mockStatsWithTimeSpan} />)
      
      expect(screen.getByText('Statistics for Alice')).toBeInTheDocument()
      expect(screen.getByText('10')).toBeInTheDocument() // Total events
      expect(screen.getByText('Total Events')).toBeInTheDocument()
    })

    it('applies custom className', () => {
      renderWithProviders(<ActorStats actor="Alice" stats={mockStatsWithTimeSpan} className="custom-class" />)

      const container = screen.getByText('Statistics for Alice').closest('section')
      expect(container).toHaveClass('custom-class')
    })

    it('is a section under an h3, with h4 subsections, so the view heading order is not skipped', () => {
      renderWithProviders(<ActorStats actor="Alice" stats={mockStatsWithTimeSpan} />)

      const heading = screen.getByRole('heading', { name: 'Statistics for Alice' })
      expect(heading.tagName).toBe('H3')
      expect(screen.getByRole('region', { name: 'Statistics for Alice' })).toContainElement(heading)
      const subheadings = screen.getAllByRole('heading', { level: 4 }).map((h) => h.textContent)
      expect(subheadings).toEqual(['As actor', 'As target', 'Activity distribution'])
    })

    it('is one flat surface: no tiles, panels or icon chips', () => {
      const { container } = renderWithProviders(<ActorStats actor="Alice" stats={mockStatsWithTimeSpan} />)

      const section = container.querySelector('section')!
      expect(section.className).not.toMatch(/bg-(subtle|card)/)
      expect(section.querySelector('[class*="bg-card"], [class*="-100"]')).toBeNull()
      expect(section.querySelectorAll('svg')).toHaveLength(0)
      // Figures in ink, not in decorative blue and green.
      expect(section.querySelector('[class*="text-blue"], [class*="text-green"], [class*="text-purple"], [class*="text-orange"]')).toBeNull()
    })
  })

  describe('Event Count Display', () => {
    it('displays correct total event count', () => {
      renderWithProviders(<ActorStats actor="Alice" stats={mockStatsWithTimeSpan} />)
      
      expect(screen.getByText('10')).toBeInTheDocument()
      expect(screen.getByText('Total Events')).toBeInTheDocument()
    })

    it('displays zero events correctly', () => {
      renderWithProviders(<ActorStats actor="Alice" stats={mockStatsWithoutTimeSpan} />)

      // '0' appears multiple times (total events, actor/target roles, activity rate)
      // Just check that Total Events section exists with its content
      const totalEventsSection = screen.getByText('Total Events').closest('[data-stat]')
      expect(totalEventsSection).toHaveTextContent('0')
    })
  })

  describe('Time Span Display', () => {
    it('displays formatted duration for month-long span', () => {
      renderWithProviders(<ActorStats actor="Alice" stats={mockStatsWithTimeSpan} />)

      // Jan 1 to the end of Jan 31 is a second short of a calendar month: 30 whole days
      const timeSpanSection = screen.getByText('Time Span').closest('[data-stat]')
      expect(timeSpanSection).toHaveTextContent('30 days')
      // Date formatting may vary by timezone, just check it contains the dates
      expect(timeSpanSection).toHaveTextContent(/Jan \d+, 2024/)
    })

    it('displays formatted duration for year-long span', () => {
      renderWithProviders(<ActorStats actor="Alice" stats={mockStatsLongTimeSpan} />)
      
      expect(screen.getByText('4 years')).toBeInTheDocument()
      expect(screen.getByText('Time Span')).toBeInTheDocument()
      // Over a multi-year span the rate is per year, with no per-day figure beside it
      expect(screen.getByText('Activity').closest('[data-stat]')).toHaveTextContent('13 events per year')
      expect(screen.queryByText(/per day/i)).not.toBeInTheDocument()
    })

    it('counts years by the calendar, not as 365 days, and groups large figures (#106)', () => {
      const deep = (iso: string) => instantOfAxisTime(axisTimeOfIso(iso)!)!
      renderWithProviders(
        <ActorStats
          actor="Rome"
          stats={{
            eventCount: 1234,
            timeSpan: { start: deep('-400000-01-01T00:00:00.000Z'), end: deep('+400000-06-01T00:00:00.000Z') },
            relationshipMetrics: { asActor: 1000, asTarget: 234, uniqueTargets: 7, uniqueActors: 7 },
          }}
        />
      )

      // As 365-day years this read "800531y 11m".
      expect(screen.getByText('Time Span').closest('[data-stat]')).toHaveTextContent('800,000y 5m')
      expect(screen.getByText('Total Events').closest('[data-stat]')).toHaveTextContent('1,234')
      expect(screen.getByText('Actor / Target').closest('[data-stat]')).toHaveTextContent('1,000 / 234')
    })

    describe('in a world calendar', () => {
      afterEach(() => useWorldCalendarStore.getState().setCalendar(null))
      const twenty = (start: Date, end: Date): ActorStatsData => ({
        eventCount: 20,
        timeSpan: { start, end },
        relationshipMetrics: { asActor: 20, asTarget: 0, uniqueTargets: 1, uniqueActors: 0 },
      })

      it('counts the rate per year in the world’s own years, as the span beside it does', () => {
        useWorldCalendarStore.getState().setCalendar(VAEL)
        renderWithProviders(<ActorStats actor="Vael" stats={twenty(vael(1, 0, 1), vael(11, 0, 1))} />)
        expect(screen.getByText('Time Span').closest('[data-stat]')).toHaveTextContent('10 years')
        // In 365.25-day Earth years of 24 hours this was "1.6 events per year".
        expect(screen.getByText('Activity').closest('[data-stat]')).toHaveTextContent('2.0 events per year')
      })

      it('counts the rate per day in the world’s own 30-hour days', () => {
        useWorldCalendarStore.getState().setCalendar(VAEL)
        renderWithProviders(<ActorStats actor="Vael" stats={twenty(vael(1, 0, 1), vael(1, 0, 11))} />)
        expect(screen.getByText('Time Span').closest('[data-stat]')).toHaveTextContent('10 days')
        expect(screen.getByText('Activity').closest('[data-stat]')).toHaveTextContent('2.0 events per day')
      })
    })

    it('displays "Same day" for same-day events', () => {
      renderWithProviders(<ActorStats actor="Alice" stats={mockStatsSameDay} />)

      const timeSpanSection = screen.getByText('Time Span').closest('[data-stat]')
      expect(timeSpanSection).toHaveTextContent('Same day')
      expect(timeSpanSection).toHaveTextContent('Jan 1, 2024')
    })

    it('displays N/A when no time span', () => {
      renderWithProviders(<ActorStats actor="Alice" stats={mockStatsWithoutTimeSpan} />)
      
      expect(screen.getByText('N/A')).toBeInTheDocument()
      expect(screen.getByText('Time Span')).toBeInTheDocument()
    })
  })

  describe('Activity Rate Calculation', () => {
    it('calculates activity rate correctly for normal span', () => {
      renderWithProviders(<ActorStats actor="Alice" stats={mockStatsWithTimeSpan} />)

      // 10 events over 30 days = 0.33 a day, read as 2.3 a week
      const activitySection = screen.getByText('Activity').closest('[data-stat]')
      expect(activitySection).toHaveTextContent('2.3 events per week')
    })

    it('displays high activity rate with one decimal', () => {
      const highActivityStats: ActorStatsData = {
        eventCount: 100,
        timeSpan: {
          start: new Date('2024-01-01T00:00:00Z'),
          end: new Date('2024-01-31T23:59:59Z')
        },
        relationshipMetrics: {
          asActor: 60,
          asTarget: 40,
          uniqueTargets: 20,
          uniqueActors: 15
        }
      }

      renderWithProviders(<ActorStats actor="Alice" stats={highActivityStats} />)

      // 100 events over ~30 days = ~3.3 events/day (1 decimal for rates >= 1)
      const activitySection = screen.getByText('Activity').closest('[data-stat]')
      expect(activitySection).toHaveTextContent('3.3 events per day')
    })

    it('displays zero activity rate when no events', () => {
      renderWithProviders(<ActorStats actor="Alice" stats={mockStatsWithoutTimeSpan} />)

      // No events, no rate -- not "0 Events/Day"
      const activitySection = screen.getByText('Activity').closest('[data-stat]')
      expect(activitySection).toHaveTextContent('No events')
    })
  })

  describe('Role Distribution', () => {
    it('displays actor/target split correctly', () => {
      renderWithProviders(<ActorStats actor="Alice" stats={mockStatsWithTimeSpan} />)

      // Numbers appear in multiple places, check the role distribution section
      const roleSection = screen.getByText('Actor / Target').closest('[data-stat]')
      expect(roleSection).toHaveTextContent('6 / 4')
    })

    it('displays zero values correctly', () => {
      renderWithProviders(<ActorStats actor="Alice" stats={mockStatsWithoutTimeSpan} />)
      
      const actorTargetSection = screen.getByText('Actor / Target').closest('[data-stat]')
      expect(actorTargetSection).toHaveTextContent('0 / 0')
    })
  })

  describe('Relationship Details', () => {
    it('displays "As actor" section correctly', () => {
      renderWithProviders(<ActorStats actor="Alice" stats={mockStatsWithTimeSpan} />)
      
      expect(screen.getByText('As actor')).toBeInTheDocument()
      
      // Check events count
      const asActorSection = screen.getByText('As actor').closest('[data-role]')
      expect(asActorSection).toHaveTextContent('Events6')
      expect(asActorSection).toHaveTextContent('Unique targets3')
      expect(asActorSection).toHaveTextContent('Average per target2.0')
    })

    it('displays "As target" section correctly', () => {
      renderWithProviders(<ActorStats actor="Alice" stats={mockStatsWithTimeSpan} />)
      
      expect(screen.getByText('As target')).toBeInTheDocument()
      
      // Check events count
      const asTargetSection = screen.getByText('As target').closest('[data-role]')
      expect(asTargetSection).toHaveTextContent('Events4')
      expect(asTargetSection).toHaveTextContent('Unique actors2')
      expect(asTargetSection).toHaveTextContent('Average per actor2.0')
    })

    it('averages the partners over the events loaded, when only some are (#106), and says so', () => {
      renderWithProviders(
        <ActorStats
          actor="Alice"
          stats={{
            ...mockStatsWithTimeSpan,
            relationshipMetrics: { asActor: 600, asTarget: 400, uniqueTargets: 3, uniqueActors: 2 },
            loaded: { events: 10, asActor: 6, asTarget: 4 },
            note: 'Counted in the 10 events loaded.',
          }}
        />
      )
      const asActorSection = screen.getByText('As actor').closest('[data-role]')
      expect(asActorSection).toHaveTextContent('Events600')
      expect(asActorSection).toHaveTextContent('Average per target2.0')
      const asTargetSection = screen.getByText('As target').closest('[data-role]')
      expect(asTargetSection).toHaveTextContent('Average per actor2.0')
      expect(screen.getByTestId('actor-stats-note')).toHaveTextContent('Counted in the 10 events loaded.')
    })

    it('handles division by zero in averages', () => {
      renderWithProviders(<ActorStats actor="Alice" stats={mockStatsWithoutTimeSpan} />)
      
      const asActorSection = screen.getByText('As actor').closest('[data-role]')
      expect(asActorSection).toHaveTextContent('Average per target0')

      const asTargetSection = screen.getByText('As target').closest('[data-role]')
      expect(asTargetSection).toHaveTextContent('Average per actor0')
    })
  })

  describe('Activity Distribution Bar', () => {
    it('displays activity distribution when both roles have events', () => {
      renderWithProviders(<ActorStats actor="Alice" stats={mockStatsWithTimeSpan} />)
      
      expect(screen.getByText('Activity distribution')).toBeInTheDocument()
      // Ten events: counts, not percentages.
      expect(screen.getByText('Actor (6 of 10)')).toBeInTheDocument()
      expect(screen.getByText('Target (4 of 10)')).toBeInTheDocument()
    })

    it('does not display activity distribution when only actor role has events', () => {
      const onlyActorStats: ActorStatsData = {
        eventCount: 5,
        timeSpan: {
          start: new Date('2024-01-01T00:00:00Z'),
          end: new Date('2024-01-05T23:59:59Z')
        },
        relationshipMetrics: {
          asActor: 5,
          asTarget: 0,
          uniqueTargets: 3,
          uniqueActors: 0
        }
      }
      
      renderWithProviders(<ActorStats actor="Alice" stats={onlyActorStats} />)
      
      expect(screen.queryByText('Activity distribution')).not.toBeInTheDocument()
    })

    it('does not display activity distribution when only target role has events', () => {
      const onlyTargetStats: ActorStatsData = {
        eventCount: 3,
        timeSpan: {
          start: new Date('2024-01-01T00:00:00Z'),
          end: new Date('2024-01-03T23:59:59Z')
        },
        relationshipMetrics: {
          asActor: 0,
          asTarget: 3,
          uniqueTargets: 0,
          uniqueActors: 2
        }
      }
      
      renderWithProviders(<ActorStats actor="Alice" stats={onlyTargetStats} />)
      
      expect(screen.queryByText('Activity distribution')).not.toBeInTheDocument()
    })

    it('calculates percentages correctly', () => {
      const unevenStats: ActorStatsData = {
        eventCount: 7,
        timeSpan: {
          start: new Date('2024-01-01T00:00:00Z'),
          end: new Date('2024-01-07T23:59:59Z')
        },
        relationshipMetrics: {
          asActor: 5,
          asTarget: 2,
          uniqueTargets: 3,
          uniqueActors: 1
        }
      }
      
      renderWithProviders(<ActorStats actor="Alice" stats={unevenStats} />)
      
      // Seven events: counts, not a percentage to a tenth of a point.
      expect(screen.getByText('Actor (5 of 7)')).toBeInTheDocument()
      expect(screen.getByText('Target (2 of 7)')).toBeInTheDocument()
    })
  })

  describe('Visual Elements', () => {
    it('displays colored indicators in activity distribution', () => {
      renderWithProviders(<ActorStats actor="Alice" stats={mockStatsWithTimeSpan} />)

      // The role colours are the actor timeline's: they carry meaning here.
      const distributionSection = screen.getByText('Activity distribution').closest('[data-stat]')
      
      // Check for colored elements (divs with background colors)
      const coloredElements = distributionSection?.querySelectorAll('[class*="bg-role-actor"], [class*="bg-role-target"]')
      expect(coloredElements?.length).toBeGreaterThan(0)
    })
  })

  describe('Edge Cases', () => {
    it('handles very small activity rates', () => {
      const lowActivityStats: ActorStatsData = {
        eventCount: 1,
        timeSpan: {
          start: new Date('2024-01-01T00:00:00Z'),
          end: new Date('2024-12-31T23:59:59Z')
        },
        relationshipMetrics: {
          asActor: 1,
          asTarget: 0,
          uniqueTargets: 1,
          uniqueActors: 0
        }
      }
      
      renderWithProviders(<ActorStats actor="Alice" stats={lowActivityStats} />)
      
      // A sparse actor reads per month, not "0.003 Events/Day"
      const activitySection = screen.getByText('Activity').closest('[data-stat]')
      expect(activitySection).toHaveTextContent('0.08 events per month')
      expect(screen.queryByText(/Events\/Day/)).not.toBeInTheDocument()
    })

    it('handles large numbers correctly', () => {
      const largeStats: ActorStatsData = {
        eventCount: 9999,
        timeSpan: {
          start: new Date('2020-01-01T00:00:00Z'),
          end: new Date('2024-01-01T00:00:00Z')
        },
        relationshipMetrics: {
          asActor: 5000,
          asTarget: 4999,
          uniqueTargets: 500,
          uniqueActors: 300
        }
      }

      renderWithProviders(<ActorStats actor="Alice" stats={largeStats} />)

      // Numbers appear in multiple places (role distribution and detail sections)
      // Check Total Events section
      const totalEventsSection = screen.getByText('Total Events').closest('[data-stat]')
      expect(totalEventsSection).toHaveTextContent('9,999')

      // Check role distribution section
      const roleSection = screen.getByText('Actor / Target').closest('[data-stat]')
      expect(roleSection).toHaveTextContent('5,000 / 4,999')
    })
  })
})