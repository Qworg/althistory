import { useEffect, useRef, useSyncExternalStore } from 'react'

/**
 * What the app says aloud: the result of something the person did that is
 * otherwise only drawn (a filter's count, a saved change, the graph now open,
 * the step of a path) and the notices. One pair of live regions says it, polite
 * and urgent (`Announcer`, mounted once in App); components call `announce` and
 * draw their text without a live region of their own, so nothing is said twice.
 *
 * Some readers pass over what is outside an open modal dialog, so each open
 * dialog has a pair of its own (`announceInside`), and the topmost speaks.
 *
 * Not for an error beside a field (`role="alert"` there).
 */
export interface Announcement {
  id: number
  text: string
  /** Said at once, over what is being read: a failure. */
  urgent: boolean
  at: number
  /** The dialog it is said in; null: the page. Undefined while that is still open (`PLACE_MS`). */
  inside: Element | null | undefined
}

/** The same line again within this long is one event heard twice (two views of one thing). */
const SAME_LINE_MS = 1000
/** How long a line stays in the page: long enough to be picked up, too short to be read by browsing much later. */
export const ANNOUNCEMENT_MS = 7000
/** How long a value must hold still before it is spoken: past a typing pause. */
export const SETTLE_MS = 800
/**
 * With a dialog open, a line waits this long for its place: what is said as the
 * dialog closes ("Deleted …") belongs on the page, and in both it is read twice.
 */
export const PLACE_MS = 150
/** A line younger than this when its dialog closes was cut off, if read at all: it is said again where the person is next. */
const CUT_OFF_MS = 1000

let lines: readonly Announcement[] = []
let dialogs: readonly Element[] = []
let nextId = 1
let last: { text: string; at: number } | null = null
const listeners = new Set<() => void>()

function set(next: readonly Announcement[]): void {
  lines = next
  for (const listener of listeners) listener()
}

const topmost = (): Element | null => dialogs[dialogs.length - 1] ?? null

/** While a dialog is open, what is said is said inside `element` of it. Returns what to call when it closes. */
export function announceInside(element: Element): () => void {
  dialogs = [...dialogs, element]
  set(lines)
  return () => {
    dialogs = dialogs.filter((other) => other !== element)
    const now = Date.now()
    const cutOff = lines.filter((line) => line.inside === element && now - line.at < CUT_OFF_MS)
    set(lines.filter((line) => line.inside !== element || cutOff.includes(line)).map((line) => (cutOff.includes(line) ? { ...line, inside: undefined } : line)))
    for (const { id } of cutOff) placeSoon(id)
  }
}

/** Gives a line its place, once a dialog that is closing or opening has done so. */
function placeSoon(id: number): void {
  setTimeout(() => set(lines.map((line) => (line.id === id ? { ...line, inside: topmost() } : line))), PLACE_MS)
}

/** Says a line once: politely, or over what is being read. */
export function announce(text: string, { urgent = false }: { urgent?: boolean } = {}): void {
  const line = text.trim()
  if (!line) return
  const now = Date.now()
  if (last && last.text === line && now - last.at < SAME_LINE_MS) return
  last = { text: line, at: now }
  const id = nextId++
  const waits = topmost() !== null
  set([...lines, { id, text: line, urgent, at: now, inside: waits ? undefined : null }])
  if (waits) placeSoon(id)
  setTimeout(() => set(lines.filter((other) => other.id !== id)), ANNOUNCEMENT_MS)
}

/** Forgets what was said (tests). */
export function resetAnnouncements(): void {
  last = null
  set([])
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
export const currentAnnouncements = (): readonly Announcement[] => lines
export function useAnnouncements(): readonly Announcement[] {
  return useSyncExternalStore(subscribe, currentAnnouncements, currentAnnouncements)
}
const openDialogs = () => dialogs
/** The open dialogs that what is said is said in, the topmost last. */
export function useAnnouncingDialogs(): readonly Element[] {
  return useSyncExternalStore(subscribe, openDialogs, openDialogs)
}

/**
 * Says `line` once it has held still for a moment after `key` changes: a
 * filter's count after the typing, not on every letter. Nothing is said for
 * the key the component starts with, nor while `line` is null (the answer is
 * still being worked out: it is said when it comes). With `first`, the line of
 * the key it starts with is said too. `unseen` is asked as it would be said:
 * what is folded away by then is not.
 */
export function useAnnounceSettled(key: string, line: string | null, delay: number = SETTLE_MS, first = false, unseen?: () => boolean): void {
  const isUnseen = useRef(unseen)
  isUnseen.current = unseen
  const said = useRef<string | null>(first ? null : key)
  useEffect(() => {
    if (key === said.current || line === null) return
    const timer = setTimeout(() => {
      said.current = key
      if (!isUnseen.current?.()) announce(line)
    }, delay)
    return () => clearTimeout(timer)
  }, [key, line, delay])
}
