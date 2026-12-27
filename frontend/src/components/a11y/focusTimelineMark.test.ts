import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent } from '@testing-library/react'
import { holdGraphSwitch } from '@/services/dialogHold'
import { currentAnnouncements, resetAnnouncements } from './announcer'
import { focusTimelineMark } from './focusTimelineMark'

const said = () => currentAnnouncements().map((line) => line.text)

describe('focusTimelineMark', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetAnnouncements()
    document.body.innerHTML = '<button>Menu</button><svg data-timeline-canvas tabindex="0"></svg>'
    fireEvent.keyDown(document.body, { key: 'Enter' })
  })
  afterEach(() => {
    vi.useRealTimers()
    document.body.innerHTML = ''
  })
  const canvas = () => document.querySelector('svg')!
  const draw = () => {
    canvas().innerHTML = '<g data-mark-key="event:7" tabindex="-1"></g>'
    return canvas().firstElementChild
  }

  it('waits for the dialog to close and the mark to be drawn', () => {
    const release = holdGraphSwitch()
    focusTimelineMark('event:7', 'Showing “The bridge” on the timeline')
    const mark = draw()
    vi.advanceTimersByTime(500)
    expect(mark).not.toHaveFocus()
    release()
    vi.advanceTimersByTime(200)
    expect(mark).toHaveFocus()
    // Read from the mark itself.
    expect(said()).toEqual([])
  })

  it('goes to the canvas, and says it, after a click or where the mark is not drawn', () => {
    fireEvent.pointerDown(document.body)
    focusTimelineMark('event:7', 'Showing “The bridge” on the timeline')
    draw()
    vi.advanceTimersByTime(200)
    expect(canvas()).toHaveFocus()
    expect(said()).toEqual(['Showing “The bridge” on the timeline'])
  })

  it('takes nobody’s place who has gone on', () => {
    focusTimelineMark('event:7', 'Showing “The bridge” on the timeline')
    document.querySelector('button')!.focus()
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
    draw()
    vi.advanceTimersByTime(10_000)
    expect(document.querySelector('button')).toHaveFocus()
    expect(said()).toEqual([])
  })
})
