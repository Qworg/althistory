/**
 * ConflictResolutionRow Component
 * 
 * Displays a single import conflict with resolution options.
 * Extracted as a separate component per requirements.
 */

import { useContext, useId } from 'react'
import { quoted } from '@/components/branch/branchUi'
import { ImportConflict, ConflictResolution } from '@/types'
import { differingFields, ImportRecordNames, withNames } from './problemWords'

export interface ConflictResolutionRowProps {
  conflict: ImportConflict
  resolution: ConflictResolution | undefined
  onResolve: (resolution: ConflictResolution) => void
  /** While what was chosen is being worked out. */
  disabled?: boolean
}

const KINDS: Record<ImportConflict['entityType'], string> = {
  event: 'event',
  arc: 'arc',
  relationship: 'link',
  pressure: 'pressure',
}

const CHOICES: ReadonlyArray<{ value: ConflictResolution; label: string; hint: string }> = [
  { value: 'skip', label: 'Skip', hint: 'Keep the graph as it has it' },
  { value: 'overwrite', label: 'Overwrite', hint: 'Take the file’s version' },
  { value: 'rename', label: 'Rename', hint: 'Keep both: the file’s version comes in as another record' },
]

export function ConflictResolutionRow({
  conflict,
  resolution,
  onResolve,
  disabled = false,
}: ConflictResolutionRowProps) {
  const names = useContext(ImportRecordNames)
  const nameId = useId()
  const kind = KINDS[conflict.entityType]
  const incoming = conflict.incomingEntity
  const name =
    names.byId.get(conflict.entityId) ??
    [incoming.description, incoming.name].find((text): text is string => typeof text === 'string' && text !== '')
  const fields = conflict.type === 'duplicate-id' && conflict.existingEntity ? differingFields(conflict.existingEntity, incoming, names) : []

  return (
    <div role="group" aria-labelledby={nameId} className="border border-line rounded-lg p-4 space-y-3">
      <div>
        <p id={nameId} className="break-words text-sm font-medium text-ink">
          {name ?? `Unnamed ${kind}`}
        </p>
        <p className="mt-0.5 break-words text-sm text-ink-secondary">
          {conflict.type === 'duplicate-id' && conflict.existingEntity
            ? `The graph has this ${kind} already, and it differs from the file’s.`
            : conflict.type === 'temporal-violation' && conflict.entityType === 'event' && typeof conflict.existingEntity?.name === 'string'
              ? // Its `existingEntity` is the arc.
                `It is dated outside the arc it is in, ${quoted(conflict.existingEntity.name)}.`
              : withNames(conflict.message.replace(/^Temporal violation: a/, 'A'), names)}
        </p>
      </div>

      {fields.length > 0 && (
        <dl className="space-y-1 text-sm">
          {fields.map(({ label, graph, file }) => (
            <div key={label} className="break-words">
              <dt className="inline font-medium text-ink-secondary">{label}: </dt>
              <dd className="inline text-ink">
                {graph} <span className="text-ink-muted">in the graph,</span> {file} <span className="text-ink-muted">in the file</span>
              </dd>
            </div>
          ))}
        </dl>
      )}

      <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
        <span className="text-sm text-ink-muted">Resolution:</span>
        {CHOICES.map(({ value, label, hint }) => (
          <button
            key={value}
            type="button"
            onClick={() => onResolve(value)}
            disabled={disabled}
            aria-pressed={resolution === value}
            title={hint}
            className={`px-3 py-1 text-sm rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
              resolution === value ? 'bg-baseline text-on-accent' : 'bg-subtle text-ink-secondary hover:bg-line'
            }`}
          >
            {label}
          </button>
        ))}
        {conflict.suggestedResolution && (
          <span className="text-xs text-ink-muted">(suggested: {conflict.suggestedResolution})</span>
        )}
      </div>
    </div>
  )
}

export default ConflictResolutionRow
