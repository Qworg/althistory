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
import { DEMO_MODE, NOT_IN_DEMO, VERSION_NOT_IN_DEMO } from '@/demo/flag'
import { keyHolds, lacksText, LIMITED_TO_GRAPHS } from '@/services/keyRefusals'
import type { ApiKey, Permission } from '@/types'
import type { GenerationKind } from '@/types/generation'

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

/**
 * What the demo's in-browser API does not do: change a graph's own record
 * (edit, delete, restore, name a version, merge) or manage keys. Branching it
 * does, which is why {@link useNewGraphAccess} does not ask.
 */
const NOT_IN_DEMO_PERMISSIONS: readonly string[] = ['write:graphs', 'admin']

/** {@link keyAccess} for this browser's key; needs every permission given. */
export function useKeyAccess(...permissions: Permission[]): KeyAccess {
  const info = useBrowserKeyStore((state) => state.info)
  const asked = permissions.join(' ')
  return useMemo(() => {
    const wanted = asked.split(' ').filter(Boolean) as Permission[]
    if (DEMO_MODE && wanted.some((permission) => NOT_IN_DEMO_PERMISSIONS.includes(permission))) return NOT_IN_DEMO
    return keyAccess(info, ...wanted)
  }, [info, asked])
}

/** Whether a key may open every graph: one limited to some could not open a graph it made. */
export function opensEveryGraph(info: ApiKey | null): boolean {
  return !info || info.allowedGraphs === '*'
}

/**
 * {@link keyAccess} for an action that makes a graph (a new one, a branch, a
 * copy, an import as a new graph): besides `permissions`, the key must be able
 * to open what it makes.
 */
export function newGraphAccess(info: ApiKey | null, ...permissions: Permission[]): KeyAccess {
  const access = keyAccess(info, ...permissions)
  if (!access.allowed || opensEveryGraph(info)) return access
  return { allowed: false, reason: LIMITED_TO_GRAPHS }
}

/** {@link newGraphAccess} for this browser's key, making a graph through the graph routes. */
export function useNewGraphAccess(): KeyAccess {
  const info = useBrowserKeyStore((state) => state.info)
  return useMemo(() => newGraphAccess(info, 'write:graphs'), [info])
}

/** {@link useNewGraphAccess} for a graph that starts empty, which the demo cannot make. */
export function useEmptyGraphAccess(): KeyAccess {
  const access = useNewGraphAccess()
  return DEMO_MODE ? NOT_IN_DEMO : access
}

/** `access`, for something that reads a graph as it stood at a version: the demo holds only the newest. */
export function versionAccess(isCurrent: boolean, access: KeyAccess = ALLOWED): KeyAccess {
  return DEMO_MODE && !isCurrent ? VERSION_NOT_IN_DEMO : access
}

/** {@link newGraphAccess} for this browser's key, importing a file as a new graph. */
export function useImportAsNewAccess(): KeyAccess {
  const info = useBrowserKeyStore((state) => state.info)
  return useMemo(() => newGraphAccess(info), [info])
}

/** What each kind of generation writes, for a key without `generate` (as `routes/generate.ts` has it). */
const GENERATION_WRITES: Record<GenerationKind, readonly Permission[]> = {
  timeline: ['write:graphs', 'write:events', 'write:arcs', 'write:relationships'],
  branch: ['write:graphs', 'write:events', 'write:arcs', 'write:relationships'],
  expand: ['write:events', 'write:arcs'],
}

/**
 * Whether a key may start a kind of generation: it needs `generate`, or every
 * write the run makes. A new timeline and a branch are new graphs.
 */
export function generationAccess(info: ApiKey | null, kind: GenerationKind): KeyAccess {
  const makesGraph = kind !== 'expand'
  if (keyAccess(info, ...GENERATION_WRITES[kind]).allowed) return makesGraph ? newGraphAccess(info) : ALLOWED
  return makesGraph ? newGraphAccess(info, 'generate') : keyAccess(info, 'generate')
}

/** {@link generationAccess} to any kind at all: whether the panel is worth opening. */
export function anyGenerationAccess(info: ApiKey | null): KeyAccess {
  const kinds = (['timeline', 'branch', 'expand'] as const).map((kind) => generationAccess(info, kind))
  return kinds.find((access) => access.allowed) ?? kinds[0]!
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
