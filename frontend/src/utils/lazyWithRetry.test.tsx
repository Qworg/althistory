/**
 * A code-split view or dialog whose chunk fails to load (#103): "Try again"
 * fetches it again, and a dialog's failure stays inside the dialog.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Suspense } from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import { lazyWithRetry, ChunkLoadError } from './lazyWithRetry'
import { ChunkLoadBoundary } from '@/components/notifications/ChunkLoadBoundary'
import { ErrorBoundary } from '@/components/notifications/ErrorBoundary'

const missing = () => new TypeError('Failed to fetch dynamically imported module: /assets/Dialog-old.js')

/** A dynamic import that fails `failures` times, then loads. */
function flakyImport(failures: number) {
  let left = failures
  return vi.fn(async () => {
    if (left > 0) {
      left -= 1
      throw missing()
    }
    return { Dialog: () => <p>the dialog</p> }
  })
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('lazyWithRetry with ChunkLoadBoundary', () => {
  it('says a dialog could not load, inside the dialog, and loads it on Try again', async () => {
    const load = flakyImport(1)
    const Dialog = lazyWithRetry(load, (m) => m.Dialog)
    render(
      <ErrorBoundary>
        <header>the header</header>
        <ChunkLoadBoundary what="the dialog" placement="floating">
          <Suspense fallback={null}>
            <Dialog />
          </Suspense>
        </ChunkLoadBoundary>
      </ErrorBoundary>
    )

    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load the dialog.')
    // The rest of the app stays.
    expect(screen.getByText('the header')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('the dialog')).toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('offers to close a floating message', async () => {
    const onClose = vi.fn()
    const Dialog = lazyWithRetry(flakyImport(1), (m) => m.Dialog)
    render(
      <ChunkLoadBoundary what="the dialog" placement="floating" onClose={onClose}>
        <Suspense fallback={null}>
          <Dialog />
        </Suspense>
      </ChunkLoadBoundary>
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalled()
  })

  it('hides the message while a kept-mounted dialog is closed, and fetches again when it reopens', async () => {
    const load = flakyImport(1)
    const Dialog = lazyWithRetry(load, (m) => m.Dialog)
    const tree = (open: boolean) => (
      <ChunkLoadBoundary what="the dialog" placement="floating" open={open}>
        <Suspense fallback={null}>
          <Dialog />
        </Suspense>
      </ChunkLoadBoundary>
    )
    const { rerender } = render(tree(true))
    await screen.findByRole('alert')

    rerender(tree(false))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    rerender(tree(true))
    expect(await screen.findByText('the dialog')).toBeInTheDocument()
  })

  it('passes an error that is not a chunk’s to the boundary above', async () => {
    const Broken = lazyWithRetry(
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
    const Dialog = lazyWithRetry(flakyImport(1), (m) => m.Dialog)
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
  it('fetches a view’s chunk again', async () => {
    const load = flakyImport(1)
    const View = lazyWithRetry(load, (m) => m.Dialog)
    render(
      <ErrorBoundary scope="view">
        <Suspense fallback={null}>
          <View />
        </Suspense>
      </ErrorBoundary>
    )
    expect(await screen.findByText('This view could not be shown')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('the dialog')).toBeInTheDocument()
  })
})
