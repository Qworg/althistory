/**
 * The one time a new key is shown in full. It is asked about before it goes:
 * closing without having copied it would lose it (#178).
 */

import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ModalBase } from '@/components/modals/ModalBase'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { storeApiKey } from '@/services/api'
import { currentKeySource } from '@/services/currentApiKey'
import { getQueuedMutations } from '@/offline/mutationQueue'
import { cannotSend } from '@/offline/queuedChange'
import type { CreateApiKeyResponse } from '@/types'

interface NewKeyViewProps {
  isOpen: boolean
  created: CreateApiKeyResponse
  /** Closed for good: the key is not shown again. */
  onDone: () => void
  /** This browser now sends the key. */
  onUsed: () => void
}

export function NewKeyView({ isOpen, created, onDone, onUsed }: NewKeyViewProps) {
  const queryClient = useQueryClient()
  const [copied, setCopied] = useState(false)
  const [justCopied, setJustCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const [asking, setAsking] = useState<'close' | 'use' | null>(null)
  const field = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!justCopied) return
    const timer = setTimeout(() => setJustCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [justCopied])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(created.key)
      setCopied(true)
      setJustCopied(true)
      setCopyFailed(false)
    } catch {
      // No clipboard outside https and localhost, or not allowed: copy by hand.
      setCopyFailed(true)
      field.current?.focus()
      field.current?.select()
    }
  }

  const waiting = asking === 'use' ? cannotSend(created, getQueuedMutations()) : null

  const useHere = () => {
    storeApiKey(created.key)
    void queryClient.resetQueries()
    onUsed()
  }

  return (
    <ModalBase isOpen={isOpen} onClose={() => setAsking('close')} title="API Key Created" size="lg" closeOnBackdrop={false}>
      <div className="space-y-4">
        <div className="rounded-lg border border-warning/30 bg-warning/10 p-4">
          <h4 className="font-medium text-ink">Save this key now</h4>
          <p className="mt-1 text-sm text-ink-secondary">
            This is the only time you'll see the full API key. Copy it and store it securely.
          </p>
        </div>

        <div className="space-y-2">
          <label htmlFor="new-api-key-value" className="block text-sm font-medium text-ink-secondary">API Key</label>
          <div className="flex gap-2">
            <input
              ref={field}
              type="text"
              id="new-api-key-value"
              readOnly
              value={created.key}
              onCopy={() => setCopied(true)}
              className="min-w-0 flex-1 rounded-md border border-line bg-subtle px-3 py-2 font-mono-code text-sm"
            />
            <button
              type="button"
              onClick={() => void copy()}
              className="rounded-md bg-baseline px-4 py-2 text-on-accent transition-colors hover:bg-baseline/90"
            >
              {justCopied ? 'Copied!' : 'Copy'}
            </button>
          </div>
          {copyFailed && (
            <p role="alert" className="text-sm text-danger">
              The browser did not allow copying. The key is selected: copy it with the keyboard or the menu.
            </p>
          )}
        </div>

        <dl className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="inline text-ink-muted">Name:</dt> <dd className="ml-1 inline break-words font-medium">{created.name}</dd>
          </div>
          <div>
            <dt className="inline text-ink-muted">Prefix:</dt> <dd className="ml-1 inline font-mono-code">{created.keyPrefix}</dd>
          </div>
        </dl>

        <div className="flex flex-wrap justify-end gap-2 pt-4">
          <button
            type="button"
            onClick={() => setAsking('use')}
            className="rounded-md border border-line px-4 py-2 text-ink-secondary transition-colors hover:bg-subtle hover:text-ink"
          >
            Use it in this browser…
          </button>
          <button
            type="button"
            onClick={() => (copied ? onDone() : setAsking('close'))}
            className="rounded-md bg-line px-4 py-2 text-ink transition-colors hover:bg-line"
          >
            Done
          </button>
        </div>
      </div>

      <ConfirmDialog
        isOpen={asking === 'close'}
        variant="warning"
        title="Have you saved the key?"
        message={
          copied
            ? 'It was copied, but it is not shown again after this. Make sure it is stored somewhere safe.'
            : 'It has not been copied, and it is not shown again after this. Without it you would have to make another key.'
        }
        confirmLabel="Close"
        cancelLabel="Back to the key"
        onConfirm={onDone}
        onCancel={() => setAsking(null)}
      />
      <ConfirmDialog
        isOpen={asking === 'use'}
        variant="info"
        title="Use this key in this browser?"
        message={
          (currentKeySource() === 'stored'
            ? 'It takes the place of the key this browser uses now, which is then not kept here: have that one saved if you may want it again. '
            : '') +
          `The app can then do only what “${created.name}” may do, and the new key is not shown again${copied ? '' : '; it has not been copied yet'}.${waiting ? ` ${waiting}` : ''}`
        }
        confirmLabel="Use this key"
        onConfirm={useHere}
        onCancel={() => setAsking(null)}
      />
    </ModalBase>
  )
}
