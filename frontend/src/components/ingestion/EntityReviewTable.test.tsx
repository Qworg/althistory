import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'vitest-axe'
import { EntityReviewTable } from './EntityReviewTable'
import type { EntityReviewTableProps } from './EntityReviewTable'
import { buildEventLookup, reviewRowId } from './reviewLabels'
import type { ExtractedEvent, ExtractedRelationship } from '@/types'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { VAEL, vael } from '@/test/fixtures/worldCalendars'

const source = { type: 'text', extractedAt: '2024-01-01T00:00:00Z' } as const

const events: ExtractedEvent[] = [
  {
    tempId: 'temp-1',
    description: 'Battle of Hastings',
    actor: 'Harold',
    target: 'William',
    timestamp: '1066-10-14',
    confidence: 0.9,
    source,
    selected: true,
    edited: false,
  },
  {
    tempId: 'temp-2',
    description: 'Norman conquest begins',
    actor: 'William',
    target: 'England',
    timestamp: '1066-12-25',
    confidence: 0.4,
    source,
    selected: true,
    edited: false,
  },
]

const relationships: ExtractedRelationship[] = [
  {
    tempId: 'rel-1',
    causeEventTempId: 'temp-1',
    effectEventTempId: 'temp-2',
    weight: 0.8,
    confidence: 0.75,
    reasoning: 'Victory opened the way',
    source,
    selected: true,
  },
  {
    tempId: 'rel-2',
    causeEventTempId: 'temp-2',
    effectEventTempId: 'temp-missing',
    weight: 0.3,
    confidence: 0.5,
    reasoning: 'Dangling reference',
    source,
    selected: true,
  },
]

function renderTable(props: Partial<EntityReviewTableProps> = {}) {
  const handlers = {
    onToggleSelection: vi.fn(),
    onEdit: vi.fn(),
    onSelectAll: vi.fn(),
    onDeselectAll: vi.fn(),
    onSelectByConfidence: vi.fn(),
  }
  const result = render(
    <EntityReviewTable entityType="event" entities={events} {...handlers} {...props} />
  )
  return { ...result, handlers }
}

