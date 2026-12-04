/**
 * KeyForm -- the fields of an API key, for creating one and for editing one
 * (Req 20.3): its name, permissions, the graphs it may use and its rate
 * limits, and on create its expiry. The server checks the same rules
 * (`apiKeyRequestError`); they are checked here first so the form can say
 * which field is wrong.
 */

import React, { useId, useMemo, useState } from 'react'
import type { ApiKey, CreateApiKeyRequest, Permission, RateLimitConfig, UpdateApiKeyRequest } from '@/types'
import { PERMISSION_GROUPS, PERMISSION_LABELS } from './permissions'
import { localDateTimeToIso, localDateTimeValue } from './expiry'

type Preset = keyof typeof PERMISSION_GROUPS | 'custom'

/** The request limits offered in the form, in the order shown. */
const LIMIT_FIELDS = [
  { key: 'requestsPerMinute', label: 'Requests per minute' },
  { key: 'requestsPerHour', label: 'Requests per hour' },
  { key: 'requestsPerDay', label: 'Requests per day' },
] as const satisfies ReadonlyArray<{ key: keyof RateLimitConfig; label: string }>

type LimitKey = (typeof LIMIT_FIELDS)[number]['key']

export interface KeyFormGraph {
  readonly id: string
  readonly name: string
}

interface KeyFormBaseProps {
  /** The graphs a key can be limited to. */
  readonly graphs: readonly KeyFormGraph[]
  /** Whether the request is in flight. */
  readonly isLoading: boolean
}

export type KeyFormProps = KeyFormBaseProps &
  (
    | { readonly mode: 'create'; readonly onSubmit: (request: CreateApiKeyRequest) => void; readonly apiKey?: undefined }
    | { readonly mode: 'edit'; readonly apiKey: ApiKey; readonly onSubmit: (request: UpdateApiKeyRequest) => void }
  )

/** The preset a set of permissions is exactly, or custom. */
function presetOf(permissions: readonly Permission[]): Preset {
  for (const [name, group] of Object.entries(PERMISSION_GROUPS) as Array<[keyof typeof PERMISSION_GROUPS, readonly Permission[]]>) {
    if (group.length === permissions.length && group.every((p) => permissions.includes(p))) return name
  }
  return 'custom'
}

function sameSet<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x))
}

/** Why a typed limit cannot be sent, or null. Blank is allowed (the server's default, or unchanged). */
function limitProblem(text: string): string | null {
  if (text.trim() === '') return null
  return /^\d+$/.test(text.trim()) && Number(text) > 0 && Number.isSafeInteger(Number(text))
    ? null
    : 'Give a whole number above 0.'
}

