/**
 * API Key Dashboard Modal
 * Admin interface for managing API keys.
 *
 * This component is the composition root of the feature: it owns the modal
 * chrome and the view switching, while the extracted units own the rest --
 * `useApiKeyDashboard` (the dashboard's data access), `CreateKeyModal` (the
 * create form), `KeyListItem` (a key in the list) and `KeyCountSummary` (the
 * key counters in the footer).
 *
 * The design's four names are `useApiKeys`, `CreateKeyModal`, `KeyListItem`
 * and `KeyUsageStats`. One of them is used here under a name that describes
 * what it does: the design's `useApiKeys` is the lower-level hook in
 * `@/hooks/useApiKeys`, which still owns the queries and the invalidation.
 * The design's `KeyUsageStats` is the per-key usage view (Req 20.4); it is
 * `KeyUsageStats` too, and the footer counter -- which is not a usage view --
 * is `KeyCountSummary`.
 */

import { LoadFailed } from '@/components/ui/LoadFailed'
import React, { useState, useCallback, useMemo } from 'react'
import { ModalBase } from '@/components/modals/ModalBase'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { useGraphs } from '@/hooks/useGraphs'
import { useApiKeyDashboard } from './useApiKeyDashboard'
import { CreateKeyModal } from './CreateKeyModal'
import { KeyForm } from './KeyForm'
import { useApiKeyUsage } from '@/hooks/useApiKeys'
import { ownKeyRisks } from './ownKeyRisks'
import { KeyListItem } from './KeyListItem'
import { KeyCountSummary } from './KeyCountSummary'
import type { ApiKey, CreateApiKeyRequest, CreateApiKeyResponse, UpdateApiKeyRequest } from '@/types'

interface ApiKeyDashboardProps {
  isOpen: boolean
  onClose: () => void
}

