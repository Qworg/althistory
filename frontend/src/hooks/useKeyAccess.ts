/**
 * Whether this browser's key may do something, for the control that does it.
 *
 * The one place the app decides this. It is for clarity only: the server
 * refuses what the key may not do, whatever the app shows. Until the server has
 * said what the key may do, everything is offered.
 *
 *   const editEvents = useKeyAccess('write:events')
 *   <button onClick={edit} {...gated(editEvents)}>Edit</button>
 */

import { useMemo, type MouseEvent } from 'react'
import { useGlobalStore } from '@/stores/globalStore'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import { keyHolds, lacksText } from '@/services/keyRefusals'
import type { ApiKey, Permission } from '@/types'

export interface KeyAccess {
  readonly allowed: boolean
  /** Why not, in a sentence; undefined when it is allowed. */
  readonly reason?: string
}

const ALLOWED: KeyAccess = { allowed: true }

/** Whether a key holds every one of `permissions`. An unknown key is let through: the server decides. */
export function keyAccess(info: ApiKey | null, ...permissions: Permission[]): KeyAccess {
  if (!info) return ALLOWED
  const missing = permissions.filter((permission) => !keyHolds(info, permission))
  return missing.length === 0 ? ALLOWED : { allowed: false, reason: lacksText(missing) }
}

/** {@link keyAccess} for this browser's key; needs every permission given. */
export function useKeyAccess(...permissions: Permission[]): KeyAccess {
  const info = useBrowserKeyStore((state) => state.info)
  const asked = permissions.join(' ')
  return useMemo(() => keyAccess(info, ...(asked.split(' ').filter(Boolean) as Permission[])), [info, asked])
}

/** The permissions that change a graph's contents. */
const WRITES: readonly Permission[] = ['write:events', 'write:arcs', 'write:relationships']

/** Whether the key can change nothing at all in a graph, so the app is only for reading. */
export function useReadOnlyKey(): boolean {
  return useBrowserKeyStore((state) => state.info !== null && !WRITES.some((permission) => keyHolds(state.info!, permission)))
}

/** What {@link gated} puts on a control the key may not use. */
export interface GatedProps {
  'aria-disabled'?: true
  'data-key-gated'?: true
  title?: string
  onClick?: (event: MouseEvent) => void
}

/**
 * Props for a control the key may not use, or none when it may. Spread them
 * last, over the control's own `onClick` and `title`:
 *
 *   <button onClick={edit} {...gated(editEvents)}>Edit</button>
 *
 * The control stays in the tab order, so the reason can be reached: it is the
 * tooltip and the description, and pressing it says so, which is the one way on
 * a touch screen.
 */
export function gated(access: KeyAccess): GatedProps {
  if (access.allowed) return {}
  return {
    'aria-disabled': true,
    'data-key-gated': true,
    title: access.reason,
    onClick: (event) => {
      event.preventDefault()
      event.stopPropagation()
      sayWhyNot(access)
    },
  }
}

/** Tell the person why the key may not do this. One notice, however often it is asked. */
export function sayWhyNot({ reason }: KeyAccess): void {
  const { errors, addError } = useGlobalStore.getState()
  if (reason && !errors.some((notice) => notice.message === reason)) addError({ type: 'info', message: reason })
}

/** The same for a context menu's item, which shows its reason under it. */
export function withheld(access: KeyAccess): { disabled?: true; reason?: string } {
  return access.allowed ? {} : { disabled: true, reason: access.reason }
}
