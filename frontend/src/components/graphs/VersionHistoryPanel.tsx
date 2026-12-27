/**
 * VersionHistoryPanel Component
 *
 * The current graph's Version history, newest first: view a version, branch
 * from it, name it or restore it.
 *
 * Every number here is a Version-history number (the head commit and the
 * versions below it), never `Graph.version`, which is an internal change
 * counter that runs ahead of it: the panel used to show that counter as
 * "Current version v52" over a list whose newest entry was version 48.
 */

import { gated, useKeyAccess, useNewGraphAccess, versionAccess } from '@/hooks/useKeyAccess'
import { nothingChanged, refusalMessage } from '@/services/keyRefusals'
import { useState, useCallback, useEffect, useMemo, useRef, memo, useId, type FormEvent } from 'react'
import {
  useGraphVersions,
  useVersionsSince,
  useRollbackGraph,
  useSetVersionLabel,
  useActiveGraphId,
  useActiveGraph,
  useGraphHeadVersion,
  useGraphContents,
} from '@/hooks/useGraphs'
import { useEvents, useArcs, useCausalRelationships } from '@/hooks/useAPI'
import { useDebounce } from '@/hooks/useDebounce'
import { ModalBase } from '@/components/modals/ModalBase'
import { LoadFailed } from '@/components/ui/LoadFailed'
import { GraphVersion } from '@/types'
import { buildVersionNameLookup, describeVersionChanges, summarizeVersion } from './versionSummary'
import { describeRestore, groupVersionSessions } from './versionSessions'
import { DamagedNotice, VersionViewDialog } from './VersionViewDialog'
import { describeUnreadable, namesOf } from '@/components/branch/differences'
import { countNoun } from '@/components/branch/branchUi'
import { APIError } from '@/services/api'
import { BranchFromVersionDialog } from './BranchFromVersionDialog'

/** Sessions longer than this show their newest edits and fold the rest. */
const SESSION_PREVIEW = 3

const count = (n: number | undefined) => (n ?? 0).toLocaleString('en-US')

interface VersionHistoryPanelProps {
  className?: string
  maxVersions?: number
  onVersionSelect?: (version: GraphVersion) => void
  /**
   * Omit the panel's own collapsible "Version history" header, for hosts that
   * already title it (e.g. a side panel). The list is then always shown.
   */
  hideHeader?: boolean
}

interface RestoreOutcome {
  from: number
  savedAs: number | null
}

/** A version and the graph it is a version of, kept from when a dialog opened on it. */
interface VersionTarget {
  graphId: string
  graphName: string | undefined
  version: number
  label?: string
}

