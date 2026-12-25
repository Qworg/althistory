import { useEffect, useRef } from 'react'
import { announce } from '@/components/a11y/announcer'
import { useGlobalStore } from '@/stores/globalStore'

/**
 * Small always-on-top connectivity indicator (Req 14.2). Renders nothing while
 * online with no queued work, so it is unobtrusive in the common case.
 *
 * What the text claims:
 * - `Offline — N changes saved on this device, not yet sent` means N writes are
 *   in the durable queue. Only writes that go through the offline-aware
 *   mutation hooks reach that queue (event and arc create/update/delete); see
 *   `src/offline/README.md`. The count is not an estimate.
 * - `Syncing N queued changes…` is shown only while a replay pass is actually
 *   running (`syncInProgress`).
 * - `N queued changes — waiting to sync` is the honest state between attempts
 *   (for example while a retry is scheduled).
 *
 * This shows *connectivity and outstanding queue depth*. It does not show
 * whether any individual write reached the server; a rejected replay is
 * surfaced separately through `addError` / NotificationCenter.
 *
 * It is no live region: the count changes with every write, and with each one
 * sent. What is said is that the connection is back and when what waited is
 * sent; that it went is said by the notice of it (offlineSync), and that a
 * change waits by the change's own line (useGraphEditHistory).
 */
export function OfflineIndicator() {
  const isOnline = useGlobalStore((state) => state.isOnline)
  const pendingMutationCount = useGlobalStore((state) => state.pendingMutationCount)
  const syncInProgress = useGlobalStore((state) => state.syncInProgress)
  const unscoped = useGlobalStore((state) => state.unscopedMutationCount)
  const deleted = useGlobalStore((state) => state.deletedGraphMutations.reduce((sum, { count }) => sum + count, 0))
  const held = useGlobalStore((state) => state.heldMutations?.count ?? 0)
  const dated = useGlobalStore((state) => state.datedMutations.reduce((sum, { count }) => sum + count, 0))

  // How many waited when the connection came back, until it is said what became of them.
  const wasOnline = useRef(isOnline)
  const sending = useRef(0)
  const wasSyncing = useRef(false)
  useEffect(() => {
    if (wasOnline.current !== isOnline) {
      wasOnline.current = isOnline
      sending.current = isOnline ? pendingMutationCount : 0
      if (isOnline) announce(pendingMutationCount > 0 ? `Online again. Sending ${pendingMutationCount} ${pendingMutationCount === 1 ? 'change' : 'changes'}.` : 'Online again.')
    }
    if (syncInProgress) {
      wasSyncing.current = true
      return
    }
    if (!wasSyncing.current) return
    wasSyncing.current = false
    // What a person has to decide on is said by its prompt; what is tried again, once sent.
    if (sending.current > 0 && pendingMutationCount === 0) {
      sending.current = 0
      announce('Nothing is left to send.')
    }
  }, [isOnline, pendingMutationCount, syncInProgress])

  if (isOnline && pendingMutationCount === 0) return null

  const changes = pendingMutationCount === 1 ? 'change' : 'changes'

  let message: string
  if (!isOnline) {
    message =
      pendingMutationCount === 0
        ? 'Offline — not connected'
        : `Offline — ${pendingMutationCount} ${changes} saved on this device, not yet sent`
  } else if (unscoped + dated > 0 && !syncInProgress) {
    // Waiting for a person, not for the network: the prompt in the notification
    // stack asks what to do with them.
    message = `${unscoped + dated} ${unscoped + dated === 1 ? 'change needs' : 'changes need'} a decision before sending`
  } else if (deleted > 0 && deleted === pendingMutationCount && !syncInProgress) {
    // So do those whose graph was deleted (`DeletedGraphPrompt`).
    message = `${deleted} ${deleted === 1 ? 'change waits' : 'changes wait'} for a deleted graph`
  } else if (held > 0 && !syncInProgress) {
    // So do those this key may not send (`HeldPrompt`).
    message = `${held} ${held === 1 ? 'change waits' : 'changes wait'} for another key`
  } else if (syncInProgress) {
    message = `Syncing ${pendingMutationCount} queued ${changes}…`
  } else {
    message = `${pendingMutationCount} queued ${changes} — waiting to sync`
  }

  return (
    <div
      data-testid="offline-indicator"
      data-online={isOnline}
      className={
        isOnline
          ? 'pointer-events-auto w-fit self-end rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 shadow-lg'
          : 'pointer-events-auto w-fit self-end rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 shadow-lg'
      }
    >
      {message}
    </div>
  )
}
