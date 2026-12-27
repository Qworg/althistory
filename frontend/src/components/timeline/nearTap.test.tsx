import { useRef } from 'react'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { markNear, useNearTap } from './nearTap'

const box = (left: number, top: number, width: number, height: number) => ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRect

function Drawing({ onTap }: { onTap: (name: string) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useNearTap(ref, '.dot', '[data-mark]')
  return (
    <div ref={ref} data-testid="canvas" onClick={() => onTap('canvas')}>
      {[100, 130].map((x) => (
        <button
          key={x}
          data-mark
          onClick={(event) => {
            event.stopPropagation()
            onTap(`mark ${x}`)
          }}
        >
          <i className="dot" ref={(node) => { if (node) node.getBoundingClientRect = () => box(x - 6, 94, 12, 12) }} />
        </button>
      ))}
    </div>
  )
}

const tap = (x: number, y: number, pointerType = 'touch') => {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y })
  Object.defineProperty(event, 'pointerType', { value: pointerType })
  screen.getByTestId('canvas').dispatchEvent(event)
}

// #182: marks of 26 and 28 px, and an arc 6 px wide.
describe('a tap beside a small mark', () => {
  it('goes to the nearest mark within 44 px', () => {
    const onTap = vi.fn()
    render(<Drawing onTap={onTap} />)
    tap(84, 112)
    tap(118, 100)
    expect(onTap.mock.calls.flat()).toEqual(['mark 100', 'mark 130'])
  })

  it('is the canvas’s own when it is farther, and always for a mouse', () => {
    const onTap = vi.fn()
    render(<Drawing onTap={onTap} />)
    tap(100, 130)
    tap(84, 112, 'mouse')
    expect(onTap.mock.calls.flat()).toEqual(['canvas', 'canvas'])
  })

  it('finds a bar 6 px wide from beside it, and a wide one along its length', () => {
    const bar = document.createElement('i')
    bar.getBoundingClientRect = () => box(200, 50, 6, 18)
    expect(markNear([bar], 185, 60)).toBe(bar)
    expect(markNear([bar], 178, 60)).toBeNull()
    bar.getBoundingClientRect = () => box(200, 50, 300, 18)
    expect(markNear([bar], 490, 76)).toBe(bar)
  })
})