export const VersionHistoryPanel = memo(function VersionHistoryPanel({
  className = '',
  maxVersions = 20,
  onVersionSelect,
  hideHeader = false,
}: VersionHistoryPanelProps) {
  const [expandedState, setIsExpanded] = useState(true)
  const isExpanded = hideHeader || expandedState
  const [restoreTarget, setRestoreTarget] = useState<VersionTarget | null>(null)
  const [viewTarget, setViewTarget] = useState<VersionTarget | null>(null)
  const [branchTarget, setBranchTarget] = useState<VersionTarget | null>(null)
  const [restoreError, setRestoreError] = useState<string | null>(null)
  const [outcome, setOutcome] = useState<RestoreOutcome | null>(null)
  // The Restore button pressed goes with the list it was in, and took the focus
  // out of the drawer with it (#170). The status line says the outcome, so the
  // panel is focused by name only.
  const panelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (outcome) panelRef.current?.focus({ preventScroll: true })
  }, [outcome])
  const [query, setQuery] = useState('')
  const [openSessions, setOpenSessions] = useState<Set<string>>(() => new Set())
  const filterId = useId()
  const setLabel = useSetVersionLabel()

  const activeGraphId = useActiveGraphId()
  const { data: activeGraph } = useActiveGraph()
  const history = useGraphVersions(activeGraphId, maxVersions)
  const { data: versions, isLoading, error, refetch, isFetching } = history
  // Versions not read yet are searched on the server (#171).
  const text = query.trim()
  const settled = useDebounce(text, 250)
  const search = useGraphVersions(activeGraphId, maxVersions, history.hasNextPage ? settled : '')
  const found = history.hasNextPage && settled === text ? search.data : undefined
  const isSearching = Boolean(text) && Boolean(history.hasNextPage) && !found && !search.error
  const listRef = useRef<HTMLOListElement>(null)
  const rollbackMutation = useRollbackGraph()
  const historyHead = useGraphHeadVersion(activeGraphId, activeGraph?.version)
  // The list is newest first, so its first entry is the head too; it stands in
  // until the head query answers.
  const headVersion = historyHead ?? versions?.[0]?.version ?? null

  // Names for versions whose text still carries ids. Same queries (and keys)
  // the views use, so they are normally already cached.
  const { data: events } = useEvents({ limit: 1000 })
  const { data: arcs } = useArcs()
  const { data: relationships } = useCausalRelationships()
  const lookup = useMemo(
    () => buildVersionNameLookup(events, arcs, relationships),
    [events, arcs, relationships]
  )

  const graphName = activeGraph?.name

  // A text filter over the number, the name, the summary and the changes:
  // with an edit per version, finding "the one before the strike" by scrolling
  // was the hard part of restoring.
  const summaries = useMemo(
    () => new Map([...(versions ?? []), ...(found ?? [])].map((v) => [v.version, summarizeVersion(v, lookup)])),
    [versions, found, lookup]
  )
  const needle = query.trim().toLowerCase()
  const shown = useMemo(() => {
    const list = versions ?? []
    if (!needle) return list
    const matching = list.filter((v) =>
      [`version ${v.version}`, `v${v.version}`, v.label ?? '', summaries.get(v.version) ?? '', ...describeVersionChanges(v.changes)]
        .join(' ')
        .toLowerCase()
        .includes(needle)
    )
    const listed = new Set(matching.map((v) => v.version))
    return [...matching, ...(found ?? []).filter((v) => !listed.has(v.version))].sort((a, b) => b.version - a.version)
  }, [versions, found, needle, summaries])
  const sessions = useMemo(() => groupVersionSessions(shown), [shown])
  // What a restore undoes is every version after it, read or not.
  const reaches = restoreTarget === null || (versions?.[versions.length - 1]?.version ?? 0) <= restoreTarget.version
  const since = useVersionsSince(restoreTarget?.graphId, reaches ? 0 : (headVersion ?? 0) - restoreTarget.version)
  const undone = reaches ? versions : since.data
  const restorePreview = useMemo(
    () => (restoreTarget === null || !undone ? [] : describeRestore(undone, restoreTarget.version)),
    [undone, restoreTarget]
  )

  // The list that grows: the history, or what the server found.
  const paged = needle ? search : history
  const loadOlder = async () => {
    const { hasNextPage, isError } = await paged.fetchNextPage()
    // The button is gone with the last page: keep the keyboard's place in the list.
    if (!hasNextPage && !isError) listRef.current?.focus({ preventScroll: true })
  }

  const saveLabel = useCallback(
    async (version: number, label: string) => {
      if (!activeGraphId) return 'No graph is open.'
      try {
        await setLabel.mutateAsync({ id: activeGraphId, version, label })
        return null
      } catch (error) {
        return refusalMessage(error) ?? "Couldn't save the name. Try again."
      }
    },
    [activeGraphId, setLabel]
  )

  const targetOf = ({ version, label }: GraphVersion): VersionTarget | null =>
    activeGraphId ? { graphId: activeGraphId, graphName, version, label } : null

  const openRestore = (target: VersionTarget | null) => {
    setRestoreError(null)
    setOutcome(null)
    setRestoreTarget(target)
  }

  const closeRestore = useCallback(() => {
    if (rollbackMutation.isPending) return
    setRestoreTarget(null)
    setRestoreError(null)
  }, [rollbackMutation.isPending])

  const handleRestore = useCallback(async () => {
    if (restoreTarget === null) return
    const target = restoreTarget.version
    setRestoreError(null)
    try {
      const result = await rollbackMutation.mutateAsync({ id: restoreTarget.graphId, version: target })
      // The rollback route returns the version it saved the restore as.
      const savedAs = typeof result?.restoredAsVersion === 'number' ? result.restoredAsVersion : null
      setOutcome({ from: target, savedAs })
      setRestoreTarget(null)
    } catch (err) {
      console.error('Rollback failed:', err)
      const reason = err instanceof Error && err.message.trim() ? err.message.trim() : 'The server did not say why.'
      const said = /[.!?]$/.test(reason) ? reason : `${reason}.`
      // A damaged version is refused however often it is tried, and the server says so.
      const damaged = err instanceof APIError && err.code === 'DATA_CORRUPTION'
      setRestoreError(damaged ? said : `Couldn't restore version ${target}: ${said} ${nothingChanged(err)}`)
    }
  }, [restoreTarget, rollbackMutation])

  const handleVersionClick = useCallback((version: GraphVersion) => {
    onVersionSelect?.(version)
  }, [onVersionSelect])

  if (!activeGraphId) {
    return (
      <div className={`${hideHeader ? '' : 'bg-card border border-line rounded-lg'} p-4 ${className}`}>
        <div className="text-ink-muted text-sm">No graph selected</div>
      </div>
    )
  }

  return (
    <div ref={panelRef} role="group" aria-label="Version history" tabIndex={-1} className={`${hideHeader ? '' : 'bg-card border border-line rounded-lg'} overflow-hidden focus:outline-none ${className}`}>
      {/* Header */}
      {hideHeader ? (
        headVersion !== null && (
          <div className="px-4 py-2 border-b border-line text-xs text-ink-muted">
            Current version <span className="font-mono-code text-ink">{headVersion}</span>
          </div>
        )
      ) : (
      <button
        type="button"
        onClick={() => setIsExpanded(!isExpanded)}
        aria-expanded={isExpanded}
        className="w-full px-4 py-3 flex items-center justify-between bg-subtle hover:bg-canvas transition-colors"
      >
        <div className="flex items-center gap-2">
          <svg className="w-5 h-5 text-ink-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
            />
          </svg>
          <span className="font-medium text-ink">Version history</span>
        </div>
        <div className="flex items-center gap-2">
          {headVersion !== null && (
            <span className="font-mono-code text-xs text-ink-secondary bg-card px-2 py-0.5 rounded">
              Version {headVersion}
            </span>
          )}
          <svg
            className={`w-4 h-4 text-ink-muted transition-transform ${isExpanded ? 'rotate-180' : ''}`}
            fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        </div>
      </button>
      )}

      {/* The outcome of a restore, with the number it was really saved as. */}
      <div role="status" aria-live="polite" className={outcome ? 'px-4 py-2 border-b border-line text-sm text-ink' : 'sr-only'}>
        {outcome && (
          outcome.savedAs !== null
            ? <>Restored version <span className="font-mono-code">{outcome.from}</span>. Saved as version <span className="font-mono-code">{outcome.savedAs}</span>, now the current version.</>
            : <>Restored version <span className="font-mono-code">{outcome.from}</span> as a new version.</>
        )}
      </div>

      {/* Content */}
      {/* In a drawer (hideHeader) the drawer scrolls: a 24rem box of its own
          inside it cut the list mid-entry above a band of empty drawer. */}
      {isExpanded && (
        <div className={hideHeader ? '' : 'max-h-96 overflow-y-auto'}>
          {isLoading ? (
            <div className="p-4 text-center text-ink-muted">
              <svg className="animate-spin h-5 w-5 mx-auto mb-2" fill="none" viewBox="0 0 24 24" aria-hidden="true">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor"
                  d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                />
              </svg>
              Loading history...
            </div>
          ) : error && !versions?.length ? (
            <LoadFailed what="the version history" error={error} onRetry={() => void refetch()} isRetrying={isFetching} className="m-4" />
          ) : !versions || versions.length === 0 ? (
            <div className="p-4 text-center text-ink-muted text-sm">
              No version history available
            </div>
          ) : (
            <>
              <div className="px-4 pb-3 pt-1">
                <label htmlFor={filterId} className="sr-only">Find a version</label>
                <input
                  id={filterId}
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Find a version: a name, an event, 12…"
                  className="w-full rounded-md border border-line bg-card px-3 py-1.5 text-sm text-ink placeholder:text-ink-placeholder focus:border-selected focus:outline-none focus:ring-2 focus:ring-selected/30"
                />
                <p aria-live="polite" className="mt-2 text-xs text-ink-muted empty:sr-only">
                  {isSearching
                    ? `Searching all ${count(history.total)} versions…`
                    : history.hasNextPage && !needle && `Newest ${count(versions.length)} of ${count(history.total)}`}
                </p>
              </div>
              {shown.length === 0 ? (
                !isSearching && !search.error && (
                  <p className="px-4 py-3 text-sm text-ink-muted">No version matches “{text}”.</p>
                )
              ) : (
                <ol ref={listRef} tabIndex={-1} className="divide-y divide-line focus:outline-none" aria-label="Versions, newest first, by working session">
                  {sessions.map((session) => {
                    const key = String(session.versions[0]!.version)
                    const folded = session.versions.length > SESSION_PREVIEW && !openSessions.has(key) && !needle
                    const visible = folded ? session.versions.slice(0, SESSION_PREVIEW) : session.versions
                    const hidden = session.versions.length - visible.length
                    return (
                      <li key={key}>
                        {session.versions.length > 1 && (
                          <p className="bg-subtle px-4 py-1.5 text-xs text-ink-muted">
                            {session.versions.length} edits ·{' '}
                            <span className="font-mono-code">{formatSessionSpan(session.start, session.end)}</span>
                          </p>
                        )}
                        <ul className="divide-y divide-line">
                          {visible.map((version) => (
                            <VersionItem
                              key={`${version.version}-${version.commitHash}`}
                              version={version}
                              summary={summaries.get(version.version) ?? ''}
                              isCurrent={version.version === headVersion}
                              onClick={() => handleVersionClick(version)}
                              onViewClick={() => setViewTarget(targetOf(version))}
                              onBranchClick={() => setBranchTarget(targetOf(version))}
                              onRestoreClick={() => openRestore(targetOf(version))}
                              onSaveLabel={(label) => saveLabel(version.version, label)}
                            />
                          ))}
                        </ul>
                        {hidden > 0 && (
                          <button
                            type="button"
                            onClick={() => setOpenSessions((prev) => new Set(prev).add(key))}
                            className="w-full px-4 py-2 text-left text-xs font-medium text-baseline hover:bg-subtle focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-selected"
                          >
                            Show {hidden} earlier {hidden === 1 ? 'edit' : 'edits'} in this session
                          </button>
                        )}
                      </li>
                    )
                  })}
                </ol>
              )}
              {paged.error ? (
                <LoadFailed
                  what="older versions"
                  error={paged.error}
                  onRetry={() => void (paged.isFetchNextPageError ? loadOlder() : paged.refetch())}
                  isRetrying={paged.isFetching}
                  className="m-4"
                />
              ) : (
                paged.hasNextPage && !isSearching && (
                  <button
                    type="button"
                    onClick={() => void loadOlder()}
                    aria-disabled={paged.isFetchingNextPage}
                    className="w-full border-t border-line px-4 py-3 text-sm font-medium text-baseline hover:bg-subtle focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-selected"
                  >
                    {paged.isFetchingNextPage ? 'Loading…' : needle ? 'Load older matches' : 'Load older versions'}
                  </button>
                )
              )}
            </>
          )}
        </div>
      )}

      {viewTarget !== null && (
        <VersionViewDialog
          {...viewTarget}
          headVersion={headVersion}
          onClose={() => setViewTarget(null)}
          onRestore={() => {
            setViewTarget(null)
            openRestore(viewTarget)
          }}
          onBranch={() => {
            setViewTarget(null)
            setBranchTarget(viewTarget)
          }}
        />
      )}

      {branchTarget !== null && <BranchFromVersionDialog {...branchTarget} onClose={() => setBranchTarget(null)} />}

      {restoreTarget !== null && (
        <RestoreVersionDialog
          graphId={restoreTarget.graphId}
          graphName={restoreTarget.graphName}
          target={restoreTarget.version}
          headVersion={headVersion}
          isRestoring={rollbackMutation.isPending}
          preview={restorePreview}
          counting={undone ? null : since.isError ? 'failed' : 'running'}
          error={restoreError}
          onConfirm={handleRestore}
          onCancel={closeRestore}
        />
      )}
    </div>
  )
})

