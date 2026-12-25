import { describe, expect, it } from 'vitest'
import { branchFailureText, branchToOpen, describeLoadFailure, describeWriteFailure, failureKind, outcomeUnknown, outOfTimeText, serverErrorText } from './failureText'
import { refusalStem } from './rateLimitNotice'

const failed = (status: number | undefined, message: string) => Object.assign(new Error(message), { status })

describe('what a failed request is said to be', () => {
  it('replaces words that say nothing, and keeps a reason the server gave', () => {
    expect(serverErrorText(500, 'Internal server error')).toBe(
      'The server reported an error (500). Try again; if it keeps failing, check the server log.'
    )
    expect(serverErrorText(502, 'Request failed with status code 502')).toMatch(/\(502\)/)
    expect(serverErrorText(500, 'The graph index is damaged')).toBe('The graph index is damaged')
  })

  it('tells no answer, an error and a refusal apart', () => {
    expect(failureKind(failed(undefined, 'Network error'))).toBe('unanswered')
    expect(failureKind(failed(500, 'x'))).toBe('answered')
    expect(failureKind(failed(429, 'x'))).toBe('refused')
    expect(describeLoadFailure(failed(429, 'x'))).toMatch(/^Too many requests/)
    expect(describeLoadFailure(failed(0, 'Network error'))).toBe('The server didn’t answer.')
    expect(describeLoadFailure('already in words')).toBe('already in words')
  })

  it('knows when a request may have done its work all the same, and when it cannot have', () => {
    for (const status of [0, 502, 504]) expect(outcomeUnknown(failed(status, 'x'))).toBe(true)
    // A 408 is the server's word that nothing was saved.
    for (const status of [400, 408, 409, 429, 500, 503]) expect(outcomeUnknown(failed(status, 'x'))).toBe(false)
    expect(outOfTimeText(60000)).toBe(
      'The server stopped this because it took longer than its limit of 60 seconds. Nothing was changed.'
    )
  })

  it('says that a branch may have been made whenever it may have been, and that asking again is safe (#171)', () => {
    for (const status of [0, 502, 504]) {
      const text = branchFailureText(failed(status, 'The server did not answer in time.'), 'What if')
      expect(text).toMatch(/not known yet whether the branch was made.*no second unless the graph has changed since/)
      expect(text).not.toMatch(/nothing was changed/i)
    }
    expect(branchFailureText(failed(500, 'The disk is full'), 'What if')).toBe(
      "Couldn't create the branch: The disk is full. Create it again as it is: if it was made you get that one, and no second unless the graph has changed since."
    )
    expect(branchFailureText(Object.assign(failed(503, 'x'), { code: 'BRANCH_IN_PROGRESS' }), 'What if')).toMatch(
      /^The branch is still being made\. .*and no second unless the graph has changed since\.$/
    )
    const damaged = 'No branch was made. A record of the graph cannot be read: event e1. Its file is missing or damaged.'
    expect(branchFailureText(Object.assign(failed(500, damaged), { code: 'DATA_CORRUPTION' }), 'What if')).toBe(
      `Couldn't create the branch: ${damaged}`
    )
    expect(branchFailureText(failed(404, 'Graph not found'), 'What if')).toBe(
      "Couldn't create the branch: Graph not found. Nothing was changed; try again."
    )
    expect(branchFailureText(failed(408, outOfTimeText(60000)), 'What if')).toMatch(/Nothing was changed\. Try again\.$/)
  })

  it('says what became of a branch that was made and then renamed or deleted, and which one can be opened (#171)', () => {
    const reused = (branch: object) => Object.assign(failed(409, 'x'), { code: 'IDEMPOTENCY_KEY_REUSED', details: { branch } })
    const renamed = reused({ id: 'b1', name: 'The relief', deleted: false })
    expect(branchFailureText(renamed, 'What if')).toBe(
      'It was made and has been renamed since, to “The relief”. Open that one, or create it again to make another.'
    )
    expect(branchFailureText(renamed, ' The relief ')).toMatch(/^It was made and has been changed since\./)
    expect(branchToOpen(renamed)).toEqual({ id: 'b1', name: 'The relief' })
    const deleted = reused({ id: 'b1', name: 'What if', deleted: true })
    expect(branchFailureText(deleted, 'What if')).toBe('It was made, and deleted since. Create it again to make a new one.')
    expect(branchToOpen(deleted)).toBeNull()
    expect(branchToOpen(failed(404, 'x'))).toBeNull()
  })

  it('gives a form whole sentences for why its write failed, and nothing for a 429 its notice tells', () => {
    expect(describeWriteFailure(failed(500, 'The disk is full'))).toBe('The disk is full.')
    expect(describeWriteFailure(failed(500, 'Internal server error'))).toMatch(/^The server reported an error \(500\)\./)
    expect(describeWriteFailure(failed(403, 'This key may not write.'))).toBe('This key may not write.')
    expect(describeWriteFailure(failed(409, 'Request failed with status code 409'))).toBe('The server refused it (409).')
    expect(describeWriteFailure(failed(0, 'Network error'))).toBe('The server didn’t answer.')
    expect(describeWriteFailure(failed(429, 'Too many requests'))).toBe('')
  })

  it('says why a write failed when the reading before it was refused: its notice speaks only of loading', () => {
    const refused = (method: string) =>
      Object.assign(failed(429, 'Too many requests'), { refusal: refusalStem({ method, url: '/events/e1' }) })
    expect(describeWriteFailure(refused('get'))).toBe('Too many requests were sent in a short time.')
    expect(describeWriteFailure(refused('put'))).toBe('')
  })
})
