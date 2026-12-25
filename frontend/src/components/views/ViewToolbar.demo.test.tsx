import { describe, expect, it, vi } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { NOT_IN_DEMO } from '@/demo/flag'
import { useGlobalStore } from '@/stores/globalStore'
import { renderWithProviders } from '../../test/utils'
import { ViewToolbar } from './ViewToolbar'

vi.mock('@/demo/flag', async (original) => ({ ...(await original<object>()), DEMO_MODE: true }))

describe('ViewToolbar in the demo', () => {
  it.each(['Simulate forward…', 'Generate…', 'Check this history…'])('holds back %s, which needs a server, and says so', (name) => {
    renderWithProviders(<ViewToolbar viewMode="timeline" />)
    fireEvent.click(screen.getByRole('button', { name: 'Graph' }))
    const item = screen.getByRole('menuitem', { name })
    expect(item).toHaveAttribute('aria-disabled', 'true')
    expect(item).toHaveAttribute('title', NOT_IN_DEMO.reason)
    fireEvent.click(item)
    expect(useGlobalStore.getState().errors.map((notice) => notice.message)).toContain(NOT_IN_DEMO.reason)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})
