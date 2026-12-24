import { useEffect, useRef, useSyncExternalStore } from 'react'

/**
 * What the app says aloud: the result of something the person did that is
 * otherwise only drawn (a filter's count, a saved change, the graph now open,
 * the step of a path). One polite live region says it (`Announcer`, mounted
 * once in App); components call `announce` and draw their text without a live
 * region of their own, so nothing is said twice.
 *
 * Not for notices (NotificationCenter and LiveChangeNotices speak for
 * themselves), nor for an error beside a field (`role="alert"` there).
 */
export interface Announcement {
  id: number
  text: string
}

/** The same line again within this long is one event heard twice (two views of one thing). */
const SAME_LINE_MS = 1000
/** How long a line stays in the page: long enough to be picked up, too short to be read by browsing much later. */
export const ANNOUNCEMENT_MS = 7000
/** How long a value must hold still before it is spoken: past a typing pause. */
export const SETTLE_MS = 800

let lines: readonly Announcement[] = []
let nextId = 1
let last: { text: string; at: number } | null = null
const listeners = new Set<() => void>()

function set(next: readonly Announcement[]): void {
  lines = next
  for (const listener of listeners) listener()
}

/** Says a line, politely, once. */
export function announce(text: string): void {
  const line = text.trim()
  if (!line) return
  const now = Date.now()
  if (last && last.text === line && now - last.at < SAME_LINE_MS) return
  last = { text: line, at: now }
  const id = nextId++
  set([...lines, { id, text: line }])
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

/**
 * Says `line` once it has held still for a moment after `key` changes: a
 * filter's count after the typing, not on every letter. Nothing is said for
 * the key the component starts with, nor while `line` is null (the answer is
 * still being worked out: it is said when it comes).
 */
export function useAnnounceSettled(key: string, line: string | null, delay: number = SETTLE_MS): void {
  const said = useRef(key)
  useEffect(() => {
    if (key === said.current || line === null) return
    const timer = setTimeout(() => {
      said.current = key
      announce(line)
    }, delay)
    return () => clearTimeout(timer)
  }, [key, line, delay])
}
