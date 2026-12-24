/**
 * KeyForm -- the fields of an API key, for creating one and for editing one
 * (Req 20.3): its name, permissions, the graphs it may use and its rate
 * limits, and when it expires. The server checks the same rules
 * (`apiKeyRequestError`); they are checked here first so the form can say
 * which field is wrong.
 *
 * Save stays enabled: a disabled button cannot say why. A field's problem is
 * shown once the field has been changed or left, and every problem is shown
 * (with focus on the first) when Save is pressed.
 */

import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ApiKey, CreateApiKeyRequest, Permission, RateLimitConfig, UpdateApiKeyRequest } from '@/types'
import { PERMISSION_GROUPS, PERMISSION_LABELS } from './permissions'
import { localDateTimeToIso, localDateTimeValue } from './expiry'
import { opensEveryGraph } from '@/hooks/useKeyAccess'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'

type Preset = keyof typeof PERMISSION_GROUPS | 'custom'

/** The request limits offered in the form, in the order shown. */
const LIMIT_FIELDS = [
  { key: 'requestsPerMinute', label: 'Requests per minute' },
  { key: 'requestsPerHour', label: 'Requests per hour' },
  { key: 'requestsPerDay', label: 'Requests per day' },
] as const satisfies ReadonlyArray<{ key: keyof RateLimitConfig; label: string }>

type LimitKey = (typeof LIMIT_FIELDS)[number]['key']
type Field = 'name' | 'permissions' | 'graphs' | 'expires' | LimitKey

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
    | { readonly mode: 'create'; readonly onSubmit: (request: CreateApiKeyRequest) => void; readonly apiKey?: undefined; readonly rateLimitExempt?: undefined }
    | {
        readonly mode: 'edit'
        readonly apiKey: ApiKey
        readonly onSubmit: (request: UpdateApiKeyRequest) => void
        /** The server's ADMIN_API_KEY: no rate limit applies to it. */
        readonly rateLimitExempt?: boolean
      }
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

/**
 * A stored key's graphs as the form holds them. A key stored by an earlier
 * version may hold one graph id as a string (the server reads it as that one
 * graph); anything else that is not a list counts as none.
 */
function storedGraphs(value: unknown): '*' | string[] {
  if (value === '*') return '*'
  if (typeof value === 'string') return value ? [value] : []
  if (Array.isArray(value)) return value.filter((id): id is string => typeof id === 'string' && id !== '')
  return []
}

function isPositiveLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/** A stored expiry as the `datetime-local` field holds it, or '' when the field cannot. */
function storedExpiryValue(iso: string): string {
  const ms = Date.parse(iso)
  const value = Number.isNaN(ms) ? '' : localDateTimeValue(ms)
  return localDateTimeToIso(value) ? value : ''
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
  const exempt = props.mode === 'edit' && props.rateLimitExempt === true
  const baseId = useId()
  const id = (part: string) => `${baseId}-${part}`

  const existingGraphs = useMemo(() => (existing ? storedGraphs(existing.allowedGraphs) : '*'), [existing])

  const [name, setName] = useState(existing?.name ?? '')
  const [preset, setPreset] = useState<Preset>(existing ? presetOf(existing.permissions) : 'readOnly')
  const [customPermissions, setCustomPermissions] = useState<Permission[]>(
    existing && presetOf(existing.permissions) === 'custom' ? [...existing.permissions] : []
  )
  // A key limited to certain graphs gives no other key more than its own.
  const mayGiveAll = useBrowserKeyStore((state) => opensEveryGraph(state.info))
  const [graphScope, setGraphScope] = useState<'all' | 'some'>(existingGraphs !== '*' || !mayGiveAll ? 'some' : 'all')
  const [chosenGraphs, setChosenGraphs] = useState<string[]>(existingGraphs !== '*' ? [...existingGraphs] : [])
  // A stored limit that is not a positive whole number (0 refuses every
  // request; an earlier version stored such values) is not put in the field,
  // where it would read as a mistake to fix: the field starts empty, which
  // keeps it, and says what is stored.
  const [limits, setLimits] = useState<Record<LimitKey, string>>(() => ({
    requestsPerMinute: existing && isPositiveLimit(existing.rateLimit.requestsPerMinute) ? String(existing.rateLimit.requestsPerMinute) : '',
    requestsPerHour: existing && isPositiveLimit(existing.rateLimit.requestsPerHour) ? String(existing.rateLimit.requestsPerHour) : '',
    requestsPerDay: existing && isPositiveLimit(existing.rateLimit.requestsPerDay) ? String(existing.rateLimit.requestsPerDay) : '',
  }))
  // The stored expiry to the minute, as the field holds it; one the field cannot
  // show (an earlier version stored any text) is left empty and named below it.
  const [storedExpiry] = useState(() => (existing?.expiresAt ? storedExpiryValue(existing.expiresAt) : ''))
  const [expiresAt, setExpiresAt] = useState(storedExpiry)
  const [removeOddExpiry, setRemoveOddExpiry] = useState(false)
  const oddExpiry = existing?.expiresAt && !storedExpiry ? existing.expiresAt : null
  const [touched, setTouched] = useState<ReadonlySet<Field>>(new Set())
  const [submitted, setSubmitted] = useState(false)
  // Counts refused saves: each one moves focus to the first field with a
  // problem, once its message is on the page, so it is read out.
  const [refusedSaves, setRefusedSaves] = useState(0)
  const formRef = useRef<HTMLFormElement>(null)
  useEffect(() => {
    if (refusedSaves === 0) return
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
  }, [refusedSaves])

  const touch = (field: Field) => setTouched((prev) => (prev.has(field) ? prev : new Set(prev).add(field)))

  // A key may name a graph that is not in the list (deleted, or not loaded):
  // it is still offered, checked, so saving does not drop it unseen.
  const graphOptions = useMemo(() => {
    const listed = graphs.map((g) => ({ id: g.id, name: g.name }))
    const unknown = (existingGraphs !== '*' ? existingGraphs : [])
      .filter((graphId) => !graphs.some((g) => g.id === graphId))
      .map((graphId) => ({ id: graphId, name: `Graph ${graphId} (not in the list)` }))
    return [...listed, ...unknown]
  }, [graphs, existingGraphs])

  const permissions: Permission[] = preset === 'custom' ? customPermissions : [...PERMISSION_GROUPS[preset]]
  const expiry = expiresAt ? localDateTimeToIso(expiresAt) : null

  // Every problem, by field, in the order the fields appear.
  const problems: Partial<Record<Field, string>> = {}
  if (!name.trim()) problems.name = 'Give the key a name.'
  if (permissions.length === 0) problems.permissions = 'Choose at least one permission.'
  if (graphScope === 'some' && chosenGraphs.length === 0) {
    problems.graphs = mayGiveAll ? 'Choose at least one graph, or allow all graphs.' : 'Choose at least one graph.'
  }
  for (const { key } of LIMIT_FIELDS) {
    const problem = limitProblem(limits[key])
    if (problem) problems[key] = problem
  }
  if (expiresAt && expiry === null) problems.expires = 'Give a whole date and time.'
  else if (expiry !== null && expiresAt !== storedExpiry && Date.parse(expiry) <= Date.now()) {
    problems.expires = mode === 'edit' ? 'Give a time that is still to come. To stop the key now, revoke it.' : 'Give a time that is still to come.'
  }
  // Shown once the field was changed or left, or Save was pressed. A limit
  // says at once: it is checked as it is typed.
  const shown = (field: Field): string | null =>
    problems[field] && (submitted || touched.has(field) || LIMIT_FIELDS.some(({ key }) => key === field)) ? problems[field]! : null

  const togglePermission = (permission: Permission) => {
    touch('permissions')
    setCustomPermissions((prev) => (prev.includes(permission) ? prev.filter((p) => p !== permission) : [...prev, permission]))
  }
  const toggleGraph = (graphId: string) => {
    touch('graphs')
    setChosenGraphs((prev) => (prev.includes(graphId) ? prev.filter((g) => g !== graphId) : [...prev, graphId]))
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (isLoading) return
    setSubmitted(true)
    if (Object.keys(problems).length > 0) {
      setRefusedSaves((n) => n + 1)
      return
    }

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
      allowedGraphs === '*' ? existingGraphs !== '*' : existingGraphs === '*' || !sameSet(allowedGraphs, existingGraphs)
    props.onSubmit({
      ...(name.trim() !== key.name ? { name: name.trim() } : {}),
      ...(!sameSet(permissions, key.permissions) ? { permissions: [...permissions] } : {}),
      ...(graphsChanged ? { allowedGraphs } : {}),
      ...(Object.keys(changedLimits).length > 0 ? { rateLimit: changedLimits } : {}),
      // Emptied: the key no longer expires.
      ...(expiresAt !== storedExpiry || removeOddExpiry ? { expiresAt: expiry } : {}),
    })
  }

  const fieldClass =
    'w-full px-3 py-2 border border-line bg-card text-ink rounded-md focus:ring-2 focus:ring-selected focus:border-selected'
  const errorClass = 'mt-1 text-xs text-danger'
  const nameProblem = shown('name')
  const permissionsProblem = shown('permissions')
  const graphsProblem = shown('graphs')
  const expiresProblem = shown('expires')

  return (
    <form ref={formRef} onSubmit={handleSubmit} noValidate className="space-y-6">
      <div>
        <label htmlFor={id('name')} className="block text-sm font-medium text-ink-secondary mb-1">
          Key name <span aria-hidden="true">*</span>
        </label>
        <input
          id={id('name')}
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => touch('name')}
          placeholder="e.g., Production API Key"
          required
          aria-required="true"
          aria-invalid={nameProblem !== null}
          aria-describedby={nameProblem ? id('name-error') : undefined}
          className={fieldClass}
        />
        {nameProblem && (
          <p id={id('name-error')} className={errorClass}>
            {nameProblem}
          </p>
        )}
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
              // Editing, Custom starts from what the key's preset held, to adjust.
              if (next === 'custom' && preset !== 'custom' && mode === 'edit') setCustomPermissions([...permissions])
              setPreset(next)
            }}
            aria-describedby={id('preset-hint')}
            className={fieldClass}
          >
            <option value="readOnly">Read only</option>
            <option value="readWrite">Read &amp; write</option>
            <option value="full">Full access, without admin</option>
            <option value="custom">Custom (admin is chosen here)</option>
          </select>
          <p id={id('preset-hint')} className="text-xs text-ink-muted">
            No preset includes Admin, which manages keys. To give it, choose Custom and tick Admin.
          </p>

          {preset === 'custom' && (
            <div
              role="group"
              aria-label="Permissions"
              aria-describedby={permissionsProblem ? id('permissions-error') : undefined}
              className="grid grid-cols-2 md:grid-cols-3 gap-2 p-3 bg-subtle rounded-md"
            >
              {Object.entries(PERMISSION_LABELS).map(([key, label]) => (
                <label key={key} className="flex items-center gap-2 text-sm text-ink">
                  <input
                    type="checkbox"
                    checked={customPermissions.includes(key as Permission)}
                    onChange={() => togglePermission(key as Permission)}
                    aria-invalid={permissionsProblem !== null}
                    className="rounded border-line text-baseline focus:ring-selected"
                  />
                  {label}
                </label>
              ))}
            </div>
          )}
          {permissionsProblem && (
            <p id={id('permissions-error')} className={errorClass}>
              {permissionsProblem}
            </p>
          )}
        </div>
      </fieldset>

      <fieldset>
        <legend className="block text-sm font-medium text-ink-secondary mb-2">Graphs this key can use</legend>
        <div className="space-y-2 text-sm text-ink">
          <label className={`flex items-center gap-2 ${mayGiveAll ? '' : 'text-ink-muted'}`}>
            <input
              type="radio"
              name={id('scope')}
              checked={graphScope === 'all'}
              disabled={!mayGiveAll}
              onChange={() => setGraphScope('all')}
            />
            All graphs{!mayGiveAll && ' (this browser’s key is limited to certain graphs, so it can’t give more)'}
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
              aria-describedby={graphsProblem ? id('graphs-error') : undefined}
              className="max-h-48 overflow-y-auto rounded-md bg-subtle p-3 space-y-1"
            >
              {graphOptions.length === 0 && <p className="text-ink-muted">No graphs to choose from.</p>}
              {graphOptions.map((graph) => (
                <label key={graph.id} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={chosenGraphs.includes(graph.id)}
                    onChange={() => toggleGraph(graph.id)}
                    aria-invalid={graphsProblem !== null}
                    className="rounded border-line text-baseline focus:ring-selected"
                  />
                  <span className="min-w-0 break-words">{graph.name}</span>
                </label>
              ))}
            </div>
          )}
          {graphsProblem && (
            <p id={id('graphs-error')} className={errorClass}>
              {graphsProblem}
            </p>
          )}
        </div>
      </fieldset>

      <fieldset>
        <legend className="block text-sm font-medium text-ink-secondary mb-1">Rate limits</legend>
        {exempt && (
          <p id={id('exempt')} className="mb-2 rounded-md bg-baseline/10 px-3 py-2 text-xs text-ink">
            This is the server’s own key (ADMIN_API_KEY): it is exempt from rate limits, so the limits below are
            kept but have no effect.
          </p>
        )}
        <p className="text-xs text-ink-muted mb-2">
          {mode === 'create' ? 'Leave a limit empty for the server’s default.' : 'Leave a limit empty to keep it as it is.'}{' '}
          The default of 60 a minute is small for a browser: opening this app takes about 16 requests. Give a key a
          person will use here 600 or more.
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {LIMIT_FIELDS.map(({ key, label }) => {
            const problem = shown(key)
            const stored = existing?.rateLimit[key]
            const oddStored = existing && !isPositiveLimit(stored) ? String(stored) : null
            const describedBy = [
              problem ? id(`${key}-error`) : null,
              oddStored !== null ? id(`${key}-stored`) : null,
              exempt ? id('exempt') : null,
            ]
              .filter(Boolean)
              .join(' ')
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
                  aria-describedby={describedBy || undefined}
                  className={`${fieldClass} font-mono-code`}
                />
                {oddStored !== null && (
                  <p id={id(`${key}-stored`)} className="mt-1 text-xs text-ink-secondary">
                    Stored as {oddStored}, which refuses every request. Give a limit to change it.
                  </p>
                )}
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

      <div>
        <label htmlFor={id('expires')} className="block text-sm font-medium text-ink-secondary mb-1">
          Expiration (optional)
        </label>
        <input
          id={id('expires')}
          type="datetime-local"
          value={expiresAt}
          onChange={(e) => setExpiresAt(e.target.value)}
          onBlur={() => touch('expires')}
          min={localDateTimeValue(Date.now())}
          aria-invalid={expiresProblem !== null}
          aria-describedby={[id('expires-hint'), expiresProblem ? id('expires-error') : null].filter(Boolean).join(' ')}
          className={fieldClass}
        />
        <p id={id('expires-hint')} className="text-xs text-ink-muted mt-1">
          Leave empty for no expiration. In your time zone ({Intl.DateTimeFormat().resolvedOptions().timeZone}).
        </p>
        {expiresProblem && (
          <p id={id('expires-error')} className={errorClass}>
            {expiresProblem}
          </p>
        )}
        {oddExpiry !== null && !expiresAt && (
          <label className="mt-2 flex items-center gap-2 text-xs text-ink-secondary">
            <input type="checkbox" checked={removeOddExpiry} onChange={(e) => setRemoveOddExpiry(e.target.checked)} />
            <span className="min-w-0 break-words">Stored as “{oddExpiry}”, which this field can’t show. Remove it, so that the key doesn’t expire.</span>
          </label>
        )}
      </div>

      <button
        type="submit"
        disabled={isLoading}
        className="w-full px-4 py-2 bg-baseline text-on-accent rounded-md hover:bg-baseline/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
      >
        {mode === 'create' ? (isLoading ? 'Creating...' : 'Create API Key') : isLoading ? 'Saving…' : 'Save changes'}
      </button>
    </form>
  )
}

export default KeyForm
