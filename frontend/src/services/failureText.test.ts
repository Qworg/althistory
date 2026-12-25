import { describe, expect, it } from 'vitest'
import { describeLoadFailure, describeWriteFailure, failureKind, serverErrorText } from './failureText'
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
