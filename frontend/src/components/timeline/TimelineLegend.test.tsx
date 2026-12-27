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
    // Without the server's counts a stretch may look empty that is not.
    expect(screen.getByRole('status')).toHaveTextContent(/Showing 2,000 of 5,200 events; blank stretches may not be loaded yet/)
    rerender(<TimelineLegend {...base} coverage={{ total: 5200, loaded: 2000, window: null }} drawnAs="marks-and-bars" unloadedDrawn />)
    expect(screen.getByRole('status')).toHaveTextContent('Showing 2,000 of 5,200 events. The rest are counted by the dashed bars, and load as you zoom in or pan.')
    rerender(<TimelineLegend {...base} coverage={{ total: 5200, loaded: 2000, window: null, filtered: true }} drawnAs="marks-and-bars" unloadedDrawn />)
    expect(screen.getByRole('status')).toHaveTextContent('Showing 2,000 of 5,200 events that match the filters.')

    // At the zoom cap it does not promise what zooming cannot give.
    rerender(<TimelineLegend {...base} coverage={{ total: 5200, loaded: 2600, window: { total: 4001, loaded: 1000, atMaxZoom: true } }} />)
    expect(screen.getByRole('status')).toHaveTextContent('Showing 1,000 of the 4,001 events in view. The timeline zooms in no further')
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

  it('counts what is loaded of a larger graph, its links too, and all of it where bars hold all', () => {
    const counts = { events: 2000, arcs: 40, links: 1374 }
    const coverage = { total: 4000, loaded: 2000, window: null }
    const { rerender } = render(<TimelineLegend {...base} counts={counts} coverage={coverage} totalLinks={2989} unloadedDrawn />)
    // Nothing in view is missing.
    expect(screen.getByRole('status')).toHaveTextContent('Every event in view is shown; 2,000 of 4,000 events are loaded.')
    expect(screen.getByText('2,000 of 4,000 events · 40 arcs · 1,374 of 2,989 links')).toBeInTheDocument()
    rerender(<TimelineLegend {...base} counts={counts} coverage={coverage} totalLinks={2989} unloadedDrawn drawnAs="bars" />)
    expect(screen.getByText('4,000 events · 40 arcs · 2,989 links')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(/^Too many events here to draw one by one: each bar counts those in its stretch of time\. Zoom in/)
    // A filter only the view applies: the bars hold what is loaded.
    rerender(<TimelineLegend {...base} counts={counts} coverage={coverage} totalLinks={2989} drawnAs="bars" />)
    expect(screen.getByRole('status')).toHaveTextContent('in its stretch of time, of the 2,000 of 4,000 events that are loaded.')
    // A graph that is all here says how its bars are read, and nothing of loading.
    rerender(<TimelineLegend {...base} counts={{ events: 600, arcs: 0, links: 0 }} drawnAs="bars" />)
    expect(screen.getByRole('status')).toHaveTextContent('Zoom in, or choose a bar, to see the events')
    expect(screen.getByText('600 events · 0 arcs')).toBeInTheDocument()
  })

  it('says nothing is missing when all in view is shown, at the zoom cap too (#171)', () => {
    render(<TimelineLegend {...base} coverage={{ total: 1207, loaded: 1207, window: { total: 1207, loaded: 1207, atMaxZoom: true } }} />)
    expect(screen.queryByTestId('timeline-coverage')).not.toBeInTheDocument()
  })

  it('counts what the confidence filter leaves, and says it is of the events loaded (#171)', () => {
    const counts = { events: 1400, arcs: 0, links: 0 }
    const coverage = { total: 4000, loaded: 1750, window: null }
    const { rerender } = render(<TimelineLegend {...base} counts={counts} coverage={coverage} confidenceFiltered drawnAs="bars" />)
    expect(screen.getByText('1,400 of 4,000 events · 0 arcs')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('in its stretch of time: 1,400 events of the confidence chosen, among the 1,750 of 4,000 events that are loaded.')
    rerender(<TimelineLegend {...base} counts={counts} coverage={coverage} confidenceFiltered />)
    expect(screen.getByRole('status')).toHaveTextContent('Showing 1,400 events of the confidence chosen, among the 1,750 of 4,000 events that are loaded. More load as you zoom in or pan.')
  })

  it('does not promise that events load when they do not (#171)', () => {
    const partly = { ...base, coverage: { total: 5200, loaded: 2000, window: null }, drawnAs: 'marks-and-bars' as const, unloadedDrawn: true }
    const { rerender } = render(<TimelineLegend {...partly} unanswered="offline" />)
    expect(screen.getByRole('status')).toHaveTextContent('The rest are counted by the dashed bars, and cannot load while you are offline.')
    rerender(<TimelineLegend {...partly} unanswered="failed" />)
    expect(screen.getByRole('status')).toHaveTextContent('The rest are counted by the dashed bars, and could not be loaded: zoom or pan to try again.')
    rerender(<TimelineLegend {...partly} drawnAs="marks" unanswered="offline" />)
    expect(screen.getByRole('status')).not.toHaveTextContent('More load')
  })

  it('keys the bars only while there are some', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<TimelineLegend {...base} />)
    await user.click(screen.getByRole('button', { name: 'Key' }))
    expect(screen.queryByRole('list', { name: 'Bars' })).not.toBeInTheDocument()
    rerender(<TimelineLegend {...base} drawnAs="bars" />)
    expect(screen.getByRole('list', { name: 'Bars' })).toHaveTextContent('how many events a stretch of time holds')
    rerender(<TimelineLegend {...base} drawnAs="marks-and-bars" />)
    expect(screen.getByRole('list', { name: 'Bars' })).toHaveTextContent('are not loaded')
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
