import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { anyGenerationAccess, gated, generationAccess, keyAccess, useKeyAccess, useReadOnlyKey } from './useKeyAccess'
import { useGlobalStore } from '@/stores/globalStore'
import { keyInfo, READS, setBrowserKey } from '@/test/browserKey'

function Probe({ onEdit }: { onEdit: () => void }) {
  const edit = useKeyAccess('write:events')
  return (
    <>
      <button onClick={onEdit} title="Edit it" {...gated(edit)}>Edit</button>
      <p>{useReadOnlyKey() ? 'read only' : 'may write'}</p>
    </>
  )
}

describe('useKeyAccess', () => {
  afterEach(() => {
    setBrowserKey(null)
    useGlobalStore.setState({ errors: [] })
  })

  it('offers everything while nothing is known of the key: the server decides', async () => {
    const onEdit = vi.fn()
    render(<Probe onEdit={onEdit} />)
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(onEdit).toHaveBeenCalledTimes(1)
    expect(screen.getByText('may write')).toBeInTheDocument()
  })

  it('holds back what a read-only key may not do, and says why when pressed', async () => {
    setBrowserKey(READS)
    const onEdit = vi.fn()
    render(<Probe onEdit={onEdit} />)
    const button = screen.getByRole('button', { name: 'Edit' })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toHaveAccessibleDescription('This browser’s key can’t change events (it needs write:events).')

    // By keyboard as by mouse, and one notice however often.
    button.focus()
    await userEvent.keyboard('{Enter}')
    await userEvent.click(button)
    expect(onEdit).not.toHaveBeenCalled()
    expect(useGlobalStore.getState().errors.map((notice) => notice.message)).toEqual([
      'This browser’s key can’t change events (it needs write:events).',
    ])
    expect(screen.getByText('read only')).toBeInTheDocument()
  })

  it('admin holds every permission, as on the server', () => {
    expect(keyAccess(keyInfo(['admin']), 'write:events', 'import').allowed).toBe(true)
  })

  it('lets a key generate with the permission, or with every write the run makes', () => {
    const writes = ['write:events', 'write:arcs'] as const
    expect(generationAccess(null, 'branch').allowed).toBe(true)
    expect(generationAccess(keyInfo([...READS, 'generate']), 'timeline').allowed).toBe(true)
    expect(generationAccess(keyInfo([...READS, ...writes]), 'expand').allowed).toBe(true)
    expect(generationAccess(keyInfo([...READS, ...writes]), 'branch').allowed).toBe(false)
    // A new graph would be outside a key that is limited to some.
    expect(generationAccess(keyInfo([...READS, 'generate'], { allowedGraphs: ['g1'] }), 'timeline').allowed).toBe(false)
    expect(anyGenerationAccess(keyInfo([...READS, 'generate'], { allowedGraphs: ['g1'] })).allowed).toBe(true)
    expect(anyGenerationAccess(keyInfo(READS)).allowed).toBe(false)
  })

  it('names only what is missing', () => {
    expect(keyAccess(keyInfo([...READS, 'write:events']), 'write:events', 'write:relationships').reason).toBe(
      'This browser’s key can’t change links (it needs write:relationships).'
    )
  })
})
