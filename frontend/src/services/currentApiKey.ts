/**
 * The API key this browser sends, and its prefix: the part of a key the
 * server shows in its key list (`keyPrefix`), so the key dashboard can tell
 * which listed key is the one it is using.
 */

/** The key the API client sends: the stored key, a stored token, or the build's VITE_API_KEY. */
export function currentApiKey(): string | null {
  try {
    return (
      localStorage.getItem('api_key') ||
      localStorage.getItem('auth_token') ||
      (typeof import.meta !== 'undefined' ? (import.meta.env?.VITE_API_KEY as string | undefined) : undefined) ||
      null
    )
  } catch {
    return null
  }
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
