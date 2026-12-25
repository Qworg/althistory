/**
 * Pressure bars are React-rendered (ADR-001 Tier 1): marks, gradient and the
 * tooltip. The tooltip used to be a div d3 appended to document.body; it now
 * lives in the timeline container, which is the svg's parent.
 */
import type { RefObject } from 'react'
import { useRef } from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import PressureIndicators, { type PressureIndicatorsProps } from './PressureIndicators'
import { PressureWithContext } from '@/types/pressure'
import { Arc } from '@/types'
import { arcHandles } from './timelineLayout'
import { formatHistoricalRange } from '@/utils/historicalTime'

const arc: Arc = {
  id: 'arc-1',
  name: 'Test Arc 1',
  description: 'First test arc',
  start_time: '2023-01-01T00:00:00Z',
  end_time: '2023-01-31T00:00:00Z',
  level: 0,
  parent_arc_id: null,
  created_at: '2023-01-01T00:00:00Z',
  updated_at: '2023-01-01T00:00:00Z'
}

function pressure(id: string, overrides: Partial<PressureWithContext> = {}): PressureWithContext {
  return {
    id,
    description: `Pressure ${id}`,
    confidence_score: 0.8,
    pressure_type: 'economic',
    created_at: '2023-01-01T00:00:00Z',
    updated_at: '2023-01-01T00:00:00Z',
    affectedArcs: [arc],
    evidenceEvents: [],
    influenceStrength: 0.75,
    isVisible: true,
    isHighlighted: false,
    renderColor: '#10b981',
    renderOpacity: 0.6,
    ...overrides
  }
}

const timeScale = (date: Date) => date.getTime() / 1e10
const yScale = (level: number) => 40 + level * 28
const arcLevelMap = new Map([['arc-1', 0]])

/** Renders the indicators the way Timeline does: inside an svg inside a positioned container. */
function Harness(props: Partial<PressureIndicatorsProps>) {
  const svgRef = useRef<SVGSVGElement>(null)
  return (
    <div data-testid="container" style={{ position: 'relative' }}>
      <svg ref={svgRef}>
        <PressureIndicators
          pressures={[pressure('p1')]}
          arcs={[arc]}
          timeScale={timeScale}
          yScale={yScale}
          arcLevelMap={arcLevelMap}
          svgRef={svgRef}
          {...props}
        />
      </svg>
    </div>
  )
}