export const KeyForm: React.FC<KeyFormProps> = (props) => {
  const { mode, graphs, isLoading } = props
  const existing = props.apiKey
  const baseId = useId()
  const id = (part: string) => `${baseId}-${part}`

  const [name, setName] = useState(existing?.name ?? '')
  const [preset, setPreset] = useState<Preset>(existing ? presetOf(existing.permissions) : 'readOnly')
  const [customPermissions, setCustomPermissions] = useState<Permission[]>(
    existing && presetOf(existing.permissions) === 'custom' ? [...existing.permissions] : []
  )
  const [graphScope, setGraphScope] = useState<'all' | 'some'>(
    existing && existing.allowedGraphs !== '*' ? 'some' : 'all'
  )
  const [chosenGraphs, setChosenGraphs] = useState<string[]>(
    existing && existing.allowedGraphs !== '*' ? [...existing.allowedGraphs] : []
  )
  const [limits, setLimits] = useState<Record<LimitKey, string>>(() => ({
    requestsPerMinute: existing ? String(existing.rateLimit.requestsPerMinute) : '',
    requestsPerHour: existing ? String(existing.rateLimit.requestsPerHour) : '',
    requestsPerDay: existing ? String(existing.rateLimit.requestsPerDay) : '',
  }))
  const [expiresAt, setExpiresAt] = useState('')
  const [submitted, setSubmitted] = useState(false)

  // A key may name a graph that is not in the list (deleted, or not loaded):
  // it is still offered, checked, so saving does not drop it unseen.
  const graphOptions = useMemo(() => {
    const listed = graphs.map((g) => ({ id: g.id, name: g.name }))
    const unknown = (existing && existing.allowedGraphs !== '*' ? existing.allowedGraphs : [])
      .filter((graphId) => !graphs.some((g) => g.id === graphId))
      .map((graphId) => ({ id: graphId, name: `Graph ${graphId} (not in the list)` }))
    return [...listed, ...unknown]
  }, [graphs, existing])

  const permissions: Permission[] = preset === 'custom' ? customPermissions : [...PERMISSION_GROUPS[preset]]
  const limitErrors = Object.fromEntries(LIMIT_FIELDS.map(({ key }) => [key, limitProblem(limits[key])])) as Record<LimitKey, string | null>
  const graphsError = graphScope === 'some' && chosenGraphs.length === 0 ? 'Choose at least one graph, or allow all graphs.' : null
  const expiry = expiresAt ? localDateTimeToIso(expiresAt) : null
  const expiryError = expiresAt && expiry === null ? 'Give a date and time.' : null
  const invalid =
    !name.trim() ||
    permissions.length === 0 ||
    graphsError !== null ||
    expiryError !== null ||
    LIMIT_FIELDS.some(({ key }) => limitErrors[key] !== null)

  const togglePermission = (permission: Permission) => {
    setCustomPermissions((prev) => (prev.includes(permission) ? prev.filter((p) => p !== permission) : [...prev, permission]))
  }
  const toggleGraph = (graphId: string) => {
    setChosenGraphs((prev) => (prev.includes(graphId) ? prev.filter((g) => g !== graphId) : [...prev, graphId]))
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    setSubmitted(true)
    if (invalid || isLoading) return

    const allowedGraphs: string[] | '*' = graphScope === 'all' ? '*' : [...chosenGraphs]
    // Only the limits typed in; a blank one keeps the default (create) or the
    // key's own (edit).
    const rateLimit: Partial<RateLimitConfig> = {}
    for (const { key } of LIMIT_FIELDS) {
      if (limits[key].trim() !== '') rateLimit[key] = Number(limits[key])
    }

    if (props.mode === 'create') {
      props.onSubmit({
        name: name.trim(),
        permissions: [...permissions],
        ...(allowedGraphs !== '*' ? { allowedGraphs } : {}),
        ...(Object.keys(rateLimit).length > 0 ? { rateLimit } : {}),
        expiresAt: expiry ?? undefined,
      })
      return
    }

    // Edit: only what changed, so a key's other fields are left as they are.
    const key = props.apiKey
    const changedLimits = Object.fromEntries(
      Object.entries(rateLimit).filter(([field, value]) => key.rateLimit[field as LimitKey] !== value)
    ) as Partial<RateLimitConfig>
    const graphsChanged =
      allowedGraphs === '*' ? key.allowedGraphs !== '*' : key.allowedGraphs === '*' || !sameSet(allowedGraphs, key.allowedGraphs)
    props.onSubmit({
      ...(name.trim() !== key.name ? { name: name.trim() } : {}),
      ...(!sameSet(permissions, key.permissions) ? { permissions: [...permissions] } : {}),
      ...(graphsChanged ? { allowedGraphs } : {}),
      ...(Object.keys(changedLimits).length > 0 ? { rateLimit: changedLimits } : {}),
    })
  }

  const fieldClass =
    'w-full px-3 py-2 border border-line bg-card text-ink rounded-md focus:ring-2 focus:ring-selected focus:border-selected'
  const errorClass = 'mt-1 text-xs text-danger'

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-6">
      <div>
        <label htmlFor={id('name')} className="block text-sm font-medium text-ink-secondary mb-1">
          Key name <span aria-hidden="true">*</span>
        </label>
        <input
          id={id('name')}
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g., Production API Key"
          required
          aria-required="true"
          className={fieldClass}
        />
      </div>

      <fieldset>
        <legend className="block text-sm font-medium text-ink-secondary mb-2">Permissions</legend>
        <div className="space-y-2">
          <label htmlFor={id('preset')} className="sr-only">
            Permission set
          </label>
          <select
            id={id('preset')}
            value={preset}
            onChange={(e) => {
              const next = e.target.value as Preset
              // Custom starts from what the preset held, to adjust.
              if (next === 'custom' && preset !== 'custom' && mode === 'edit') setCustomPermissions([...permissions])
              setPreset(next)
            }}
            className={fieldClass}
          >
            <option value="readOnly">Read Only</option>
            <option value="readWrite">Read & Write</option>
            <option value="full">Full Access</option>
            <option value="custom">Custom</option>
          </select>

          {preset === 'custom' && (
            <div className="grid grid-cols-2 md:grid-cols-3 gap-2 p-3 bg-subtle rounded-md">
              {Object.entries(PERMISSION_LABELS).map(([key, label]) => (
                <label key={key} className="flex items-center gap-2 text-sm text-ink">
                  <input
                    type="checkbox"
                    checked={customPermissions.includes(key as Permission)}
                    onChange={() => togglePermission(key as Permission)}
                    className="rounded border-line text-baseline focus:ring-selected"
                  />
                  {label}
                </label>
              ))}
            </div>
          )}
          {submitted && permissions.length === 0 && <p className={errorClass}>Choose at least one permission.</p>}
        </div>
      </fieldset>

      <fieldset>
        <legend className="block text-sm font-medium text-ink-secondary mb-2">Graphs this key can use</legend>
        <div className="space-y-2 text-sm text-ink">
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name={id('scope')}
              checked={graphScope === 'all'}
              onChange={() => setGraphScope('all')}
            />
            All graphs
          </label>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name={id('scope')}
              checked={graphScope === 'some'}
              onChange={() => setGraphScope('some')}
            />
            Only the graphs chosen below
          </label>
          {graphScope === 'some' && (
            <div
              role="group"
              aria-label="Graphs"
              aria-describedby={graphsError && submitted ? id('graphs-error') : undefined}
              className="max-h-48 overflow-y-auto rounded-md bg-subtle p-3 space-y-1"
            >
              {graphOptions.length === 0 && <p className="text-ink-muted">No graphs to choose from.</p>}
              {graphOptions.map((graph) => (
                <label key={graph.id} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={chosenGraphs.includes(graph.id)}
                    onChange={() => toggleGraph(graph.id)}
                    className="rounded border-line text-baseline focus:ring-selected"
                  />
                  <span className="min-w-0 break-words">{graph.name}</span>
                </label>
              ))}
            </div>
          )}
          {submitted && graphsError && (
            <p id={id('graphs-error')} className={errorClass}>
              {graphsError}
            </p>
          )}
        </div>
      </fieldset>

      <fieldset>
        <legend className="block text-sm font-medium text-ink-secondary mb-1">Rate limits</legend>
        <p className="text-xs text-ink-muted mb-2">
          {mode === 'create' ? 'Leave a limit empty for the server’s default.' : 'Leave a limit empty to keep it as it is.'}
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {LIMIT_FIELDS.map(({ key, label }) => {
            const problem = limitErrors[key]
            return (
              <div key={key}>
                <label htmlFor={id(key)} className="block text-xs text-ink-secondary mb-1">
                  {label}
                </label>
                <input
                  id={id(key)}
                  type="text"
                  inputMode="numeric"
                  value={limits[key]}
                  onChange={(e) => setLimits((prev) => ({ ...prev, [key]: e.target.value }))}
                  placeholder={mode === 'create' ? 'Default' : undefined}
                  aria-invalid={problem !== null}
                  aria-describedby={problem ? id(`${key}-error`) : undefined}
                  className={`${fieldClass} font-mono-code`}
                />
                {problem && (
                  <p id={id(`${key}-error`)} className={errorClass}>
                    {problem}
                  </p>
                )}
              </div>
            )
          })}
        </div>
      </fieldset>

      {mode === 'create' && (
        <div>
          <label htmlFor={id('expires')} className="block text-sm font-medium text-ink-secondary mb-1">
            Expiration (optional)
          </label>
          <input
            id={id('expires')}
            type="datetime-local"
            value={expiresAt}
            onChange={(e) => setExpiresAt(e.target.value)}
            min={localDateTimeValue(Date.now())}
            aria-describedby={id('expires-hint')}
            className={fieldClass}
          />
          <p id={id('expires-hint')} className="text-xs text-ink-muted mt-1">
            Leave empty for no expiration. In your time zone ({Intl.DateTimeFormat().resolvedOptions().timeZone}).
          </p>
          {expiryError && <p className={errorClass}>{expiryError}</p>}
        </div>
      )}

      <button
        type="submit"
        disabled={invalid || isLoading}
        className="w-full px-4 py-2 bg-baseline text-on-accent rounded-md hover:bg-baseline/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
      >
        {mode === 'create' ? (isLoading ? 'Creating...' : 'Create API Key') : isLoading ? 'Saving…' : 'Save changes'}
      </button>
    </form>
  )
}

export default KeyForm
