import { describe, it, expect, vi } from 'vitest'
import { screen, within } from '@testing-library/react'
import { renderWithProviders } from '@/test/utils'
import type { CausalRelationship, Event } from '@/types'
import { CausalEventInspector } from './CausalEventInspector'

const event = (id: string, description: string): Event => ({
  id,
  description,
  actor: 'Zanzibar',
  target: 'Carthage',
  timestamp: '1843-11-20T00:00:00.000Z',
  created_at: '',
  updated_at: '',
})
const link = (id: string, cause: string, effect: string): CausalRelationship => ({
  id,
  cause_event_id: cause,
  effect_event_id: effect,
  weight: 0.7,
  confidence: 0.8,
  evidence: '',
  relationship_type: 'direct',
  created_at: '',
  updated_at: '',
})

describe('CausalEventInspector', () => {
  it('counts a link to an event not shown among the causes, and does not say there are none (#106)', () => {
    // Under a filter the needle is drawn alone: its cause and one effect are hidden, one effect is shown.
    const needle = event('needle', 'The needle event Quokkafest')
    const shownEffect = event('after', 'The festival ends')
    renderWithProviders(
      <CausalEventInspector
        event={needle}
        events={[needle, shownEffect]}
        relationships={[link('in', 'hidden-cause', 'needle'), link('out', 'needle', 'hidden-effect'), link('shown', 'needle', 'after')]}
        onSelectEvent={vi.fn()}
        onEdit={vi.fn()}
        onEditLink={vi.fn()}
        onDeleteLink={vi.fn()}
      />
    )

    const causes = screen.getByRole('heading', { name: /^Causes/ })
    expect(causes).toHaveTextContent('Causes1')
    expect(screen.queryByText('No recorded causes.')).toBeNull()
    expect(screen.getByText('1 cause is an event not shown.')).toBeInTheDocument()

    const effects = screen.getByRole('heading', { name: /^Effects/ })
    expect(effects).toHaveTextContent('Effects2')
    expect(within(screen.getByRole('list', { name: 'Effects' })).getByText('The festival ends')).toBeInTheDocument()
    expect(screen.getByText('1 effect is an event not shown.')).toBeInTheDocument()

    // The links list names the hidden ends as it did.
    expect(screen.getByRole('button', { name: 'Edit the link from “an event not shown”' })).toBeInTheDocument()
  })

  it('says there are none when the event has no links at all', () => {
    const lone = event('lone', 'A lone event')
    renderWithProviders(
      <CausalEventInspector event={lone} events={[lone]} relationships={[]} onSelectEvent={vi.fn()} onEdit={vi.fn()} />
    )
    expect(screen.getByText('No recorded causes.')).toBeInTheDocument()
    expect(screen.getByText('No recorded effects.')).toBeInTheDocument()
    expect(screen.queryByText(/not shown/)).toBeNull()
  })
})
