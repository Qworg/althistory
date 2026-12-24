import { memo, useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { apiClient, storeApiKey } from '@/services/api'
import { currentApiKey } from '@/services/currentApiKey'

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

/** Why a key could not be taken, or null when it can be. */
async function problemWith(key: string): Promise<string | null> {
  try {
    await apiClient.keys.check(key)
    return null
  } catch (error) {
    const { status, message } = error as { status?: number; message?: string }
    if (status === 401) {
      return 'The server did not accept that key, so it was not saved. Check that all of it was pasted, and that it has not been revoked or expired.'
    }
    // Any other answer is not about the key: an older server without this route.
    if (status !== undefined && status > 0 && status < 500 && status !== 429) return null
    return `The key could not be checked, so it was not saved. ${message ?? ''}`.trim()
  }
}

/** Takes an API key for this browser, once the server has accepted it. */
export const KeyEntryForm = memo(function KeyEntryForm({ keepView = false, onUsed }: KeyEntryFormProps) {
  const queryClient = useQueryClient()
  const [key, setKey] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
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
      const problem = await problemWith(trimmed)
      if (!open.current) return
      setChecking(false)
      if (problem) {
        setError(problem)
        return
      }
      if (currentApiKey() !== before) {
        setError('This browser’s key was changed while this one was checked, so this one was not saved. Press “Use this key” again to use it instead.')
        return
      }
      storeApiKey(trimmed)
      setKey('')
      void (keepView ? queryClient.invalidateQueries() : queryClient.resetQueries())
      onUsed?.()
    },
    [checking, key, keepView, onUsed, queryClient]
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
          onChange={(event) => setKey(event.target.value)}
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
          {checking ? 'Checking…' : 'Use this key'}
        </button>
      </div>
      {error && (
        <p id={errorId} role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      )}
      <p id={hintId} className="mt-3 text-xs text-ink-muted">
        The key stays in this browser. Someone with an admin key makes keys in Settings, under API Keys.
      </p>
    </form>
  )
})
