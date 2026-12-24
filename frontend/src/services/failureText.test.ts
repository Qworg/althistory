import { describe, expect, it } from 'vitest'
import { branchFailureText, describeLoadFailure, describeWriteFailure, failureKind, outcomeUnknown, outOfTimeText, serverErrorText } from './failureText'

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
      const text = branchFailureText(failed(status, 'The server did not answer in time.'))
      expect(text).toMatch(/not known yet whether the branch was made.*never a second/)
      expect(text).not.toMatch(/nothing was changed/i)
    }
    expect(branchFailureText(failed(500, 'The disk is full'))).toBe(
      "Couldn't create the branch: The disk is full. Try again; it never makes a second one."
    )
    expect(branchFailureText(Object.assign(failed(503, 'x'), { code: 'BRANCH_IN_PROGRESS' }))).toMatch(
      /^The branch is still being made\. .*never a second\.$/
    )
    expect(branchFailureText(failed(404, 'Graph not found'))).toBe(
      "Couldn't create the branch: Graph not found. Nothing was changed; try again."
    )
    expect(branchFailureText(failed(408, outOfTimeText(60000)))).toMatch(/Nothing was changed\. Try again\.$/)
  })

  it('gives a form whole sentences for why its write failed, and nothing for a 429 its notice tells', () => {
    expect(describeWriteFailure(failed(500, 'The disk is full'))).toBe('The disk is full.')
    expect(describeWriteFailure(failed(500, 'Internal server error'))).toMatch(/^The server reported an error \(500\)\./)
    expect(describeWriteFailure(failed(403, 'This key may not write.'))).toBe('This key may not write.')
    expect(describeWriteFailure(failed(409, 'Request failed with status code 409'))).toBe('The server refused it (409).')
    expect(describeWriteFailure(failed(0, 'Network error'))).toBe('The server didn’t answer.')
    expect(describeWriteFailure(failed(429, 'Too many requests'))).toBe('')
  })
})
