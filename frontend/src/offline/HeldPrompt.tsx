import { useState } from 'react'
import { useGlobalStore } from '@/stores/globalStore'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import { discardHeldMutations, retryHeldMutations } from './offlineSync'
import { countOfChanges } from './queuedChange'

/**
 * Saved changes this browser's key may not send. They wait here for another
 * key, or for the person to give them up; they used to be thrown away (#178).
 * It renders inside the notification stack, as {@link UnscopedPrompt} does.
 */
export function HeldPrompt() {
  const held = useGlobalStore((state) => state.heldMutations)
  return held === null ? null : <PromptBody {...held} />
}

function PromptBody({ count, reason }: { count: number; reason: string }) {
  const openKeyDialog = useBrowserKeyStore((state) => state.setDialogOpen)
  const [confirming, setConfirming] = useState(false)

  const button =
    'rounded-md px-3 py-1.5 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-selected focus-visible:ring-offset-2'
  const quiet = `${button} border border-line text-ink hover:bg-subtle`

  return (
    <div
      role="group"
      aria-label="Changes this key can’t send"
      data-testid="held-prompt"
      className="pointer-events-auto rounded-lg border border-line bg-card px-4 py-3 text-sm text-ink shadow-lg"
    >
      <p>
        {countOfChanges(count)} saved on this device {count === 1 ? 'was' : 'were'} not sent. {reason}{' '}
        {count === 1 ? 'It stays' : 'They stay'} here until you use another key or discard {count === 1 ? 'it' : 'them'}.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        {confirming ? (
          <>
            <button
              type="button"
              onClick={() => {
                setConfirming(false)
                discardHeldMutations()
                // As in UnscopedPrompt: the prompt is gone, so focus goes to the page.
                document.getElementById('main-view')?.focus({ preventScroll: true })
              }}
              className={`${button} border border-danger bg-danger/10 text-danger hover:bg-danger/20`}
            >
              Discard {countOfChanges(count)}?
            </button>
            <button type="button" onClick={() => setConfirming(false)} className={quiet}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <button type="button" onClick={() => openKeyDialog(true)} className={`${button} bg-ink text-canvas hover:opacity-90`}>
              Use another key
            </button>
            <button type="button" onClick={retryHeldMutations} className={quiet}>
              Try again
            </button>
            <button type="button" onClick={() => setConfirming(true)} className={quiet}>
              Discard
            </button>
          </>
        )}
      </div>
    </div>
  )
}
