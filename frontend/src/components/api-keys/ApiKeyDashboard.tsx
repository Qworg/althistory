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
import { isOwnKey, ownKeyRisks } from './ownKeyRisks'
import { NewKeyView } from './NewKeyView'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import { KeyListItem } from './KeyListItem'
import { KeyCountSummary } from './KeyCountSummary'
import type { ApiKey, CreateApiKeyRequest, CreateApiKeyResponse, UpdateApiKeyRequest } from '@/types'

const REVOKE_OR_DELETE = 'Revoke keeps the key and its usage history in the list; Delete removes both.'

interface ApiKeyDashboardProps {
  isOpen: boolean
  onClose: () => void
}

export const ApiKeyDashboard: React.FC<ApiKeyDashboardProps> = ({ isOpen, onClose }) => {
  const [view, setView] = useState<'list' | 'create' | 'edit'>('list')
  const [editingKey, setEditingKey] = useState<ApiKey | null>(null)
  const [newKeyResponse, setNewKeyResponse] = useState<CreateApiKeyResponse | null>(null)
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

  const setKeyDialogOpen = useBrowserKeyStore((state) => state.setDialogOpen)
  const refreshOwnKey = useBrowserKeyStore((state) => state.refresh)

  const sendUpdate = useCallback(async (key: ApiKey, request: UpdateApiKeyRequest) => {
    // A failure keeps the form open, with the changes in it.
    if (!(await updateKey(key.id, request))) return
    if (isOwnKey(key)) void refreshOwnKey()
    backToList()
  }, [updateKey, backToList, refreshOwnKey])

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
      <NewKeyView
        isOpen={isOpen}
        created={newKeyResponse}
        onDone={handleCloseNewKey}
        onUsed={() => {
          handleCloseNewKey()
          onClose()
        }}
      />
    )
  }

  const pendingIsOwn = pending !== null && isOwnKey(pending.key)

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
          graphs={graphs}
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
        isOpen={pending !== null && !pendingIsOwn}
        variant={pending?.action === 'revoke' ? 'warning' : 'danger'}
        title={pending?.action === 'revoke' ? `Revoke “${pending.key.name}”?` : `Delete “${pending?.key.name ?? ''}”?`}
        message={
          pending?.action === 'revoke'
            ? `Are you sure you want to revoke this API key? Requests made with it are refused from now on. This action cannot be undone. ${REVOKE_OR_DELETE}`
            : `Are you sure you want to permanently delete this API key? This action cannot be undone. ${REVOKE_OR_DELETE}`
        }
        confirmLabel={pending?.action === 'revoke' ? 'Revoke key' : 'Delete key'}
        loadingLabel={pending?.action === 'revoke' ? 'Revoking…' : 'Deleting…'}
        onConfirm={handleConfirm}
        onCancel={() => setPending(null)}
        isLoading={isRevoking || isDeleting}
      />

      {/* The server refuses this for the key that asks, so that nobody shuts themselves out. */}
      <ConfirmDialog
        isOpen={pendingIsOwn}
        variant="warning"
        title={`“${pending?.key.name ?? ''}” is the key this browser uses`}
        message={`${pending?.action === 'revoke' ? 'Revoking' : 'Deleting'} it would stop this page from working, so the server doesn’t allow it from here. Have this browser use another key with Admin first; then come back and ${pending?.action ?? ''} this one.`}
        confirmLabel="Use another key…"
        cancelLabel="Keep it"
        onConfirm={() => {
          setPending(null)
          onClose()
          setKeyDialogOpen(true)
        }}
        onCancel={() => setPending(null)}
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
  graphs: ReadonlyArray<{ id: string; name: string }>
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
  graphs,
  isLoading,
  error,
  onRetry,
  onEdit,
  onRevoke,
  onDelete,
  isRevoking,
  isDeleting
}) => {
  const graphNames = useMemo(() => new Map(graphs.map((graph) => [graph.id, graph.name])), [graphs])
  const keyNames = useMemo(() => new Map(keys.map((key) => [key.id, key.name])), [keys])
  // Read again when the server has said which key this browser's is.
  useBrowserKeyStore((state) => state.info)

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
          isOwn={isOwnKey(key)}
          graphNames={graphNames}
          madeWith={key.createdBy ? keyNames.get(key.createdBy) : undefined}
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
