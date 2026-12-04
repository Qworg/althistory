import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { CreateKeyModal } from './CreateKeyModal'
import type { CreateApiKeyRequest } from '@/types'

function renderModal(props: Partial<React.ComponentProps<typeof CreateKeyModal>> = {}) {
  const onCreate = vi.fn()
  const utils = render(
    <CreateKeyModal onCreate={onCreate} isLoading={false} {...props} />
  )
  return { ...utils, onCreate }
}

describe('CreateKeyModal', () => {
  it('renders the name, permission and expiration fields', () => {
    renderModal()

    expect(screen.getByPlaceholderText('e.g., Production API Key')).toBeInTheDocument()
    expect(screen.getByRole('combobox')).toBeInTheDocument()
    expect(screen.getByLabelText('Expiration (optional)')).toHaveAccessibleDescription(/Leave empty for no expiration/)
  })

  it('keeps the submit button disabled until a name is entered', async () => {
    const user = userEvent.setup()
    renderModal()

    const submit = screen.getByRole('button', { name: 'Create API Key' })
    expect(submit).toBeDisabled()

    await user.type(screen.getByPlaceholderText('e.g., Production API Key'), 'Production API Key')

    expect(submit).toBeEnabled()
  })

  it('submits the read only preset by default', async () => {
    const user = userEvent.setup()
    const { onCreate } = renderModal()

    await user.type(screen.getByPlaceholderText('e.g., Production API Key'), 'Production API Key')
    await user.click(screen.getByRole('button', { name: 'Create API Key' }))

    // The literal permissions, not the module's own arrays: comparing the
    // code against itself would pass even if a preset quietly gained `admin`.
    const expected: CreateApiKeyRequest = {
      name: 'Production API Key',
      permissions: ['read:events', 'read:arcs', 'read:relationships', 'read:graphs', 'export'],
      expiresAt: undefined,
    }
    expect(onCreate).toHaveBeenCalledWith(expected)
  })

  it('requires at least one permission for the custom preset', async () => {
    const user = userEvent.setup()
    renderModal()

    await user.type(screen.getByPlaceholderText('e.g., Production API Key'), 'Production API Key')
    await user.selectOptions(screen.getByRole('combobox'), 'custom')

    const submit = screen.getByRole('button', { name: 'Create API Key' })
    expect(submit).toBeDisabled()

    await user.click(screen.getByLabelText('Read Events'))

    expect(submit).toBeEnabled()
  })

  it('submits the permissions picked in the custom preset', async () => {
    const user = userEvent.setup()
    const { onCreate } = renderModal()

    await user.type(screen.getByPlaceholderText('e.g., Production API Key'), 'Production API Key')
    await user.selectOptions(screen.getByRole('combobox'), 'custom')
    await user.click(screen.getByLabelText('Read Events'))
    await user.click(screen.getByLabelText('Export'))
    await user.click(screen.getByRole('button', { name: 'Create API Key' }))

    expect(onCreate).toHaveBeenCalledWith({
      name: 'Production API Key',
      permissions: ['read:events', 'export'],
      expiresAt: undefined,
    })
  })

  it('submits the expiration date when one is given', async () => {
    const user = userEvent.setup()
    const { onCreate } = renderModal()

    await user.type(screen.getByPlaceholderText('e.g., Production API Key'), 'Production API Key')
    const expiration = document.querySelector('input[type="datetime-local"]')
    expect(expiration).not.toBeNull()
    await user.type(expiration as HTMLInputElement, '2030-01-01T00:00')
    await user.click(screen.getByRole('button', { name: 'Create API Key' }))

    // The instant that local time names, with its zone: the bare field text
    // was read in the server's zone (#100).
    expect(onCreate).toHaveBeenCalledWith({
      name: 'Production API Key',
      permissions: ['read:events', 'read:arcs', 'read:relationships', 'read:graphs', 'export'],
      expiresAt: new Date(2030, 0, 1, 0, 0).toISOString(),
    })
    expect(onCreate.mock.calls[0]![0].expiresAt).toMatch(/Z$/)
  })

  it('labels every field (#102)', () => {
    renderModal()
    expect(screen.getByLabelText(/Key name/)).toBeInTheDocument()
    expect(screen.getByLabelText('Permission set')).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Graphs this key can use' })).toBeInTheDocument()
    expect(screen.getByLabelText('Requests per minute')).toBeInTheDocument()
    expect(screen.getByLabelText('Expiration (optional)')).toBeInTheDocument()
  })

  it('creates a key scoped to chosen graphs with its own rate limits (#110)', async () => {
    const user = userEvent.setup()
    const { onCreate } = renderModal({ graphs: [{ id: 'g1', name: 'The Engine Age' }, { id: 'g2', name: 'Vael' }] })

    await user.type(screen.getByLabelText(/Key name/), 'Scoped')
    await user.click(screen.getByLabelText('Only the graphs chosen below'))
    // None chosen yet: not sendable.
    expect(screen.getByRole('button', { name: 'Create API Key' })).toBeDisabled()
    await user.click(screen.getByLabelText('Vael'))
    await user.type(screen.getByLabelText('Requests per minute'), '0')
    expect(screen.getByText('Give a whole number above 0.')).toBeInTheDocument()
    await user.clear(screen.getByLabelText('Requests per minute'))
    await user.type(screen.getByLabelText('Requests per minute'), '10')
    await user.click(screen.getByRole('button', { name: 'Create API Key' }))

    expect(onCreate).toHaveBeenCalledWith({
      name: 'Scoped',
      permissions: ['read:events', 'read:arcs', 'read:relationships', 'read:graphs', 'export'],
      allowedGraphs: ['g2'],
      rateLimit: { requestsPerMinute: 10 },
      expiresAt: undefined,
    })
  })

  it('shows the pending state while the request is in flight', () => {
    renderModal({ isLoading: true })

    const submit = screen.getByRole('button', { name: 'Creating...' })
    expect(submit).toBeDisabled()
  })
})
