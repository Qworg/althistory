import { describe, it, expect } from 'vitest'
import { getWebSocketStreamUrl, streamUrlFor } from './streamUrl'

describe('getWebSocketStreamUrl', () => {
  it('points at the stream endpoint over ws, with the token escaped', () => {
    const url = getWebSocketStreamUrl('a+b/c')
    expect(url).toMatch(/^wss?:\/\//)
    expect(url).toContain('/api/ws/stream?token=a%2Bb%2Fc')
  })
})

describe('streamUrlFor', () => {
  const page = { protocol: 'https:', host: 'history.example.test', href: 'https://history.example.test/timeline' }

  it('is on the page\'s host under /api by default', () => {
    expect(streamUrlFor('t', { apiBaseUrl: '/api', page })).toBe('wss://history.example.test/api/ws/stream?token=t')
  })

  it('keeps a path prefix the API base URL has', () => {
    expect(streamUrlFor('t', { apiBaseUrl: '/prefix/api', page })).toBe('wss://history.example.test/prefix/api/ws/stream?token=t')
    expect(streamUrlFor('t', { apiBaseUrl: '/prefix/api/', page })).toBe('wss://history.example.test/prefix/api/ws/stream?token=t')
  })

  it('takes the host and path of an absolute API base URL', () => {
    expect(streamUrlFor('t', { apiBaseUrl: 'https://api.example.test/v2/api', page })).toBe(
      'wss://api.example.test/v2/api/ws/stream?token=t'
    )
  })

  it('takes the host VITE_API_URL names, and the path from the API base URL', () => {
    expect(streamUrlFor('t', { apiBaseUrl: '/prefix/api', apiUrl: 'https://feed.example.test', page })).toBe(
      'wss://feed.example.test/prefix/api/ws/stream?token=t'
    )
  })

  it('takes the scheme of an absolute API base URL, not the page\'s', () => {
    const httpPage = { protocol: 'http:', host: 'localhost:5173', href: 'http://localhost:5173/' }
    expect(streamUrlFor('t', { apiBaseUrl: 'https://api.example.test/api', page: httpPage })).toBe('wss://api.example.test/api/ws/stream?token=t')
    expect(streamUrlFor('t', { apiBaseUrl: 'http://localhost:3000/api', page })).toBe('ws://localhost:3000/api/ws/stream?token=t')
  })

  it('uses ws on a page served over http', () => {
    expect(
      streamUrlFor('t', { apiBaseUrl: '/api', page: { protocol: 'http:', host: 'localhost:5173', href: 'http://localhost:5173/' } })
    ).toBe('ws://localhost:5173/api/ws/stream?token=t')
  })
})
