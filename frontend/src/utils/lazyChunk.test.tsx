/**
 * A code-split view or dialog whose chunk fails to load (#103).
 *
 * The import here fails every time, as it does in Chromium once it has
 * failed: the page's module map keeps the rejection, so only a reload loads
 * the chunk. Try again therefore reloads (online), and a dialog's failure
 * stays inside the dialog.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Suspense, type ReactElement } from 'react'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { lazyChunk, ChunkLoadError } from './lazyChunk'
import { page } from './chunkReload'
import { ChunkLoadBoundary } from '@/components/notifications/ChunkLoadBoundary'
import { ErrorBoundary } from '@/components/notifications/ErrorBoundary'

/** A dynamic import that has failed, and so fails for the life of the page. */
const failedImport = () =>
  vi.fn(async (): Promise<{ Dialog: () => ReactElement }> => {
    throw new TypeError('Failed to fetch dynamically imported module: /assets/Dialog-old.js')
  })

let reload: ReturnType<typeof vi.spyOn>
const setOnline = (online: boolean) => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
}

beforeEach(() => {
  // When this tab last reloaded for a chunk (utils/chunkReload).
  sessionStorage.clear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  reload = vi.spyOn(page, 'reload').mockImplementation(() => {})
  setOnline(true)
})

afterEach(() => {
  vi.restoreAllMocks()
  Reflect.deleteProperty(navigator, 'serviceWorker')
})

/** The service worker controls the page: offline, it answers a reload with its cached build. */
const controlledByServiceWorker = () =>
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, get: () => ({ controller: {} }) })

const floatingDialog = (Dialog: ReturnType<typeof lazyChunk>, onClose?: () => void, open = true) => (
  <ChunkLoadBoundary what="the dialog" placement="floating" onClose={onClose} open={open}>
    <Suspense fallback={null}>
      <Dialog />
    </Suspense>
  </ChunkLoadBoundary>
)

