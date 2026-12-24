/**
 * The API key this browser sends: where it comes from, whether the server has
 * refused it, and its prefix, the part of a key the server shows in its key
 * list (`keyPrefix`), so the key dashboard can tell which listed key it is.
 *
 * A stored key that is refused stays stored. It used to be deleted on the first
 * 401, after which the build's key was sent in its place without a word (#178):
 * the person went on working as somebody else. Now nothing is sent in its place
 * until they choose. The key itself is never handed to a listener or a store.
 */

/** Where the key came from: given to this browser, or built into the app (VITE_API_KEY). */
export type KeySource = 'stored' | 'built-in'

/** `changed`: another key is used now. `refused`/`accepted`: what the server made of it. `denied`: it lacks a permission. */
export type BrowserKeyEvent = 'changed' | 'refused' | 'accepted' | 'denied'

const STORED_KEY_NAMES = ['api_key', 'auth_token'] as const

function storedApiKey(): string | null {
  try {
    return localStorage.getItem('api_key') || localStorage.getItem('auth_token') || null
  } catch {
    return null
  }
}

function builtInApiKey(): string | null {
  return (typeof import.meta !== 'undefined' ? (import.meta.env?.VITE_API_KEY as string | undefined) : undefined) || null
}

/** The key the API client sends: the stored key, a stored token, or the build's VITE_API_KEY. */
export function currentApiKey(): string | null {
  return storedApiKey() ?? builtInApiKey()
}

/** Where the key this browser sends comes from, or null when it sends none. */
export function currentKeySource(): KeySource | null {
  if (storedApiKey()) return 'stored'
  return builtInApiKey() ? 'built-in' : null
}

/** Whether the app was built with a key of its own, which a browser with no key of its own uses. */
export function hasBuiltInKey(): boolean {
  return builtInApiKey() !== null
}

/** The length of a key's stored prefix: `ak_` and eight characters (ApiKeyRepository). */
const PREFIX_LENGTH = 11

/** A raw key's prefix as the server stores it (a short key is padded with `_`, as the server pads it). */
export function apiKeyPrefixOf(key: string): string {
  return key.substring(0, PREFIX_LENGTH).padEnd(PREFIX_LENGTH, '_')
}

/** The prefix of the key this browser sends, or null when it sends none. */
export function currentApiKeyPrefix(): string | null {
  const key = currentApiKey()
  return key ? apiKeyPrefixOf(key) : null
}

const listeners = new Set<(event: BrowserKeyEvent) => void>()

/** Hear what becomes of this browser's key. Returns the unsubscribe. */
export function onBrowserKeyEvent(listener: (event: BrowserKeyEvent) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function announceBrowserKey(event: BrowserKeyEvent): void {
  for (const listener of [...listeners]) listener(event)
}

/**
 * The prefix of the key the server last refused. Kept across a reload, so that
 * a page opened with a refused key does not try it a dozen times over: the
 * server stops listening to a browser that keeps offering it a bad key.
 */
const REFUSED_NAME = 'api_key_refused'

function setRefused(prefix: string | null): void {
  try {
    if (prefix === null) localStorage.removeItem(REFUSED_NAME)
    else localStorage.setItem(REFUSED_NAME, prefix)
  } catch {
    // No storage: the refusal is met again with the next request.
  }
}

/** Whether the server refused the key this browser sends. */
export function isCurrentKeyRefused(): boolean {
  const prefix = currentApiKeyPrefix()
  try {
    return prefix !== null && localStorage.getItem(REFUSED_NAME) === prefix
  } catch {
    return false
  }
}

/** The server refused `key`. An answer about a key no longer in use says nothing about the one that is. */
export function noteKeyRefused(key: string): void {
  if (key !== currentApiKey() || isCurrentKeyRefused()) return
  setRefused(apiKeyPrefixOf(key))
  announceBrowserKey('refused')
}

/** The server accepted `key`, which it may have refused before (its expiry was extended). */
export function noteKeyAccepted(key: string): void {
  if (key !== currentApiKey() || !isCurrentKeyRefused()) return
  setRefused(null)
  announceBrowserKey('accepted')
}

/** Keep `key` in this browser and send it from now on. */
export function rememberApiKey(key: string): void {
  // An older `auth_token` would take over again if this key were forgotten.
  localStorage.removeItem('auth_token')
  localStorage.setItem('api_key', key)
  setRefused(null)
  announceBrowserKey('changed')
}

/** Forget the key kept in this browser; the app's built-in key, if it has one, is sent from now on. */
export function forgetApiKey(): void {
  for (const name of STORED_KEY_NAMES) localStorage.removeItem(name)
  setRefused(null)
  announceBrowserKey('changed')
}

/**
 * Hear that another tab of this browser changed or forgot the key. What the
 * server made of the key in another tab (refused it, or took it again) is
 * announced here as if this tab had met it. Returns the unsubscribe.
 */
export function onOtherTabsKeyChange(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === REFUSED_NAME) {
      const prefix = currentApiKeyPrefix()
      // About a key this browser no longer sends, it says nothing.
      if (prefix === null || event.oldValue === event.newValue) return
      if (event.newValue === prefix) announceBrowserKey('refused')
      else if (event.oldValue === prefix) announceBrowserKey('accepted')
      return
    }
    // `key` is null when the storage was cleared.
    if (event.key !== null && !(STORED_KEY_NAMES as readonly string[]).includes(event.key)) return
    if (event.key === null || event.oldValue !== event.newValue) listener()
  }
  window.addEventListener('storage', onStorage)
  return () => window.removeEventListener('storage', onStorage)
}
