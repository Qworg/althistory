/**
 * What an outside switch of the active graph waits for: an open dialog.
 *
 * The tab follows the server's active graph (`useActiveGraphReconciler`), and
 * another tab, the CLI or an agent can change it at any moment. Followed while
 * a form is open, the switch replaced the view the form belonged to (its input
 * went with it) or left the form over another graph, which its Save then wrote
 * to. So while any dialog is open the switch is only recorded here; the dialog
 * says so (`GraphChangedNotice`), and the tab follows once the last one closes.
 */

/** The graph the server has made active meanwhile (`id` null: none). */
export interface WaitingSwitch {
  id: string | null
  name: string | null
}

let open = 0
let waiting: WaitingSwitch | null = null
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of listeners) listener()
}

/** A dialog opened. Returns what to call when it closes. */
export function holdGraphSwitch(): () => void {
  open += 1
  if (open === 1) notify()
  let released = false
  return () => {
    if (released) return
    released = true
    open -= 1
    if (open === 0) notify()
  }
}

export function isGraphSwitchHeld(): boolean {
  return open > 0
}

export function getWaitingSwitch(): WaitingSwitch | null {
  return waiting
}

export function setWaitingSwitch(next: WaitingSwitch | null): void {
  if (waiting === next || (waiting && next && waiting.id === next.id && waiting.name === next.name)) return
  waiting = next
  notify()
}

export function subscribeDialogHold(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
