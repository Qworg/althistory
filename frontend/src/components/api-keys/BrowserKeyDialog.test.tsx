import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderWithProviders } from '@/test/utils'
import { answerGraphReads, testGraph } from '@/test/apiStubs'
import { keyInfo, READS, setBrowserKey } from '@/test/browserKey'
import { APIError, apiClient } from '@/services/api'
import { ApiKeyRequired } from '@/components/graphs/ApiKeyRequired'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import { BrowserKeyDialog } from './BrowserKeyDialog'
import { KeyStatusBadge } from './KeyStatusBadge'

const SECRET = 'ak_reading0_never_to_be_shown'

describe('This browser’s key', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_API_KEY', 'ak_builtin0_never_to_be_shown')
    answerGraphReads({ graphs: [testGraph({ id: 'g1', name: 'The Engine Age' }), testGraph({ id: 'g2', name: 'Vael' })] })
    localStorage.setItem('api_key', SECRET)
  })
  afterEach(() => {
    setBrowserKey(null)
    localStorage.clear()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  function open(info: Parameters<typeof setBrowserKey>[1] = {}, refused = false) {
    setBrowserKey(READS, info)
    useBrowserKeyStore.setState({ dialogOpen: true, refused, ...(refused ? { info: null } : {}) })
    return renderWithProviders(<BrowserKeyDialog />)
  }

  it('shows the key’s name, permissions, graphs and expiry, and never the key', async () => {
    const { baseElement } = open({ allowedGraphs: ['g2'], expiresAt: '2031-05-04T12:00:00.000Z' })
    const dialog = screen.getByRole('dialog', { name: 'This browser’s key' })
    expect(dialog).toHaveTextContent('Reading room')
    expect(dialog).toHaveTextContent('ak_reading0…')
    expect(dialog).toHaveTextContent('Read Events, Read Arcs')
    expect(await within(dialog).findByText('Vael')).toBeInTheDocument()
    expect(dialog).toHaveTextContent('2031')
    expect(dialog).toHaveTextContent('Entered in this browser')
    expect(baseElement.innerHTML).not.toContain('never_to_be_shown')
  })

  it('takes another key only once the server has accepted it', async () => {
    const check = vi.spyOn(apiClient.keys, 'check').mockRejectedValueOnce(new APIError('no', 401, 'KEY_INVALID'))
    open()
    const user = userEvent.setup()
    await user.type(screen.getByLabelText('API key'), 'ak_mistyped')
    await user.click(screen.getByRole('button', { name: 'Use this key' }))
    expect(await screen.findByText(/did not accept that key, so it was not saved/)).toBeInTheDocument()
    expect(localStorage.getItem('api_key')).toBe(SECRET)

    check.mockResolvedValueOnce(keyInfo(['admin']))
    await user.clear(screen.getByLabelText('API key'))
    await user.type(screen.getByLabelText('API key'), 'ak_good0000_x')
    await user.click(screen.getByRole('button', { name: 'Use this key' }))
    await waitFor(() => expect(localStorage.getItem('api_key')).toBe('ak_good0000_x'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('asks before forgetting the key, and says what is used then', async () => {
    open()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Forget this key' }))
    const ask = screen.getByRole('dialog', { name: 'Forget this browser’s key?' })
    expect(ask).toHaveAccessibleDescription(/then uses the key built into it/)
    await user.click(within(ask).getByRole('button', { name: 'Cancel' }))
    expect(localStorage.getItem('api_key')).toBe(SECRET)

    await user.click(screen.getByRole('button', { name: 'Forget this key' }))
    await user.click(screen.getByRole('button', { name: 'Forget key' }))
    expect(localStorage.getItem('api_key')).toBeNull()
  })

  it('says a refused key is refused, keeps it, and offers the built-in one as a choice', async () => {
    open({}, true)
    expect(screen.getByRole('alert')).toHaveTextContent('no longer accepts this key')
    expect(localStorage.getItem('api_key')).toBe(SECRET)
    await userEvent.click(screen.getByRole('button', { name: 'Forget my key and use the built-in one' }))
    expect(localStorage.getItem('api_key')).toBeNull()
  })

  it('the start page names the refused key and offers no silent way on', () => {
    renderWithProviders(<ApiKeyRequired problem="rejected" />)
    expect(screen.getByText('ak_reading0')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Forget my key and use the built-in one' })).toBeInTheDocument()
    expect(localStorage.getItem('api_key')).toBe(SECRET)
  })

  it('a badge says the key is read-only or refused, and opens this', async () => {
    setBrowserKey(['admin'])
    const { rerender } = renderWithProviders(<KeyStatusBadge />)
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    setBrowserKey(READS)
    rerender(<KeyStatusBadge />)
    await userEvent.click(screen.getByRole('button', { name: 'Read-only key' }))
    expect(useBrowserKeyStore.getState().dialogOpen).toBe(true)
    useBrowserKeyStore.setState({ refused: true, info: null })
    expect(await screen.findByRole('button', { name: 'Key refused' })).toBeInTheDocument()
  })
})
