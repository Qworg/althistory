import { render, screen, fireEvent, act } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NotificationCenter, PASSING_NOTICE_MS } from './NotificationCenter'
import { ANNOUNCEMENT_MS, currentAnnouncements, resetAnnouncements } from '@/components/a11y/announcer'
import { useGlobalStore } from '@/stores/globalStore'
import { stubPhone } from '@/test/touchScreen'

describe('NotificationCenter', () => {
  beforeEach(() => {
    useGlobalStore.setState({ errors: [], loadingOperations: new Set<string>() })
  })

  it('renders no alerts when the store is clean', () => {
    render(<NotificationCenter />)

    expect(screen.queryByTestId(/^notification-/)).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('renders a store error as a visible message', () => {
    render(<NotificationCenter />)

    act(() => {
      useGlobalStore.getState().addError({ message: 'Failed to load events', type: 'network' })
    })

    expect(screen.getByText('Failed to load events')).toBeInTheDocument()
    expect(screen.getByTestId('notification-network')).toBeInTheDocument()
  })

  it('heads a 409 from the key form "Request refused", not "Network error" (review)', async () => {
    const { APIError } = await import('@/services/api')
    const { reportApiError } = await import('@/services/rateLimitNotice')
    render(<NotificationCenter />)
    act(() => reportApiError('Failed to save the API key', new APIError('This change would leave no lasting admin key', 409, 'LAST_ADMIN_KEY')))
    expect(screen.getByText('Request refused')).toBeInTheDocument()
    expect(screen.queryByText('Network error')).not.toBeInTheDocument()
  })

  it('takes a passing notice away by itself, not while it is pointed at, and keeps the rest (#179)', () => {
    vi.useFakeTimers()
    try {
      render(<NotificationCenter />)
      act(() => {
        useGlobalStore.getState().addError({ message: 'Created the graph “A”.', type: 'info', passing: true })
        useGlobalStore.getState().addError({ message: 'The tab switched graphs.', type: 'info' })
      })
      const notice = screen.getByText('Created the graph “A”.').closest('[data-testid="notification-info"]')!
      fireEvent.mouseEnter(notice)
      act(() => { vi.advanceTimersByTime(PASSING_NOTICE_MS * 2) })
      expect(screen.getByText('Created the graph “A”.')).toBeInTheDocument()
      fireEvent.mouseLeave(notice)
      act(() => { vi.advanceTimersByTime(PASSING_NOTICE_MS) })
      expect(screen.queryByText('Created the graph “A”.')).not.toBeInTheDocument()
      expect(screen.getByText('The tab switched graphs.')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  // #183: a role="status" notice inside a polite region was read twice.
  it('shows a quiet notice, whose news is said elsewhere, without a word', () => {
    resetAnnouncements()
    render(<NotificationCenter />)
    act(() => useGlobalStore.getState().addError({ message: 'Saved on this device.', type: 'info', passing: true, quiet: true }))
    expect(screen.getByText('Saved on this device.')).toBeInTheDocument()
    expect(currentAnnouncements()).toEqual([])
  })

  it('says each notice once, through the announcer, a failure over what is being read', () => {
    resetAnnouncements()
    render(<NotificationCenter />)
    act(() => {
      useGlobalStore.getState().addError({ message: 'The tab switched graphs.', type: 'info' })
      useGlobalStore.getState().addError({ message: 'Failed to load events', type: 'network' })
    })
    const stack = screen.getByRole('region', { name: 'Notifications' })
    expect(stack).not.toHaveAttribute('aria-live')
    for (const id of ['notification-info', 'notification-network']) {
      expect(screen.getByTestId(id).parentElement?.closest('[aria-live], [role="status"], [role="alert"]')).toBeNull()
    }
    for (const id of ['notification-info', 'notification-network']) expect(screen.getByTestId(id)).not.toHaveAttribute('role')
    expect(currentAnnouncements().map(({ text, urgent }) => ({ text, urgent }))).toEqual([
      { text: 'The tab switched graphs.', urgent: false },
      { text: 'Network error: Failed to load events', urgent: true },
    ])
  })

  it('dismisses a single error entry', () => {
    render(<NotificationCenter />)

    act(() => {
      useGlobalStore.getState().addError({ message: 'Invalid date range', type: 'validation' })
    })

    fireEvent.click(screen.getByRole('button', { name: /dismiss validation error/i }))

    expect(screen.queryByText('Invalid date range')).not.toBeInTheDocument()
    expect(useGlobalStore.getState().errors).toHaveLength(0)
  })

  it('clears every error at once', () => {
    render(<NotificationCenter />)

    act(() => {
      useGlobalStore.getState().addError({ message: 'First failure', type: 'network' })
      useGlobalStore.getState().addError({ message: 'Second failure', type: 'general' })
    })

    expect(screen.getAllByTestId(/^notification-/)).toHaveLength(2)

    fireEvent.click(screen.getByRole('button', { name: /dismiss all/i }))

    expect(screen.queryByTestId(/^notification-/)).not.toBeInTheDocument()
    expect(useGlobalStore.getState().errors).toHaveLength(0)
  })

  describe('on a phone (#182)', () => {
    beforeEach(() => {
      stubPhone()
      resetAnnouncements()
    })
    afterEach(() => vi.unstubAllGlobals())
    const add = (message: string, type: 'info' | 'network') => act(() => void useGlobalStore.getState().addError({ message, type }))

    it('shows the newest failure and counts the rest, and still says each notice', () => {
      render(<NotificationCenter />)
      add('Could not load the arcs', 'network')
      add('Could not save the event', 'network')
      add('Bob added an event', 'info')
      expect(screen.getAllByTestId(/^notification-/)).toHaveLength(1)
      expect(screen.getByText('Could not save the event')).toBeInTheDocument()
      expect(screen.queryByText('Bob added an event')).not.toBeInTheDocument()
      const said = ['Network error: Could not load the arcs', 'Network error: Could not save the event', 'Bob added an event']
      expect(currentAnnouncements().map((line) => line.text)).toEqual(said)

      fireEvent.click(screen.getByRole('button', { name: 'Show 2 more' }))
      expect(screen.getByText('Could not load the arcs')).toBeInTheDocument()
      expect(screen.getByText('Bob added an event')).toBeInTheDocument()
      // Seen, not said again: not by the announcer, nor as alerts put on the page.
      expect(currentAnnouncements().map((line) => line.text)).toEqual(said)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Show one' }))
      expect(screen.queryByText('Could not load the arcs')).not.toBeInTheDocument()
    })

    it('keeps its buttons out of what scrolls, so a long failure does not push them out of view', () => {
      render(<NotificationCenter />)
      add('Could not load the arcs', 'network')
      add('Could not save the event. '.repeat(20), 'network')
      const scrolls = screen.getByTestId('notification-network').closest('.overflow-y-auto')
      expect(scrolls).not.toBeNull()
      for (const name of ['Show 1 more', 'Dismiss all']) expect(scrolls).not.toContainElement(screen.getByRole('button', { name }))
    })

    it('stands above the inspector’s sheet, whose Edit button it covered', () => {
      render(<NotificationCenter />)
      expect(screen.getByLabelText('Notifications').className).toMatch(/max-lg:bottom-\[calc\(4rem[^\]]*--inspector-sheet-h/)
    })
  })

  it('surfaces in-flight loading operations', () => {
    render(<NotificationCenter />)

    act(() => {
      useGlobalStore.getState().addLoadingOperation('create-copy')
    })

    expect(screen.getByRole('status')).toBeInTheDocument()
    expect(screen.getByText(/create-copy/)).toBeInTheDocument()
  })

  it('caps the stack to the space under the header so no notice can push its dismiss button off-screen', () => {
    render(<NotificationCenter />)
    const stack = screen.getByLabelText('Notifications')
    expect(stack.className).toContain('max-h-[calc(100dvh-var(--app-header-h')
    expect(stack.firstElementChild).toHaveClass('min-h-0', 'overflow-y-auto')
  })

  describe('a rate-limit notice', () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    const visible = () => screen.getByTestId('retry-countdown').textContent
    const spoken = () => screen.getByTestId('retry-spoken').textContent
    const addRefusal = (retryAt: number) =>
      useGlobalStore.getState().addError({
        type: 'general',
        message: 'Switching graphs was refused because too many requests were sent.',
        refusal: 'Switching graphs was refused because too many requests were sent.',
        retryAt,
      })

    it('says the wait with the refusal, once, and again only when it is refused again', () => {
      resetAnnouncements()
      render(<NotificationCenter />)
      act(() => addRefusal(Date.now() + 5000))
      act(() => void vi.advanceTimersByTime(3000))
      const said = () => currentAnnouncements().map((line) => line.text)
      expect(said()).toEqual(['Error: Switching graphs was refused because too many requests were sent. Try again in about 5 seconds.'])
      act(() => useGlobalStore.getState().updateError(useGlobalStore.getState().errors[0]!.id, { retryAt: Date.now() + 9000 }))
      expect(said()).toHaveLength(2)
    })

    it('counts the wait down live, then says it can be tried again', () => {
      render(<NotificationCenter />)
      act(() => addRefusal(Date.now() + 5000))
      expect(visible()).toBe('Try again in 5 seconds.')
      act(() => {
        vi.advanceTimersByTime(3000)
      })
      expect(visible()).toBe('Try again in 2 seconds.')
      act(() => {
        vi.advanceTimersByTime(3000)
      })
      expect(visible()).toBe('You can try again now.')
    })

    it('keeps the ticking text out of assistive technology and the spoken sentence still', () => {
      render(<NotificationCenter />)
      act(() => addRefusal(Date.now() + 12000))
      // The ticking node is hidden from the live region it sits in.
      expect(screen.getByTestId('retry-countdown')).toHaveAttribute('aria-hidden', 'true')
      expect(spoken()).toBe('Try again in about 12 seconds.')
      act(() => {
        vi.advanceTimersByTime(4000)
      })
      expect(visible()).toBe('Try again in 8 seconds.')
      // Not re-announced on a tick.
      expect(spoken()).toBe('Try again in about 12 seconds.')
    })

    it('announces that it can be tried again once, politely, and stops its timer', () => {
      render(<NotificationCenter />)
      act(() => addRefusal(Date.now() + 2000))
      const status = () => screen.getAllByRole('status').find((el) => el.className.includes('sr-only'))
      expect(status()?.textContent).toBe('')
      act(() => {
        vi.advanceTimersByTime(3000)
      })
      expect(status()?.textContent).toBe('You can try again now.')
      // The earlier spoken sentence is gone, not left to be re-read.
      expect(spoken()).toBe('')
      // Nothing left ticking once it has run out (the announcer's own line goes in its time).
      act(() => void vi.advanceTimersByTime(ANNOUNCEMENT_MS))
      expect(vi.getTimerCount()).toBe(0)
    })

    it('puts only the number in the monospace face', () => {
      render(<NotificationCenter />)
      act(() => addRefusal(Date.now() + 9000))
      const mono = screen.getByTestId('retry-countdown').querySelector('.font-mono-code')
      expect(mono?.textContent).toBe('9')
      expect(screen.getByTestId('retry-countdown').parentElement?.className ?? '').not.toContain('font-mono-code')
    })

    it('follows a repeat refusal that moves retryAt', () => {
      render(<NotificationCenter />)
      act(() => {
        useGlobalStore.getState().addError({ type: 'general', message: 'X was refused.', refusal: 'X was refused.', retryAt: Date.now() + 2000 })
      })
      const id = useGlobalStore.getState().errors[0]!.id
      act(() => {
        useGlobalStore.getState().updateError(id, { retryAt: Date.now() + 58000 })
      })
      expect(visible()).toBe('Try again in 58 seconds.')
      expect(spoken()).toBe('Try again in about 58 seconds.')
    })
  })
})
