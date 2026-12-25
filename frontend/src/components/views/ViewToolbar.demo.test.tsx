import { describe, expect, it, vi } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '../../test/utils'
import { ViewToolbar } from './ViewToolbar'

vi.mock('@/demo/flag', async (original) => ({ ...(await original<object>()), DEMO_MODE: true }))

describe('ViewToolbar in the demo', () => {
  it('offers nothing that needs a server to generate or to check', () => {
    renderWithProviders(<ViewToolbar viewMode="timeline" />)
    fireEvent.click(screen.getByRole('button', { name: 'Graph' }))
    expect(screen.getByRole('menuitem', { name: 'Simulate forward…' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Generate…' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Check this history…' })).not.toBeInTheDocument()
  })
})