describe('lazyChunk with ChunkLoadBoundary', () => {
  it('says a dialog could not load, inside the dialog, and reloads the page on Try again', async () => {
    const load = failedImport()
    const Dialog = lazyChunk(load, (m) => m.Dialog)
    render(
      <ErrorBoundary>
        <header>the header</header>
        {floatingDialog(Dialog)}
      </ErrorBoundary>
    )

    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load the dialog.')
    // The rest of the app stays.
    expect(screen.getByText('the header')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    // Importing again would fail at once: only a new page loads the chunk.
    expect(reload).toHaveBeenCalledTimes(1)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('offline, says the part needs a connection, and does not reload', async () => {
    setOnline(false)
    const Dialog = lazyChunk(failedImport(), (m) => m.Dialog)
    render(floatingDialog(Dialog))

    expect(await screen.findByRole('alert')).toHaveTextContent(/You’re offline, and this part of the app needs a connection/)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(reload).not.toHaveBeenCalled()

    // Back online: the message says so, and Try again reloads.
    setOnline(true)
    act(() => {
      window.dispatchEvent(new Event('online'))
    })
    expect(screen.getByRole('alert')).toHaveTextContent('Try again reloads the page.')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('offline under the service worker, reloads on Try again (a tab left on the build before a deploy)', async () => {
    setOnline(false)
    controlledByServiceWorker()
    const Dialog = lazyChunk(failedImport(), (m) => m.Dialog)
    render(floatingDialog(Dialog))

    expect(await screen.findByRole('alert')).toHaveTextContent('Try again reloads the page.')
    expect(screen.queryByText(/needs a connection/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('offline, a moment after a reload for a chunk, asks to wait for a connection', async () => {
    setOnline(false)
    controlledByServiceWorker()
    // The automatic reload, a moment ago.
    sessionStorage.setItem('althistory:chunk-reload-at', String(Date.now()))
    const Dialog = lazyChunk(failedImport(), (m) => m.Dialog)
    render(floatingDialog(Dialog))

    // The guard is the tab's: it says the page reloaded, not that this chunk was tried.
    expect(await screen.findByRole('alert')).toHaveTextContent('You’re offline, and the page reloaded a moment ago. Try again when you’re back online.')
    expect(screen.queryByText('Try again reloads the page.')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(reload).not.toHaveBeenCalled()

    setOnline(true)
    act(() => {
      window.dispatchEvent(new Event('online'))
    })
    expect(screen.getByRole('alert')).toHaveTextContent('Try again reloads the page.')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('offers to close a floating message', async () => {
    const onClose = vi.fn()
    render(floatingDialog(lazyChunk(failedImport(), (m) => m.Dialog), onClose))
    fireEvent.click(await screen.findByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalled()
  })

  it('hides the message while a kept-mounted dialog is closed', async () => {
    const Dialog = lazyChunk(failedImport(), (m) => m.Dialog)
    const { rerender } = render(floatingDialog(Dialog, undefined, true))
    await screen.findByRole('alert')

    rerender(floatingDialog(Dialog, undefined, false))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    rerender(floatingDialog(Dialog, undefined, true))
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn’t load the dialog.')
  })

  it('passes an error that is not a chunk’s to the boundary above', async () => {
    const Broken = lazyChunk(
      async () => ({
        Dialog: () => {
          throw new Error('a bug in the dialog')
        },
      }),
      (m) => m.Dialog
    )
    render(
      <ErrorBoundary scope="view">
        <ChunkLoadBoundary what="the dialog">
          <Suspense fallback={null}>
            <Broken />
          </Suspense>
        </ChunkLoadBoundary>
      </ErrorBoundary>
    )
    expect(await screen.findByText('This view could not be shown')).toBeInTheDocument()
    expect(screen.queryByText(/Couldn’t load/)).not.toBeInTheDocument()
  })

  it('throws a ChunkLoadError for a failed import', async () => {
    const Dialog = lazyChunk(failedImport(), (m) => m.Dialog)
    let caught: unknown = null
    class Catch extends ErrorBoundary {
      componentDidCatch(error: Error) {
        caught = error
      }
    }
    render(
      <Catch>
        <Suspense fallback={null}>
          <Dialog />
        </Suspense>
      </Catch>
    )
    await screen.findByRole('alert')
    expect(caught).toBeInstanceOf(ChunkLoadError)
  })
})

describe('the view boundary’s Try again', () => {
  const failedView = () => {
    const View = lazyChunk(failedImport(), (m) => m.Dialog)
    return render(
      <ErrorBoundary scope="view">
        <Suspense fallback={null}>
          <View />
        </Suspense>
      </ErrorBoundary>
    )
  }

  it('reloads the page for a view whose chunk failed to load', async () => {
    failedView()
    expect(await screen.findByText('This view could not be shown')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('offline, says the view needs a connection, and does not reload', async () => {
    setOnline(false)
    failedView()
    expect(await screen.findByText(/this view needs a connection the first time it opens/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(reload).not.toHaveBeenCalled()
    expect(screen.getByText('This view could not be shown')).toBeInTheDocument()
  })

  it('updates its offline note when the connection comes back', async () => {
    setOnline(false)
    failedView()
    expect(await screen.findByText(/this view needs a connection/)).toBeInTheDocument()
    setOnline(true)
    act(() => {
      window.dispatchEvent(new Event('online'))
    })
    expect(screen.queryByText(/needs a connection/)).not.toBeInTheDocument()
  })

  it('says “this part of the app”, not “this view”, around the whole app', async () => {
    setOnline(false)
    const View = lazyChunk(failedImport(), (m) => m.Dialog)
    render(
      <ErrorBoundary>
        <Suspense fallback={null}>
          <View />
        </Suspense>
      </ErrorBoundary>
    )
    expect(await screen.findByText(/this part of the app needs a connection/)).toBeInTheDocument()
    expect(screen.queryByText(/this view needs/)).not.toBeInTheDocument()
  })

  it('offline under the service worker, reloads the page for a failed view', async () => {
    setOnline(false)
    controlledByServiceWorker()
    failedView()
    await screen.findByText('This view could not be shown')
    expect(screen.queryByText(/needs a connection/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('offline, a moment after a reload for a chunk, says to try again when back online', async () => {
    setOnline(false)
    controlledByServiceWorker()
    sessionStorage.setItem('althistory:chunk-reload-at', String(Date.now()))
    failedView()
    expect(await screen.findByText('You’re offline, and the page reloaded a moment ago. Try again when you’re back online.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(reload).not.toHaveBeenCalled()
  })

  it('renders again, without a reload, after an error that is not a chunk’s', async () => {
    let broken = true
    const Flaky = () => {
      if (broken) throw new Error('a passing fault')
      return <p>the view</p>
    }
    render(
      <ErrorBoundary scope="view">
        <Flaky />
      </ErrorBoundary>
    )
    broken = false
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(screen.getByText('the view')).toBeInTheDocument()
    expect(reload).not.toHaveBeenCalled()
  })
})
