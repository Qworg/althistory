/** A load error says whether the server answered (#161, #180). */
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ViewLoadError } from './ViewLoadState'

const failed = (status: number, message: string) => Object.assign(new Error(message), { status })

describe('ViewLoadError', () => {
  it.each([
    [failed(429, 'Too many requests'), /refusing requests for now, because too many were sent/, /didn’t answer/],
    [failed(500, 'The disk is full'), /answered with an error\..*The disk is full/, /didn’t answer/],
    [failed(0, 'Network error'), /didn’t answer/, /answered with an error/],
  ])('%s', (error, said, notSaid) => {
    render(<ViewLoadError what="this graph’s events" error={error} onRetry={vi.fn()} />)
    expect(screen.getByRole('alert')).toHaveTextContent(said)
    expect(screen.getByRole('alert')).not.toHaveTextContent(notSaid)
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })
})
