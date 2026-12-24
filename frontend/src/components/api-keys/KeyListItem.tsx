/**
 * KeyListItem -- a single API key in the dashboard list.
 *
 * Presentational: the key, the revoke/delete callbacks and the in-flight
 * flags of the surrounding mutations are handed in by the parent.
 */

import { memo, useState } from 'react'
import type { ApiKey } from '@/types'
import { PERMISSION_LABELS } from './permissions'
import { KeyUsagePanel } from './KeyUsagePanel'
import { keyMoment } from './expiry'
import { opensEveryGraph } from '@/hooks/useKeyAccess'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'

export interface KeyListItemProps {
  /** The key to render. */
  readonly apiKey: ApiKey
  /** Whether this is the key the browser itself sends. */
  readonly isOwn?: boolean
  /** The graphs' names by id, for the graphs the key is limited to. */
  readonly graphNames?: ReadonlyMap<string, string>
  /** The name of the key that made this one, where it is known. */
  readonly madeWith?: string
  /** Called with the key id when the user asks to edit the key. */
  readonly onEdit?: (id: string) => void
  /** Called with the key id when the user asks to revoke the key. */
  readonly onRevoke: (id: string) => void
  /** Called with the key id when the user asks to delete the key. */
  readonly onDelete: (id: string) => void
  /** Whether a revoke request is in flight. */
  readonly isRevoking: boolean
  /** Whether a delete request is in flight. */
  readonly isDeleting: boolean
}

/** The graphs a key may use, by name; a long list is cut short. */
function graphsText(allowed: ApiKey['allowedGraphs'], names?: ReadonlyMap<string, string>): string {
  if (allowed === '*') return 'All graphs'
  // A key stored by an earlier version may hold one id as a string.
  const ids: string[] = Array.isArray(allowed) ? allowed : typeof allowed === 'string' ? [allowed] : []
  if (ids.length === 0) return 'No graphs'
  const shown = ids.slice(0, 4).map((id) => names?.get(id) ?? `${id} (not in the list)`)
  return ids.length > 4 ? `${shown.join(', ')} and ${ids.length - 4} more` : shown.join(', ')
}

function limitsText({ requestsPerMinute, requestsPerHour, requestsPerDay }: ApiKey['rateLimit']): string {
  const each = (n: number, per: string) => `${typeof n === 'number' ? n.toLocaleString() : '?'} ${per}`
  return [each(requestsPerMinute, 'a minute'), each(requestsPerHour, 'an hour'), each(requestsPerDay, 'a day')].join(' · ')
}

export const KeyListItem = memo(function KeyListItem({
  apiKey,
  isOwn = false,
  graphNames,
  madeWith,
  onEdit,
  onRevoke,
  onDelete,
  isRevoking,
  isDeleting,
}: KeyListItemProps) {
  const [showUsage, setShowUsage] = useState(false)
  // A key limited to certain graphs is not shown the keys that reach further.
  const seesEveryKey = useBrowserKeyStore((state) => opensEveryGraph(state.info))
  const isExpired = apiKey.expiresAt && new Date(apiKey.expiresAt) < new Date()
  const statusColor = !apiKey.isActive
    ? 'bg-subtle text-ink-secondary'
    : isExpired
      ? 'bg-danger/10 text-danger'
      : 'bg-success/10 text-success'
  const statusText = !apiKey.isActive
    ? 'Revoked'
    : isExpired
      ? 'Expired'
      : 'Active'

  return (
    <div className="border border-line rounded-lg p-4 hover:border-line transition-colors">
      <div className="flex flex-wrap justify-between items-start gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="min-w-0 break-words font-medium text-ink">{apiKey.name}</h4>
            <span className={`px-2 py-0.5 text-xs rounded-full ${statusColor}`}>
              {statusText}
            </span>
            {isOwn && <span className="px-2 py-0.5 text-xs rounded-full bg-selected/10 text-ink">This browser’s key</span>}
            {apiKey.rateLimitExempt && <span className="px-2 py-0.5 text-xs rounded-full bg-subtle text-ink-secondary">Server’s own key</span>}
          </div>
          <p className="text-sm font-mono text-ink-muted">{apiKey.keyPrefix}...</p>
        </div>

        <div className="flex gap-2">
          <button
            onClick={() => setShowUsage((open) => !open)}
            className="px-3 py-1 text-sm text-ink-secondary hover:bg-subtle rounded-md transition-colors"
            aria-expanded={showUsage}
          >
            {showUsage ? 'Hide usage' : 'Usage'}
          </button>
          {onEdit && apiKey.isActive && (
            <button
              type="button"
              onClick={() => onEdit(apiKey.id)}
              aria-label={`Edit ${apiKey.name}`}
              className="px-3 py-1 text-sm text-ink-secondary hover:bg-subtle rounded-md transition-colors"
            >
              Edit
            </button>
          )}
          {apiKey.isActive && !isExpired && (
            <button
              onClick={() => onRevoke(apiKey.id)}
              disabled={isRevoking}
              className="px-3 py-1 text-sm text-warning hover:bg-warning/10 rounded-md transition-colors disabled:opacity-50"
            >
              Revoke
            </button>
          )}
          <button
            onClick={() => onDelete(apiKey.id)}
            disabled={isDeleting}
            className="px-3 py-1 text-sm text-danger hover:bg-danger/10 rounded-md transition-colors disabled:opacity-50"
          >
            Delete
          </button>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap gap-1">
        {apiKey.permissions.slice(0, 5).map((perm) => (
          <span key={perm} className="px-2 py-0.5 text-xs bg-subtle text-ink-secondary rounded">
            {PERMISSION_LABELS[perm]}
          </span>
        ))}
        {apiKey.permissions.length > 5 && (
          <span className="px-2 py-0.5 text-xs bg-subtle text-ink-secondary rounded">
            +{apiKey.permissions.length - 5} more
          </span>
        )}
      </div>

      <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
        <dt className="text-ink-muted">Graphs</dt>
        <dd className="break-words text-ink-secondary">{graphsText(apiKey.allowedGraphs, graphNames)}</dd>
        <dt className="text-ink-muted">Limits</dt>
        <dd className="text-ink-secondary">{apiKey.rateLimitExempt ? 'None' : limitsText(apiKey.rateLimit)}</dd>
        {apiKey.createdBy && (
          <>
            <dt className="text-ink-muted">Made with</dt>
            <dd className="break-words text-ink-secondary">{madeWith ?? (seesEveryKey ? 'A key that is no longer in the list' : 'A key this one can’t see')}</dd>
          </>
        )}
      </dl>

      {showUsage && <KeyUsagePanel keyId={apiKey.id} />}

      <div className="mt-2 flex flex-wrap gap-x-4 text-xs text-ink-muted">
        <span>Created: {new Date(apiKey.createdAt).toLocaleDateString()}</span>
        {apiKey.lastUsedAt && (
          <span>Last used: {new Date(apiKey.lastUsedAt).toLocaleDateString()}</span>
        )}
        {apiKey.expiresAt && (
          <span>{isExpired ? 'Expired' : 'Expires'}: {keyMoment(apiKey.expiresAt)}</span>
        )}
        {apiKey.revokedAt && <span>Revoked: {keyMoment(apiKey.revokedAt)}</span>}
      </div>
    </div>
  )
})

export default KeyListItem
