import { afterEach, describe, expect, it } from 'vitest'
import { editsOnTheWay, hasGoneOut, layEdit, resetEditsOnTheWayForTests, sendInTurn } from './onTheWay'

const edit = (year: number) => ({ entityKey: 'event:e', graphId: 'g', body: { year } })
const years = () => editsOnTheWay().map(({ body, answeredAt }) => `${(body as { year: number }).year}${answeredAt ? ' answered' : ''}`)
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('edits on their way', () => {
  afterEach(() => resetEditsOnTheWayForTests())

  it('sends the writes to one entity in turn, and shows each until it is answered', async () => {
    const answers: Array<() => void> = []
    const sent: number[] = []
    const send = (year: number, outcome: 'sent' | 'queued' | 'refused') =>
      sendInTurn(edit(year), async (goesOut) => {
        sent.push(year)
        goesOut()
        await new Promise<void>((resolve) => answers.push(resolve))
        if (outcome === 'refused') throw new Error('no')
        return { delivery: outcome }
      }).catch((error: Error) => error.message)
    const all = [send(1, 'sent'), send(2, 'refused'), send(3, 'sent'), send(4, 'queued')]
    expect(sent).toEqual([1])
    expect(years()).toEqual(['1', '2', '3', '4'])
    expect(hasGoneOut('g', 'event:e')).toBe(false)
    for (let i = 0; i < 4; i++) {
      answers[i]!()
      await tick()
    }
    expect(sent).toEqual([1, 2, 3, 4])
    expect(await all[1]).toBe('no')
    // Refused: gone. Queued: the queue shows it.
    expect(years()).toEqual(['1 answered', '3 answered'])
    expect(hasGoneOut('g', 'event:e')).toBe(true)
  })

  it('does not hold back another entity, nor the same one of another graph', async () => {
    const sent: string[] = []
    const hang = (graphId: string, entityKey: string) =>
      void sendInTurn({ graphId, entityKey }, () => {
        sent.push(`${graphId} ${entityKey}`)
        return new Promise<{ delivery: 'sent' }>(() => {})
      })
    hang('g', 'event:a')
    hang('g', 'event:b')
    hang('h', 'event:a')
    expect(sent).toEqual(['g event:a', 'g event:b', 'h event:a'])
  })

  it('puts a replaced edit over the others', () => {
    const wanted = layEdit(edit(1))
    layEdit(edit(2))
    wanted.replace(edit(3))
    expect(years()).toEqual(['2', '3'])
    wanted.drop()
    wanted.drop()
    expect(years()).toEqual(['2'])
  })
})
