import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { Event } from '@/types'
import { GeneratedMarker } from './GeneratedMarker'

const event = (metadata: Record<string, unknown>) =>
  ({ id: 'e', description: 'd', actor: 'a', target: 't', timestamp: '1900-01-01T00:00:00Z', metadata }) as unknown as Event

describe('GeneratedMarker (#163)', () => {
  it.each([
    [{ generationSource: 'template' }, /Template placeholder, not history/],
    [{ simulated: true, generationSource: 'template' }, /Simulated \(template text/],
    [{ generationSource: 'model' }, /Written by an LLM/],
    [{ extractionMethod: 'rules', extractionSource: 'text' }, /by text rules/],
  ])('marks %o', (metadata, text) => {
    render(<GeneratedMarker event={event(metadata)} />)
    expect(screen.getByText(text)).toBeInTheDocument()
  })

  it('says nothing of an event a person wrote', () => {
    const { container } = render(<GeneratedMarker event={event({})} />)
    expect(container).toBeEmptyDOMElement()
  })
})