describe('PressureIndicators', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders one React-owned indicator per affected arc', () => {
    const { container } = render(<Harness pressures={[pressure('p1'), pressure('p2', { pressure_type: 'social' })]} />)

    expect(screen.getByTestId('pressure-indicators')).toBeInTheDocument()
    expect(container.querySelectorAll('.pressure-indicator')).toHaveLength(2)
    expect(container.querySelector('.pressure-indicator[data-pressure-id="p1"][data-arc-id="arc-1"]')).not.toBeNull()
  })

  it('applies the custom class', () => {
    render(<Harness className="custom-pressure-class" />)
    expect(screen.getByTestId('pressure-indicators')).toHaveClass('pressure-indicators', 'custom-pressure-class')
  })

  it('renders its confidence gradient in JSX and references it', () => {
    const { container } = render(<Harness pressures={[pressure('p1', { status: 'kept' })]} />)
    const gradient = container.querySelector('linearGradient')
    expect(gradient).not.toBeNull()
    const overlay = container.querySelector('.confidence-indicator')
    expect(overlay?.getAttribute('fill')).toBe(`url(#${gradient!.id})`)
  })

  it('handles an empty pressure list and a missing svg ref', () => {
    const empty: RefObject<SVGSVGElement | null> = { current: null }
    const { container } = render(
      <svg>
        <PressureIndicators
          pressures={[]}
          arcs={[arc]}
          timeScale={timeScale}
          yScale={yScale}
          arcLevelMap={arcLevelMap}
          svgRef={empty}
        />
      </svg>
    )
    expect(container.querySelectorAll('.pressure-indicator')).toHaveLength(0)
  })

  it('calls onPressureClick on click', () => {
    const onPressureClick = vi.fn()
    render(<Harness onPressureClick={onPressureClick} />)

    fireEvent.click(screen.getByRole('button', { name: /Economic pressure on Test Arc 1/ }))
    expect(onPressureClick).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }))
  })

  it.each(['Enter', ' '])('activates with the %j key', (key) => {
    const onPressureClick = vi.fn()
    render(<Harness onPressureClick={onPressureClick} />)

    const bar = screen.getByRole('button', { name: /Economic pressure/ })
    // Out of the tab order (the timeline is one tab stop); still activatable
    expect(bar).toHaveAttribute('tabindex', '-1')
    const notPrevented = fireEvent.keyDown(bar, { key })
    expect(onPressureClick).toHaveBeenCalledTimes(1)
    expect(notPrevented).toBe(false)
  })

  it('shows a React tooltip inside the container on hover, not on document.body', () => {
    const onPressureHover = vi.fn()
    render(<Harness onPressureHover={onPressureHover} />)

    const bar = screen.getByRole('button', { name: /Economic pressure/ })
    fireEvent.mouseEnter(bar, { clientX: 20, clientY: 30 })

    const tooltip = screen.getByRole('tooltip')
    expect(tooltip).toHaveTextContent('Economic Pressure')
    expect(tooltip).toHaveTextContent('Pressure p1')
    expect(tooltip.parentElement).toBe(screen.getByTestId('container'))
    // The pressure type is a stroke icon, not an emoji.
    expect(tooltip.querySelector('svg path')).not.toBeNull()
    expect(tooltip.textContent).not.toMatch(/💰/)
    expect(onPressureHover).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'p1' }))

    fireEvent.mouseLeave(bar)
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(onPressureHover).toHaveBeenLastCalledWith(null)
  })

  it('leaves no tooltip behind on touch, where a tap opens the pressure', () => {
    const { container } = render(<Harness touch pressures={[pressure('p1')]} />)
    const group = container.querySelector('.pressure-indicator')!
    fireEvent.mouseEnter(group)
    fireEvent.focus(group)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('shows the tooltip on keyboard focus too', () => {
    render(<Harness />)
    const bar = screen.getByRole('button', { name: /Economic pressure/ })
    fireEvent.focus(bar)
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    fireEvent.blur(bar)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('respects showTooltips={false}', () => {
    const onPressureHover = vi.fn()
    render(<Harness showTooltips={false} onPressureHover={onPressureHover} />)
    fireEvent.mouseEnter(screen.getByRole('button', { name: /Economic pressure/ }))
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(onPressureHover).toHaveBeenCalled()
  })

  it('removes the tooltip on unmount', () => {
    const { unmount } = render(<Harness />)
    fireEvent.mouseEnter(screen.getByRole('button', { name: /Economic pressure/ }))
    expect(document.querySelector('.pressure-tooltip')).not.toBeNull()
    unmount()
    expect(document.querySelector('.pressure-tooltip')).toBeNull()
  })

  // Req 4.4: a suggestion is marked in its looks and in words; keeping it takes the mark off.
  it('draws a suggested pressure dashed and calls it suggested, and a kept one whole', () => {
    const { container } = render(<Harness pressures={[pressure('p1'), pressure('p2', { status: 'kept' })]} />)
    const bar = (id: string) => container.querySelector(`[data-pressure-id="${id}"] .pressure-bar`)!
    expect(bar('p1')).toHaveAttribute('stroke-dasharray')
    expect(bar('p2')).not.toHaveAttribute('stroke-dasharray')
    const [suggested, kept] = screen.getAllByRole('button', { name: /Economic pressure/ })
    expect(suggested).toHaveAccessibleName(/suggested, tentative/)
    expect(kept).not.toHaveAccessibleName(/suggested|tentative/)
  })

  it('draws a top-level arc\'s indicator inside the plot, on the arc\'s own lane', () => {
    // The timeline's real lane scale: level 0 at y=10. The indicator used to be
    // placed 25px above the arc (y=-15), outside the plot's clip rectangle, so
    // no indicator of a root arc was ever visible.
    const timelineYScale = (level: number) => 10 + level * 28
    const { container } = render(<Harness yScale={timelineYScale} />)
    const bar = container.querySelector('.pressure-bar')!
    const y = Number(bar.getAttribute('y'))
    const height = Number(bar.getAttribute('height'))
    expect(y).toBeGreaterThanOrEqual(0)
    // Within the arc bar (top 10, 16px tall), not in the lane above.
    expect(y).toBeGreaterThanOrEqual(10)
    expect(y + height).toBeLessThanOrEqual(10 + 16)
  })

  // #174: two pressures on one arc were drawn on top of each other, and their
  // bars covered the arc's resize handles.
  it.each([2, 3, 5])('keeps %i pressures on one arc apart, inside its bar and off its handles', (count) => {
    const types = ['economic', 'social', 'political', 'environmental', 'social'] as const
    const wide = (date: Date) => (date.getTime() - Date.parse(arc.start_time)) / 1e7
    const { container } = render(
      <Harness timeScale={wide} pressures={Array.from({ length: count }, (_, i) => pressure(`p${i}`, { pressure_type: types[i] }))} />
    )
    const width = wide(new Date(arc.end_time))
    const box = (element: Element) => ['x', 'y', 'width', 'height'].map((name) => Number(element.getAttribute(name))) as [number, number, number, number]
    const bars = [...container.querySelectorAll('.pressure-bar')].map(box).sort((a, b) => a[1] - b[1])
    expect(bars).toHaveLength(count)
    bars.forEach(([x, y, w, h], index) => {
      expect(y).toBeGreaterThanOrEqual(40)
      expect(y + h).toBeLessThanOrEqual(56.001)
      if (index > 0) expect(y).toBeGreaterThanOrEqual(bars[index - 1]![1] + bars[index - 1]![3] - 0.001)
      const handle = arcHandles(width).inside
      expect(handle).toBeGreaterThan(0)
      expect(x).toBeGreaterThanOrEqual(handle)
      expect(x + w).toBeLessThanOrEqual(width - handle)
    })
    expect(container.querySelectorAll('.pressure-type-indicator')).toHaveLength(count)
  })

  // #182: a bar 10 to 12 px high was all a finger had.
  it.each([1, 2, 4])('gives a finger 44 px targets for %i pressures on one arc, side by side, each under its own mark', (count) => {
    const wide = (date: Date) => (date.getTime() - Date.parse(arc.start_time)) / 1e7
    const onPressureClick = vi.fn()
    const { container } = render(
      <Harness touch timeScale={wide} onPressureClick={onPressureClick} pressures={Array.from({ length: count }, (_, i) => pressure(`p${i}`))} />
    )
    const targets = [...container.querySelectorAll('.pressure-target')].map((element) => ({
      element,
      id: element.closest('[data-pressure-id]')!.getAttribute('data-pressure-id'),
      x: Number(element.getAttribute('x')),
      width: Number(element.getAttribute('width')),
    }))
    expect(targets).toHaveLength(count)
    for (const { element, id, width } of targets) {
      expect(width).toBeGreaterThanOrEqual(44)
      expect(element).toHaveAttribute('height', '44')
      // The arc keeps the upper half of its bar.
      expect(element).toHaveAttribute('y', '48')
      fireEvent.click(element)
      expect(onPressureClick).toHaveBeenLastCalledWith(expect.objectContaining({ id }))
    }
    const across = [...targets].sort((a, b) => a.x - b.x)
    across.slice(1).forEach((target, i) => expect(target.x).toBeGreaterThanOrEqual(across[i]!.x + across[i]!.width - 0.001))
    // A line runs the whole length of the arc under each: its share is no period.
    const lines = [...container.querySelectorAll('.pressure-whole')]
    expect(lines).toHaveLength(count === 1 ? 0 : count)
    for (const line of lines) {
      expect(Number(line.getAttribute('width'))).toBeCloseTo(targets.reduce((sum, { width }) => sum + width, 0), 1)
      expect(line).toHaveAttribute('pointer-events', 'none')
    }
    // Each bar is drawn in the share that opens it.
    for (const { element, x, width } of targets) {
      const bar = element.parentElement!.querySelector('.pressure-bar')!
      expect(Number(bar.getAttribute('x'))).toBeGreaterThanOrEqual(x - 0.001)
      expect(Number(bar.getAttribute('x')) + Number(bar.getAttribute('width'))).toBeLessThanOrEqual(x + width + 0.001)
    }
  })

  it.each([
    ['both ends', -400, 1200],
    ['its start', -900, 1000],
    ['its end', 200, 1500],
  ])('shares out only the part on screen of an arc zoomed past %s', (_what, start, width) => {
    const [from, to] = [Date.parse(arc.start_time), Date.parse(arc.end_time)]
    const zoomed = (date: Date) => start + ((date.getTime() - from) / (to - from)) * width
    const { container } = render(<Harness touch plotWidth={320} timeScale={zoomed} pressures={['a', 'b'].map((id) => pressure(id))} />)
    const seen = [Math.max(0, start), Math.min(320, start + width)]
    const groups = [...container.querySelectorAll('[data-pressure-id]')]
    expect(groups).toHaveLength(2)
    for (const group of groups) {
      const span = (selector: string) => {
        const element = group.querySelector(selector)!
        return [Number(element.getAttribute('x')), Number(element.getAttribute('x')) + Number(element.getAttribute('width'))] as const
      }
      const [target, bar] = [span('.pressure-target'), span('.pressure-bar')]
      expect(target[0]).toBeGreaterThanOrEqual(seen[0]!)
      expect(target[1]).toBeLessThanOrEqual(seen[1]!)
      expect(target[1] - target[0]).toBeGreaterThanOrEqual(44)
      // What is drawn of a pressure is what opens it, and its mark is in the middle of that.
      expect(bar).toEqual(target)
      const mark = group.querySelector('.pressure-type-indicator')!
      expect(Number(mark.getAttribute('cx'))).toBeCloseTo((target[0] + target[1]) / 2, 1)
    }
  })

  it('gives the pressure of an arc narrower than a finger a whole target, centred on it', () => {
    const narrow = (date: Date) => 100 + (date.getTime() - Date.parse(arc.start_time)) / 2.6e8 // 10 px
    const { container } = render(<Harness touch timeScale={narrow} />)
    const target = container.querySelector('.pressure-target')!
    const middle = (narrow(new Date(arc.start_time)) + narrow(new Date(arc.end_time))) / 2
    expect(target).toHaveAttribute('width', '44')
    expect(Number(target.getAttribute('x')) + 22).toBeCloseTo(middle, 1)
    expect(container.querySelector('.pressure-type-indicator')).not.toBeNull()
  })

  it('leaves the handles of a short arc free too', () => {
    const narrow = (date: Date) => (date.getTime() - Date.parse(arc.start_time)) / 2.6e8 // 10 px
    const { container } = render(<Harness timeScale={narrow} />)
    const bar = container.querySelector('.pressure-bar')!
    expect(Number(bar.getAttribute('x'))).toBeCloseTo(3.3, 0)
    expect(Number(bar.getAttribute('width'))).toBeLessThan(5)
    expect(container.querySelector('.pressure-type-indicator')).toBeNull()
  })

  it('still shows a pressure on an arc shorter than its handles, over the middle of it', () => {
    const tiny = (date: Date) => 100 + (date.getTime() - Date.parse(arc.start_time)) / 2.6e9 // 1 px
    const { container } = render(<Harness timeScale={tiny} />)
    const bar = container.querySelector('.pressure-bar')!
    const [x, width] = [Number(bar.getAttribute('x')), Number(bar.getAttribute('width'))]
    expect(width).toBe(3)
    expect(x + width / 2).toBeCloseTo((tiny(new Date(arc.start_time)) + tiny(new Date(arc.end_time))) / 2, 1)
  })

  it('keeps a deeper arc\'s indicator out of the lane above it', () => {
    const timelineYScale = (level: number) => 10 + level * 28
    const { container } = render(<Harness yScale={timelineYScale} arcLevelMap={new Map([['arc-1', 1]])} />)
    const y = Number(container.querySelector('.pressure-bar')!.getAttribute('y'))
    expect(y).toBeGreaterThanOrEqual(38)
    expect(y).toBeLessThan(38 + 16)
  })

  it('shows the inferred period in the tooltip, not a saturated influence figure', () => {
    render(
      <Harness
        pressures={[
          pressure('p1', {
            influenceStrength: 1,
            time_range: { start: '1847-05-31T00:00:00Z', end: '1847-06-17T00:00:00Z' },
          }),
        ]}
      />
    )
    fireEvent.mouseEnter(screen.getByRole('button', { name: /Economic pressure/ }))
    const tooltip = screen.getByRole('tooltip')
    expect(tooltip.textContent).not.toMatch(/influence/i)
    expect(tooltip).toHaveTextContent(formatHistoricalRange('1847-05-31T00:00:00Z', '1847-06-17T00:00:00Z'))
  })

  it('omits indicators for arcs not in the rendered hierarchy', () => {
    const { container } = render(<Harness arcLevelMap={new Map()} />)
    expect(container.querySelectorAll('.pressure-indicator')).toHaveLength(0)
  })
})
