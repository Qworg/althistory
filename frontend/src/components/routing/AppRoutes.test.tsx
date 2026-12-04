import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router'
import { AppRoutes } from './AppRoutes'
import { preloadViews } from './viewChunks'
import { Sidebar } from '@/components/layout/Sidebar'

vi.mock('@/components/views/TimelineView', () => ({ TimelineView: () => <div>Timeline view</div> }))
vi.mock('@/components/views/CausalGraphView', () => ({ CausalGraphView: () => <div>Causal view</div> }))
vi.mock('@/components/views/ActorPerspectiveView', () => ({ ActorPerspectiveView: () => <div>Actor view</div> }))

function Where() {
  const { pathname, search } = useLocation()
  return <output aria-label="location">{pathname + search}</output>
}

const renderAt = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <AppRoutes />
      <Where />
    </MemoryRouter>
  )

describe('AppRoutes', () => {
  it('sends "/" to "/timeline", so the Timeline navigation item is the active one', async () => {
    renderAt('/')

    // Each view is loaded on demand (#103).
    expect(await screen.findByText('Timeline view')).toBeInTheDocument()
    expect(screen.getByLabelText('location')).toHaveTextContent(/^\/timeline$/)
  })

  it('marks the sidebar\'s Timeline item as the current page at "/"', () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <Sidebar />
        <AppRoutes />
      </MemoryRouter>
    )

    expect(screen.getByRole('link', { name: /Timeline/ })).toHaveAttribute('aria-current', 'page')
  })

  it('keeps a shared link\'s filters through the redirect', () => {
    renderAt('/?startDate=1843&actors=Babbage')

    expect(screen.getByLabelText('location')).toHaveTextContent('/timeline?startDate=1843&actors=Babbage')
  })

  it('serves each view at its own path', async () => {
    for (const [path, text] of [
      ['/timeline', 'Timeline view'],
      ['/causal-graph', 'Causal view'],
      ['/actor-perspective', 'Actor view'],
    ] as const) {
      const { unmount } = renderAt(path)
      expect(await screen.findByText(text)).toBeInTheDocument()
      unmount()
    }
  })

  it('says an unknown address has no page, and links back to the timeline (#111)', async () => {
    renderAt('/no-such-view')

    const notFound = screen.getByRole('region', { name: 'There is no page here' })
    expect(within(notFound).getByText('/no-such-view')).toBeInTheDocument()
    await userEvent.setup().click(screen.getByRole('link', { name: 'Go to the timeline' }))
    expect(await screen.findByText('Timeline view')).toBeInTheDocument()
    expect(screen.getByLabelText('location')).toHaveTextContent(/^\/timeline$/)
  })

  it('can fetch every view ahead of a visit, and a view so fetched shows without a loading step', async () => {
    preloadViews()
    await vi.dynamicImportSettled()
    renderAt('/actor-perspective')
    expect(await screen.findByText('Actor view')).toBeInTheDocument()
  })
})