describe('EntityReviewTable', () => {
  it('does not fade a row that is not ticked: it can still be read and edited (#170)', () => {
    renderTable({ entities: [{ ...events[0]!, selected: false }] })
    const row = screen.getAllByRole('row')[1]!
    expect(row.className).not.toMatch(/opacity/)
    expect(row).toHaveClass('bg-subtle')
  })

  it('gives its editable fields a 44px target on touch (#182)', () => {
    renderTable()
    expect(screen.getByLabelText('Date for event temp-1')).toHaveClass(
      'max-lg:min-h-11',
      '[@media(pointer:coarse)]:min-h-11'
    )
    expect(screen.getByLabelText('Actor for event temp-1')).toHaveClass(
      'max-lg:min-h-11',
      '[@media(pointer:coarse)]:min-h-11'
    )
    // The description is a textarea, already taller than 44px.
    expect(screen.getByLabelText('Description for event temp-1')).toHaveClass('min-h-[3.25rem]')
  })

  it('sorts dates in time order, BCE and five-digit years included (#100)', async () => {
    const at = (tempId: string, description: string, timestamp: string): ExtractedEvent => ({
      ...events[0]!,
      tempId,
      description,
      timestamp,
    })
    renderTable({
      entities: [
        at('a', 'Hastings', '1066-10-14T00:00:00.000Z'),
        at('b', 'Far future', '+012000-01-01T00:00:00.000Z'),
        at('c', 'Thermopylae', '-000479-08-01T00:00:00.000Z'),
        at('d', 'Waterloo', '1815-06-18T00:00:00.000Z'),
      ],
    })
    await userEvent.setup().click(screen.getByRole('button', { name: 'Date' }))
    const order = screen.getAllByRole('row').slice(1).map((row) => row.textContent ?? '')
    const index = (name: string) => order.findIndex((text) => text.includes(name))
    expect(index('Thermopylae')).toBeLessThan(index('Hastings'))
    expect(index('Hastings')).toBeLessThan(index('Waterloo'))
    expect(index('Waterloo')).toBeLessThan(index('Far future'))
  })

  it('sorts dates as the cells read them: prose goes last, not into place (review)', async () => {
    const at = (tempId: string, description: string, timestamp: string): ExtractedEvent => ({ ...events[0]!, tempId, description, timestamp })
    renderTable({
      entities: [at('a', 'Nineteen hundred', '1900-01-01'), at('b', 'Prose date', 'Feb 14 1870'), at('c', 'Eighteen hundred', '1800-01-01')],
    })
    await userEvent.setup().click(screen.getByRole('button', { name: 'Date' }))
    const order = screen.getAllByRole('row').slice(1).map((row) => row.textContent ?? '')
    const index = (name: string) => order.findIndex((text) => text.includes(name))
    expect(index('Eighteen hundred')).toBeLessThan(index('Nineteen hundred'))
    // The cell says "Not a date"; the sort agrees, and puts it last.
    expect(index('Nineteen hundred')).toBeLessThan(index('Prose date'))
  })

  it("sorts a world's dates, written in its own notation, in time order (review)", async () => {
    useWorldCalendarStore.getState().setCalendar(VAEL)
    try {
      const at = (tempId: string, description: string, timestamp: string): ExtractedEvent => ({ ...events[0]!, tempId, description, timestamp })
      renderTable({
        entities: [
          at('a', 'Later', 'Greywater 4, 312 AR'),
          at('b', 'Middle', vael(311, 1, 1).toISOString()),
          at('c', 'Earlier', 'Greywater 1, 310 AR'),
        ],
      })
      await userEvent.setup().click(screen.getByRole('button', { name: 'Date' }))
      const order = screen.getAllByRole('row').slice(1).map((row) => row.textContent ?? '')
      const index = (name: string) => order.findIndex((text) => text.includes(name))
      expect(index('Earlier')).toBeLessThan(index('Middle'))
      expect(index('Middle')).toBeLessThan(index('Later'))
    } finally {
      useWorldCalendarStore.getState().setCalendar(null)
    }
  })

  it('names relationship cause and effect events instead of bare tempIds', () => {
    renderTable({
      entityType: 'relationship',
      entities: relationships,
      eventLookup: buildEventLookup(events),
    })

    const row = document.getElementById(reviewRowId('relationship', 'rel-1'))!
    expect(within(row).getByText('Battle of Hastings (Harold → William)')).toBeInTheDocument()
    expect(within(row).getByText('Norman conquest begins (William → England)')).toBeInTheDocument()
    // The full text is available on hover; the extraction's tempId means
    // nothing to a reviewer and is not shown.
    expect(within(row).getByTitle('Battle of Hastings (Harold → William)')).toBeInTheDocument()
    expect(within(row).queryByText('temp-1')).not.toBeInTheDocument()
  })

  it('says an event is missing, keeping its tempId only in the title', () => {
    renderTable({
      entityType: 'relationship',
      entities: relationships,
      eventLookup: { 'temp-2': events[1]! },
    })

    const row = document.getElementById(reviewRowId('relationship', 'rel-2'))!
    const missing = within(row).getByText('An event not in this extraction')
    expect(missing).toHaveAttribute('title', 'temp-missing')
    expect(within(row).queryByText('temp-missing')).not.toBeInTheDocument()
  })

  it('renders a relationship row error in its first cell and marks the row invalid', () => {
    renderTable({
      entityType: 'relationship',
      entities: relationships,
      eventLookup: buildEventLookup(events),
      issues: [
        {
          entityTempId: 'rel-2',
          entityType: 'relationship',
          severity: 'error',
          message: 'Effect event not found',
        },
      ],
    })

    const row = document.getElementById(reviewRowId('relationship', 'rel-2'))!
    expect(row).toHaveAttribute('data-invalid', 'true')
    const message = within(row).getByText('Effect event not found')
    const list = message.closest('ul')!
    expect(list.id).toBeTruthy()
    expect(within(row).getByLabelText('Select link rel-2')).toHaveAttribute(
      'aria-describedby',
      list.id
    )
    // The valid row is untouched.
    expect(document.getElementById(reviewRowId('relationship', 'rel-1'))).not.toHaveAttribute(
      'data-invalid'
    )
  })

  it('does not show an issue from another entity type that shares a tempId', () => {
    renderTable({
      issues: [
        { entityTempId: 'temp-1', entityType: 'arc', severity: 'error', message: 'Arc problem' },
      ],
    })

    expect(screen.queryByText('Arc problem')).not.toBeInTheDocument()
  })

  it('associates event row errors with the row inputs', () => {
    renderTable({
      issues: [
        { entityTempId: 'temp-2', entityType: 'event', severity: 'error', message: 'Bad timestamp' },
      ],
    })

    const input = screen.getByLabelText('Date for event temp-2')
    expect(input).toHaveAttribute('aria-invalid', 'true')
    const describedBy = (input.getAttribute('aria-describedby') ?? '').split(' ')
    expect(describedBy.map((id) => document.getElementById(id)?.textContent).join(' ')).toContain('Bad timestamp')
  })

  it('shows a compact editable date with the date in words, never a clipped ISO string', async () => {
    const user = userEvent.setup()
    const iso = [
      { ...events[0]!, timestamp: '1870-02-14T00:00:00.000Z' },
      { ...events[1]!, timestamp: '1870-02-14T09:30:00.000Z' },
    ]
    const { handlers } = renderTable({ entities: iso })

    const date = screen.getByLabelText('Date for event temp-1')
    expect(date).toHaveValue('1870-02-14')
    const reading = document.getElementById((date.getAttribute('aria-describedby') ?? '').split(' ')[0]!)
    expect(reading).toHaveTextContent('Feb 14, 1870')
    expect(screen.getByLabelText('Date for event temp-2')).toHaveValue('1870-02-14T09:30Z')
    expect(screen.getByText('Feb 14, 1870, 09:30 UTC')).toBeInTheDocument()

    // Typing is kept as typed, and an unreadable value is flagged in words.
    await user.clear(date)
    await user.type(date, '1870-13')
    expect(date).toHaveValue('1870-13')
    expect(date).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('Not a date: use YYYY-MM-DD')).toBeInTheDocument()
    expect(handlers.onEdit).toHaveBeenLastCalledWith('temp-1', { timestamp: '1870-13' })
  })

  it('edits descriptions in a wrapping box and keeps confidence in view', () => {
    renderTable()

    expect(screen.getByLabelText('Description for event temp-1').tagName).toBe('TEXTAREA')
    const table = screen.getByRole('table')
    expect(table).toHaveClass('table-fixed', 'w-full')
    expect(within(table).getByRole('button', { name: 'Confidence' })).toBeInTheDocument()
    // Source is no longer a column of its own; it sits under the confidence.
    expect(within(table).queryByRole('button', { name: 'Source' })).not.toBeInTheDocument()
    expect(within(table).getAllByText('Text').length).toBe(2)
  })

  it('selects rows at or above a confidence threshold', async () => {
    const user = userEvent.setup()
    const { handlers } = renderTable()

    const threshold = screen.getByLabelText(/Select rows with confidence/)
    expect(threshold).toHaveValue(0.7)

    // At 0.7 only the 0.9 event matches.
    // ` ?`: jsdom drops the space before the visually hidden words; browsers keep it.
    await user.click(screen.getByRole('button', { name: /^Select 1 ?events with confidence/ }))
    expect(handlers.onSelectByConfidence).toHaveBeenCalledWith(0.7)

    await user.clear(threshold)
    await user.type(threshold, '0.3')
    await user.click(screen.getByRole('button', { name: /^Select 2 ?events with confidence/ }))
    expect(handlers.onSelectByConfidence).toHaveBeenLastCalledWith(0.3)
  })

  it('disables the threshold action for an out-of-range value', async () => {
    const user = userEvent.setup()
    const { handlers } = renderTable()

    const threshold = screen.getByLabelText(/Select rows with confidence/)
    await user.clear(threshold)
    await user.type(threshold, '2')

    const apply = screen.getByRole('button', { name: /events with confidence/ })
    expect(apply).toBeDisabled()
    expect(threshold).toHaveAttribute('aria-invalid', 'true')
    await user.click(apply)
    expect(handlers.onSelectByConfidence).not.toHaveBeenCalled()
  })

  it('omits the threshold control when no handler is given', () => {
    renderTable({ onSelectByConfidence: undefined })
    expect(screen.queryByLabelText(/Select rows with confidence/)).not.toBeInTheDocument()
  })

  it('has no axe violations with relationships and issues', async () => {
    const { container } = renderTable({
      entityType: 'relationship',
      entities: relationships,
      eventLookup: buildEventLookup(events),
      issues: [
        {
          entityTempId: 'rel-2',
          entityType: 'relationship',
          severity: 'error',
          message: 'Effect event not found',
        },
      ],
    })
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('EntityReviewTable against the target graph', () => {
  const graphEvents = [
    {
      id: 'g1',
      description: 'Battle of Hastings',
      actor: 'King Harold',
      target: 'William of Normandy',
      timestamp: '1066-10-14T00:00:00Z',
      created_at: '2024-01-01T00:00:00Z',
      updated_at: '2024-01-01T00:00:00Z',
    },
  ]
  const graphContext = { names: ['King Harold', 'William of Normandy', 'England'], events: graphEvents }

  it('offers the graph’s spelling of a name, and adopts it in one click', async () => {
    const onEdit = vi.fn()
    renderTable({ graphContext, onEdit })
    const row = document.getElementById(reviewRowId('event', 'temp-1'))!
    await userEvent.click(within(row).getByRole('button', { name: /King Harold/ }))
    expect(onEdit).toHaveBeenCalledWith('temp-1', { actor: 'King Harold' })
    // A name the graph already uses is confirmed, not questioned
    const second = document.getElementById(reviewRowId('event', 'temp-2'))!
    expect(within(second).getByText('Already in the graph')).toBeInTheDocument()
  })

  it('flags an event the graph probably already holds', () => {
    renderTable({ graphContext })
    const row = document.getElementById(reviewRowId('event', 'temp-1'))!
    expect(within(row).getByTestId('possible-duplicate')).toHaveTextContent(/Battle of Hastings/)
    const other = document.getElementById(reviewRowId('event', 'temp-2'))!
    expect(within(other).queryByTestId('possible-duplicate')).not.toBeInTheDocument()
  })
})

