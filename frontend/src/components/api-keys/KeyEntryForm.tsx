import { memo, useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { apiClient, storeApiKey } from '@/services/api'
import { currentApiKey } from '@/services/currentApiKey'
import { getQueuedMutations } from '@/offline/mutationQueue'
import { cannotSend } from '@/offline/queuedChange'
import type { ApiKey } from '@/types'

interface KeyEntryFormProps {
  /**
   * Keep what is on screen while it is read again with the new key: the app was
   * in use when its key was refused, and a form may be half filled. Otherwise
   * everything is read afresh, since the old key's graphs may not be the new one's.
   */
  keepView?: boolean
  /** Called once the key is in use. */
  onUsed?: () => void
}

/** Why a key could not be taken, or what the server said of it when it can be (null: nothing). */
async function lookUp(key: string): Promise<{ problem: string } | { info: ApiKey | null }> {
  try {
    const info = await apiClient.keys.check(key)
    // An older server, or a stand-in for one, may answer with something else.
    return { info: Array.isArray(info?.permissions) ? info : null }
  } catch (error) {
    const { status, message } = error as { status?: number; message?: string }
    if (status === 401) {
      return {
        problem:
          'The server did not accept that key, so it was not saved. Check that all of it was pasted, and that it has not been revoked or expired.',
      }
    }
    // Any other answer is not about the key: an older server without this route.
    if (status !== undefined && status > 0 && status < 500 && status !== 429) return { info: null }
    return { problem: `The key could not be checked, so it was not saved. ${message ?? ''}`.trim() }
  }
}

/** Takes an API key for this browser, once the server has accepted it. */
export const KeyEntryForm = memo(function KeyEntryForm({ keepView = false, onUsed }: KeyEntryFormProps) {
  const queryClient = useQueryClient()
  const [key, setKey] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  // Saved changes the key may not send: said once, before it is taken.
  const [warning, setWarning] = useState<string | null>(null)
  const inputId = useId()
  const errorId = useId()
  const hintId = useId()
  // Closing the form while the key is checked calls the change off.
  const open = useRef(true)
  useEffect(() => {
    open.current = true
    return () => {
      open.current = false
    }
  }, [])

  const handleSubmit = useCallback(
    async (event: FormEvent) => {
      event.preventDefault()
      if (checking) return
      const trimmed = key.trim()
      if (!trimmed) {
        setError('Paste the key first. It starts with ak_.')
        return
      }
      setError(null)
      setChecking(true)
      const before = currentApiKey()
      const found = await lookUp(trimmed)
      if (!open.current) return
      setChecking(false)
      if ('problem' in found) {
        setError(found.problem)
        return
      }
      if (currentApiKey() !== before) {
        setError('This browser’s key was changed while this one was checked, so this one was not saved. Press “Use this key” again to use it instead.')
        return
      }
      const waiting = found.info && cannotSend(found.info, getQueuedMutations())
      if (waiting && waiting !== warning) {
        setWarning(waiting)
        return
      }
      storeApiKey(trimmed)
      setKey('')
      setWarning(null)
      void (keepView ? queryClient.invalidateQueries() : queryClient.resetQueries())
      onUsed?.()
    },
    [checking, key, keepView, onUsed, queryClient, warning]
  )

  return (
    <form onSubmit={(event) => void handleSubmit(event)} noValidate>
      <label htmlFor={inputId} className="block text-sm font-medium text-ink">
        API key
      </label>
      <div className="mt-1 flex gap-2">
        <input
          id={inputId}
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={key}
          readOnly={checking}
          onChange={(event) => {
            setKey(event.target.value)
            setWarning(null)
          }}
          placeholder="ak_…"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${errorId} ${hintId}` : hintId}
          className="min-w-0 flex-1 rounded-md border border-line bg-card px-3 py-1.5 font-mono-code text-sm text-ink placeholder:text-ink-placeholder focus:border-selected focus:outline-none focus:ring-2 focus:ring-selected/30"
        />
        <button
          type="submit"
          aria-disabled={checking}
          className="shrink-0 rounded-md bg-baseline px-3 py-1.5 text-sm font-medium text-on-accent hover:bg-baseline/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-selected"
        >
          {checking ? 'Checking…' : warning ? 'Use it anyway' : 'Use this key'}
        </button>
      </div>
      {error && (
        <p id={errorId} role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      )}
      {warning && !error && (
        <p role="alert" className="mt-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-ink">
          {warning}
        </p>
      )}
      <p id={hintId} className="mt-3 text-xs text-ink-muted">
        The key stays in this browser. Someone with an admin key makes keys in Settings, under API Keys.
      </p>
    </form>
  )
})
