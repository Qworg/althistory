import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const API_KEY = `ak_${'5'.repeat(64)}`

/** The module as a page that was just loaded has it. */
async function loaded() {
  vi.resetModules()
  return import('./unansweredBranches')
}

describe('unanswered branches (#171)', () => {
  beforeEach(() => {
    sessionStorage.clear()
    localStorage.setItem('api_key', API_KEY)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('outlive a reload, until their outcome is known', async () => {
    const before = await loaded()
    before.keepUnansweredBranch('a', { key: 'key-a', head: 4 })
    before.keepUnansweredBranch('b', { key: 'key-b', head: null })
    const after = await loaded()
    expect(after.unansweredBranch('a')).toEqual({ key: 'key-a', head: 4 })
    after.forgetUnansweredBranch('a')
    const later = await loaded()
    expect(later.unansweredBranch('a')).toBeNull()
    expect(later.unansweredBranch('b')).toEqual({ key: 'key-b', head: null })
  })

  it('are those of the API key in use, which is nowhere in what is stored', async () => {
    const { keepUnansweredBranch, unansweredBranch } = await loaded()
    keepUnansweredBranch('a', { key: 'key-a', head: 4 })
    const stored = JSON.stringify(Object.entries(sessionStorage))
    expect(stored).toContain('key-a')
    expect(stored).not.toContain(API_KEY.slice(0, 11))
    localStorage.setItem('api_key', `ak_${'6'.repeat(64)}`)
    expect(unansweredBranch('a')).toBeNull()
    localStorage.setItem('api_key', API_KEY)
    expect(unansweredBranch('a')).toEqual({ key: 'key-a', head: 4 })
  })

  it('are kept while the page is open where nothing can be stored, and read past what is no such list', async () => {
    const { keepUnansweredBranch, unansweredBranch } = await loaded()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    keepUnansweredBranch('a', { key: 'key-a', head: 4 })
    expect(unansweredBranch('a')).toEqual({ key: 'key-a', head: 4 })
    vi.restoreAllMocks()

    keepUnansweredBranch('b', { key: 'key-b', head: 1 })
    const name = Object.keys(sessionStorage)[0]!
    for (const broken of ['{', 'null', '{"a":{"key":7}}']) {
      sessionStorage.setItem(name, broken)
      expect((await loaded()).unansweredBranch('a')).toBeNull()
    }
  })

  it('are twenty at most, the newest', async () => {
    const { keepUnansweredBranch, unansweredBranch } = await loaded()
    for (let i = 0; i < 25; i++) keepUnansweredBranch(`branch ${i}`, { key: `key-${i}`, head: 1 })
    expect(unansweredBranch('branch 4')).toBeNull()
    expect(unansweredBranch('branch 5')?.key).toBe('key-5')
  })
})
