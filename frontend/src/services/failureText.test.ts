import { describe, expect, it } from 'vitest'
import { describeLoadFailure, failureKind, serverErrorText } from './failureText'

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
})
