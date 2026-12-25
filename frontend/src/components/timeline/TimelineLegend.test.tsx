import { describe, it, expect } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TimelineLegend } from './TimelineLegend'

const base = { counts: { events: 19, arcs: 4, links: 24 }, hasLinks: true, isTracing: false, undoKey: 'Ctrl+Z' }

describe('TimelineLegend', () => {
  it('keeps one line visible and folds the key behind a disclosure', async () => {
    const user = userEvent.setup()
    render(<TimelineLegend {...base} linkTypes={['direct']} tiers={['firm']} />)
    const key = screen.getByRole('button', { name: 'Key' })
    expect(key).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('list', { name: 'Causal links' })).not.toBeInTheDocument()
    expect(screen.getByText(/19 events · 4 arcs · 24 links/)).toBeInTheDocument()

    await user.click(key)
    const links = screen.getByRole('list', { name: 'Causal links' })
    // Only what the canvas draws.
    expect(within(links).getByText('direct (solid)')).toBeInTheDocument()
    expect(within(links).queryByText('indirect (dashed)')).not.toBeInTheDocument()
    expect(within(screen.getByRole('list', { name: 'Event confidence' })).queryByText('speculative')).not.toBeInTheDocument()
  })

  it('says what the mouse and touch do with the key folded', () => {
    render(<TimelineLegend {...base} />)
    const key = document.getElementById(screen.getByRole('button', { name: 'Key' }).getAttribute('aria-controls')!)!
    for (const text of [/Double-click to add an event/, /Hold and lift for actions/]) {
      expect(key).not.toContainElement(screen.getByText(text))
    }
  })

  it('says how much of a graph past a thousand events is loaded, and of a crowded stretch drawn', () => {
    const { rerender } = render(<TimelineLegend {...base} coverage={{ total: 1000, loaded: 1000, window: null }} />)
    // Everything is loaded: nothing to say.
    expect(screen.queryByTestId('timeline-coverage')).not.toBeInTheDocument()

    rerender(<TimelineLegend {...base} coverage={{ total: 5200, loaded: 2000, window: null }} />)
    expect(screen.getByRole('status')).toHaveTextContent(/2,000 of the graph’s 5,200 events are loaded.*Zoom in or pan/)

    rerender(<TimelineLegend {...base} coverage={{ total: 5200, loaded: 2600, window: { total: 4001, loaded: 1000, atMaxZoom: false } }} />)
    expect(screen.getByRole('status')).toHaveTextContent(/The stretch in view holds 4,001 events; 1,000 of them are drawn, spread evenly across it\. Zoom in to see more of them/)

    // At the zoom cap it does not promise what zooming cannot give.
    rerender(<TimelineLegend {...base} coverage={{ total: 5200, loaded: 2600, window: { total: 4001, loaded: 1000, atMaxZoom: true } }} />)
    expect(screen.getByRole('status')).toHaveTextContent(/zooms in no further/)
    expect(screen.getByRole('status')).not.toHaveTextContent(/Zoom in/)
  })

  it('tells a finger its gestures without opening the key (#182)', () => {
    render(<TimelineLegend {...base} />)
    const line = screen.getByText(/^Swipe sideways to move in time, up or down to scroll the page/)
    expect(line).toHaveClass('hidden', '[@media(pointer:coarse)]:block')
    expect(line).toHaveTextContent('Two fingers zoom')
    expect(line).toHaveTextContent('Hold and lift for actions')
    expect(line).toBeVisible()
    expect(line.closest('[hidden]')).toBeNull()
  })

  it('names the trace colours while a trace is on', () => {
    render(<TimelineLegend {...base} isTracing />)
    expect(screen.getByText('causes')).toBeInTheDocument()
    expect(screen.getByText('what it set in motion')).toBeInTheDocument()
  })

  it('says what the thin line and the thick part are where pressures share an arc on touch', () => {
    const { rerender } = render(<TimelineLegend {...base} pressureTypes={['economic', 'social']} />)
    expect(screen.queryByText(/thin line = the whole arc/)).toBeNull()
    rerender(<TimelineLegend {...base} pressureTypes={['economic', 'social']} hasSharedPressures />)
    expect(screen.getByText(/thin line = the whole arc it acts on/)).toBeInTheDocument()
  })

  it('tells pressure types apart by shape as well as colour', async () => {
    const user = userEvent.setup()
    render(<TimelineLegend {...base} pressureTypes={['economic', 'social', 'political', 'environmental']} />)
    await user.click(screen.getByRole('button', { name: 'Key' }))
    const list = screen.getByRole('list', { name: 'Pressures on arcs' })
    const shapes = ['economic', 'social', 'political', 'environmental'].map(
      (type) => list.querySelector(`[data-pressure-type="${type}"]`)?.tagName.toLowerCase()
    )
    expect(shapes).toEqual(['circle', 'rect', 'path', 'path'])
    const [, , political, environmental] = ['economic', 'social', 'political', 'environmental'].map(
      (type) => list.querySelector(`[data-pressure-type="${type}"]`)?.getAttribute('d')
    )
    expect(political).not.toEqual(environmental)
  })
})
