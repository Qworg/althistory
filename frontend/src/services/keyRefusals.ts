/**
 * What this browser's key may do, and what a refusal of it is said to be.
 *
 * The server decides; this only words it, so that a control that cannot work
 * says so before it is used, and a refusal names what is missing instead of
 * "try again" or "Network error" (#178).
 */

import type { ApiKey, Permission } from '@/types'

/** What each permission lets a key do, to follow "can't". */
const CAN: Record<Permission, string> = {
  'read:events': 'read events',
  'write:events': 'change events',
  'read:arcs': 'read arcs',
  'write:arcs': 'change arcs',
  'read:relationships': 'read links',
  'write:relationships': 'change links',
  'read:graphs': 'read graphs',
  'write:graphs': 'create or change graphs',
  import: 'import',
  export: 'export',
  ingest: 'extract history from text or Wikipedia',
  generate: 'generate history',
  admin: 'manage API keys',
}

const isPermission = (name: string): name is Permission => Object.prototype.hasOwnProperty.call(CAN, name)

const listed = (parts: string[], word: string): string =>
  parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} ${word} ${parts[parts.length - 1]}`

/** Whether a key holds a permission, as the server reads it: `admin` holds them all. */
export function keyHolds(key: Pick<ApiKey, 'permissions'>, permission: Permission): boolean {
  return key.permissions.includes(permission) || key.permissions.includes('admin')
}

/** "This browser's key can't change events (it needs write:events)." `who` names another key. */
export function lacksText(missing: readonly Permission[], who = 'This browser’s key'): string {
  return `${who} can’t ${listed(missing.map((name) => CAN[name]), 'or')} (it needs ${listed([...missing], 'and')}).`
}

/** Why a key limited to certain graphs is not offered making another. */
export const LIMITED_TO_GRAPHS =
  'This browser’s key is limited to certain graphs, so it couldn’t open a new one. Making graphs needs a key for all graphs.'

const FIX_KEY = 'Change it in Settings, under This browser’s key.'

/**
 * A refusal of the key in words, or null when the answer is about something
 * else. `message` is the server's own, which names the permissions.
 */
export function keyRefusalText(status: number, code: string | undefined, message: string | undefined): string | null {
  if (status === 401) {
    if (code === 'KEY_INVALID') {
      return `The server no longer accepts this browser’s key. It may have been revoked or have expired. ${FIX_KEY}`
    }
    if (code === 'API_KEY_REQUIRED') return 'The server needs an API key for this, and this browser has none. Add one in Settings, under This browser’s key.'
    return null
  }
  if (status !== 403) return null
  if (code === 'GRAPH_ACCESS_DENIED') return `This browser’s key is limited to other graphs, so it can’t use this one. ${FIX_KEY}`
  if (code === 'NEW_GRAPH_OUTSIDE_KEY_SCOPE') return LIMITED_TO_GRAPHS
  if (code !== 'PERMISSION_DENIED') return null
  const names = (message?.split(':').slice(1).join(':') ?? '').split(',').map((name) => name.trim()).filter(isPermission)
  if (names.length === 0) return null
  if (/at least one/i.test(message ?? '')) return `This browser’s key can’t do this (it needs ${listed(names, 'or')}).`
  return lacksText(names)
}

/**
 * The words of an error when the server refused the key (401) or what it asked
 * for (403), else null: trying the same again cannot help, so a caller whose
 * own text says "try again" shows this instead.
 */
export function refusalMessage(error: unknown): string | null {
  const { status, message } = (typeof error === 'object' && error !== null ? error : {}) as { status?: unknown; message?: unknown }
  return (status === 401 || status === 403) && typeof message === 'string' && message ? message : null
}

/** What to add to a failed change: trying again helps, unless the key was refused. */
export function nothingChanged(error: unknown): string {
  return refusalMessage(error) ? 'Nothing was changed.' : 'Nothing was changed; try again.'
}
