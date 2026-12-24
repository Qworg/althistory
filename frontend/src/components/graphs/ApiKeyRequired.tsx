import { memo } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { forgetStoredApiKey, type ApiAccessProblem } from '@/services/api'
import { currentApiKeyPrefix, currentKeySource, hasBuiltInKey } from '@/services/currentApiKey'
import { waitingForAKey } from '@/offline/queuedChange'
import { KeyEntryForm } from '@/components/api-keys/KeyEntryForm'

/**
 * Stands in for the view when the server refuses this browser.
 *
 * Without this, a 401 on the graph list read as "No active graphs found" while
 * unscoped entity reads still drew a history underneath: the UI said there was
 * nothing while showing something. The real problem is the key, so the view
 * names it and takes one.
 */
const COPY: Record<ApiAccessProblem, { heading: string; body: string }> = {
  missing: {
    heading: 'This workspace needs an API key',
    body: 'The server requires a key and this browser has not sent one. Paste a key to open your graphs.',
  },
  rejected: {
    heading: 'The server did not accept this browser’s key',
    body: 'It may have been revoked, expired or mistyped. Paste a current key to continue.',
  },
  forbidden: {
    heading: 'This key can’t read graphs',
    body: 'The server accepted the key but it lacks read:graphs. Paste a key that has it, along with read:events, read:arcs and read:relationships to see the history.',
  },
}

export const ApiKeyRequired = memo(function ApiKeyRequired({ problem }: { problem: ApiAccessProblem }) {
  const { heading, body } = COPY[problem]
  const prefix = currentApiKeyPrefix()

  return (
    <section
      aria-labelledby="api-key-heading"
      className="mx-auto max-w-xl rounded-lg border border-line bg-card p-6 shadow-sm"
    >
      <h2 id="api-key-heading" className="font-display text-2xl font-semibold text-ink text-balance">
        {heading}
      </h2>
      <p className="mt-1 text-sm text-ink-secondary">
        {body}
        {problem !== 'missing' && prefix && (
          <>
            {' '}
            It starts with <code className="font-mono-code text-ink">{prefix}</code>.
          </>
        )}
      </p>
      <div className="mt-5">
        <KeyEntryForm />
      </div>
      <BuiltInKeyOffer />
    </section>
  )
})

/**
 * Offers the key the app was built with, in place of this browser's own. Only
 * ever a choice: it used to take over by itself, and the person went on as
 * someone else without being told (#178).
 */
export function BuiltInKeyOffer({ onUsed }: { onUsed?: () => void }) {
  const queryClient = useQueryClient()
  if (currentKeySource() !== 'stored' || !hasBuiltInKey()) return null
  return (
    <div className="mt-5 border-t border-line pt-4 text-sm text-ink-secondary">
      <p>This app also has a key built in, which may be allowed more or less than yours.{waitingForAKey()}</p>
      <button
        type="button"
        onClick={() => {
          forgetStoredApiKey()
          void queryClient.resetQueries()
          onUsed?.()
        }}
        className="mt-2 rounded-md border border-line px-3 py-1.5 text-sm font-medium text-ink hover:bg-subtle focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
      >
        Forget my key and use the built-in one
      </button>
    </div>
  )
}
