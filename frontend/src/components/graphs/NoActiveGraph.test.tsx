import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderWithProviders } from '@/test/utils'
import { answerGraphReads, testGraph } from '@/test/apiStubs'
import { apiClient } from '@/services/api'
import { NoActiveGraph } from './NoActiveGraph'

describe('the view when no graph is open', () => {
  beforeEach(() => {
    answerGraphReads({ active: null, graphs: [testGraph({ id: 'g1', name: 'The Engine Age' })] })
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('lists the graphs there are', async () => {
    renderWithProviders(<NoActiveGraph />)
    expect(await screen.findByText('The Engine Age')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('says when the list could not be read, and reads it again', async () => {
    const damaged = Object.assign(new Error('The graph index cannot be read'), { status: 500 })
    vi.mocked(apiClient.graphs.getAll).mockRejectedValueOnce(damaged)
    renderWithProviders(<NoActiveGraph />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load your graphs. The graph index cannot be read')
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('The Engine Age')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
