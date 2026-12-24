import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { apiClient } from '@/services/api'
import { answerGraphReads } from '@/test/apiStubs'
import type { CausalRelationship, Event } from '@/types'
import { AddLinkDialog, type AddLinkDialogProps } from './AddLinkDialog'

const event = (id: string, description: string, timestamp: string): Event =>
  ({ id, description, actor: 'x', target: 'y', timestamp, created_at: '', updated_at: '' }) as Event
const flood = event('flood', 'The city floods', '1910-05-01T00:00:00.000Z')
const events = [
  event('dam', 'The dam is built', '1900-01-01T00:00:00.000Z'),
  event('rain', 'Rain for a month', '1910-04-01T00:00:00.000Z'),
  flood,
  event('law', 'A law on dams', '1912-01-01T00:00:00.000Z'),
]
const made = { id: 'l1', cause_event_id: 'dam', effect_event_id: 'flood', weight: 0.5, evidence: 'It broke', confidence: 0.7, relationship_type: 'direct' } as CausalRelationship

function dialog(props: Partial<AddLinkDialogProps> = {}) {
  const onClose = vi.fn()
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AddLinkDialog event={flood} direction="cause" events={events} relationships={[]} onClose={onClose} {...props} />
    </QueryClientProvider>
  )
  return { onClose }
}
const offered = () => screen.queryAllByRole('option').map((option) => option.firstElementChild!.textContent)

beforeEach(() => {
  vi.restoreAllMocks()
  answerGraphReads()
  vi.spyOn(apiClient.causal, 'createLink').mockResolvedValue(made)
})

// #164: an event that was there already could be linked only by drawing on the canvas.
describe('AddLinkDialog', () => {
  it('links a cause with the keyboard alone', async () => {
    const user = userEvent.setup()
    const { onClose } = dialog()
    // Nearest first, by what happened and when; nothing after the flood.
    expect(offered()).toEqual(['Rain for a month', 'The dam is built'])
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('Apr 1, 1910')
    expect(screen.getByRole('combobox')).toHaveFocus()

    await user.keyboard('{ArrowDown}{Enter}')
    const form = await screen.findByRole('dialog')
    expect(form).toHaveAccessibleName(/Create Causal Relationship/)
    await user.type(within(form).getByLabelText(/Evidence/), 'It broke')
    await user.click(within(form).getByRole('button', { name: 'Create Relationship' }))
    await waitFor(() => expect(apiClient.causal.createLink).toHaveBeenCalledWith('dam', 'flood', expect.objectContaining({ evidence: 'It broke' })))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('offers later events as effects, and none that is linked so already', () => {
    dialog({ direction: 'effect', events: [...events, event('song', 'A song of it', '1920-01-01T00:00:00.000Z')], relationships: [{ ...made, cause_event_id: 'flood', effect_event_id: 'law' }] })
    expect(offered()).toEqual(['A song of it'])
  })

  it('finds an event by its words or its date, and says when none matches', async () => {
    const user = userEvent.setup()
    dialog()
    await user.type(screen.getByRole('combobox'), '1900 dam')
    expect(offered()).toEqual(['The dam is built'])
    await user.type(screen.getByRole('combobox'), 'x')
    expect(offered()).toEqual([])
    expect(screen.getByRole('status')).toHaveTextContent('No event that can be its cause matches “1900 damx”.')
  })

  it('looks through the whole of a graph too large to hold', async () => {
    const user = userEvent.setup()
    vi.spyOn(apiClient.events, 'getPage').mockResolvedValue({ events: [event('far', 'A distant quake', '1850-01-01T00:00:00.000Z')], total: 1 })
    dialog({ searchServer: true })
    await user.type(screen.getByRole('combobox'), 'quake')
    expect(await screen.findByRole('option', { name: /A distant quake/ })).toBeInTheDocument()
  })
})