export const ApiKeyDashboard: React.FC<ApiKeyDashboardProps> = ({ isOpen, onClose }) => {
  const [view, setView] = useState<'list' | 'create' | 'edit'>('list')
  const [editingKey, setEditingKey] = useState<ApiKey | null>(null)
  const [newKeyResponse, setNewKeyResponse] = useState<CreateApiKeyResponse | null>(null)
  const [copiedKey, setCopiedKey] = useState(false)
  // Revoke and delete ask first, in the app's own dialog (not window.confirm).
  const [pending, setPending] = useState<{ action: 'revoke' | 'delete'; key: ApiKey } | null>(null)

  // The graphs a key can be limited to.
  const { data: graphsData } = useGraphs()
  const graphs = useMemo(
    () => (graphsData?.graphs ?? []).map((g) => ({ id: g.id, name: g.name })),
    [graphsData]
  )

  const {
    keys,
    stats,
    isLoading,
    error,
    reload,
    isCreating,
    isRevoking,
    isDeleting,
    isUpdating,
    createKey,
    updateKey,
    revokeKey,
    deleteKey,
  } = useApiKeyDashboard()

  const handleCreateKey = useCallback(async (request: CreateApiKeyRequest) => {
    const response = await createKey(request)
    if (response) {
      setNewKeyResponse(response)
    }
  }, [createKey])

  const handleCopyKey = useCallback(async () => {
    if (newKeyResponse?.key) {
      await navigator.clipboard.writeText(newKeyResponse.key)
      setCopiedKey(true)
      setTimeout(() => setCopiedKey(false), 2000)
    }
  }, [newKeyResponse])

  const handleCloseNewKey = useCallback(() => {
    setNewKeyResponse(null)
    setView('list')
  }, [])

  const askToRevoke = useCallback((id: string) => {
    const key = keys.find((k) => k.id === id)
    if (key) setPending({ action: 'revoke', key })
  }, [keys])

  const askToDelete = useCallback((id: string) => {
    const key = keys.find((k) => k.id === id)
    if (key) setPending({ action: 'delete', key })
  }, [keys])

  const handleConfirm = useCallback(async () => {
    if (!pending) return
    if (pending.action === 'revoke') await revokeKey(pending.key.id)
    else await deleteKey(pending.key.id)
    setPending(null)
  }, [pending, revokeKey, deleteKey])

  const handleEdit = useCallback((id: string) => {
    const key = keys.find((k) => k.id === id)
    if (!key) return
    setEditingKey(key)
    setView('edit')
  }, [keys])

  const backToList = useCallback(() => {
    setEditingKey(null)
    setView('list')
  }, [])

  const sendUpdate = useCallback(async (key: ApiKey, request: UpdateApiKeyRequest) => {
    // A failure keeps the form open, with the changes in it.
    if (await updateKey(key.id, request)) backToList()
  }, [updateKey, backToList])

  // A change that could shut this browser out: taking admin from the key it
  // is using (then it cannot manage keys) or narrowing that key's graphs
  // (then the open graph may refuse it). Asked again before it is sent.
  const [riskyUpdate, setRiskyUpdate] = useState<{ key: ApiKey; request: UpdateApiKeyRequest; risks: string[] } | null>(null)

  const handleUpdate = useCallback(async (request: UpdateApiKeyRequest) => {
    if (!editingKey) return
    // Nothing changed: nothing to send.
    if (Object.keys(request).length === 0) {
      backToList()
      return
    }
    const risks = ownKeyRisks(editingKey, request)
    if (risks.length > 0) {
      setRiskyUpdate({ key: editingKey, request, risks })
      return
    }
    await sendUpdate(editingKey, request)
  }, [editingKey, backToList, sendUpdate])

  const confirmRiskyUpdate = useCallback(async () => {
    if (!riskyUpdate) return
    await sendUpdate(riskyUpdate.key, riskyUpdate.request)
    setRiskyUpdate(null)
  }, [riskyUpdate, sendUpdate])

  // The server's own key (ADMIN_API_KEY) is exempt from rate limits; its
  // usage says so.
  const { data: editingUsage } = useApiKeyUsage(view === 'edit' && editingKey ? editingKey.id : '')

  // Show new key response
  if (newKeyResponse) {
    return (
      <ModalBase
        isOpen={isOpen}
        onClose={handleCloseNewKey}
        title="API Key Created"
        size="lg"
        closeOnBackdrop={false}
      >
        <div className="space-y-4">
          <div className="bg-warning/10 border border-warning/30 rounded-lg p-4">
            <div className="flex items-start">
              <svg aria-hidden="true" className="w-5 h-5 text-warning mt-0.5 mr-2 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
              </svg>
              <div>
                <h4 className="text-ink font-medium">Save this key now!</h4>
                <p className="text-ink-secondary text-sm mt-1">
                  This is the only time you'll see the full API key. Copy it and store it securely.
                </p>
              </div>
            </div>
          </div>

          <div className="space-y-2">
            <label htmlFor="new-api-key-value" className="block text-sm font-medium text-ink-secondary">API Key</label>
            <div className="flex gap-2">
              <input
                type="text"
                id="new-api-key-value"
                readOnly
                value={newKeyResponse.key}
                className="flex-1 px-3 py-2 bg-subtle border border-line rounded-md font-mono text-sm"
              />
              <button
                onClick={handleCopyKey}
                className="px-4 py-2 bg-baseline text-on-accent rounded-md hover:bg-baseline/90 transition-colors"
              >
                {copiedKey ? 'Copied!' : 'Copy'}
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4 text-sm">
            <div>
              <span className="text-ink-muted">Name:</span>
              <span className="ml-2 font-medium">{newKeyResponse.name}</span>
            </div>
            <div>
              <span className="text-ink-muted">Prefix:</span>
              <span className="ml-2 font-mono">{newKeyResponse.keyPrefix}</span>
            </div>
          </div>

          <div className="flex justify-end pt-4">
            <button
              onClick={handleCloseNewKey}
              className="px-4 py-2 bg-line text-ink rounded-md hover:bg-line transition-colors"
            >
              Done
            </button>
          </div>
        </div>
      </ModalBase>
    )
  }

  return (
    <ModalBase
      isOpen={isOpen}
      onClose={onClose}
      title="API Key Management"
      size="3xl"
      footer={
        <div className="flex justify-between items-center">
          <KeyCountSummary stats={stats} />
          <div className="flex gap-2">
            {view !== 'list' ? (
              <button
                type="button"
                onClick={backToList}
                className="px-4 py-2 text-ink-secondary hover:text-ink"
              >
                Cancel
              </button>
            ) : (
              <button
                onClick={() => setView('create')}
                className="px-4 py-2 bg-baseline text-on-accent rounded-md hover:bg-baseline/90 transition-colors"
              >
                Create New Key
              </button>
            )}
          </div>
        </div>
      }
    >
      {view === 'create' ? (
        <CreateKeyModal
          onCreate={handleCreateKey}
          isLoading={isCreating}
          graphs={graphs}
        />
      ) : view === 'edit' && editingKey ? (
        <div className="space-y-4">
          <h3 className="font-display text-lg font-semibold text-ink">
            Edit <span className="font-mono-code text-base">{editingKey.keyPrefix}…</span>
          </h3>
          <KeyForm
            key={editingKey.id}
            mode="edit"
            apiKey={editingKey}
            graphs={graphs}
            onSubmit={handleUpdate}
            isLoading={isUpdating}
            rateLimitExempt={editingUsage?.rateLimitExempt === true}
          />
        </div>
      ) : (
        <KeyList
          keys={keys}
          isLoading={isLoading}
          error={error}
          onRetry={() => reload()}
          onEdit={handleEdit}
          onRevoke={askToRevoke}
          onDelete={askToDelete}
          isRevoking={isRevoking}
          isDeleting={isDeleting}
        />
      )}

      <ConfirmDialog
        isOpen={pending !== null}
        variant={pending?.action === 'revoke' ? 'warning' : 'danger'}
        title={pending?.action === 'revoke' ? `Revoke “${pending.key.name}”?` : `Delete “${pending?.key.name ?? ''}”?`}
        message={
          pending?.action === 'revoke'
            ? 'Are you sure you want to revoke this API key? Requests made with it are refused from now on. This action cannot be undone.'
            : 'Are you sure you want to permanently delete this API key? This action cannot be undone.'
        }
        confirmLabel={pending?.action === 'revoke' ? 'Revoke key' : 'Delete key'}
        loadingLabel={pending?.action === 'revoke' ? 'Revoking…' : 'Deleting…'}
        onConfirm={handleConfirm}
        onCancel={() => setPending(null)}
        isLoading={isRevoking || isDeleting}
      />

      <ConfirmDialog
        isOpen={riskyUpdate !== null}
        variant="warning"
        title="Change the key this browser uses?"
        message={
          riskyUpdate
            ? `“${riskyUpdate.key.name}” is the key this browser is signed in with. ${riskyUpdate.risks.join(' ')} Save anyway?`
            : ''
        }
        confirmLabel="Save anyway"
        loadingLabel="Saving…"
        onConfirm={confirmRiskyUpdate}
        onCancel={() => setRiskyUpdate(null)}
        isLoading={isUpdating}
      />
    </ModalBase>
  )
}