interface RestoreVersionDialogProps {
  graphId: string
  graphName: string | undefined
  target: number
  headVersion: number | null
  isRestoring: boolean
  /** What the restore brings back and removes, from the versions after it. */
  preview: string[]
  /** While that is still being added up, or could not be. */
  counting: 'running' | 'failed' | null
  error: string | null
  onConfirm: () => void
  onCancel: () => void
}

/**
 * The consequences of a restore, in the words the merge preview uses: a
 * restore never rewrites history, it saves the old content as a new version.
 */
function RestoreVersionDialog({
  graphId,
  graphName,
  target,
  headVersion,
  isRestoring,
  preview,
  counting,
  error,
  onConfirm,
  onCancel,
}: RestoreVersionDialogProps) {
  const descriptionId = useId()
  const graph = graphName ? `“${graphName}”` : 'this graph'
  const next = headVersion !== null ? headVersion + 1 : null
  // Read before it is asked for, so that a damaged version says so here. Not
  // waited for: the server refuses one whatever this finds.
  const { data: contents } = useGraphContents(graphId, target)
  const damaged = contents?.unreadable ?? []
  // What the version cannot name, the graph as it is now may.
  const { data: now } = useGraphContents(graphId, damaged.length > 0 ? headVersion : null)
  const kept =
    headVersion === null || headVersion <= target
      ? null
      : headVersion === target + 1
        ? `version ${headVersion} stays`
        : `versions ${target + 1}–${headVersion} stay`

  const footer = (
    <div className="flex flex-wrap justify-end gap-3">
      <button
        type="button"
        onClick={onCancel}
        disabled={isRestoring}
        className="inline-flex items-center justify-center rounded-md border border-line bg-card px-4 py-2 text-sm font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
      >
        Cancel
      </button>
      <button
        type="button"
        onClick={onConfirm}
        disabled={isRestoring || damaged.length > 0}
        aria-describedby={descriptionId}
        className="inline-flex items-center justify-center rounded-md bg-baseline px-4 py-2 text-sm font-medium text-on-accent hover:bg-baseline/80 focus:outline-none focus-visible:ring-2 focus-visible:ring-selected focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {isRestoring ? 'Restoring…' : `Restore version ${target}`}
      </button>
    </div>
  )

  return (
    <ModalBase
      isOpen
      graphId={graphId}
      onClose={onCancel}
      title={`Restore version ${target}?`}
      size="md"
      footer={footer}
      closeOnEscape={!isRestoring}
      closeOnBackdrop={!isRestoring}
    >
      <div className="space-y-3 text-sm text-ink-secondary">
        <p id={descriptionId} className="text-ink">
          Restore {graph} to version {target}? Its content becomes what it was at version {target}
          {next !== null ? `, saved as a new version ${next}` : ', saved as a new version'}
          {kept ? `; ${kept} in Version history.` : '.'}
        </p>
        {preview.length > 0 && (
          <ul className="space-y-0.5 rounded-md border border-line bg-subtle px-3 py-2 text-ink" aria-label="What the restore changes">
            {preview.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
        <p role="status" className="empty:sr-only">
          {counting === 'running' && 'Adding up what this brings back and removes…'}
          {counting === 'failed' && 'What this brings back and removes could not be added up. You can restore the version all the same.'}
        </p>
        <p>Earlier versions are kept, so you can switch back.</p>
        {contents && damaged.length > 0 && (
          <DamagedNotice>
            Version {target} can’t be restored: {countNoun(damaged.length, 'record')} of it can’t be read, {describeUnreadable(damaged, namesOf(contents, ...(now ? [now] : [])))}.
          </DamagedNotice>
        )}
        {error && (
          <p
            role="alert"
            className="rounded-md border border-red-200 bg-red-50 p-3 text-red-800 dark:border-red-400/40 dark:bg-red-500/10 dark:text-red-200"
          >
            {error}
          </p>
        )}
      </div>
    </ModalBase>
  )
}

interface VersionItemProps {
  version: GraphVersion
  summary: string
  isCurrent: boolean
  onClick: () => void
  onViewClick: () => void
  onBranchClick: () => void
  onRestoreClick: () => void
  /** Save a name for this version (empty clears it); resolves to why not, or null once saved. */
  onSaveLabel: (label: string) => Promise<string | null>
}

const VersionItem = memo(function VersionItem({
  version,
  summary,
  isCurrent,
  onClick,
  onViewClick,
  onBranchClick,
  onRestoreClick,
  onSaveLabel,
}: VersionItemProps) {
  const changing = useKeyAccess('write:graphs')
  const making = useNewGraphAccess()
  const [naming, setNaming] = useState(false)
  const [draft, setDraft] = useState(version.label ?? '')
  const [nameError, setNameError] = useState<string | null>(null)
  const nameId = useId()
  // The name field goes with the focus in it: it returns to the button that opened the field.
  const nameButton = useRef<HTMLButtonElement>(null)
  const wasNaming = useRef(false)
  useEffect(() => {
    if (wasNaming.current && !naming) {
      const active = document.activeElement
      if (!active || active === document.body) nameButton.current?.focus()
    }
    wasNaming.current = naming
  }, [naming])
  const submitName = async (event: FormEvent) => {
    event.preventDefault()
    setNameError(null)
    const problem = await onSaveLabel(draft)
    if (problem) setNameError(problem)
    else setNaming(false)
  }
  const timestamp = new Date(version.timestamp)
  const timeAgo = getTimeAgo(timestamp)
  const changes = describeVersionChanges(version.changes)

  return (
    <li
      className={`
        px-4 py-3 cursor-pointer transition-colors
        ${isCurrent ? 'bg-selected/10' : 'hover:bg-subtle'}
      `}
      aria-current={isCurrent ? 'true' : undefined}
      data-version={version.version}
      onClick={onClick}
    >
      {/* Version Header */}
      <div className="flex items-center gap-2">
        <span className="font-medium text-ink">Version <span className="font-mono-code">{version.version}</span></span>
        {/* A filled pill (on-accent ink, 6.3:1 / 6.0:1): the selection tint on
            the selection-tinted row measured 4.4:1 light and 3.7:1 dark. */}
        {isCurrent && (
          <span className="text-xs bg-selected text-on-accent px-1.5 py-0.5 rounded">
            Current
          </span>
        )}
      </div>

      {version.label && !naming && (
        <p className="mt-1 font-display text-base font-semibold text-ink break-words">{version.label}</p>
      )}

      {/* What happened, in words */}
      <p className="text-sm text-ink mt-1 break-words [text-wrap:pretty]">{summary}</p>

      {changes.length > 0 && (
        <p className="text-xs text-ink-secondary mt-1">{changes.join(' · ')}</p>
      )}

      {/* Timestamp and Author */}
      {/* A commit time is wall-clock time, not historical time, so it is
          shown in the viewer's zone (see utils/historicalTime). */}
      <div className="flex items-center gap-2 mt-1 text-xs text-ink-muted">
        <time
          className="font-mono-code"
          dateTime={Number.isNaN(timestamp.getTime()) ? undefined : timestamp.toISOString()}
          title={timestamp.toLocaleString()}
        >
          {timeAgo}
        </time>
        {version.author && (
          <>
            <span aria-hidden="true">·</span>
            <span>{version.author}</span>
          </>
        )}
      </div>

      {naming && (
        <form onSubmit={submitName} onClick={(e) => e.stopPropagation()} className="mt-2 flex flex-wrap items-center gap-2">
          <label htmlFor={nameId} className="sr-only">Name version {version.version}</label>
          <input
            id={nameId}
            autoFocus
            maxLength={80}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            // Escape cancels the name, not the panel around it.
            data-own-escape
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                e.stopPropagation()
                setNaming(false)
              }
            }}
            placeholder="e.g. Before the clerks’ strike"
            className="min-w-0 flex-1 rounded-md border border-line bg-card px-2.5 py-1 text-sm text-ink placeholder:text-ink-placeholder focus:border-selected focus:outline-none focus:ring-2 focus:ring-selected/30"
          />
          <button type="submit" className="rounded-md bg-baseline px-2.5 py-1 text-xs font-medium text-on-accent hover:bg-baseline/90 focus:outline-none focus-visible:ring-2 focus-visible:ring-selected">
            Save name
          </button>
          <button type="button" onClick={() => setNaming(false)} className="rounded-md px-2 py-1 text-xs font-medium text-ink-secondary hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected">
            Cancel
          </button>
          {nameError && <p role="alert" className="w-full text-xs text-danger">{nameError}</p>}
        </form>
      )}

      <div className="mt-2 flex flex-wrap items-center gap-2">
      <button
        type="button"
        aria-label={`View version ${version.version}`}
        onClick={(e) => {
          e.stopPropagation()
          onViewClick()
        }}
        {...gated(versionAccess(isCurrent))}
        className="inline-flex items-center rounded-md border border-line bg-card px-2.5 py-1 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
      >
        View
      </button>
      <button
        type="button"
        aria-label={`Branch from version ${version.version}…`}
        onClick={(e) => {
          e.stopPropagation()
          onBranchClick()
        }}
        {...gated(versionAccess(isCurrent, making))}
        className="inline-flex items-center rounded-md border border-line bg-card px-2.5 py-1 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
      >
        Branch…
      </button>
      {!naming && (
        <button
          ref={nameButton}
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            setDraft(version.label ?? '')
            setNaming(true)
          }}
          {...gated(changing)}
          className="inline-flex items-center rounded-md border border-line bg-card px-2.5 py-1 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
        >
          {version.label ? 'Rename…' : 'Name…'}
        </button>
      )}
      {!isCurrent && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            onRestoreClick()
          }}
          {...gated(changing)}
          className="inline-flex items-center gap-1.5 rounded-md border border-line bg-card px-2.5 py-1 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
        >
          <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6"
            />
          </svg>
          Restore version {version.version}…
        </button>
      )}
      </div>
    </li>
  )
})

/**
 * "4 Nov 2026, 12:03 – 12:04", or a full range when a session crosses
 * midnight. Wall-clock time, in the viewer's own zone and conventions (a
 * commit time is not historical time), with a spaced en dash.
 */
function formatSessionSpan(start: Date, end: Date): string {
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return ''
  const day = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })
  const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' })
  const both = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  if (start.toDateString() !== end.toDateString()) return `${both.format(start)} – ${both.format(end)}`
  const from = time.format(start)
  const to = time.format(end)
  return from === to ? `${day.format(start)}, ${from}` : `${day.format(start)}, ${from} – ${to}`
}

// Helper function
function getTimeAgo(date: Date): string {
  const now = new Date()
  const diffMs = now.getTime() - date.getTime()
  const diffSecs = Math.floor(diffMs / 1000)
  const diffMins = Math.floor(diffSecs / 60)
  const diffHours = Math.floor(diffMins / 60)
  const diffDays = Math.floor(diffHours / 24)

  if (diffSecs < 60) return 'just now'
  if (diffMins < 60) return `${diffMins}m ago`
  if (diffHours < 24) return `${diffHours}h ago`
  if (diffDays < 7) return `${diffDays}d ago`

  return date.toLocaleDateString()
}

export default VersionHistoryPanel
