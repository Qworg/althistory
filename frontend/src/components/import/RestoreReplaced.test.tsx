import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { RestoreReplaced } from './RestoreReplaced'
import { useRollbackGraph } from '@/hooks/useGraphs'
import { setBrowserKey } from '@/test/browserKey'

vi.mock('@/hooks/useGraphs')
const mutateAsync = vi.fn()

beforeEach(() => {
  mutateAsync.mockReset()
  vi.mocked(useRollbackGraph).mockReturnValue({ mutateAsync, isPending: false } as unknown as ReturnType<typeof useRollbackGraph>)
})

describe('taking back a replace (#180)', () => {
  it('restores the version before it, in the graph that was replaced', async () => {
    mutateAsync.mockResolvedValue({ id: 'g1', restoredAsVersion: 52 })
    render(<RestoreReplaced graphId="g1" version={50} />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Restore version 50' }))
    expect(mutateAsync).toHaveBeenCalledWith({ id: 'g1', version: 50 })
    // The button that was pressed is gone: its focus is here, which reads it, once.
    const done = await screen.findByText(/^Restored version 50 as version 52\./)
    expect(done).toHaveFocus()
    expect(done).not.toHaveAttribute('role')
  })

  it('says why it could not, and can be tried again', async () => {
    mutateAsync.mockRejectedValue(new Error('Version 50 is damaged'))
    render(<RestoreReplaced graphId="g1" version={50} />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Restore version 50' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t restore version 50: Version 50 is damaged')
    expect(screen.getByRole('button', { name: 'Restore version 50' })).toBeEnabled()
  })

  it('restores version 0, which holds all a branch or an import began with', async () => {
    mutateAsync.mockResolvedValue({ id: 'g1', restoredAsVersion: 2 })
    render(<RestoreReplaced graphId="g1" version={0} />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Restore version 0' }))
    expect(mutateAsync).toHaveBeenCalledWith({ id: 'g1', version: 0 })
    expect(await screen.findByText(/^Restored version 0 as version 2\./)).toBeInTheDocument()
  })

  it('is held back, with the reason, for a key that may import but not change graphs (#178)', async () => {
    setBrowserKey(['import'])
    render(<RestoreReplaced graphId="g1" version={50} />)
    const restore = screen.getByRole('button', { name: 'Restore version 50' })
    expect(restore).toHaveAttribute('title', expect.stringContaining('write:graphs'))
    fireEvent.click(restore)
    expect(mutateAsync).not.toHaveBeenCalled()
    setBrowserKey(null)
  })

  it('offers nothing when the graph had no version before', () => {
    const { container } = render(<RestoreReplaced graphId="g1" version={-1} />)
    expect(container).toBeEmptyDOMElement()
  })
})