interface KeyListProps {
  keys: ApiKey[]
  isLoading: boolean
  error: Error | null
  onRetry: () => void
  onEdit: (id: string) => void
  onRevoke: (id: string) => void
  onDelete: (id: string) => void
  isRevoking: boolean
  isDeleting: boolean
}

const KeyList: React.FC<KeyListProps> = ({
  keys,
  isLoading,
  error,
  onRetry,
  onEdit,
  onRevoke,
  onDelete,
  isRevoking,
  isDeleting
}) => {
  if (isLoading) {
    return (
      <div className="flex justify-center items-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-baseline"></div>
      </div>
    )
  }

  if (error) {
    return (
      <LoadFailed what="the API keys" error={error} onRetry={onRetry} />
    )
  }

  if (keys.length === 0) {
    return (
      <div className="text-center py-12">
        <svg className="w-12 h-12 text-ink-muted mx-auto mb-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z" />
        </svg>
        <p className="text-ink-secondary">No API keys yet</p>
        <p className="text-sm text-ink-muted mt-1">Create your first API key to get started</p>
      </div>
    )
  }

  return (
    <div className="space-y-3">
      {keys.map((key) => (
        <KeyListItem
          key={key.id}
          apiKey={key}
          onEdit={onEdit}
          onRevoke={onRevoke}
          onDelete={onDelete}
          isRevoking={isRevoking}
          isDeleting={isDeleting}
        />
      ))}
    </div>
  )
}

export default ApiKeyDashboard
