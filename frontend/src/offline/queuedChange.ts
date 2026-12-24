/**
 * What a queued write is, in words, and whether a key may send it. The queue
 * stores requests; a person knows them by the event or arc they changed.
 */

import { keyHolds, lacksText } from '@/services/keyRefusals'
import type { ApiKey, Permission } from '@/types'
import { getQueueSize, type MutationRequest, type QueuedMutation } from './mutationQueue'

const KINDS: readonly { path: RegExp; noun: string; permission: Permission }[] = [
  { path: /^\/events(\/|$)/, noun: 'event', permission: 'write:events' },
  { path: /^\/arcs(\/|$)/, noun: 'arc', permission: 'write:arcs' },
  { path: /^\/causal(\/|$)/, noun: 'link', permission: 'write:relationships' },
]

const LONGEST_NAME = 60

/** What the write is about: its label, or the name it gives a new item. */
function nameOf({ label, body }: MutationRequest): string | null {
  const { description, name } = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>
  const found = [label, name, description].find((text): text is string => typeof text === 'string' && text.trim() !== '')
  if (!found) return null
  const text = found.trim()
  return text.length > LONGEST_NAME ? `${text.slice(0, LONGEST_NAME - 1).trimEnd()}…` : text
}

/** "the new event “The treaty is signed”", "the deletion of the arc “War”". */
export function describeChange(mutation: MutationRequest): string {
  const noun = KINDS.find(({ path }) => path.test(mutation.url))?.noun
  if (!noun) return `${mutation.method} ${mutation.url}`
  const name = nameOf(mutation)
  if (mutation.method === 'POST') return name ? `the new ${noun} “${name}”` : `a new ${noun}`
  const id = mutation.url.split('/')[2] ?? ''
  const item = name ? `the ${noun} “${name}”` : `the ${noun} ${id}`.trim()
  return mutation.method === 'DELETE' ? `the deletion of ${item}` : `the change to ${item}`
}

const MOST_NAMED = 3

/** Several changes by name: "the new event “A”, the change to the arc “B” and 2 more". */
export function describeChanges(mutations: readonly MutationRequest[]): string {
  const named = mutations.slice(0, MOST_NAMED).map(describeChange)
  const more = mutations.length - named.length
  const parts = more > 0 ? [...named, `${more} more`] : named
  return parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

/** "1 change", "3 changes". */
export const countOfChanges = (count: number): string => `${count} ${count === 1 ? 'change' : 'changes'}`

/**
 * What to add when this browser's key is given up for one nothing is known of:
 * the changes that wait to be sent, if any.
 */
export function waitingForAKey(): string {
  const count = getQueueSize()
  if (count === 0) return ''
  const one = count === 1
  return ` ${countOfChanges(count)} saved on this device ${one ? 'has' : 'have'} not been sent; ${one ? 'it stays' : 'they stay'} here until a key that may send ${one ? 'it' : 'them'} is used.`
}

/**
 * What stops the key `info` describes from sending the queued changes, in a
 * sentence or two that name how many; null when it may send them all.
 */
export function cannotSend(
  info: Pick<ApiKey, 'permissions'> & Partial<Pick<ApiKey, 'allowedGraphs'>>,
  queue: readonly QueuedMutation[]
): string | null {
  const missing = new Set<Permission>()
  // A key stored by an earlier version may hold one id as a string.
  const only = info.allowedGraphs === undefined || info.allowedGraphs === '*' ? null : [info.allowedGraphs].flat()
  let elsewhere = false
  const blocked = queue.filter((mutation) => {
    const permission = KINDS.find(({ path }) => path.test(mutation.url))?.permission
    const lacks = permission !== undefined && !keyHolds(info, permission)
    if (lacks) missing.add(permission)
    const { graphId } = mutation
    const outside = typeof graphId === 'string' && only !== null && !only.includes(graphId)
    if (outside) elsewhere = true
    return lacks || outside
  })
  if (blocked.length === 0) return null
  const one = blocked.length === 1
  return [
    `${countOfChanges(blocked.length)} saved on this device ${one ? 'waits' : 'wait'} to be sent, and this key can’t send ${one ? 'it' : 'them'}.`,
    ...(missing.size > 0 ? [lacksText([...missing], 'It')] : []),
    ...(elsewhere ? [`It is limited to other graphs than the one ${one ? 'it was' : 'they were'} made in.`] : []),
    `${one ? 'It stays' : 'They stay'} here until a key that may is used.`,
  ].join(' ')
}
