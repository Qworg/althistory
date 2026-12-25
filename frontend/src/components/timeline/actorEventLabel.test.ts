import { describe, expect, it } from 'vitest'
import { actorEventLabels } from './actorEventLabel'

const event = (id: string, description: string, over: { actor?: string; target?: string; timestamp?: string } = {}) => ({
  id,
  description,
  actor: 'Ada',
  target: 'Babbage',
  timestamp: '1843-01-01T00:00:00Z',
  ...over,
})
const labels = (...events: ReturnType<typeof event>[]) => [...actorEventLabels(events, 'Ada', null).values()]

describe('actorEventLabels', () => {
  it('takes the actor’s name off the start of a title, however it is written', () => {
    expect(labels(event('1', 'Ada publishes her notes'), event('2', 'The ADA: a programme'))).toEqual(['publishes her notes', 'a programme'])
  })

  it('keeps a title that only looks as if it started with the name', () => {
    expect(labels(event('1', 'Adams falls'), event('2', 'Ada’s notes are lost'), event('3', 'Babbage thanks Ada'))).toEqual([
      'Adams falls',
      'Ada’s notes are lost',
      'Babbage thanks Ada',
    ])
  })

  it('calls an event by the other party and the year when nothing else is left, or it reads like another', () => {
    expect(
      labels(
        event('1', 'Ada'),
        event('2', 'Ada writes', { target: 'Faraday' }),
        event('3', 'Ada writes', { timestamp: '-000043-01-01T00:00:00Z' }),
        event('4', 'writes', { actor: 'Somerville', target: 'Ada' })
      )
    ).toEqual(['Babbage · 1843', 'writes · Faraday · 1843', 'writes · Babbage · 44 BCE', 'writes · Somerville · 1843'])
  })
})
