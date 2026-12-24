/**
 * What the toolbar's create forms write goes to the graph they were opened on
 * (#156), and a refused save says why inside the form (#180).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderWithProviders } from '../../test/utils'
import { ViewToolbar } from './ViewToolbar'
import { apiClient } from '@/services/api'
import { setTabGraphId } from '@/services/activeGraph'
import { useGlobalStore } from '@/stores/globalStore'
import { answerEmptyGraphContent, answerGraphReads, testGraph } from '@/test/apiStubs'
import type { Arc, Event } from '@/types'

beforeEach(() => {
  localStorage.clear()
  useGlobalStore.getState().clearErrors()
  const g1 = testGraph({ id: 'g1', name: 'The Engine Age' })
  answerGraphReads({ active: g1, graphs: [g1, testGraph({ id: 'g2', name: 'Since the Great Dying' })] })
  answerEmptyGraphContent()
  setTabGraphId('g1')
})
afterEach(() => {
  setTabGraphId(null)
})

async function fillEvent(user: ReturnType<typeof userEvent.setup>) {
  renderWithProviders(<ViewToolbar viewMode="timeline" />)
  await user.click(screen.getByRole('button', { name: 'Create Event' }))
  const dialog = await screen.findByRole('dialog', { name: 'Create Event' })
  await user.type(screen.getByLabelText(/^description/i), 'x')
  await user.type(screen.getByLabelText(/^actor/i), 'a')
  await user.type(screen.getByLabelText(/^target/i), 'b')
  await user.type(screen.getByLabelText(/^date/i), '1850')
  return dialog
}
const submit = (dialog: HTMLElement) =>
  dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!

describe('the toolbar’s create forms', () => {
  it('create an event in the graph the form was opened on', async () => {
    const user = userEvent.setup()
    const create = vi.spyOn(apiClient.events, 'create').mockResolvedValue({ id: 'e1' } as Event)
    const dialog = await fillEvent(user)
    act(() => setTabGraphId('g2'))
    expect(screen.getByTestId('graph-changed-notice')).toHaveTextContent('“The Engine Age”')
    await user.click(submit(dialog))
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    expect(create.mock.calls[0]![1]).toEqual({ graphId: 'g1' })
  })

  it('create an arc in the graph the panel was opened on', async () => {
    const user = userEvent.setup()
    const create = vi.spyOn(apiClient.arcs, 'create').mockResolvedValue({ id: 'a1' } as Arc)
    renderWithProviders(<ViewToolbar viewMode="timeline" />)
    await user.click(screen.getByRole('button', { name: 'Create Arc' }))
    const panel = await screen.findByRole('dialog', { name: /create arc/i })
    await user.type(screen.getByLabelText(/^name/i), 'x')
    await user.type(screen.getByLabelText(/^description/i), 'y')
    for (const button of screen.getAllByRole('button', { name: /type the date instead/i })) await user.click(button)
    await user.type(screen.getByLabelText(/start time/i), '1850')
    await user.type(screen.getByLabelText(/end time/i), '1860')
    act(() => setTabGraphId('g2'))
    await user.click(screen.getAllByRole('button', { name: 'Create Arc' }).find((b) => panel.contains(b))!)
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    expect(create.mock.calls[0]![1]).toEqual({ graphId: 'g1' })
  })

  it('say in the form why a create failed, and keep what was typed', async () => {
    const user = userEvent.setup()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(apiClient.events, 'create').mockRejectedValue(Object.assign(new Error('The disk is full'), { status: 500 }))
    const dialog = await fillEvent(user)
    await user.click(submit(dialog))
    // Once: in the form, with no notice above it as well.
    expect(await screen.findByText('The event could not be saved: The disk is full. Your changes are still here.')).toBeInTheDocument()
    expect(screen.queryByTestId('dialog-notices')).not.toBeInTheDocument()
    expect(useGlobalStore.getState().errors).toEqual([])
    expect(screen.getByLabelText(/^description/i)).toHaveValue('x')
  })
})
