import { READS, setBrowserKey } from '@/test/browserKey'
import { describe, it, expect, vi } from 'vitest'
import { fireEvent, screen, within } from '@testing-library/react'
import { axe } from 'vitest-axe'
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

  it('counts the links that lead beyond the neighbourhood drawn, and can draw them (#161)', () => {
    const onShowBeyond = vi.fn()
    const edge = event('edge', 'The edge of what is drawn')
    renderWithProviders(
      <CausalEventInspector
        event={edge}
        events={[edge]}
        relationships={[]}
        linksBeyond={2}
        onShowBeyond={onShowBeyond}
        onSelectEvent={vi.fn()}
        onEdit={vi.fn()}
        onEditLink={vi.fn()}
        onDeleteLink={vi.fn()}
      />
    )
    expect(screen.queryByText(/No recorded/)).toBeNull()
    expect(screen.getByText(/2 of its links go to events not/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Show them' }))
    expect(onShowBeyond).toHaveBeenCalledTimes(1)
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

describe('CausalEventInspector with a key that may only read (#178)', () => {
  it('holds back editing the event and its links', () => {
    setBrowserKey(READS)
    const onEdit = vi.fn()
    const onEditLink = vi.fn()
    const onDeleteLink = vi.fn()
    const a = event('a', 'Cause')
    const b = event('b', 'Effect')
    renderWithProviders(
      <CausalEventInspector event={a} events={[a, b]} relationships={[link('l', 'a', 'b')]} onSelectEvent={vi.fn()} onEdit={onEdit} onEditLink={onEditLink} onDeleteLink={onDeleteLink} />
    )
    const heldBack = screen.getAllByRole('button').filter((button) => button.getAttribute('aria-disabled') === 'true')
    expect(heldBack).toHaveLength(3)
    heldBack.forEach((button) => fireEvent.click(button))
    expect(onEdit).not.toHaveBeenCalled()
    expect(onEditLink).not.toHaveBeenCalled()
    expect(onDeleteLink).not.toHaveBeenCalled()
    setBrowserKey(null)
  })
})

describe('its markup (#183)', () => {
  it('has no term outside a valid list', async () => {
    const one = { ...event('one', 'The mill burns'), metadata: { confidence: 0.8 } }
    const { container } = renderWithProviders(<CausalEventInspector event={one} events={[one]} relationships={[]} onSelectEvent={vi.fn()} onEdit={vi.fn()} />)
    expect(screen.getByText('Confidence')).toBeInTheDocument()
    for (const term of container.querySelectorAll('dt')) expect(term.parentElement?.parentElement?.tagName).toBe('DL')
    expect(await axe(container)).toHaveNoViolations()
  })
})
